import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ConversationId, SubmissionId } from "@earendil-works/pi-durable";
import { setupTest } from "rivetkit/test";
import { expect, test, vi } from "vitest";
import { killWithEngine } from "./helpers/kill-with-engine.js";
import { wakeCapAgent } from "./helpers/wake-cap-agent.js";

const CHILD_SCRIPT = fileURLToPath(
	new URL("./helpers/wake-cap-child.ts", import.meta.url),
);

// In its own file: a runner this process started for another test would take
// the child's actor, which then runs without the child's script.
const { registry, answers } = wakeCapAgent({ inChild: false });

type Ready = { conversationId: ConversationId; submissionId: SubmissionId };

async function startThenCrash(key: string): Promise<Ready> {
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
		return await new Promise((resolve, reject) => {
			child.stdout?.on("data", (chunk) => {
				stdout += chunk;
				const ready = /^READY (.+)$/m.exec(stdout);
				if (ready?.[1]) {
					// Leave time for the schedule update to reach the engine before killing it.
					setTimeout(() => resolve(JSON.parse(ready[1] as string)), 1_000);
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

test("a failed wake write keeps the previous wake so a crashed actor still wakes and finishes its retry", async (c) => {
	const key = `wake-cap-${randomUUID()}`;
	const { submissionId } = await startThenCrash(key);

	// Start this process's engine and runner on the same data, and call nothing.
	const { client } = await setupTest(c, registry);
	await vi.waitFor(
		() =>
			expect(answers.map((answer) => answer.text)).toEqual([
				"recovered after crash",
			]),
		{ timeout: 60_000, interval: 250 },
	);

	const handle = client.agent.getOrCreate([key]);
	expect(await handle.submission.wait(submissionId)).toMatchObject({
		status: "done",
	});
}, 120_000);
