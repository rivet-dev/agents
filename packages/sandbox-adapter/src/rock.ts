import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	type RemoteOutputChunk,
	runRemoteProcess,
	type Sandbox,
	type SandboxProvider,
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
		if (!response.ok)
			throw new Error(`ROCK ${route} failed (HTTP ${response.status})`);
		const data = (await response.json()) as {
			status: string;
			error?: string;
			result: T;
		};
		if (data.status !== "Success") {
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
	function sandbox(id: string, signal?: AbortSignal): Sandbox {
		return rockSandbox(cwd, async (script, args) => {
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
				signal,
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
			const start = await request<{ sandbox_id: string }>(
				"start_async",
				randomUUID(),
				{ image: options.image, startup_timeout: timeout / 1000 },
				signal,
			);
			const id = start?.sandbox_id;
			if (typeof id !== "string" || !id)
				throw new Error("ROCK did not return a sandbox ID");
			try {
				for (;;) {
					const info = await status(id, signal);
					if (info.is_alive && (!info.state || info.state === "running")) break;
					if (info.state && !["pending", "running"].includes(info.state))
						throw new Error(`ROCK startup failed: ${info.state}`);
					await delay(1000, undefined, { signal });
				}
				await sandbox(id, signal).mkdir(cwd);
				return id;
			} catch (error) {
				try {
					await destroy(id, "running");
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

// ROCK's execute endpoint is synchronous. Keep the child and its output in a
// private directory so a second request can cancel the whole process group.
const startProcess = `
import json, os, subprocess, sys, tempfile
path = tempfile.mkdtemp(prefix="rivet-")
try:
    with open(path+"/out","wb") as out, open(path+"/err","wb") as err:
        child = subprocess.Popen(["/bin/sh","-c",sys.argv[1], "rock",path,sys.argv[2]],
            cwd=sys.argv[3], env={**os.environ, **json.loads(sys.argv[4])},
            stdout=out, stderr=err, stdin=subprocess.DEVNULL, start_new_session=True)
except Exception:
    import shutil
    shutil.rmtree(path)
    raise
print(json.dumps([path, child.pid]))
`;
const wrapper =
	'/bin/sh -c "$2"; code=$?; printf "%s" "$code" > "$1/status.tmp" && /bin/mv "$1/status.tmp" "$1/status"';
const pollProcess = `
import base64,json,sys
from pathlib import Path
root=Path(sys.argv[1])
status=root/"status"
code=int(status.read_text()) if status.exists() else None
def read(name, offset):
    with (root/name).open("rb") as f:
        f.seek(int(offset))
        return f.read(65536)
out,err=read("out",sys.argv[2]),read("err",sys.argv[3])
if max(len(out), len(err)) == 65536:
    code = None  # Drain remaining output before reporting completion.
print(json.dumps([base64.b64encode(out).decode(), base64.b64encode(err).decode(), code]))
`;
const cleanupProcess = `
import os,signal,shutil,sys
if sys.argv[3]=="kill":
    try: os.killpg(int(sys.argv[2]),signal.SIGKILL)
    except ProcessLookupError: pass
shutil.rmtree(sys.argv[1],ignore_errors=True)
`;

type Run = (script: string, args: string[]) => Promise<string>;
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
		async exec(command, options) {
			if (options.signal?.aborted) throw new Error("aborted");
			const [path, pid] = JSON.parse(
				await run(startProcess, [
					wrapper,
					command,
					options.cwd,
					JSON.stringify(options.env ?? {}),
				]),
			);
			let out = 0,
				err = 0,
				sequence = 0,
				finished = false,
				cleaned = false;
			try {
				return await runRemoteProcess(
					{
						async poll() {
							const [stdout, stderr, code] = JSON.parse(
								await run(pollProcess, [path, String(out), String(err)]),
							);
							const chunks: RemoteOutputChunk[] = [];
							for (const [stream, encoded] of [
								["stdout", stdout],
								["stderr", stderr],
							] as const) {
								if (!encoded) continue;
								const data = Buffer.from(encoded, "base64");
								if (stream === "stdout") out += data.length;
								else err += data.length;
								chunks.push({ stream, sequence: sequence++, data });
							}
							finished = code !== null;
							return {
								chunks,
								exit: finished
									? { exitCode: code, timedOut: false }
									: undefined,
							};
						},
						async kill() {
							await run(cleanupProcess, [path, String(pid), "kill"]);
							cleaned = true;
						},
					},
					options,
				);
			} finally {
				if (!cleaned)
					await run(cleanupProcess, [
						path,
						String(pid),
						finished ? "clean" : "kill",
					]);
			}
		},
	};
}
