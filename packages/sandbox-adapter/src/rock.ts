import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
	Sandbox,
	SandboxExecOptions,
	SandboxExecResult,
	SandboxProvider,
} from "./index.js";

export interface RockProviderOptions {
	/** ROCK gateway base URL, without /apis/envs/sandbox/v1. */
	baseUrl: string;
	/** Linux image with Python 3 and /bin/sh. */
	image: string;
	apiKey?: string;
	cluster?: string;
	headers?: Record<string, string>;
	cwd?: string;
	startupTimeoutMs?: number;
}

interface Status {
	sandbox_id: string;
	state?: string;
	is_alive: boolean;
	status?: Record<string, { status: string; message?: string }>;
}
interface CommandResult {
	exit_code: number;
	stdout: string;
	stderr: string;
}

export function rockProvider(options: RockProviderOptions): SandboxProvider {
	const cwd = posix.normalize(options.cwd ?? "/workspace");
	if (!posix.isAbsolute(cwd)) throw new Error("ROCK cwd must be absolute");
	const timeout = options.startupTimeoutMs ?? 180000;
	if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)
		throw new Error("Invalid ROCK startup timeout");
	const base = new URL(options.baseUrl);
	if (
		!["https:", "http:"].includes(base.protocol) ||
		base.search ||
		base.hash ||
		base.username ||
		base.password
	)
		throw new Error("Invalid ROCK base URL");
	if (!options.image.trim()) throw new Error("ROCK image is required");
	const root = `${base.href.replace(/\/$/, "")}/apis/envs/sandbox/v1/`;
	async function request<T>(
		route: string,
		id: string,
		body?: object,
		signal?: AbortSignal,
	): Promise<T> {
		const response = await fetch(root + route, {
			method: body ? "POST" : "GET",
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				"ROUTE-KEY": id,
				"X-Cluster": options.cluster ?? "default",
				...(options.apiKey ? { "X-API-Key": options.apiKey } : {}),
				...options.headers,
			},
			body: body ? JSON.stringify(body) : undefined,
			signal: signal ?? AbortSignal.timeout(30000),
		});
		if (!response.ok) {
			const message = `ROCK ${route} failed (HTTP ${response.status})`;
			if (
				route === "start_async" &&
				response.status < 500 &&
				response.status !== 408
			)
				throw new StartRejected(message);
			throw new Error(message);
		}
		const data = (await response.json()) as {
			status: string;
			error?: string;
			result: T;
		};
		if (data.status !== "Success") {
			if (
				route === "start_async" &&
				data.error === `Sandbox ${id} already exists`
			)
				throw new StartRejected(data.error);
			if (data.status === "Failed" && data.error === `Sandbox ${id} not found`)
				throw new MissingSandbox();
			throw new Error(
				`ROCK ${route} failed: ${data.error ?? "invalid response"}`,
			);
		}
		return data.result;
	}
	async function status(id: string, signal?: AbortSignal) {
		const info = await request<Status>(
			`get_status?sandbox_id=${encodeURIComponent(id)}&include_all_states=true`,
			id,
			undefined,
			signal,
		);
		if (info?.sandbox_id !== id) throw new Error("ROCK sandbox ID mismatch");
		if (info.state === "deleted") throw new MissingSandbox();
		return info;
	}
	async function destroy(id: string, knownState?: string) {
		try {
			const state = knownState ?? (await status(id)).state;
			if (state !== "stopped" && state !== "archived")
				await request("stop", id, { sandbox_id: id });
			await request("delete", id, { sandbox_id: id });
		} catch (error) {
			if (!(error instanceof MissingSandbox)) throw error;
		}
	}
	async function cleanupStart(id: string, state?: string) {
		if (!state) {
			// The request may have reached ROCK before the first metadata write.
			// If the ID isn't visible yet, let destroy check once more after a delay.
			try {
				state = (await status(id)).state;
			} catch (error) {
				if (!(error instanceof MissingSandbox)) throw error;
				await delay(500);
			}
		}
		await destroy(id, state);
	}
	function sandbox(id: string, signal?: AbortSignal): Sandbox {
		return rockSandbox(cwd, async (script, args, commandSignal) => {
			const result = await request<CommandResult>(
				"execute",
				id,
				{
					sandbox_id: id,
					command: ["python3", "-c", script, ...args],
					shell: false,
					check: false,
					timeout: 25,
				},
				commandSignal
					? AbortSignal.any([commandSignal, AbortSignal.timeout(30000)])
					: signal,
			);
			if (result?.exit_code !== 0 || typeof result.stdout !== "string")
				throw new Error(
					`ROCK command failed: ${result?.stderr ?? "invalid result"}`,
				);
			return result.stdout;
		});
	}
	return {
		name: "rock",
		cwd,
		async create() {
			const signal = AbortSignal.timeout(timeout);
			// ROCK accepts caller-supplied IDs. Keep the ID even if the gateway
			// drops the response after accepting the allocation.
			const id = randomUUID().replaceAll("-", "");
			let state: string | undefined;
			try {
				const start = await request<{ sandbox_id: string }>(
					"start_async",
					id,
					{
						sandbox_id: id,
						image: options.image,
						startup_timeout: timeout / 1000,
					},
					signal,
				);
				if (start?.sandbox_id !== id)
					throw new Error("ROCK sandbox ID mismatch");
				state = "pending";
				for (;;) {
					const info = await status(id, signal);
					state = info.state ?? state;
					if (info.is_alive && (!info.state || info.state === "running")) break;
					for (const [name, phase] of Object.entries(info.status ?? {})) {
						if (phase.status === "failed" || phase.status === "timeout")
							throw new Error(
								`ROCK startup failed at ${name}: ${phase.message ?? phase.status}`,
							);
					}
					if (info.state && !["pending", "running"].includes(info.state))
						throw new Error(`ROCK startup failed: ${info.state}`);
					await delay(1000, undefined, { signal });
				}
				await sandbox(id, signal).mkdir(cwd);
				return id;
			} catch (error) {
				if (error instanceof StartRejected) throw error;
				try {
					await cleanupStart(id, state);
				} catch (cleanup) {
					throw new AggregateError(
						[error, cleanup],
						`ROCK setup and cleanup failed for ${id}`,
					);
				}
				throw error;
			}
		},
		async connect(_, id) {
			try {
				const info = await status(id);
				if (!info.is_alive || (info.state && info.state !== "running"))
					throw new Error(`ROCK sandbox is not running: ${info.state}`);
				return sandbox(id);
			} catch (error) {
				if (error instanceof MissingSandbox) return undefined;
				throw error;
			}
		},
		destroy: (_, id) => destroy(id),
	};
}

