import { describe, expect, test, vi } from "vitest";
import { type AgentOSActorHandle, agentOSProvider } from "../src/agentos.js";
import type { SandboxActorContext } from "../src/index.js";

describe("agentOSProvider exec abort before spawn", () => {
	test("rejects without spawning when signal is already aborted", async () => {
		const spawn = vi.fn();
		const handle: AgentOSActorHandle = {
			v1: {
				process: {
					spawn,
					signal: vi.fn(),
					output: { read: vi.fn() },
				},
				filesystem: {
					readFile: vi.fn(),
					writeFile: vi.fn(),
					mkdir: vi.fn(async () => {}),
					stat: vi.fn(),
					readdir: vi.fn(),
					exists: vi.fn(),
				},
			},
		};
		const context: SandboxActorContext = {
			actorId: "actor-1",
			client: () => ({
				agentOS: {
					getOrCreate: () => handle,
				},
			}),
		};
		const sandbox = await agentOSProvider().connect(context, "actor-1");
		if (!sandbox) throw new Error("expected sandbox to connect");

		await expect(
			sandbox.exec("echo hi", {
				cwd: "/workspace",
				signal: AbortSignal.abort(),
			}),
		).rejects.toThrow("aborted");
		expect(spawn).not.toHaveBeenCalled();
	});

	test("spawns normally when signal is omitted or not aborted", async () => {
		const spawn = vi.fn(async () => ({ generation: 1, pid: 42 }));
		const read = vi.fn(async () => ({
			events: [
				{
					sequence: 1,
					stream: "stdout" as const,
					data: new TextEncoder().encode("ok\n"),
				},
			],
			hasMore: false,
			end: { exitCode: 0, signal: null },
		}));
		const handle: AgentOSActorHandle = {
			v1: {
				process: {
					spawn,
					signal: vi.fn(),
					output: { read },
				},
				filesystem: {
					readFile: vi.fn(),
					writeFile: vi.fn(),
					mkdir: vi.fn(async () => {}),
					stat: vi.fn(),
					readdir: vi.fn(),
					exists: vi.fn(),
				},
			},
		};
		const context: SandboxActorContext = {
			actorId: "actor-1",
			client: () => ({
				agentOS: {
					getOrCreate: () => handle,
				},
			}),
		};
		const sandbox = await agentOSProvider().connect(context, "actor-1");
		if (!sandbox) throw new Error("expected sandbox to connect");

		const result = await sandbox.exec("echo ok", {
			cwd: "/workspace",
			signal: new AbortController().signal,
		});
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(result).toEqual({
			exitCode: 0,
			timedOut: false,
			stdout: "ok\n",
			stderr: "",
		});
	});
});
