import {
	type CreateSandboxParams,
	NotFoundError,
	type Sandbox as RemoteSandbox,
	SandboxEndedError,
	SandboxPlease,
	SandboxPleaseError,
} from "sandboxplease";
import type { Sandbox, SandboxProvider } from "./index.js";

export interface SandboxPleaseProviderOptions {
	/** Defaults to a client that reads `SANDBOXPLEASE_API_KEY`. */
	client?: SandboxPlease;
	/** Options for `sandboxes.create`. Routing always requires pause support. */
	create?: CreateSandboxParams;
	/** Working directory inside the sandbox. Defaults to the sandbox user's home directory. */
	cwd?: string;
}

export function sandboxpleaseProvider(
	options: SandboxPleaseProviderOptions = {},
): SandboxProvider {
	let client = options.client;
	const sandboxes = () => {
		client ??= new SandboxPlease();
		return client.sandboxes;
	};
	const cwd = options.cwd;
	const preferences = options.create?.provider;
	const requirements = preferences?.require;

	return {
		name: "sandboxplease",
		cwd,
		create: async () =>
			(
				await sandboxes().create({
					...options.create,
					provider: {
						...preferences,
						require: Array.isArray(requirements)
							? [...new Set([...requirements, "pause" as const])]
							: { ...requirements, pause: true },
					},
				})
			).id,
		connect: async (_c, id) => {
			try {
				const remote = await sandboxes().get(id);
				if (remote.status === "killed") return undefined;
				if (remote.status === "paused") await remote.resume();
				if (cwd !== undefined) {
					const sandbox = sandboxpleaseSandbox(remote, cwd);
					await sandbox.mkdir(cwd);
					return sandbox;
				}
				const home = await remote.exec('cd -- "$HOME" && pwd', { cwd: "/" });
				if (home.exitCode !== 0 || !home.stdout.startsWith("/")) {
					throw new Error(
						`sandboxplease sandbox ${id} reported no home directory`,
					);
				}
				return sandboxpleaseSandbox(remote, home.stdout.trimEnd());
			} catch (error) {
				if (isGone(error)) return undefined;
				throw error;
			}
		},
		suspend: async (_c, id) => {
			try {
				const sandbox = await sandboxes().get(id);
				if (sandbox.status === "running") await sandbox.pause();
			} catch (error) {
				if (isGone(error) || isApiError(error, "sandbox_paused")) return;
				throw error;
			}
		},
		destroy: async (_c, id) => {
			try {
				const sandbox = await sandboxes().get(id);
				if (sandbox.status !== "killed") await sandbox.kill();
			} catch (error) {
				if (isGone(error)) return;
				throw error;
			}
		},
	};
}

function isGone(error: unknown): boolean {
	return error instanceof NotFoundError || error instanceof SandboxEndedError;
}

function isApiError(error: unknown, code: string): boolean {
	return error instanceof SandboxPleaseError && error.code === code;
}

function sandboxpleaseSandbox(remote: RemoteSandbox, cwd: string): Sandbox {
	const fileCommand = (command: string, path: string) =>
		remote.exec(`${command} ${shellQuote(path)}`, { cwd: "/" });

	return {
		cwd,
		exec: async (command, options) => {
			const { signal, onData } = options;
			if (signal?.aborted) throw new Error("aborted");
			const onOutput = (data: string) => {
				if (!signal?.aborted) onData?.(Buffer.from(data));
			};
			const operation = remote.exec(command, {
				cwd: options.cwd,
				env: options.env,
				timeout: options.timeoutMs
					? Math.ceil(options.timeoutMs / 1000)
					: undefined,
				onStdout: onOutput,
				onStderr: onOutput,
			});
			try {
				return { ...(await untilAborted(operation, signal)), timedOut: false };
			} catch (error) {
				if (options.timeoutMs && isApiError(error, "deadline_exceeded")) {
					return { exitCode: null, timedOut: true, stdout: "", stderr: "" };
				}
				throw error;
			}
		},
		readFile: (path) => remote.files.readBytes(path),
		writeFile: (path, content) => remote.files.write(path, content),
		mkdir: async (path) => {
			const result = await fileCommand("mkdir -p --", path);
			if (result.exitCode !== 0)
				throw new Error(result.stderr || `mkdir failed: ${path}`);
		},
		stat: async (path) => {
			const result = await fileCommand("LC_ALL=C stat -L -c %F --", path);
			if (result.exitCode !== 0)
				throw new Error(result.stderr || `stat failed: ${path}`);
			return { isDirectory: result.stdout.trim() === "directory" };
		},
		readdir: async (path) =>
			(await remote.files.list(path)).map((file) => file.name),
		exists: async (path) => {
			const result = await fileCommand("test -e", path);
			if (result.exitCode > 1 || result.exitCode < 0) {
				throw new Error(result.stderr || `test -e failed: ${path}`);
			}
			return result.exitCode === 0;
		},
	};
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function untilAborted<T>(
	operation: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (!signal) return operation;
	return new Promise((resolve, reject) => {
		const abort = () => reject(new Error("aborted"));
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		operation
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}
