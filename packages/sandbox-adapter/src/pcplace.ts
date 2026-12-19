import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
	Sandbox,
	SandboxActorContext,
	SandboxExecOptions,
	SandboxExecResult,
	SandboxProvider,
} from "./index.js";
import { type RemoteOutputChunk, runRemoteProcess } from "./remote-process.js";

const DEFAULT_BASE_URL = "https://api.pc.place";

/** The body of `POST /v1/pcs`. See https://pc.place/docs/agents.md. */
export interface PcPlaceCreateOptions {
	/** RAM: `1gb`, `2gb`, `4gb`, `8gb`, `16gb`, or `32gb`. PC Place defaults to `8gb`. */
	size?: string;
	/** One of your images (`POST /v1/images`) to boot the PC from. */
	image?: string;
	/** An SSH public key line for the user `pc`. */
	ssh_key?: string;
	/** Volumes of yours to put in the PC, such as `[{ name: "workspace", path: "/data" }]`. */
	volumes?: {
		name: string;
		path: string;
		read_only?: boolean;
		sub_path?: string;
	}[];
}

export interface PcPlaceProviderOptions {
	/** API token (`pcp_…`). Defaults to `PCPLACE_API_KEY`. */
	apiKey?: string;
	/** Defaults to `PCPLACE_API_URL`, then `https://api.pc.place`. */
	baseUrl?: string;
	/** Options for `POST /v1/pcs`, or a function that returns them for the owning Actor. */
	create?:
		| PcPlaceCreateOptions
		| ((
				c: SandboxActorContext,
		  ) => PcPlaceCreateOptions | Promise<PcPlaceCreateOptions>);
	/** Working directory inside the PC, created when the Actor connects. Defaults to `/home/pc`. */
	cwd?: string;
	/** How long `connect` waits for a PC that is still being made or started. Defaults to 5 minutes. */
	readyTimeoutMs?: number;
}

/** A PC Place API answer other than success. */
export class PcPlaceApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "PcPlaceApiError";
	}
}

/**
 * Runs an agent's file and shell tools on a PC Place PC, an always-on Linux
 * VM. The PC is paused while the actor sleeps, which keeps its memory and
 * disk, and resumes right where it was.
 */
export function pcplaceProvider(
	options: PcPlaceProviderOptions = {},
): SandboxProvider {
	const cwd = posix.normalize(options.cwd ?? "/home/pc");
	if (!posix.isAbsolute(cwd))
		throw new Error(`pcplace cwd must be an absolute path, received ${cwd}`);
	const api = new PcPlaceApi(options);
	const readyTimeoutMs = options.readyTimeoutMs ?? 5 * 60_000;
	return {
		name: "pcplace",
		cwd,
		create: async (c) => {
			const create =
				typeof options.create === "function"
					? await options.create(c)
					: (options.create ?? {});
			// The same key on a retry returns the same PC, not a second one.
			const pc = await api.json<{ name: string }>("POST", "/v1/pcs", {
				body: create,
				idempotencyKey: randomUUID(),
			});
			return pc.name;
		},
		connect: async (_c, id) => {
			const ready = await waitUntilRunning(api, id, readyTimeoutMs);
			if (!ready) return undefined;
			const sandbox = pcplaceSandbox(api, id, cwd);
			if (cwd !== "/home/pc") await sandbox.mkdir(cwd);
			return sandbox;
		},
		suspend: async (_c, id) => {
			const pc = await getPc(api, id);
			if (pc?.state !== "running") return;
			try {
				await api.json("POST", `/v1/pcs/${encodeURIComponent(id)}/pause`);
			} catch (error) {
				// Gone, or paused in the meantime.
				if (error instanceof PcPlaceApiError && error.status === 404) return;
				if ((await getPc(api, id))?.state === "paused") return;
				throw error;
			}
		},
		destroy: async (_c, id) => {
			try {
				await api.json("DELETE", `/v1/pcs/${encodeURIComponent(id)}`);
			} catch (error) {
				if (error instanceof PcPlaceApiError && error.status === 404) return;
				throw error;
			}
		},
	};
}

class PcPlaceApi {
	readonly #options: PcPlaceProviderOptions;

	constructor(options: PcPlaceProviderOptions) {
		this.#options = options;
	}

