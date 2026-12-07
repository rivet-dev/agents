import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();

// docs:start task
const coder = client.coder.getOrCreate(["acme/app", "fix-flaky-checkout-test"]);

const result = await coder.prompt(
	"Clone https://github.com/acme/app, fix the flaky checkout test on a new fix-flaky-checkout-test branch, push it, and request a review.",
);
console.log(result.status === "done" ? result.text : `Unanswered: ${result.reason}`);
// docs:end task

// docs:start review
// The review runs in the reviewer's conversation. Wait for it, then print its last message.
const reviewer = client.reviewer.getOrCreate(["acme/app"]);
const root = await reviewer.harness.root();
await reviewer.conversation.waitForIdle(root.id);
const { messages } = await reviewer.conversation.context(root.id);
const last = messages.at(-1);
if (last?.role === "assistant") {
	for (const block of last.content) if (block.type === "text") console.log(block.text);
}
// docs:end review
