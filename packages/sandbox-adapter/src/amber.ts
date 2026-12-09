import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import {
	AmberApiError,
	AmberClient,
	AmberConflictError,
	AmberNotFoundError,
	type Sandbox as AmberSandbox,
	type ExecDetachedOptions,
	type ExecResult,
	sanitizeErrorText,
} from "@amber-sandbox/sdk";
import type { Sandbox, SandboxExecResult, SandboxProvider } from "./index.js";

/** Runs every command and owns every file. Its home is the default working directory. */
const USER = "agent";
/**
 * The lease of a new sandbox until an actor connects to it. Amber deletes a
 * sandbox whose id the actor never stored when this lease ends.
 */
const CREATE_LEASE_SECONDS = 3600;
/** How long the client waits for a command's result after the command's own timeout. */
const RESULT_GRACE_MS = 10_000;

export interface AmberProviderOptions {
	/** Defaults to `new AmberClient()`, which reads `AMBER_API_KEY` or the key that `amber login` saved. */
	client?: AmberClient;
	/** `mu` (1 vCPU, 2 GiB), `s` (2 vCPUs, 4 GiB), `m` (4 vCPUs, 8 GiB) or `l` (8 vCPUs, 16 GiB). Defaults to `mu`. */
	size?: "mu" | "s" | "m" | "l";
	/** Template name. Defaults to Amber's Debian template for the size. */
	template?: string;
	/**
	 * Seconds a sandbox lives after an actor last connected to it or ran a
	 * command in it. Defaults to `null`: the sandbox lives until the actor is
	 * destroyed.
	 */
	ttlSeconds?: number | null;
	/** Working directory inside the sandbox, created when the actor connects. Defaults to `/home/agent`. */
	cwd?: string;
}

/**
 * Runs an agent's file and shell tools in an Amber sandbox, a Firecracker
 * microVM that can reach the internet. Amber pauses an idle sandbox by itself
 * and wakes it for the next command, so the provider has no `suspend`.
 */
export function amberProvider(
	options: AmberProviderOptions = {},
): SandboxProvider {
	const cwd = posix.normalize(options.cwd ?? "/home/agent");
	if (!posix.isAbsolute(cwd))
		throw new Error(`amber cwd must be an absolute path, received ${cwd}`);
	const ttlSeconds = options.ttlSeconds ?? null;
	let client = options.client;
	const amber = () => {
		client ??= new AmberClient();
		return client;
	};
	return {
		name: "amber",
		cwd,
		create: async () => {
			const amberClient = amber();
			const createId = randomBytes(8).toString("hex");
			try {
				const sandbox = await amberClient.create({
					size: options.size,
					template: options.template,
					// Agents install packages and call model APIs from the sandbox.
					network: "public",
					labels: { created_by: "rivet", create_id: createId },
					ttlSeconds: ttlSeconds ?? CREATE_LEASE_SECONDS,
				});
				return sandbox.id;
			} catch (error) {
				await deleteCreated(amberClient, createId);
				throw error;
			}
		},
		connect: async (_c, id) => {
			const amberClient = amber();
			const renew = () => amberClient.extendLease(id, ttlSeconds);
			try {
				// Setting the lease also tells whether the sandbox exists, and does not wake it.
				await renew();
			} catch (error) {
				if (error instanceof AmberNotFoundError) return undefined;
				if (
					error instanceof AmberConflictError &&
					error.code === "lease_expired"
				) {
					// A sandbox whose lease ended is not used again, so it is deleted now and reported as gone.
					await amberClient.delete(id).catch(() => {});
					return undefined;
				}
				throw error;
			}
			const sandbox = amberSandbox(
				amberClient.attachSandbox(id),
				cwd,
				ttlSeconds,
				renew,
			);
			if (options.cwd !== undefined) await sandbox.mkdir(cwd);
			return sandbox;
		},
		destroy: async (_c, id) => {
			try {
				await amber().delete(id);
			} catch (error) {
				if (error instanceof AmberNotFoundError) return;
				throw error;
			}
		},
	};
}

/**
 * Amber can place a sandbox and still fail the create, for example with a
 * 504. Finds that sandbox by its unique label and deletes it. If this fails,
 * the sandbox's lease ends it.
 */
async function deleteCreated(
	client: AmberClient,
	createId: string,
): Promise<void> {
	try {
		for (const info of await client.list({ labels: { create_id: createId } })) {
			if (info.state !== "deleting" && info.state !== "deleted")
				await client.delete(info.id);
		}
	} catch {}
}