class MissingSandbox extends Error {}
class StartRejected extends Error {}

// Reserve the directory before dispatching the command. A lost launch response
// can then be cleaned up by ID, and a late launch cannot recreate the directory.
const processRoot = `
import json, sys, tempfile
from pathlib import Path
root = Path(tempfile.gettempdir()) / ("rivet-" + sys.argv[1])
`;
const prepareProcess = `${processRoot}
root.mkdir(mode=0o700)
for name in ("lock", "out", "err"):
    (root/name).touch()
`;

// Only the supervisor owns the child PID. It stays outside the command's
// process group so even a group signal leaves someone to reap the shell.
// Cleanup waits on the lock until the supervisor has stopped the child.
const superviseProcess = `${processRoot}
import fcntl, os, signal, subprocess, time
with (root/"lock").open() as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    if not root.exists() or (root/"cancel").exists():
        sys.exit()
    try:
        timeout = float(sys.argv[5]) / 1000
        deadline = time.monotonic() + timeout
        with (root/"out").open("wb") as out, (root/"err").open("wb") as err:
            child = subprocess.Popen(["/bin/sh", "-c", sys.argv[2]], cwd=sys.argv[3],
                env={**os.environ, **json.loads(sys.argv[4])}, start_new_session=True,
                stdin=subprocess.DEVNULL, stdout=out, stderr=err)
        timed_out = False
        while child.poll() is None:
            remaining = deadline - time.monotonic()
            timed_out = timeout > 0 and remaining <= 0
            if timed_out or (root/"cancel").exists():
                try: os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError: pass
                child.wait()
                break
            time.sleep(min(0.02, remaining) if timeout > 0 else 0.02)
        result = {"code": child.returncode, "timedOut": timed_out}
    except Exception as error:
        result = {"error": str(error)}
    (root/"status.tmp").write_text(json.dumps(result))
    (root/"status.tmp").replace(root/"status")
`;
const startProcess = `
import subprocess, sys
subprocess.Popen([sys.executable, "-c", *sys.argv[1:]], start_new_session=True,
    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
`;
const pollProcess = `${processRoot}
import base64
status = root/"status"
result = json.loads(status.read_text()) if status.exists() else None
def read(name, offset):
    with (root/name).open("rb") as f:
        f.seek(int(offset))
        return f.read(65536)
out, err = read("out", sys.argv[2]), read("err", sys.argv[3])
print(json.dumps([base64.b64encode(out).decode(), base64.b64encode(err).decode(),
    result, max(len(out), len(err)) == 65536]))
`;
const cleanupProcess = `${processRoot}
import fcntl, shutil
if root.exists():
    (root/"cancel").touch()
    with (root/"lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        shutil.rmtree(root)
`;