	async request(
		method: string,
		path: string,
		init: {
			body?: unknown;
			raw?: Uint8Array;
			idempotencyKey?: string;
			signal?: AbortSignal;
		} = {},
	): Promise<Response> {
		const apiKey = this.#options.apiKey ?? process.env.PCPLACE_API_KEY;
		if (!apiKey)
			throw new Error(
				"pcplace provider needs an API token: pass apiKey or set PCPLACE_API_KEY",
			);
		const baseUrl = (
			this.#options.baseUrl ??
			process.env.PCPLACE_API_URL ??
			DEFAULT_BASE_URL
		).replace(/\/+$/, "");
		const headers: Record<string, string> = {
			Authorization: `Bearer ${apiKey}`,
		};
		let body: string | Uint8Array | undefined;
		if (init.raw) {
			headers["Content-Type"] = "application/x-tar";
			body = init.raw;
		} else if (init.body !== undefined) {
			headers["Content-Type"] = "application/json";
			body = JSON.stringify(init.body);
		}
		if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;
		// Only requests that are safe to send twice are retried.
		const retries =
			method === "GET" || method === "DELETE" || init.idempotencyKey ? 3 : 0;
		for (let attempt = 0; ; attempt++) {
			let response: Response;
			try {
				response = await fetch(`${baseUrl}${path}`, {
					method,
					headers,
					body,
					signal: init.signal,
				});
			} catch (error) {
				if (init.signal?.aborted || attempt >= retries) throw error;
				await delay(500 * 2 ** attempt);
				continue;
			}
			if (
				(response.status === 502 || response.status === 504) &&
				attempt < retries
			) {
				await response.body?.cancel();
				await delay(500 * 2 ** attempt);
				continue;
			}
			if (!response.ok) {
				const text = await response.text();
				let message = text;
				try {
					message = (JSON.parse(text) as { error?: string }).error ?? text;
				} catch {}
				throw new PcPlaceApiError(
					response.status,
					`pcplace ${method} ${path} failed (${response.status}): ${message}`,
				);
			}
			return response;
		}
	}

	async json<T = unknown>(
		method: string,
		path: string,
		init: Parameters<PcPlaceApi["request"]>[2] = {},
	): Promise<T> {
		return (await (await this.request(method, path, init)).json()) as T;
	}

	/** Runs a command as the user `pc` and returns when it ends. */
	exec(
		id: string,
		command: string,
		init: {
			stdin?: string;
			timeoutSeconds?: number;
			signal?: AbortSignal;
		} = {},
	): Promise<PcExecResult> {
		return this.json<PcExecResult>(
			"POST",
			`/v1/pcs/${encodeURIComponent(id)}/exec`,
			{
				body: {
					command,
					cwd: "/",
					timeout: init.timeoutSeconds ?? 60,
					...(init.stdin === undefined ? {} : { stdin: init.stdin }),
				},
				signal: init.signal,
			},
		);
	}
}

interface PcExecResult {
	exit_code: number | null;
	stdout: string;
	stderr: string;
	timed_out: boolean;
}

interface PcState {
	state: string;
}

async function getPc(
	api: PcPlaceApi,
	id: string,
): Promise<PcState | undefined> {
	try {
		return await api.json<PcState>("GET", `/v1/pcs/${encodeURIComponent(id)}`);
	} catch (error) {
		if (error instanceof PcPlaceApiError && error.status === 404)
			return undefined;
		throw error;
	}
}

/**
 * Resumes a paused PC and waits for one that is still being made. Returns
 * false when the PC no longer exists.
 */
async function waitUntilRunning(
	api: PcPlaceApi,
	id: string,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (true) {
		const pc = await getPc(api, id);
		if (!pc || pc.state === "deleting") return false;
		if (pc.state === "running") return true;
		if (pc.state === "failed")
			throw new Error(`pcplace PC ${id} failed to start`);
		if (pc.state === "paused") {
			try {
				// Answers once the PC runs commands again.
				await api.json("POST", `/v1/pcs/${encodeURIComponent(id)}/start`);
				continue;
			} catch (error) {
				if (!(error instanceof PcPlaceApiError) || error.status >= 500)
					throw error;
				// 409: someone else is starting it. Wait below.
				if (error.status === 404) return false;
				if (error.status !== 409) throw error;
			}
		}
		if (Date.now() >= deadline)
			throw new Error(
				`pcplace PC ${id} is still ${pc.state} after ${timeoutMs} ms`,
			);
		await delay(1000);
	}
}

