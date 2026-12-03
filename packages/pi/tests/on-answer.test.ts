import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	createRegistry,
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	hook,
	hookTask,
	type Report,
	section,
	type YieldDecision,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { type PiAnswer, pi } from "../src/index.js";
import {
	createMockModel,
	type MockModel,
	slowly,
	toolCall,
} from "./helpers/mock-model.js";

/** Answers by actor key, recorded in this process where the actors run. */
const answers = new Map<string, PiAnswer[]>();
const failFor = new Set<string>();
/** What the typed agent's onAnswer read from `c.pi` and `c.vars`, by actor key. */
const typedAnswers = new Map<
	string,
	{ rootId: ConversationId; answered: number }
>();
/** What `onReport` received, in this process where the actors run. */
const reports: Report[] = [];

let mockModel: MockModel;
let registry: ReturnType<typeof buildRegistry>;

const lookup = defineTool({
	name: "lookup",
	description: "Looks something up.",
	parameters: obj({}),
	replay: "safe",
	execute: async () => ({ output: [{ type: "text", text: "found it" }] }),
});

/** Ends the run after its round, so the run has no answer. */
const finish = defineTool({
	name: "finish",
	description: "Ends the run.",
	parameters: obj({}),
	replay: "safe",
	execute: async () => ({
		output: [{ type: "text", text: "finished" }],
		control: { terminate: true },
	}),
});

/** Holds the gated agent's onAnswer until the test releases it, by actor key. */
const gates = new Map<string, PromiseWithResolvers<void>>();

/** Decides whether an answer stands: `again` sends the agent back with that message. */
const Review = defineTask<
	{ again: string | null },
	{ phase: "review" },
	YieldDecision | null
>({
	name: "test.review",
	version: 1,
	initial: () => ({ phase: "review" }),
	phases: {
		review: (task, runtime, context) =>
			runtime.commit(() => {
				const { again } = task.input;
				const result = again === null ? null : { continue: again };
				return { status: "terminal", outcome: { status: "completed", result } };
			}, context),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(
			() => ({ status: "terminal", outcome: { status: "aborted" } }),
			context,
		),
});

/** Reviews every answer with a task; a draft is sent back. */
const reviewer = defineExtension({
	name: "reviewer",
	tasks: [Review],
	hooks: [
		hook(GenerationTask, {
			onYield: (answer) => {
				const draft = answer.content.some(
					(block) => block.type === "text" && block.text === "draft",
				);
				return {
					kind: "tasks",
					tasks: [hookTask(Review, { again: draft ? "Try again." : null })],
				};
			},
		}),
	],
});

function buildRegistry(mock: MockModel) {
	const models = {
		model: "mock/mock-model",
		providers: { mock: mock.providerConfig },
		apiKeys: { mock: "mock" },
	};
	const onAnswer = (c: { key: string[] }, answer: PiAnswer) => {
		const key = c.key.join("/");
		if (failFor.has(key)) throw new Error("delivery failed");
		answers.set(key, [...(answers.get(key) ?? []), answer]);
	};
	const tools = createRegistry();
	tools.install(defineExtension({ name: "tools", tools: [lookup, finish] }));
	const agent = pi({
		...models,
		registry: tools,
		onAnswer,
		onReport: (report) => void reports.push(report),
	});
	// An app default selection that leaves the answer extension out by name.
	const selected = createRegistry();
	const app = defineExtension({
		name: "app",
		sections: [section("role", () => "Be brief.")],
	});
	selected.install(app);
	const selectingAgent = pi({
		...models,
		registry: selected,
		settings: { extensions: [app] },
		onAnswer,
	});
	// onAnswer's `c` is typed from the actor, with `c.pi`, so it needs no cast.
	const typedAgent = pi({
		...models,
		registry: tools,
		createVars: () => ({ answered: 0 }),
		onAnswer: async (c, _answer) => {
			c.vars.answered += 1;
			// @ts-expect-error onAnswer's vars are the actor's own
			c.vars.missing;
			const root = await c.pi.root(BACKGROUND_CONTEXT);
			typedAnswers.set(c.key.join("/"), {
				rootId: root.id,
				answered: c.vars.answered,
			});
		},
	});
	// An app extension that reviews every answer before it stands.
	const reviewed = createRegistry();
	reviewed.install(reviewer);
	const reviewedAgent = pi({
		...models,
		registry: reviewed,
		onAnswer,
		onReport: (report) => void reports.push(report),
	});
	// An onAnswer that waits for the test, to observe when prompt returns.
	const gatedAgent = pi({
		...models,
		onAnswer: async (c, answer) => {
			const key = c.key.join("/");
			await gates.get(key)?.promise;
			answers.set(key, [...(answers.get(key) ?? []), answer]);
		},
	});
	return setup({
		use: { agent, selectingAgent, typedAgent, reviewedAgent, gatedAgent },
	});
}

beforeAll(() => {
	mockModel = createMockModel();
	registry = buildRegistry(mockModel);
	mockModel.reply("hello", fauxAssistantMessage("hi there"));
	mockModel.reply(
		"look it up",
		toolCall("lookup", {}),
		fauxAssistantMessage("here it is"),
	);
	mockModel.reply("slow", slowly(fauxAssistantMessage("word ".repeat(20))));
	mockModel.reply("draft first", fauxAssistantMessage("draft"));
	mockModel.reply("Try again.", fauxAssistantMessage("final"));
	mockModel.reply("stop here", toolCall("finish", {}));
});

describe("onAnswer", () => {
	test("gets the actor's context and each final answer", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const agent = client.agent.getOrCreate([key]);

		await agent.prompt("hello");
		await agent.prompt("look it up");

		await vi.waitFor(() => expect(answers.get(key)).toHaveLength(2));
		const [first, second] = answers.get(key) ?? [];
		expect(first?.text).toBe("hi there");
		// The tool-calling response is not a final answer.
		expect(second?.text).toBe("here it is");
		expect(first?.conversationId).toBe(second?.conversationId);
	});

	test("runs with an app default selection", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		await client.selectingAgent.getOrCreate([key]).prompt("hello");
		await vi.waitFor(() =>
			expect(answers.get(key)?.map((a) => a.text)).toEqual(["hi there"]),
		);
	});

	test("gets c.pi and the actor's typed state", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const agent = client.typedAgent.getOrCreate([key]);
		const root = await agent.harness.root();

		await agent.prompt("hello");

		await vi.waitFor(() =>
			expect(typedAnswers.get(key)).toEqual({ rootId: root.id, answered: 1 }),
		);
	});

	test("a failed delivery leaves the run answered and reaches onReport", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		failFor.add(key);
		const result = await client.agent.getOrCreate([key]).prompt("hello");
		expect(result).toMatchObject({ status: "done", text: "hi there" });
		await vi.waitFor(() =>
			expect(reports).toContainEqual(
				expect.objectContaining({
					kind: "extension_error",
					error: expect.objectContaining({ message: "delivery failed" }),
				}),
			),
		);
	});
});