type Run = (
	script: string,
	args: string[],
	signal?: AbortSignal,
) => Promise<string>;
type ProcessStatus = { code: number; timedOut: boolean } | { error: string };
type OutputPage = [
	stdout: string,
	stderr: string,
	status: ProcessStatus | null,
	more: boolean,
];

async function exec(
	run: Run,
	command: string,
	options: SandboxExecOptions,
): Promise<SandboxExecResult> {
	if (options.signal?.aborted) throw new Error("aborted");
	const id = randomUUID();
	const stdout: Buffer[] = [],
		stderr: Buffer[] = [];
	let out = 0,
		err = 0;
	const result = (exitCode: number | null, timedOut: boolean) => ({
		exitCode,
		timedOut,
		stdout: Buffer.concat(stdout).toString(),
		stderr: Buffer.concat(stderr).toString(),
	});
	const timeout = new AbortController();
	const limit = options.timeoutMs ?? 0;
	const deadline = Date.now() + limit;
	const timer =
		limit > 0 ? setTimeout(() => timeout.abort(), limit) : undefined;
	const signal = options.signal
		? AbortSignal.any([options.signal, timeout.signal])
		: timeout.signal;
	async function execute() {
		await run(prepareProcess, [id], signal);
		signal.throwIfAborted();
		await run(
			startProcess,
			[
				superviseProcess,
				id,
				command,
				options.cwd,
				JSON.stringify(options.env ?? {}),
				String(limit > 0 ? Math.max(1, deadline - Date.now()) : 0),
			],
			signal,
		);
		for (;;) {
			signal.throwIfAborted();
			const [data, errors, status, more]: OutputPage = JSON.parse(
				await run(pollProcess, [id, String(out), String(err)], signal),
			);
			signal.throwIfAborted();
			// A completed process can have many pages of output left. Drain
			// them without polling delays or charging them to the process.
			if (status) clearTimeout(timer);
			if (status && "error" in status)
				throw new Error(`ROCK command failed: ${status.error}`);
			for (const [stream, encoded] of [
				[stdout, data],
				[stderr, errors],
			] as const) {
				if (!encoded) continue;
				const chunk = Buffer.from(encoded, "base64");
				stream.push(chunk);
				if (stream === stdout) out += chunk.length;
				else err += chunk.length;
				options.onData?.(chunk);
				signal.throwIfAborted();
			}
			if (more) continue;
			if (status)
				return result(
					status.code < 0 || status.timedOut ? null : status.code,
					status.timedOut,
				);
			await delay(100, undefined, { signal });
		}
	}
	// Start cleanup immediately even if a gateway client is slow to reject
	// a canceled request. The signal checks above prevent any later dispatch.
	const interrupted = new Promise<never>((_, reject) => {
		signal.onabort = () => reject(signal.reason);
	});
	try {
		return await Promise.race([execute(), interrupted]);
	} catch (error) {
		if (options.signal?.aborted) throw new Error("aborted");
		if (timeout.signal.aborted) return result(null, true);
		throw error;
	} finally {
		signal.onabort = null;
		clearTimeout(timer);
		// Never reuse an aborted signal for the cleanup request.
		await run(cleanupProcess, [id]);
	}
}

function rockSandbox(cwd: string, run: Run): Sandbox {
	const file = (script: string, path: string, ...args: string[]) =>
		run(
			"import sys,os,json,base64\nfrom pathlib import Path\np=Path(sys.argv[1])\n" +
				script,
			[path, ...args],
		);
	return {
		cwd,
		async mkdir(path) {
			await file("p.mkdir(parents=True,exist_ok=True)", path);
		},
		async readFile(path) {
			return Buffer.from(
				await file("print(base64.b64encode(p.read_bytes()).decode())", path),
				"base64",
			);
		},
		async writeFile(path, content) {
			const bytes = Buffer.from(content);
			for (let i = 0; i < bytes.length || i === 0; i += 65536) {
				await file(
					"with p.open(sys.argv[2]) as f: f.write(base64.b64decode(sys.argv[3]))",
					path,
					i === 0 ? "wb" : "ab",
					bytes.subarray(i, i + 65536).toString("base64"),
				);
			}
		},
		async stat(path) {
			return {
				isDirectory: JSON.parse(
					await file(
						"import stat; print(json.dumps(stat.S_ISDIR(p.stat().st_mode)))",
						path,
					),
				),
			};
		},
		async exists(path) {
			return JSON.parse(await file("print(json.dumps(p.exists()))", path));
		},
		async readdir(path) {
			return JSON.parse(await file("print(json.dumps(os.listdir(p)))", path));
		},
		exec: (command, options) => exec(run, command, options),
	};
}
