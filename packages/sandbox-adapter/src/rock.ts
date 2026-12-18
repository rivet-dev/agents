import { randomBytes, randomUUID } from "node:crypto";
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
				...(body && !(body instanceof FormData)
					? { "Content-Type": "application/json" }
					: {}),
				"ROUTE-KEY": id,
				"X-Cluster": options.cluster ?? "default",
				...(options.apiKey ? { "X-API-Key": options.apiKey } : {}),
				...options.headers,
			},
			body: body instanceof FormData ? body : JSON.stringify(body),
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
			if (
				response.status === 408 ||
				response.status === 429 ||
				response.status >= 500
			)
				throw new TransientGatewayError(message);
			throw new Error(message);
		}
		const data = (await response.json()) as {
			status: string;
			error?: string;
			message?: string;
			result: T;
		};
		if (data.status !== "Success") {
			if (
				route === "start_async" &&
				(data.error === `Sandbox ${id} already exists` ||
					data.message === "invalid parameter" ||
					(data.result as { code?: number } | null)?.code === 4000)
			)
				throw new StartRejected(
					data.error ?? data.message ?? "ROCK start rejected",
				);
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
		return info;
	}
	async function destroy(id: string, knownState?: string) {
		try {
			let state = knownState ?? (await status(id)).state;
			if (state === "archiving") {
				// ROCK can only leave archiving via archive_done or archive_failed.
				const signal = AbortSignal.timeout(30000);
				while (state === "archiving") {
					await delay(500, undefined, { signal });
					state = (await status(id, signal)).state;
				}
			}
			if (state === "deleted") return;
			if (state !== "stopped" && state !== "archived")
				await request("stop", id, { sandbox_id: id });
			await request("delete", id, { sandbox_id: id });
		} catch (error) {
			if (!(error instanceof MissingSandbox)) throw error;
		}
	}
	function failedPhase(info: Status) {
		return Object.entries(info.status ?? {}).find(
			([, phase]) => phase.status === "failed" || phase.status === "timeout",
		);
	}
	async function cleanupStart(id: string, info?: Status) {
		// ROCK can report pending even after assigning a host. Stopping during
		// docker create can mark the allocation deleted before the container
		// exists. Wait for startup to settle on a fresh, bounded deadline.
		const signal = AbortSignal.timeout(30000);
		let backoff = 0;
		const settled = (status: Status) =>
			(status.state ? status.state !== "pending" : status.is_alive) ||
			failedPhase(status) !== undefined;
		try {
			while (!info || !settled(info)) {
				if (backoff) await delay(backoff, undefined, { signal });
				backoff = Math.min(backoff * 2 || 250, 2000);
				try {
					info = await status(id, signal);
				} catch (error) {
					if (
						!(
							error instanceof MissingSandbox ||
							error instanceof TransientGatewayError ||
							error instanceof TypeError
						)
					)
						throw error;
				}
			}
		} catch (error) {
			// Best effort for a visible but stuck allocation. Surface its ID even
			// when stop succeeds because submission may still be in flight.
			if (info) await destroy(id, info.state ?? "pending");
			throw error;
		}
		await destroy(id, info.state ?? "running");
	}
	function sandbox(id: string, signal?: AbortSignal): Sandbox {
		const run: Run = async (script, args, commandSignal) => {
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
		};
		return rockSandbox(cwd, run, async (path, bytes) => {
			const form = new FormData();
			form.set("sandbox_id", id);
			form.set("target_path", path);
			form.set("file", new Blob([bytes]), "data");
			const result = await request<{ success: boolean }>("upload", id, form);
			if (!result?.success) throw new Error("ROCK environment upload failed");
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
			let info: Status | undefined;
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
				// We own this allocation even if every status lookup fails.
				info = { sandbox_id: id, state: "pending", is_alive: false };
				for (;;) {
					info = await status(id, signal);
					if (info.is_alive && (!info.state || info.state === "running")) break;
					const failure = failedPhase(info);
					if (failure) {
						const [name, phase] = failure;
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
					await cleanupStart(id, info);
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
				if (info.state === "deleted") return undefined;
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
class TransientGatewayError extends Error {}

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
print(json.dumps(str(root)))
`;

// Only the supervisor owns the child PID. It stays outside the command's
// process group so even a group signal leaves someone to reap the shell.
// Cleanup waits on the lock until the supervisor has stopped the child.
const superviseProcess = `${processRoot}
import os, signal, subprocess, time
with os.fdopen(int(sys.argv[5])) as lock:
    if not root.exists() or (root/"cancel").exists():
        sys.exit()
    try:
        timeout = float(sys.argv[4]) / 1000
        env = {}
        if sys.argv[6] == "upload":
            pad, data = (root/"pad").read_bytes(), (root/"env").read_bytes()
            (root/"env").unlink()
            (root/"pad").unlink()
            if len(pad) != len(data): raise ValueError("incomplete environment")
            env = json.loads(bytes(a ^ b for a, b in zip(pad, data)))
        deadline = time.monotonic() + timeout
        # The guard leads the command group. Only the supervisor owns the
        # write end, so an unexpected exit kills the group without a PID file.
        guard = subprocess.Popen([sys.executable, "-c",
            "import os, signal; os.read(0, 1) or os.killpg(0, signal.SIGKILL)"],
            preexec_fn=os.setpgrp, stdin=subprocess.PIPE, pass_fds=(lock.fileno(),))
        try:
            with (root/"out").open("wb") as out, (root/"err").open("wb") as err:
                child = subprocess.Popen(["/bin/sh", "-c", sys.argv[2]], cwd=sys.argv[3],
                    env={**os.environ, **env}, preexec_fn=lambda: os.setpgid(0, guard.pid),
                    stdin=subprocess.DEVNULL, stdout=out, stderr=err)
            timed_out = False
            while child.poll() is None:
                remaining = deadline - time.monotonic()
                timed_out = timeout > 0 and remaining <= 0
                if timed_out or (root/"cancel").exists():
                    try: os.killpg(guard.pid, signal.SIGKILL)
                    except ProcessLookupError: pass
                    child.wait()
                    break
                time.sleep(min(0.02, remaining) if timeout > 0 else 0.02)
            result = {"code": child.returncode, "timedOut": timed_out}
        finally:
            guard.communicate(b"1")
    except Exception as error:
        result = {"error": str(error)}
    (root/"status.tmp").write_text(json.dumps(result))
    (root/"status.tmp").replace(root/"status")
`;
// Acquire the lock before acknowledging launch. The inherited descriptor
// keeps it continuously held through supervisor startup and status publication.
const startProcess = `${processRoot}
import fcntl, subprocess
with (root/"lock").open() as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    if not root.exists() or (root/"cancel").exists():
        sys.exit()
    subprocess.Popen([sys.executable, "-c", sys.argv[2], sys.argv[1], *sys.argv[3:6], str(lock.fileno()), sys.argv[6]],
        pass_fds=(lock.fileno(),), start_new_session=True,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
`;
const pollProcess = `${processRoot}
import base64, codecs, fcntl
status = root/"status"
result = None
with (root/"lock").open() as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        # The supervisor has exited. Read status after taking the lock so
        # a concurrent rename cannot be mistaken for a crash.
        result = json.loads(status.read_text()) if status.exists() else {
            "error": "supervisor exited without reporting status"}
def read(name, offset):
    with (root/name).open("rb") as f:
        f.seek(int(offset))
        data = f.read(65536)
    more = len(data) == 65536
    # The callback merges both streams. Leave incomplete UTF-8 sequences
    # for the next read from the same stream without changing the raw bytes.
    if more or result is None:
        data = data[:codecs.utf_8_decode(data, "replace", False)[1]]
    return base64.b64encode(data).decode(), more
out, more_out = read("out", sys.argv[2])
err, more_err = read("err", sys.argv[3])
print(json.dumps([out, err, result, more_out or more_err]))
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
type Upload = (path: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
type ProcessStatus = { code: number; timedOut: boolean } | { error: string };
type OutputPage = [
	stdout: string,
	stderr: string,
	status: ProcessStatus | null,
	more: boolean,
];

async function exec(
	run: Run,
	upload: Upload,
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
	const env =
		options.env && Object.keys(options.env).length ? options.env : undefined;
	async function prepare() {
		const path = await run(prepareProcess, [id]);
		signal.throwIfAborted();
		if (!env) return;
		// ROCK logs JSON requests, including env. A lost multipart request can
		// finish after cleanup and recreate its target. Send two random shares
		// sequentially so a late file alone never contains usable credentials.
		const root = JSON.parse(path);
		const bytes = new TextEncoder().encode(JSON.stringify(env));
		const pad = randomBytes(bytes.length);
		for (let i = 0; i < bytes.length; i++) bytes[i] ^= pad[i];
		await upload(`${root}/pad`, pad);
		signal.throwIfAborted();
		await upload(`${root}/env`, bytes);
	}
	const prepared = prepare();
	async function execute() {
		await prepared;
		signal.throwIfAborted();
		await run(
			startProcess,
			[
				id,
				superviseProcess,
				command,
				options.cwd,
				String(limit > 0 ? Math.max(1, deadline - Date.now()) : 0),
				env ? "upload" : "empty",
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
		// Preparation can create directories. Let its bounded request settle
		// before removing them, even if launch was canceled.
		await prepared.catch(() => {});
		// Never reuse an aborted signal for the cleanup request.
		await run(cleanupProcess, [id]);
	}
}

function rockSandbox(cwd: string, run: Run, upload: Upload): Sandbox {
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
		exec: (command, options) => exec(run, upload, command, options),
	};
}
