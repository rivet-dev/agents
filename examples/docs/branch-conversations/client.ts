import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();

async function say(thread: ReturnType<typeof client.agent.get>, text: string) {
	const result = await thread.prompt(text, { requestId: crypto.randomUUID() });
	console.log(result.status === "done" ? result.text : `No answer: ${result.reason}`);
}

const main = client.agent.getOrCreate(["thread", "main"]);
await say(main, "Plan a three-day trip to Lisbon.");

// /fork: branch the conversation into a new thread with its own key.
const branchKey = ["thread", crypto.randomUUID()];
const branch = await client.agent.fork(await main.resolve(), { key: branchKey });

// A turn the original was in the middle of is copied too. Stop it in the
// branch, so only the original thread finishes it.
await branch.conversation.abort(ROOT_CONVERSATION_ID);

await say(branch, "Redo the plan on a tight budget.");

// The original thread goes on separately.
await say(main, "Add a day trip to Sintra.");

// Later, reopen the branch by its key.
const reopened = client.agent.get(branchKey);
console.log(await reopened.parent()); // the main thread's actor ID