function amberSandbox(
	box: AmberSandbox,
	cwd: string,
	ttlSeconds: number | null,
	renew: () => Promise<unknown>,
): Sandbox {
	let renewedAt = Date.now();
	let renewing = false;
	// At most one lease write is in flight, so a slow answer does not pile up writes.
	const renewNow = () => {
		if (renewing) return;
		renewing = true;
		renewedAt = Date.now();
		renew().then(
			() => {
				renewing = false;
			},
			() => {
				renewing = false;
				renewedAt = 0;
			},
		);
	};
	// A command can run longer than the lease, so one timer renews it while any command runs.
	let commands = 0;
	let keepAlive: ReturnType<typeof setInterval> | undefined;
	const begin = () => {
		commands += 1;
		if (commands === 1 && ttlSeconds !== null)
			keepAlive = setInterval(renewNow, ttlSeconds * 500).unref();
	};
	const end = () => {
		commands -= 1;
		if (commands === 0) clearInterval(keepAlive);
	};
	// Renews a lease that is more than half spent, without delaying the call that uses the sandbox.
	const used = () => {
		if (ttlSeconds !== null && Date.now() - renewedAt >= ttlSeconds * 500)
			renewNow();
	};
	const run = (argv: string[]) => {
		used();
		return box.exec(argv, { user: USER });
	};
	const check = (result: ExecResult) => {
		if (!result.ok)
			throw new Error(
				sanitizeErrorText(
					result.stderrText.trim() ||
						`command failed with exit code ${result.returncode}`,
				),
			);
		return result;
	};
	return {
		cwd,
		exec: async (command, options) => {
			if (options.signal?.aborted) throw new Error("aborted");
			used();
			const argv = ["/bin/sh", "-c", command];
			const settings: ExecDetachedOptions = {
				cwd: options.cwd,
				env: options.env,
				user: USER,
				timeoutMs: options.timeoutMs || undefined,
			};
			const output = { onStdout: options.onData, onStderr: options.onData };
			begin();
			try {
				if (!options.signal)
					return toResult(await box.exec(argv, { ...settings, ...output }));
				return await stoppable(box, argv, settings, output, options.signal);
			} catch (error) {
				// The command is `/bin/sh`, so it fails to start when its working directory is missing.
				if (
					error instanceof AmberApiError &&
					error.code === "not_started" &&
					error.message.includes("(os error 2)")
				)
					throw new Error(
						sanitizeErrorText(
							`could not start /bin/sh in ${options.cwd}: No such file or directory`,
						),
						{ cause: error },
					);
				throw error;
			} finally {
				end();
			}
		},
		readFile: (path) => {
			used();
			return box.downloadBytes(path, { user: USER });
		},
		writeFile: async (path, content) => {
			used();
			await box.uploadBytes(path, content, { user: USER });
		},
		mkdir: async (path) => {
			check(await run(["mkdir", "-p", "--", path]));
		},
		stat: async (path) => ({
			isDirectory:
				check(
					await run(["stat", "-L", "-c", "%F", "--", path]),
				).stdoutText.trim() === "directory",
		}),
		readdir: async (path) =>
			check(
				await run([
					"/bin/sh",
					"-c",
					`cd -- "$1" && for f in * .[!.]* ..?*; do if [ -e "$f" ] || [ -L "$f" ]; then printf '%s\\0' "$f"; fi; done`,
					"sh",
					path,
				]),
			)
				.stdoutText.split("\0")
				.filter(Boolean),
		exists: async (path) =>
			(await run(["/bin/sh", "-c", '[ -e "$1" ] || [ -L "$1" ]', "sh", path]))
				.exitCode === 0,
	};
}

/**
 * Runs the command as a detached run so that an abort can stop it. An abort
 * closes the output stream at once and rejects with `Error("aborted")` once
 * Amber confirms the stop, or with the stop's own error if the stop fails.
 */
async function stoppable(
	box: AmberSandbox,
	argv: string[],
	settings: ExecDetachedOptions,
	output: {
		onStdout?: (chunk: Buffer) => void;
		onStderr?: (chunk: Buffer) => void;
	},
	signal: AbortSignal,
): Promise<SandboxExecResult> {
	const run = await box.execDetached(argv, settings);
	let stopping: Promise<void> | undefined;
	// Resolves once Amber confirms that the run ended. A run that is gone counts as stopped.
	const stop = () => {
		stopping ??= box.stop(run.runId).then(
			() => {},
			(error: unknown) => {
				if (!(error instanceof AmberNotFoundError)) throw error;
			},
		);
		return stopping;
	};
	let abort = () => {};
	const aborted = new Promise<never>((_, reject) => {
		abort = () => {
			stop().then(() => reject(new Error("aborted")), reject);
		};
	});
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) abort();
	// After an abort during the start, the output is not read at all.
	const attaching = signal.aborted
		? aborted
		: box.attach(run.runId, {
				...output,
				signal,
				timeoutMs:
					settings.timeoutMs === undefined
						? undefined
						: settings.timeoutMs + RESULT_GRACE_MS,
			});
	try {
		const ended = await Promise.race([attaching, aborted]);
		if (signal.aborted) await aborted;
		return toResult(ended);
	} catch (error) {
		if (signal.aborted) await aborted;
		// The output stream failed while the run can still be going, so the run is stopped first.
		try {
			await stop();
		} catch (stopError) {
			throw new AggregateError(
				[error, stopError],
				sanitizeErrorText(
					`the output stream failed (${messageOf(error)}), and Amber did not confirm that the command stopped (${messageOf(stopError)})`,
				),
			);
		}
		throw error;
	} finally {
		signal.removeEventListener("abort", abort);
		attaching.catch(() => {});
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function toResult(result: ExecResult): SandboxExecResult {
	return {
		exitCode:
			result.timedOut || result.signal !== null ? null : result.exitCode,
		timedOut: result.timedOut,
		stdout: result.stdoutText,
		stderr: result.stderrText,
	};
}
