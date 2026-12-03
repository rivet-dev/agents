import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setupTest } from "rivetkit/test";
import { afterAll, describe, expect, test, vi } from "vitest";
import { killWithEngine } from "./helpers/kill-with-engine.js";
import { sandboxCrashAgent } from "./helpers/sandbox-crash-child.js";
import { createSleepCounter } from "./helpers/sleeps.js";

const CHILD_SCRIPT = fileURLToPath(
	new URL("./helpers/sandbox-crash-child.ts", import.meta.url),
);

const dockerAvailable =
	spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

function containerStates(actorId: string): string[] {
	const result = spawnSync(
		"docker",
		[
			"ps",
			"-a",
			"--filter",
			`label=dev.rivet.sandbox-adapter.actor-id=${actorId}`,
			"--format",
			"{{.State}}",
		],
		{ encoding: "utf8" },
	);
	if (result.status !== 0) {
		throw new Error(`docker ps failed: ${result.stderr.trim()}`);
	}
	return result.stdout.trim().split("\n").filter(Boolean);
}

function removeContainers(actorId: string): void {
	const ids = spawnSync(
		"docker",
		[
			"ps",
			"-a",
			"-q",
			"--filter",
			`label=dev.rivet.sandbox-adapter.actor-id=${actorId}`,
		],
		{ encoding: "utf8" },
	)
		.stdout.trim()
		.split("\n")
		.filter(Boolean);
	if (ids.length > 0) {
		spawnSync("docker", ["rm", "-f", "-v", ...ids], { stdio: "ignore" });
	}
}

async function runToolThenCrash(key: string): Promise<string> {
	const child: ChildProcess = spawn(
		process.execPath,
		["--import", "tsx", CHILD_SCRIPT, key],
		{ detached: true, stdio: ["ignore", "pipe", "pipe"] },
	);
	let stdout = "";
	let stderr = "";
	child.stderr?.on("data", (chunk) => {
		stderr = `${stderr}${chunk}`.slice(-4_000);
	});
	try {
		return await new Promise<string>((resolve, reject) => {
			child.stdout?.on("data", (chunk) => {
				stdout += chunk;
				const match = /^ACTOR_ID (.+)$/m.exec(stdout);
				if (match?.[1] && /^READY$/m.test(stdout)) {
					resolve(match[1].trim());
				}
			});
			child.once("exit", (code) =>
				reject(new Error(`the child exited with ${code}: ${stderr}`)),
			);
		});
	} finally {
		if (child.pid !== undefined) await killWithEngine(child.pid);
	}
}

describe.skipIf(!dockerAvailable)(
	dockerAvailable
		? "sandbox sleep after crash"
		: "sandbox sleep after crash (skipped: docker info failed)",
	() => {
		let actorId: string | undefined;

		afterAll(() => {
			if (actorId) removeContainers(actorId);
		});

		test("suspends a sandbox left running by a crashed generation, stays exited on repeat sleep, and removes it on destroy", async (c) => {
			const key = `sandbox-sleep-crash-${randomUUID()}`;
			actorId = await runToolThenCrash(key);
			expect(containerStates(actorId)).toEqual(["running"]);

			const sleeps = createSleepCounter();
			let wakes = 0;
			const registry = sandboxCrashAgent({
				onWake: () => {
					wakes += 1;
				},
				onSleep: sleeps.record,
			});
			const { client } = await setupTest(c, registry);
			const handle = client.agent.getOrCreate([key]);

			await handle.sleepNow();
			await sleeps.waitFor([key], 1);
			await vi.waitFor(
				() => expect(containerStates(actorId as string)).toEqual(["exited"]),
				{ timeout: 20_000, interval: 200 },
			);

			await handle.sleepNow();
			await sleeps.waitFor([key], 2);
			expect(wakes).toBe(2);
			expect(containerStates(actorId)).toEqual(["exited"]);

			await handle.destroyNow();
			await vi.waitFor(
				() => expect(containerStates(actorId as string)).toEqual([]),
				{ timeout: 20_000, interval: 200 },
			);
			expect(wakes).toBe(3);
		}, 180_000);
	},
);