/** Where each command keeps its script, PID, and output while it runs. */
const PROCESS_ROOT = "/tmp/.rivet-pcplace";
/** Output read per stream per request. Base64 keeps two of these under the API's 1 MiB output cap. */
const OUTPUT_CHUNK_BYTES = 256 * 1024;
/** How long one request waits in the PC for new output or the exit before it answers. */
const LONG_POLL_SECONDS = 5;
/** File contents up to this size (as JSON) go in one exec request; larger ones are uploaded. */
const INLINE_WRITE_LIMIT = 512 * 1024;

function pcplaceSandbox(api: PcPlaceApi, id: string, cwd: string): Sandbox {
	const run = async (command: string, stdin?: string) => {
		const result = await api.exec(id, command, { stdin });
		if (result.exit_code !== 0)
			throw new Error(
				result.stderr.trim() ||
					`pcplace command failed with exit code ${result.exit_code}`,
			);
		return result.stdout;
	};
	return {
		cwd,
		exec: (command, options) => exec(api, id, command, options),
		readFile: async (path) => {
			let response: Response;
			try {
				response = await api.request(
					"GET",
					`/v1/pcs/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`,
				);
			} catch (error) {
				if (error instanceof PcPlaceApiError && error.status === 404)
					throw new Error(`ENOENT: no such file or directory, open '${path}'`, {
						cause: error,
					});
				throw error;
			}
			// A folder downloads as a .tar.gz of its contents.
			if (response.headers.get("x-pc-kind") === "dir") {
				await response.body?.cancel();
				throw new Error(
					`EISDIR: illegal operation on a directory, read '${path}'`,
				);
			}
			return new Uint8Array(await response.arrayBuffer());
		},
		writeFile: async (path, content) => {
			// Writing through `cat` keeps an existing file's mode and owner.
			if (JSON.stringify(content).length <= INLINE_WRITE_LIMIT) {
				await run(`cat > ${shellQuote(path)}`, content);
				return;
			}
			const dir = `${PROCESS_ROOT}/upload-${randomUUID()}`;
			await api.request(
				"POST",
				`/v1/pcs/${encodeURIComponent(id)}/files?path=${encodeURIComponent(dir)}`,
				{ raw: tarOneFile("content", Buffer.from(content)) },
			);
			await run(
				`d=${shellQuote(dir)}; cat "$d/content" > ${shellQuote(path)}; s=$?; rm -rf "$d"; exit $s`,
			);
		},
		mkdir: async (path) => {
			await run(`mkdir -p -- ${shellQuote(path)}`);
		},
		stat: async (path) => {
			const p = shellQuote(path);
			const kind = await run(
				`if [ -d ${p} ]; then echo d; elif [ -e ${p} ]; then echo f; else echo "ENOENT: no such file or directory, stat "${p} >&2; exit 1; fi`,
			);
			return { isDirectory: kind.trim() === "d" };
		},
		readdir: async (path) => {
			const names = await run(
				`cd -- ${shellQuote(path)} && find . -mindepth 1 -maxdepth 1 -printf '%f\\0'`,
			);
			return names.split("\0").filter((name) => name !== "");
		},
		exists: async (path) =>
			(await run(`[ -e ${shellQuote(path)} ] && echo 1 || echo 0`)).trim() ===
			"1",
	};
}

/**
 * PC Place's exec request returns when the command ends, so a command runs
 * detached in its own process group with its output in files, and requests
 * that wait up to a few seconds for new output read it back. That streams
 * output, has no length limit, and lets a timeout or an abort kill the whole
 * process group. Background processes the command starts keep running after
 * it exits, as in a terminal.
 */
