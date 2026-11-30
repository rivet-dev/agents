import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { setup } from "rivetkit";
import { type PiAnswer, pi } from "../../src/index.js";
import { createMockModel } from "./mock-model.js";

/**
 * The agent of tests/wake-write-failure.test.ts. `maxSchedules: 1` fills the
 * actor's schedule cap on the first recovery wake, so writing the retry's wake
 * before cancelling it throws.
 */
export function wakeCapAgent(options: { inChild: boolean }) {
	const answers: PiAnswer[] = [];

	const mock = createMockModel();
	mock.reply(
		"flaky",
		options.inChild
			? fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "overloaded_error: Overloaded",
				})
			: fauxAssistantMessage("recovered after crash"),
	);

	const agent = pi({
		model: "mock/mock-model",
		providers: { mock: mock.providerConfig },
		apiKeys: { mock: "mock" },
		registry: createRegistry(),
		settings: {
			retry: {
				enabled: true,
				maxRetries: 1,
				baseDelayMs: 8_000,
				maxAgentDelayMs: 8_000,
			},
		},
		options: { maxSchedules: 1, sleepTimeout: 500 },
		onAnswer: (_c, answer) => {
			answers.push(answer);
		},
	});
	return { registry: setup({ use: { agent } }), answers };
}
