import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { expect, test, vi } from "vitest";
import { pi } from "../src/index.js";
import { createMockModel } from "./helpers/mock-model.js";

const mock = createMockModel();
mock.reply("commit during close", fauxAssistantMessage("answered after close"));

const events: ("wake" | "sleep" | "answer")[] = [];
const answers: (string | undefined)[] = [];
const inCommit = Promise.withResolvers<void>();

const closeCommit = pi({
	model: "mock/mock-model",
	providers: { mock: mock.providerConfig },
	apiKeys: { mock: "mock" },
	registry: createRegistry(),
	// Short grace period so the drain hits its deadline while the action is still holding the commit.
	options: { sleepGracePeriod: 2_000 },
	onWake: () => {
		events.push("wake");
	},
	onSleep: () => {
		events.push("sleep");
	},
	onAnswer: (_c, answer) => {
		events.push("answer");
		answers.push(answer.text);
	},
	actions: {
		// Holds an admitted commit open on Pi's commit line past the sleep drain deadline,
		// then admits new input once Pi's close begins (subscribeClose).
		submitDuringClose: async (c) => {
			const root = await c.pi.root(BACKGROUND_CONTEXT);
			const closeStarted = Promise.withResolvers<void>();
			const unsubscribe = c.pi.subscribeClose(() => {
				closeStarted.resolve();
			});
			try {
				await root.commit(async (tx) => {
					inCommit.resolve();
					await closeStarted.promise;
					await root.admit(tx, {
						type: "input",
						content: "commit during close",
					});
				}, BACKGROUND_CONTEXT);
			} finally {
				unsubscribe();
			}
		},
		nap: (c) => {
			c.sleep();
		},
	},
});

const registry = setup({
	use: { closeCommit },
});

test("work committed while the harness is closing keeps a wake and gets answered after the actor wakes on its own", async (c) => {
	const { client } = await setupTest(c, registry);
	const handle = client.closeCommit.getOrCreate(["close-commit", randomUUID()]);

	const submitting = handle.submitDuringClose();
	await inCommit.promise;
	await handle.nap();
	await submitting;

	// Make no further client call: the actor must wake by itself and answer the submitted input.
	await vi.waitFor(() => expect(answers).toEqual(["answered after close"]), {
		timeout: 25_000,
		interval: 250,
	});
	expect(events).toEqual(["wake", "sleep", "wake", "answer"]);
}, 60_000);