async function exec(
	api: PcPlaceApi,
	id: string,
	command: string,
	options: SandboxExecOptions,
): Promise<SandboxExecResult> {
	if (options.signal?.aborted) throw new Error("aborted");
	const dir = `${PROCESS_ROOT}/${randomUUID()}`;
	const deadline = options.timeoutMs
		? Date.now() + options.timeoutMs
		: undefined;
	let outOffset = 0;
	let errOffset = 0;
	let sequence = 0;
	let started = false;

	const poll = async () => {
		const waitSeconds = Math.max(
			0,
			Math.min(
				LONG_POLL_SECONDS,
				deadline === undefined
					? LONG_POLL_SECONDS
					: (deadline - Date.now()) / 1000,
			),
		);
		const script = pollScript(dir, outOffset, errOffset, waitSeconds);
		let result: PcExecResult;
		try {
			result = started
				? await api.exec(id, script, {
						timeoutSeconds: Math.ceil(waitSeconds) + 30,
						signal: options.signal,
					})
				: await api.exec(id, `${startScript(dir)}\n${script}`, {
						stdin: jobScript(command, options.cwd, options.env),
						timeoutSeconds: Math.ceil(waitSeconds) + 30,
					});
		} catch (error) {
			// runRemoteProcess sees the abort, kills the process, and rejects.
			if (options.signal?.aborted) return { chunks: [] };
			throw error;
		}
		started = true;
		if (result.exit_code !== 0)
			throw new Error(
				`pcplace command could not be run: ${result.stderr.trim() || `exit code ${result.exit_code}`}`,
			);
		const state = parsePoll(result.stdout);
		const chunks: RemoteOutputChunk[] = [];
		if (state.out.length) {
			outOffset += state.out.length;
			chunks.push({ sequence: ++sequence, stream: "stdout", data: state.out });
		}
		if (state.err.length) {
			errOffset += state.err.length;
			chunks.push({ sequence: ++sequence, stream: "stderr", data: state.err });
		}
		if (state.done)
			return {
				chunks,
				exit: { exitCode: state.exitCode ?? null, timedOut: false },
			};
		return { chunks };
	};

	return runRemoteProcess(
		{
			poll,
			kill: async () => {
				await api.exec(id, killScript(dir));
			},
		},
		options,
	);
}

/**
 * Starts the job read from stdin detached, in its own session. A command
 * killed before it started finds the `killed` marker and does not start.
 */
function startScript(dir: string): string {
	return [
		`find ${PROCESS_ROOT} -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf {} + 2>/dev/null`,
		`d=${shellQuote(dir)}; (umask 077; mkdir -p "$d") || exit 1`,
		`cat > "$d/job" || exit 1`,
		// `a || b &` would background a subshell that holds the request's output open.
		`if [ ! -e "$d/killed" ]; then nohup setsid bash -c 'echo $$ > "$0/pid"; [ -e "$0/killed" ] && exit; bash "$0/job" "$0" < /dev/null > "$0/out" 2> "$0/err"; echo $? > "$0/exit.tmp"; mv "$0/exit.tmp" "$0/exit"' "$d" > /dev/null 2>&1 < /dev/null & fi`,
		`for i in $(seq 250); do [ -s "$d/pid" ] && break; sleep 0.02; done`,
	].join("\n");
}

/**
 * The job saves the command, then runs it in `cwd` with `env`. It goes to the
 * PC on stdin, so the command and the environment never appear in a command
 * line, and only the user `pc` can read it.
 */
function jobScript(
	command: string,
	cwd: string,
	env: Record<string, string> | undefined,
): string {
	let delimiter: string;
	do delimiter = `RIVET_PCPLACE_${randomUUID().replaceAll("-", "")}`;
	while (command.includes(delimiter));
	const exports = Object.entries(env ?? {}).map(([key, value]) => {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
			throw new Error(`invalid environment variable name: ${key}`);
		return `export ${key}=${shellQuote(value)}`;
	});
	return [
		`cat > "$1/cmd" <<'${delimiter}' || exit 1`,
		command,
		delimiter,
		`cd -- ${shellQuote(cwd)} || exit 1`,
		...exports,
		`exec bash "$1/cmd"`,
		"",
	].join("\n");
}

/**
 * Waits up to `waitSeconds` for output past the given offsets or the exit,
 * then prints the exit code, new output as base64, and whether everything has
 * been read. The last read removes the command's directory.
 */
