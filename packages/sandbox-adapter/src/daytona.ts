import {
	type CreateSandboxFromSnapshotParams,
	Daytona,
	DaytonaFileNotFoundError,
	DaytonaNotFoundError,
	DaytonaProcessExecutionTimeoutError,
	type Sandbox as DaytonaSandbox,
	SandboxState,
} from "@daytonaio/sdk";
import type { Sandbox, SandboxProvider } from "./index.js";

export interface DaytonaProviderOptions {
	/** Defaults to `new Daytona()`, which reads `DAYTONA_API_KEY`. */
	client?: Daytona;
	/** Options for `Daytona.create`. */
	create?: CreateSandboxFromSnapshotParams;
}

/** Runs an agent's file and shell tools in a Daytona sandbox. The sandbox is stopped while the actor sleeps. */
export function daytonaProvider(
	options: DaytonaProviderOptions = {},
): SandboxProvider {
	let client = options.client;
	const daytona = () => {
		client ??= new Daytona();
		return client;
	};
	return {
		name: "daytona",
		create: async () => (await daytona().create(options.create)).id,
		connect: async (_c, id) => {
			let sandbox: DaytonaSandbox;
			try {
				sandbox = await daytona().get(id);
			} catch (error) {
				if (error instanceof DaytonaNotFoundError) return undefined;
				throw error;
			}
			if (sandbox.state !== SandboxState.STARTED) await sandbox.start();
			const cwd = await sandbox.getWorkDir();
			if (!cwd)
				throw new Error(`daytona sandbox ${id} reported no working directory`);
			return daytonaSandbox(sandbox, cwd);
		},
		suspend: async (_c, id) => {
			try {
				const sandbox = await daytona().get(id);
				if (sandbox.state === SandboxState.STARTED) await sandbox.stop();
			} catch (error) {
				if (error instanceof DaytonaNotFoundError) return;
				throw error;
			}
		},
		destroy: async (_c, id) => {
			try {
				await (await daytona().get(id)).delete();
			} catch (error) {
				if (error instanceof DaytonaNotFoundError) return;
				throw error;
			}
		},
	};
}

function daytonaSandbox(sandbox: DaytonaSandbox, cwd: string): Sandbox {
	return {
		cwd,
		exec: async (command, options) => {
			if (options.signal?.aborted) throw new Error("aborted");
			let result: Awaited<ReturnType<typeof sandbox.process.executeCommand>>;
			try {
				result = await untilAborted(
					sandbox.process.executeCommand(
						command,
						options.cwd,
						options.env,
						options.timeoutMs === undefined
							? undefined
							: Math.ceil(options.timeoutMs / 1000),
					),
					options.signal,
				);
			} catch (error) {
				// Daytona ends the command when the timeout elapses and throws.
				if (error instanceof DaytonaProcessExecutionTimeoutError) {
					return { exitCode: null, timedOut: true, stdout: "", stderr: "" };
				}
				throw error;
			}
			// Daytona returns stdout and stderr together once the command ends.
			options.onData?.(Buffer.from(result.result));
			return {
				exitCode: result.exitCode,
				timedOut: false,
				stdout: result.result,
				stderr: "",
			};
		},
		readFile: (path) => sandbox.fs.downloadFile(path),
		writeFile: (path, content) =>
			sandbox.fs.uploadFile(Buffer.from(content), path),
		mkdir: (path) => sandbox.fs.createFolder(path, "755"),
		stat: async (path) => ({
			isDirectory: (await sandbox.fs.getFileDetails(path)).isDir,
		}),
		readdir: async (path) =>
			(await sandbox.fs.listFiles(path)).map((file) => file.name),
		exists: async (path) => {
			try {
				await sandbox.fs.getFileDetails(path);
				return true;
			} catch (error) {
				if (error instanceof DaytonaFileNotFoundError) return false;
				throw error;
			}
		},
	};
}

/**
 * Rejects with `Error("aborted")` when `signal` aborts first. Daytona has no
 * way to stop a command, and deleting its session does not stop it either, so
 * an aborted command keeps running in the sandbox until it exits or reaches
 * its timeout. Only the wait ends.
 */
function untilAborted<T>(
	operation: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (!signal) return operation;
	return new Promise((resolve, reject) => {
		const abort = () => reject(new Error("aborted"));
		signal.addEventListener("abort", abort, { once: true });
		operation
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}
