import { describe, expect, test, vi } from "vitest";
import type { SandboxActorContext } from "../src/index.js";

const { connectMock } = vi.hoisted(() => ({
	connectMock: vi.fn(),
}));

vi.mock("e2b", async (importOriginal) => {
	const actual = await importOriginal<typeof import("e2b")>();
	return {
		...actual,
		Sandbox: Object.assign(class {}, actual.Sandbox, { connect: connectMock }),
	};
});

import { e2bProvider } from "../src/e2b.js";

const context: SandboxActorContext = {
	actorId: "e2b-abort-test",
	client: () => undefined,
};

describe("e2bProvider exec abort handling", () => {
	test("rejects immediately without starting command when signal is already aborted", async () => {
		const run = vi.fn();
		connectMock.mockResolvedValueOnce({ commands: { run } });
		const sandbox = await e2bProvider().connect(context, "sbx-1");
		if (!sandbox) throw new Error("expected sandbox");

		const controller = new AbortController();
		controller.abort();

		await expect(
			sandbox.exec("sleep 10", {
				cwd: "/home/user",
				signal: controller.signal,
			}),
		).rejects.toThrow("aborted");
		expect(run).not.toHaveBeenCalled();
	});

	test("kills handle and rejects when signal aborts during command startup", async () => {
		const kill = vi.fn().mockResolvedValue(true);
		const wait = vi
			.fn()
			.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
		let resolveRun!: (handle: { kill: typeof kill; wait: typeof wait }) => void;
		const run = vi.fn(
			() =>
				new Promise<{ kill: typeof kill; wait: typeof wait }>((resolve) => {
					resolveRun = resolve;
				}),
		);
		connectMock.mockResolvedValueOnce({ commands: { run } });
		const sandbox = await e2bProvider().connect(context, "sbx-2");
		if (!sandbox) throw new Error("expected sandbox");

		const controller = new AbortController();
		const pending = sandbox.exec("sleep 10", {
			cwd: "/home/user",
			signal: controller.signal,
		});
		controller.abort();
		resolveRun({ kill, wait });

		await expect(pending).rejects.toThrow("aborted");
		expect(kill).toHaveBeenCalledTimes(1);
		expect(wait).not.toHaveBeenCalled();
	});
});
