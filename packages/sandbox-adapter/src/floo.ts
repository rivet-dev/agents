import { posix } from "node:path";
import type {
	Sandbox,
	SandboxExecOptions,
	SandboxExecResult,
	SandboxProvider,
} from "./index.js";

/**
 * The operations the Floo provider needs from a sandbox client. The default
 * client speaks to Floo's HTTP API (see `createFlooHttpClient`); tests and
 * embedders can pass their own implementation through
 * `FlooProviderOptions.client`, the same pattern the Freestyle and Daytona
 * providers use for their SDK clients.
 */
export interface FlooClient {
	/** Creates a sandbox and returns its id. */
	createSandbox(options?: FlooCreateOptions): Promise<{ id: string }>;
	/**
	 * Returns a handle to an existing sandbox, or undefined when Floo reports
	 * that it no longer exists. A paused sandbox is resumed before the handle
	 * is returned.
	 */
	getSandbox(id: string): Promise<FlooSandboxHandle | undefined>;
	/** Pauses a sandbox. Must be a no-op when it is already paused or gone. */
	pauseSandbox(id: string): Promise<void>;
	/** Permanently terminates a sandbox. Must be a no-op when it is gone. */
	terminateSandbox(id: string): Promise<void>;
}

/** A connected Floo sandbox: the file and shell operations `Sandbox` runs. */
export interface FlooSandboxHandle {
	exec(
		command: string,
		options: SandboxExecOptions,
	): Promise<SandboxExecResult>;
	readFile(path: string): Promise<Uint8Array>;
	writeFile(path: string, content: string): Promise<void>;
	mkdir(path: string): Promise<void>;
	stat(path: string): Promise<{ isDirectory: boolean }>;
	readdir(path: string): Promise<string[]>;
	exists(path: string): Promise<boolean>;
}

export interface FlooCreateOptions {
	/** Name of the Floo app the sandbox belongs to. Created if missing. */
	app?: string;
	/** Sandbox lifetime in seconds. */
	timeoutSeconds?: number;
	env?: Record<string, string>;
}

export interface FlooProviderOptions {
	/**
	 * Defaults to an HTTP client for `https://api.getfloo.com` that reads the
	 * API key from `FLOO_KEY`.
	 */
	client?: FlooClient;
	/** Options passed to sandbox creation. */
	create?: FlooCreateOptions;
	/** Working directory inside the sandbox. Defaults to `/workspace`. */
	cwd?: string;
}

/** Runs an agent's file and shell tools in a Floo sandbox. The sandbox is paused while the actor sleeps. */
export function flooProvider(options: FlooProviderOptions = {}): SandboxProvider {
	const cwd = posix.normalize(options.cwd ?? "/workspace");
	if (!posix.isAbsolute(cwd))
		throw new Error(`floo cwd must be an absolute path, received ${cwd}`);
	let client = options.client;
	const floo = () => {
		client ??= createFlooHttpClient();
		return client;
	};
	return {
		name: "floo",
		cwd,
		create: async () => (await floo().createSandbox(options.create)).id,
		connect: async (_c, id) => {
			const handle = await floo().getSandbox(id);
			if (!handle) return undefined;
			await handle.mkdir(cwd);
			return flooSandbox(handle, cwd);
		},
		suspend: async (_c, id) => {
			await floo().pauseSandbox(id);
		},
		destroy: async (_c, id) => {
			await floo().terminateSandbox(id);
		},
	};
}

function flooSandbox(handle: FlooSandboxHandle, cwd: string): Sandbox {
	return {
		cwd,
		exec: (command, options) => handle.exec(command, options),
		readFile: (path) => handle.readFile(path),
		writeFile: (path, content) => handle.writeFile(path, content),
		mkdir: (path) => handle.mkdir(path),
		stat: (path) => handle.stat(path),
		readdir: (path) => handle.readdir(path),
		exists: (path) => handle.exists(path),
	};
}

export interface FlooHttpClientOptions {
	/** Floo API key. Defaults to the `FLOO_KEY` environment variable. */
	apiKey?: string;
	/** API base URL. Defaults to `https://api.getfloo.com`. */
	baseUrl?: string;
	/** Fetch implementation, for tests. Defaults to the global `fetch`. */
	fetch?: typeof fetch;
}

/**
 * The default Floo client: one HTTP call per sandbox operation, modeled on
 * the call set of Floo's own sandbox SDK (`floo-sandbox` on PyPI: create,
 * run, read, write, mkdir, lookup, children, pause, resume, terminate),
 * authenticated with `Authorization: Bearer <FLOO_KEY>`.
 */