describe("onAnswer with an onYield review", () => {
	test("delivers an answer the review lets stand", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const agent = client.reviewedAgent.getOrCreate([key]);

		expect(await agent.prompt("hello")).toMatchObject({
			status: "done",
			text: "hi there",
		});
		await agent.harness.waitForIdle();
		expect(answers.get(key)?.map((a) => a.text)).toEqual(["hi there"]);
	});

	test("delivers only the answer that stands after the review sends the agent back", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const agent = client.reviewedAgent.getOrCreate([key]);

		expect(await agent.prompt("draft first")).toMatchObject({
			status: "done",
			text: "final",
		});
		await agent.harness.waitForIdle();
		expect(answers.get(key)?.map((a) => a.text)).toEqual(["final"]);
	});
});

describe("onAnswer delivery", () => {
	test("a run a tool ends with terminate has no answer, so onAnswer is not called", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const agent = client.agent.getOrCreate([key]);

		await agent.prompt("stop here");
		await agent.harness.waitForIdle();
		expect(await agent.prompt("hello")).toMatchObject({ status: "done" });
		await agent.harness.waitForIdle();
		expect(answers.get(key)?.map((a) => a.text)).toEqual(["hi there"]);
	});

	test("an onAnswer that throws behind an onYield review is reported, and the next prompt still answers", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const agent = client.reviewedAgent.getOrCreate([key]);
		failFor.add(key);

		expect(await agent.prompt("hello")).toMatchObject({
			status: "done",
			text: "hi there",
		});
		await agent.harness.waitForIdle();
		expect(reports).toContainEqual(
			expect.objectContaining({
				kind: "extension_error",
				error: expect.objectContaining({ message: "delivery failed" }),
			}),
		);
		failFor.delete(key);
		expect(await agent.prompt("hello")).toMatchObject({ status: "done" });
		await agent.harness.waitForIdle();
		expect(answers.get(key)?.map((a) => a.text)).toEqual(["hi there"]);
	});

	test("prompt returns the answer while onAnswer still runs, and waitForIdle waits for onAnswer", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const gate = Promise.withResolvers<void>();
		gates.set(key, gate);
		const agent = client.gatedAgent.getOrCreate([key]);

		expect(await agent.prompt("hello")).toMatchObject({
			status: "done",
			text: "hi there",
		});
		expect(answers.get(key)).toBeUndefined();

		const idle = agent.harness.waitForIdle();
		gate.resolve();
		await idle;
		expect(answers.get(key)?.map((a) => a.text)).toEqual(["hi there"]);
	});
});

describe("submit", () => {
	test("returns before the run settles, and onAnswer delivers the answer", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const agent = client.agent.getOrCreate([key]);

		const { submissionId } = await agent.submit("slow");
		expect(answers.get(key)).toBeUndefined();
		expect(await agent.submission.wait(submissionId)).toMatchObject({
			status: "done",
		});
		await vi.waitFor(() => expect(answers.get(key)).toHaveLength(1));
	});

	test("a repeated requestId submits once", async (c) => {
		const { client } = await setupTest(c, registry);
		const key = randomUUID();
		const agent = client.agent.getOrCreate([key]);

		const first = await agent.submit("hello", { requestId: "sms-1" });
		const second = await agent.submit("hello", { requestId: "sms-1" });
		expect(second.submissionId).toBe(first.submissionId);
		await agent.submission.wait(first.submissionId);
		await agent.harness.waitForIdle();
		expect(answers.get(key)).toHaveLength(1);
	});
});
