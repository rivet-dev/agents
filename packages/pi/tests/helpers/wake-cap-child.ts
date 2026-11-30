// Arms a recovery wake on an actor capped at one schedule, triggers a retry
// whose wake write fails against that cap, then hangs until the parent kills
// this process and its engine.
import { setupTest } from "rivetkit/test";
import { wakeCapAgent } from "./wake-cap-agent.js";

const { registry } = wakeCapAgent({ inChild: true });
const { client } = await setupTest(
	{ onTestFinished() {} } as unknown as Parameters<typeof setupTest>[0],
	registry,
);
const handle = client.agent.getOrCreate([process.argv[2] ?? "wake-cap"]);
const root = await handle.harness.root();
const submission = await handle.conversation.submit(root.id, {
	type: "input",
	content: "flaky",
});
for (;;) {
	const { tasks } = await handle.harness.inspect();
	if (tasks.some((task) => task.state.kind === "sleeping")) break;
	await new Promise((resolve) => setTimeout(resolve, 50));
}
process.stdout.write(
	`READY ${JSON.stringify({ conversationId: root.id, submissionId: submission.id })}\n`,
);
await new Promise(() => {});
