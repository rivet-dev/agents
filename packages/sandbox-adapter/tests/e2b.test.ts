import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => {
	class SandboxNotFoundError extends Error {}
	class CommandExitError extends Error {
		exitCode = 1;
		stdout = "";
		stderr = "";
	}
	class TimeoutError extends Error {}
	const run = vi.fn();
	const sandbox = { commands: { run }, files: {} };
	const Sandbox = {
		create: vi.fn(),
		connect: vi.fn(async () => sandbox),
		pause: vi.fn(),
		kill: vi.fn(),
	};
	return {
		SandboxNotFoundError,
		CommandExitError,
		TimeoutError,
		run,
		sandbox,
		Sandbox,
	};
});

vi.mock("e2b", () => ({
	Sandbox: mocks.Sandbox,
	SandboxNotFoundError: mocks.SandboxNotFoundError,
	CommandExitError: mocks.CommandExitError,
	TimeoutError: mocks.TimeoutError,
	FileType: { DIR: "dir", FILE: "file" },
}));

import { e2bProvider } from "../src/e2b.js";

const context = { actorId: "e2b-test", client: () => undefined };

async function connect() {
	const provider = e2bProvider();
	const sandbox = await provider.connect(context, "sbx-1");
	if (!sandbox) throw new Error("sandbox did not connect");
	return sandbox;
}

beforeEach(() => {
	mocks.run.mockReset();
	mocks.Sandbox.connect.mockReset();
	mocks.Sandbox.connect.mockResolvedValue(mocks.sandbox);
});

describe("e2b exec abort handling", () => {
	test("rejects before starting when the signal is already aborted", async () => {
		const sandbox = await connect();
		const controller = new AbortController();
		controller.abort();
		mocks.run.mockResolvedValueOnce({
			wait: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
			kill: vi.fn(async () => {}),
		});

		await expect(
			sandbox.exec("echo hi", { cwd: "/home/user", signal: controller.signal }),
		).rejects.toThrow("aborted");
		expect(mocks.run).not.toHaveBeenCalled();
	});

	test("kills a command that starts after the signal aborts", async () => {
		const sandbox = await connect();
		const controller = new AbortController();
		let resolveRun!: (handle: unknown) => void;
		mocks.run.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveRun = resolve;
				}),
		);
		const handle = {
			wait: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
			kill: vi.fn(async () => {}),
		};

		const pending = sandbox.exec("sleep 60", {
			cwd: "/home/user",
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(mocks.run).toHaveBeenCalled());
		const assertion = expect(pending).rejects.toThrow("aborted");
		controller.abort();
		resolveRun(handle);

		await assertion;
		expect(handle.kill).toHaveBeenCalledTimes(1);
		expect(handle.wait).not.toHaveBeenCalled();
	});

	test("kills a running command when the signal aborts", async () => {
		const sandbox = await connect();
		const controller = new AbortController();
		let resolveWait!: (value: unknown) => void;
		const handle = {
			wait: vi.fn(
				() =>
					new Promise((resolve) => {
						resolveWait = resolve;
					}),
			),
			kill: vi.fn(async () => {
				resolveWait({ exitCode: null, stdout: "", stderr: "" });
			}),
		};
		mocks.run.mockResolvedValueOnce(handle);

		const pending = sandbox.exec("sleep 60", {
			cwd: "/home/user",
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(handle.wait).toHaveBeenCalled());
		controller.abort();

		await expect(pending).rejects.toThrow("aborted");
		expect(handle.kill).toHaveBeenCalledTimes(1);
	});
});