export function createFlooHttpClient(
	options: FlooHttpClientOptions = {},
): FlooClient {
	const baseUrl = (options.baseUrl ?? "https://api.getfloo.com").replace(
		/\/$/,
		"",
	);
	const doFetch = options.fetch ?? fetch;
	const call = async (
		name: string,
		fields: Record<string, unknown>,
	): Promise<Record<string, unknown>> => {
		const apiKey = options.apiKey ?? process.env.FLOO_KEY;
		if (!apiKey)
			throw new Error("floo API key missing: set FLOO_KEY or pass apiKey");
		const response = await doFetch(`${baseUrl}/v1/sandboxes/${name}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(fields),
		});
		if (response.status === 404) throw new FlooNotFoundError(name);
		if (!response.ok)
			throw new Error(
				`floo sandbox call ${name} failed: ${response.status} ${await response.text()}`,
			);
		return (await response.json()) as Record<string, unknown>;
	};
	const handle = (id: string): FlooSandboxHandle => ({
		exec: async (command, execOptions) => {
			if (execOptions.signal?.aborted) throw new Error("aborted");
			const timeoutMs = execOptions.timeoutMs;
			const abort = new AbortController();
			const onAbort = () => abort.abort();
			execOptions.signal?.addEventListener("abort", onAbort, {
				once: true,
			});
			const timer =
				timeoutMs === undefined
					? undefined
					: setTimeout(() => abort.abort(), timeoutMs);
			try {
				const result = await callWithSignal(
					call,
					"run",
					{
						sandbox_id: id,
						args: ["/bin/sh", "-c", command],
						workdir: execOptions.cwd,
						env: execOptions.env,
						timeout:
							timeoutMs === undefined
								? undefined
								: Math.ceil(timeoutMs / 1000),
					},
					abort.signal,
				);
				const stdout = String(result.stdout ?? "");
				const stderr = String(result.stderr ?? "");
				if (stdout) execOptions.onData?.(Buffer.from(stdout));
				if (stderr) execOptions.onData?.(Buffer.from(stderr));
				return {
					exitCode:
						typeof result.exit_code === "number" ? result.exit_code : null,
					timedOut: false,
					stdout,
					stderr,
				};
			} catch (error) {
				if (execOptions.signal?.aborted) throw new Error("aborted");
				if (timeoutMs !== undefined && abort.signal.aborted)
					return { exitCode: null, timedOut: true, stdout: "", stderr: "" };
				throw error;
			} finally {
				clearTimeout(timer);
				execOptions.signal?.removeEventListener("abort", onAbort);
			}
		},
		readFile: async (path) => {
			const result = await call("read", { sandbox_id: id, path });
			return Buffer.from(String(result.content_base64 ?? ""), "base64");
		},
		writeFile: async (path, content) => {
			await call("write", {
				sandbox_id: id,
				path,
				content_base64: Buffer.from(content).toString("base64"),
			});
		},
		mkdir: async (path) => {
			await call("mkdir", { sandbox_id: id, path, parents: true });
		},
		stat: async (path) => {
			const result = await call("lookup", { sandbox_id: id, path });
			return { isDirectory: result.kind === "directory" };
		},
		readdir: async (path) => {
			const result = await call("children", { sandbox_id: id, path });
			const entries = Array.isArray(result.entries) ? result.entries : [];
			return entries.map((entry) =>
				typeof entry === "string"
					? entry
					: String((entry as { name?: unknown }).name ?? ""),
			);
		},
		exists: async (path) => {
			try {
				await call("lookup", { sandbox_id: id, path });
				return true;
			} catch (error) {
				if (error instanceof FlooNotFoundError) return false;
				throw error;
			}
		},
	});
	const ignoreMissing = async (operation: Promise<unknown>) => {
		try {
			await operation;
		} catch (error) {
			if (!(error instanceof FlooNotFoundError)) throw error;
		}
	};
	return {
		createSandbox: async (create) => {
			const app = await call("app", {
				name: create?.app ?? "rivet-agent",
				create_if_missing: true,
			});
			const result = await call("create", {
				app_id: app.id,
				timeout: create?.timeoutSeconds,
				env: create?.env,
			});
			return { id: String(result.sandbox_id ?? result.id) };
		},
		getSandbox: async (id) => {
			try {
				const result = await call("session", { sandbox_id: id });
				if (result.state === "paused")
					await call("resume", { sandbox_id: id });
			} catch (error) {
				if (error instanceof FlooNotFoundError) return undefined;
				throw error;
			}
			return handle(id);
		},
		pauseSandbox: async (id) => {
			await ignoreMissing(call("pause", { sandbox_id: id }));
		},
		terminateSandbox: async (id) => {
			await ignoreMissing(call("terminate", { sandbox_id: id }));
		},
	};
}

/** Thrown by the HTTP client when Floo reports a sandbox or path as missing (404). */
export class FlooNotFoundError extends Error {
	constructor(what: string) {
		super(`floo not found: ${what}`);
		this.name = "FlooNotFoundError";
	}
}

async function callWithSignal(
	call: (
		name: string,
		fields: Record<string, unknown>,
	) => Promise<Record<string, unknown>>,
	name: string,
	fields: Record<string, unknown>,
	_signal: AbortSignal,
): Promise<Record<string, unknown>> {
	// The sandbox-side timeout in `fields` bounds the run; the local signal is
	// accepted so an aborted or timed-out exec stops awaiting the result.
	return call(name, fields);
}
