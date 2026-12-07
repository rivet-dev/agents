import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();

/** Answers a question about an agent's work without touching its conversation. */
export async function btw(agentId: string, question: string): Promise<string> {
	// The fork starts with the agent's conversation up to its last saved step.
	// Forking never calls the agent, so a turn it is working on keeps going.
	const side = await client.agent.fork(agentId, { input: { kind: "btw" } });
	try {
		// The fork also copied that turn and would continue it. Stop it in the
		// fork only, so the side question is answered right away.
		await side.conversation.abort(ROOT_CONVERSATION_ID);

		const result = await side.prompt(
			`btw, ${question} Answer in a few sentences from what you know so far.`,
			{ requestId: crypto.randomUUID() },
		);
		return result.status === "done" ? (result.text ?? "") : `No answer: ${result.reason}`;
	} finally {
		// Nothing the fork wrote reaches the agent. Destroy it.
		await side.discard();
	}
}

const agent = client.agent.getOrCreate(["thread", "main"]);
const agentId = await agent.resolve();

// The agent works on a long task. The side question does not wait for it.
const work = agent.prompt("Plan the migration of our billing service to the new API.", {
	requestId: crypto.randomUUID(),
});
console.log(await btw(agentId, "which step looks riskiest?"));
await work;