function pollScript(
	dir: string,
	outOffset: number,
	errOffset: number,
	waitSeconds: number,
): string {
	const ticks = Math.floor(waitSeconds * 20);
	return [
		`d=${shellQuote(dir)}; o=${outOffset}; e=${errOffset}`,
		`size() { stat -c %s "$1" 2>/dev/null || echo 0; }`,
		`for i in $(seq ${ticks}); do [ -f "$d/exit" ] && break; [ "$(size "$d/out")" -gt $o ] && break; [ "$(size "$d/err")" -gt $e ] && break; p=$(cat "$d/pid" 2>/dev/null); [ -n "$p" ] && ! kill -0 "$p" 2>/dev/null && break; sleep 0.05; done`,
		`x=$(cat "$d/exit" 2>/dev/null); done=0`,
		`if [ -z "$x" ]; then p=$(cat "$d/pid" 2>/dev/null); if [ -z "$p" ] || ! kill -0 "$p" 2>/dev/null; then sleep 0.2; x=$(cat "$d/exit" 2>/dev/null); [ -z "$x" ] && x=lost; fi; fi`,
		`if [ -n "$x" ] && [ $(( $(size "$d/out") - o )) -le ${OUTPUT_CHUNK_BYTES} ] && [ $(( $(size "$d/err") - e )) -le ${OUTPUT_CHUNK_BYTES} ]; then done=1; fi`,
		`printf 'X %s\\n' "$x"`,
		`printf 'O '; tail -c +$((o + 1)) "$d/out" 2>/dev/null | head -c ${OUTPUT_CHUNK_BYTES} | base64 -w0; echo`,
		`printf 'E '; tail -c +$((e + 1)) "$d/err" 2>/dev/null | head -c ${OUTPUT_CHUNK_BYTES} | base64 -w0; echo`,
		`printf 'D %s\\n' "$done"`,
		`[ "$done" = 1 ] && rm -rf "$d"`,
		`true`,
	].join("\n");
}

function parsePoll(stdout: string): {
	exitCode: number | undefined;
	done: boolean;
	out: Uint8Array;
	err: Uint8Array;
} {
	const fields = new Map<string, string>();
	for (const line of stdout.split("\n"))
		if (line[1] === " ") fields.set(line[0], line.slice(2).trim());
	const exit = fields.get("X") ?? "";
	return {
		// A process that vanished (for example, the PC restarted) reports no exit code.
		exitCode: /^\d+$/.test(exit) ? Number.parseInt(exit, 10) : undefined,
		done: fields.get("D") === "1",
		out: Buffer.from(fields.get("O") ?? "", "base64"),
		err: Buffer.from(fields.get("E") ?? "", "base64"),
	};
}

/** Stops the command's whole process group, or keeps it from starting. */
function killScript(dir: string): string {
	return [
		`d=${shellQuote(dir)}; mkdir -p "$d" && touch "$d/killed"`,
		`p=$(cat "$d/pid" 2>/dev/null)`,
		`if [ -n "$p" ]; then kill -TERM -- "-$p" 2>/dev/null; for i in $(seq 40); do kill -0 -- "-$p" 2>/dev/null || break; sleep 0.05; done; kill -KILL -- "-$p" 2>/dev/null; fi`,
		`rm -f "$d/out" "$d/err" "$d/job" "$d/cmd"`,
		`true`,
	].join("\n");
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** A tar archive holding one regular file. */
function tarOneFile(name: string, data: Uint8Array): Uint8Array {
	const header = Buffer.alloc(512);
	const field = (value: string, offset: number) =>
		header.write(value, offset, "ascii");
	const octal = (value: number, width: number) =>
		`${value.toString(8).padStart(width - 1, "0")}\0`;
	field(name, 0);
	field(octal(0o644, 8), 100);
	field(octal(0, 8), 108);
	field(octal(0, 8), 116);
	field(octal(data.length, 12), 124);
	field(octal(Math.floor(Date.now() / 1000), 12), 136);
	field("        ", 148);
	field("0", 156);
	field("ustar\0", 257);
	field("00", 263);
	let sum = 0;
	for (const byte of header) sum += byte;
	field(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
	const padding = (512 - (data.length % 512)) % 512;
	return Buffer.concat([header, data, Buffer.alloc(padding + 1024)]);
}
