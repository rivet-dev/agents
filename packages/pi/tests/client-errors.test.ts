import { randomUUID } from "node:crypto";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { Cursor } from "@earendil-works/pi-durable";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { expect, test } from "vitest";
import { pi } from "../src/index.js";
import { createMockModel } from "./helpers/mock-model.js";

const mock = createMockModel();
mock.reply("say hello", fauxAssistantMessage("Hi there!"));

const agent = pi({
	model: "mock/mock-model",
	providers: { mock: mock.providerConfig },
	apiKeys: { mock: "mock" },
});
const registry = setup({ use: { agent } });

/** The actor still answers after a call it refused, so the refusal did not fail Pi Durable. */
async function stillAnswers(handle: {
	prompt: (content: string) => Promise<unknown>;
}) {
	expect(await handle.prompt("say hello")).toMatchObject({
		status: "done",
		text: "Hi there!",
	});
}

test("input that only applies to a busy conversation, sent to an idle one, is a user error with Pi's error name", async (c) => {
	const { client } = await setupTest(c, registry);
	const handle = client.agent.getOrCreate(["idle", randomUUID()]);
	const root = await handle.harness.root();

	await expect(
		handle.conversation.submit(root.id, {
			type: "input",
			content: "steer the run",
			whenIdle: "reject",
		}),
	).rejects.toMatchObject({
		group: "user",
		code: "ConversationIdle",
		metadata: { conversationId: root.id },
	});
	await stillAnswers(handle);
});

test("a transcript cursor that storage cannot read is a user error, and the actor keeps working", async (c) => {
	const { client } = await setupTest(c, registry);
	const handle = client.agent.getOrCreate(["cursor", randomUUID()]);
	const root = await handle.harness.root();

	await expect(
		handle.conversation.entries(root.id, {}, 10, {
			after: "not a cursor",
		} as unknown as Cursor),
	).rejects.toMatchObject({ group: "user", code: "StorageRequestError" });
	await stillAnswers(handle);
});
