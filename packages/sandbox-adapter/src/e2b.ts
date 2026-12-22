import {
	CommandExitError,
	Sandbox as E2BSandbox,
	FileType,
	SandboxNotFoundError,
	type SandboxOpts,
	TimeoutError,
} from "e2b";
import type { Sandbox, SandboxProvider } from "./index.js";

export interface E2BProviderOptions {
	/** Template name or id. Defaults to `base`. */
	template?: string;
	/** Options for `Sandbox.create`. The API key defaults to `E2B_API_KEY`. */
	create?: SandboxOpts;
	/** Working directory inside the sandbox. Defaults to `/home/user`. */
	cwd?: string;
}

/** Runs an agent's file and shell tools in an E2B sandbox. The sandbox is paused while the actor sleeps. */
export function e2bProvider(options: E2BProviderOptions = {}): SandboxProvider {
	const cwd = options.cwd ?? "/home/user";
	return {
		name: "e2b",
		cwd,
		create: async () =>
			(
				await E2BSandbox.create(options.template ?? "base", {
					// E2B kills a sandbox when its timeout ends, even while the actor is using it.
					lifecycle: { onTimeout: "pause", autoResume: true },
					...options.create,
				})
			).sandboxId,
		connect: async (_c, id) => {
			try {
				return e2bSandbox(await E2BSandbox.connect(id, options.create), cwd);
			} catch (error) {
				if (error instanceof SandboxNotFoundError) return undefined;
				throw error;
			}
		},
		suspend: async (_c, id) => {
			try {
				await E2BSandbox.pause(id, options.create);
			} catch (error) {
				if (error instanceof SandboxNotFoundError) return;
				throw error;
			}
		},
		destroy: async (_c, id) => {
			await E2BSandbox.kill(id, options.create);
		},
	};
}

function e2bSandbox(sandbox: E2BSandbox, cwd: string): Sandbox {
	return {
		cwd,
		exec: async (command, options) => {
			if (options.signal?.aborted) throw new Error("aborted");
			const handle = await sandbox.commands.run(command, {
				background: true,
				cwd: options.cwd,
				envs: options.env,
				// The SDK applies a 60 second deadline when this is undefined. 0 disables it.
				timeoutMs: options.timeoutMs ?? 0,
				onStdout: async (data) => {
					if (options.onStdout) await options.onStdout(Buffer.from(data));
					return options.onData?.(Buffer.from(data));
				},
				onStderr: (data) => options.onData?.(Buffer.from(data)),
			});
			// An aborted command may never close its output stream. Race the signal
			// against wait() and finish cleanup before releasing the caller.
			const aborted = Promise.withResolvers<"aborted">();
			const abort = () => aborted.resolve("aborted");
			if (options.signal?.aborted) abort();
			else options.signal?.addEventListener("abort", abort, { once: true });
			const result = await Promise.race([aborted.promise, handle.wait()])
				.catch((error: unknown) => {
					if (error instanceof CommandExitError) return error;
					if (error instanceof TimeoutError && options.timeoutMs !== undefined)
						return "timeout" as const;
					throw error;
				})
				.finally(() => options.signal?.removeEventListener("abort", abort));
			if (result === "aborted" || result === "timeout") {
				// Stop late output callbacks even if the remote kill RPC fails.
				try {
					await handle.kill().catch(() => handle.kill());
				} finally {
					await handle.disconnect();
				}
				if (options.signal?.aborted) throw new Error("aborted");
				return { exitCode: null, timedOut: true, stdout: "", stderr: "" };
			}
			if (options.signal?.aborted) throw new Error("aborted");
			return {
				exitCode: result.exitCode,
				timedOut: false,
				stdout: result.stdout,
				stderr: result.stderr,
			};
		},
		readFile: (path) => sandbox.files.read(path, { format: "bytes" }),
		writeFile: async (path, content) => {
			await sandbox.files.write(path, content);
		},
		mkdir: async (path) => {
			await sandbox.files.makeDir(path);
		},
		stat: async (path) => ({
			isDirectory: (await sandbox.files.getInfo(path)).type === FileType.DIR,
		}),
		readdir: async (path) =>
			(await sandbox.files.list(path)).map((entry) => entry.name),
		exists: (path) => sandbox.files.exists(path),
	};
}
