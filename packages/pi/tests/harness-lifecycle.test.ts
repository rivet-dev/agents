import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineTask,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { setup, UserError } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { expect, test, vi } from "vitest";
import { pi } from "../src/index.js";
import { createMockModel, toolCall } from "./helpers/mock-model.js";
import { createSleepCounter } from "./helpers/sleeps.js";

/** Resolves when `signal` aborts. */
function aborted(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (!signal || signal.aborted) return resolve();
		signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sleeps = createSleepCounter();

const Poison = defineDoc<{ value: string }>({
	kind: "app.poison",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ value: "" }),
	checkpointWhen: () => false,
});

const FAIL_POISON = `CREATE TRIGGER IF NOT EXISTS test_fail_poison BEFORE INSERT ON pi_documents
	WHEN NEW.kind = '"app.poison"' BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END`;

const mock = createMockModel();
mock.reply("say hello", fauxAssistantMessage("Hi there!"));
mock.reply(
	"run the step",
	toolCall("step", {}),
	fauxAssistantMessage("step finished"),
);
mock.reply(
	"poison with slow tool",
	fauxAssistantMessage(
		[
			{
				type: "toolCall",
				id: "call-poison",
				name: "poison_step",
				arguments: {},
			},
			{ type: "toolCall", id: "call-slow", name: "slow_step", arguments: {} },
		],
		{ stopReason: "toolUse" },
	),
	fauxAssistantMessage("both recovered"),
);
mock.reply(
	"flaky",
	fauxAssistantMessage("", {
		stopReason: "error",
		errorMessage: "overloaded_error: Overloaded",
	}),
	fauxAssistantMessage("recovered"),
);
const models = {
	model: "mock/mock-model",
	providers: { mock: mock.providerConfig },
	apiKeys: { mock: "mock" },
};

/** Runs of `step` in this process. Its first run lasts until the stop aborts it; a rerun waits for `releaseRerun`. */
let stepRuns = 0;
let releaseRerun = Promise.withResolvers<void>();

const partialOpen = pi({
	...models,
	registry: createRegistry(),
	// A short grace period, so a stop interrupts the running tool.
	options: { sleepGracePeriod: 1_000 },
	onSleep: sleeps.record,
	tools: {
		step: {
			description: "A step that runs until it is stopped",
			parameters: obj({}),
			replay: "safe",
			async execute(_c, _args, _api, context) {
				stepRuns += 1;
				if (stepRuns === 1) await aborted(context.abortSignal);
				else
					await Promise.race([
						releaseRerun.promise,
						aborted(context.abortSignal),
					]);
				context.abortSignal?.throwIfAborted();
				return { output: [{ type: "text", text: "step done" }] };
			},
		},
	},
	actions: {
		nap: (c) => {
			c.sleep();
		},
		// Opening Pi Durable reattaches stored watches from this table, so the next open fails after `Harness.open`.
		breakWatchTable: async (c) => {
			await c.db.execute(
				"ALTER TABLE pi_durable_watch RENAME TO test_watch_off",
			);
		},
		repairWatchTable: async (c) => {
			await c.db.execute(
				"ALTER TABLE test_watch_off RENAME TO pi_durable_watch",
			);
		},
	},
});

/** `pi.wake` schedules each sleep of a `farSleep` actor found, by actor key, in this process where the actors run. */
const wakesAtSleep = new Map<string, number[]>();

const farSleep = pi({
	...models,
	registry: createRegistry(),
	// The run's retry waits ten minutes, much longer than the test.
	settings: {
		retry: {
			enabled: true,
			maxRetries: 1,
			baseDelayMs: 600_000,
			maxAgentDelayMs: 600_000,
		},
	},
	options: { sleepTimeout: 500 },
	onSleep: async (c) => {
		const key = JSON.stringify(c.key);
		const wakes = (await c.schedule.list()).filter(
			(event) => event.action === "pi.wake",
		);
		wakesAtSleep.set(key, [...(wakesAtSleep.get(key) ?? []), wakes.length]);
		sleeps.record(c);
	},
});

/** What happened to a `drainFailure` actor in this process, in order. */
const drainEvents: ("wake" | "tool" | "sleep")[] = [];
let sleepStarted = Promise.withResolvers<void>();
let poisonAdmitted = false;

const drainFailure = pi({
	...models,
	registry: createRegistry(),
	documents: [Poison],
	options: { sleepGracePeriod: 4_000, sleepTimeout: 500 },
	onWake: () => {
		drainEvents.push("wake");
	},
	onSleep: () => {
		drainEvents.push("sleep");
		sleepStarted.resolve();
	},
	tools: {
		step: {
			description: "A step that runs until it is stopped",
			parameters: obj({}),
			replay: "safe",
			async execute(_c, _args, _api, context) {
				drainEvents.push("tool");
				if (drainEvents.filter((event) => event === "tool").length === 1)
					await aborted(context.abortSignal);
				context.abortSignal?.throwIfAborted();
				return { output: [{ type: "text", text: "step done" }] };
			},
		},
	},
	actions: {
		nap: (c) => {
			c.sleep();
		},
		failCommitsOfPoison: async (c) => {
			await c.db.execute(FAIL_POISON);
		},
		// Admitted before the sleep, so the drain waits for it. Its commit fails
		// once the sleep started, and it takes a moment to report the failure.
		writePoisonDuringSleep: async (c) => {
			poisonAdmitted = true;
			await sleepStarted.promise;
			await delay(100);
			try {
				await c.pi.commit(async (tx) => {
					(await tx.doc(Poison, ROOT_CONVERSATION_ID)).value = "x";
				}, BACKGROUND_CONTEXT);
			} catch (error) {
				await delay(1_500);
				throw error;
			}
		},
	},
});

/** What happened to a `workOnSleep` actor in this process, in order. */
const sleepWorkEvents: ("wake" | "tool" | "answer")[] = [];

const workOnSleep = pi({
	...models,
	registry: createRegistry(),
	// A short grace period, so the work outlasts the drain.
	options: { sleepTimeout: 500, sleepGracePeriod: 1_000 },
	onWake: () => {
		sleepWorkEvents.push("wake");
	},
	onSleep: async (c) => {
		if (sleepWorkEvents.includes("tool")) return;
		// The app starts work as the actor goes to sleep, such as a follow-up it owes.
		const root = await c.pi.root(BACKGROUND_CONTEXT);
		await root.submit(
			{ type: "input", content: "run the step" },
			BACKGROUND_CONTEXT,
		);
	},
	onAnswer: () => {
		sleepWorkEvents.push("answer");
	},
	tools: {
		step: {
			description: "A step that runs until it is stopped",
			parameters: obj({}),
			replay: "safe",
			async execute(_c, _args, _api, context) {
				sleepWorkEvents.push("tool");
				if (sleepWorkEvents.filter((event) => event === "tool").length === 1)
					await aborted(context.abortSignal);
				context.abortSignal?.throwIfAborted();
				return { output: [{ type: "text", text: "step done" }] };
			},
		},
	},
});

/** Holds the first sleep's drain until aborted, then finishes immediately on wake. */
let holdDrainRuns = 0;
const HoldDrainTask = defineTask<Record<string, never>, { phase: "run" }, null>(
	{
		name: "app.holdDrain",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (_task, runtime, context) => {
				holdDrainRuns += 1;
				if (holdDrainRuns === 1) {
					await aborted(context.abortSignal);
					context.abortSignal?.throwIfAborted();
				}
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: { status: "completed", result: null },
					}),
					context,
				);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				context,
			);
		},
	},
);

let earlySleepStartedAt: number | undefined;
const earlySleepAnswers: { text: string | undefined; at: number }[] = [];
const earlySleepRegistry = createRegistry();
earlySleepRegistry.install(
	defineExtension({ name: "holdDrain", tasks: [HoldDrainTask] }),
);

const earlySleepAtShutdown = pi({
	...models,
	registry: earlySleepRegistry,
	settings: {
		retry: {
			enabled: true,
			maxRetries: 1,
			baseDelayMs: 3_500,
			maxAgentDelayMs: 3_500,
		},
	},
	options: { sleepTimeout: 500, sleepGracePeriod: 2_000 },
	onSleep: async (c) => {
		if (earlySleepStartedAt !== undefined) return;
		earlySleepStartedAt = Date.now();
		const root = await c.pi.root(BACKGROUND_CONTEXT);
		await c.pi.commit(
			(tx) =>
				tx.createTask(
					HoldDrainTask,
					{},
					{
						ownership: { kind: "conversation" },
						conversationId: ROOT_CONVERSATION_ID,
					},
				),
			BACKGROUND_CONTEXT,
		);
		await root.submit({ type: "input", content: "flaky" }, BACKGROUND_CONTEXT);
		// Wait until the first model call has failed and scheduled its retry sleep.
		for (;;) {
			const { tasks } = await c.pi.inspect(BACKGROUND_CONTEXT);
			if (tasks.some((task) => task.state.kind === "sleeping")) break;
			await delay(20);
		}
	},
	onAnswer: (_c, answer) => {
		earlySleepAnswers.push({ text: answer.text, at: Date.now() });
	},
});

let promptTailLineHeld = Promise.withResolvers<void>();
let promptTailReleaseLine = Promise.withResolvers<void>();
let promptTailPromptConnected: PromiseWithResolvers<void> | undefined;
let promptTailSleepStarted = Promise.withResolvers<void>();

const promptTailSleep = pi({
	...models,
	registry: createRegistry(),
	options: { sleepGracePeriod: 10_000 },
	onConnect: () => {
		promptTailPromptConnected?.resolve();
	},
	onSleep: (c) => {
		promptTailSleepStarted.resolve();
		sleeps.record(c);
	},
	actions: {
		holdLine: async (c) => {
			await c.pi.commit(async () => {
				promptTailLineHeld.resolve();
				await promptTailReleaseLine.promise;
			}, BACKGROUND_CONTEXT);
		},
		nap: (c) => {
			c.sleep();
		},
	},
});

const appClose = pi({
	...models,
	registry: createRegistry(),
	actions: {
		closeHarness: async (c) => {
			await c.pi.close(BACKGROUND_CONTEXT);
		},
		closeAndReadPi: async (c) => {
			const closing = c.pi.close(BACKGROUND_CONTEXT);
			try {
				return Boolean(c.pi);
			} finally {
				await closing;
			}
		},
	},
});

let poisonStepRuns = 0;
let slowStepRuns = 0;
let slowStepAborted = Promise.withResolvers<void>();
let releaseSlowStep = Promise.withResolvers<void>();
const reopenReports: string[] = [];

const reopenAfterClosed = pi({
	...models,
	registry: createRegistry(),
	documents: [Poison],
	onReport: (report) => {
		reopenReports.push(report.kind);
	},
	tools: {
		poison_step: {
			description: "Triggers a storage failure on its first run",
			parameters: obj({}),
			replay: "safe",
			async execute(_c, _args, api, context) {
				poisonStepRuns += 1;
				if (poisonStepRuns === 1) {
					await api.commit(async (tx) => {
						(await tx.doc(Poison, api.conversationId)).value = "x";
					}, context);
				}
				return { output: [{ type: "text", text: "poison done" }] };
			},
		},
		slow_step: {
			description: "Holds the old harness close open until released",
			parameters: obj({}),
			replay: "safe",
			async execute(_c, _args, _api, context) {
				slowStepRuns += 1;
				if (slowStepRuns === 1) {
					await aborted(context.abortSignal);
					slowStepAborted.resolve();
					await releaseSlowStep.promise;
					context.abortSignal?.throwIfAborted();
				}
				return { output: [{ type: "text", text: "slow done" }] };
			},
		},
	},
	actions: {
		failCommitsOfPoison: async (c) => {
			await c.db.execute(FAIL_POISON);
		},
	},
});

const parkedAnswers: (string | undefined)[] = [];

const parkedPromptSleep = pi({
	...models,
	registry: createRegistry(),
	settings: {
		retry: {
			enabled: true,
			maxRetries: 1,
			baseDelayMs: 4_000,
			maxAgentDelayMs: 4_000,
		},
	},
	options: { sleepGracePeriod: 2_000 },
	onSleep: sleeps.record,
	onAnswer: (_c, answer) => {
		parkedAnswers.push(answer.text);
	},
	actions: {
		nap: (c) => {
			c.sleep();
		},
	},
});

// What `openHook` saw each time its harness opened.
const openHookRuns: { key: string; piError: string | undefined }[] = [];

const openHook = pi({
	...models,
	registry: createRegistry(),
	onHarnessOpen: async (c, harness) => {
		let piError: string | undefined;
		try {
			void c.pi;
		} catch (error) {
			piError = (error as Error).message;
		}
		// The new harness is usable by the initializer.
		await harness.inspect(BACKGROUND_CONTEXT);
		openHookRuns.push({ key: c.key.join("/"), piError });
	},
	actions: {
		closeHarness: async (c) => {
			await c.pi.close(BACKGROUND_CONTEXT);
		},
	},
});

let rejectWake = false;
let rejectingWakeCalls = 0;
let rejectingWakeStepRuns = 0;

const rejectingWake = pi({
	...models,
	registry: createRegistry(),
	options: { sleepGracePeriod: 1_000, sleepTimeout: 500 },
	onWake: () => {
		rejectingWakeCalls += 1;
		if (rejectWake) throw new UserError("wake init rejected");
	},
	onSleep: sleeps.record,
	tools: {
		step: {
			description: "A step that runs until it is stopped",
			parameters: obj({}),
			replay: "safe",
			async execute(_c, _args, _api, context) {
				rejectingWakeStepRuns += 1;
				if (rejectingWakeStepRuns === 1) {
					await aborted(context.abortSignal);
					context.abortSignal?.throwIfAborted();
				}
				return { output: [{ type: "text", text: "step done" }] };
			},
		},
	},
	actions: {
		nap: (c) => {
			c.sleep();
		},
	},
});

let rejectOpenHook = false;

const rejectingOpen = pi({
	...models,
	registry: createRegistry(),
	onHarnessOpen: async () => {
		if (rejectOpenHook) throw new UserError("init rejected");
	},
	actions: {
		closeHarness: async (c) => {
			await c.pi.close(BACKGROUND_CONTEXT);
		},
	},
});

const registry = setup({
	use: {
		partialOpen,
		openHook,
		rejectingOpen,
		rejectingWake,
		farSleep,
		drainFailure,
		workOnSleep,
		earlySleepAtShutdown,
		promptTailSleep,
		appClose,
		reopenAfterClosed,
		parkedPromptSleep,
	},
});

test("onHarnessOpen runs before the harness is available on wake and on every later open", async (c) => {
	openHookRuns.length = 0;
	const { client } = await setupTest(c, registry);
	const key = ["open-hook", randomUUID()];
	const handle = client.openHook.getOrCreate(key);
	const root = await handle.harness.root();
	expect(await handle.prompt("say hello")).toMatchObject({
		status: "done",
		text: "Hi there!",
	});
	expect(openHookRuns).toEqual([
		{
			key: key.join("/"),
			piError: "Pi Durable is opening; try again.",
		},
	]);

	// Closing from inside the app opens a new harness; the initializer runs first again.
	await handle.closeHarness();
	expect(await handle.harness.root()).toEqual(root);
	expect(openHookRuns).toHaveLength(2);
	expect(openHookRuns[1]).toEqual(openHookRuns[0]);
}, 60_000);

test("a rejecting onHarnessOpen fails the open and a later call can open the harness", async (c) => {
	rejectOpenHook = true;
	try {
		const { client } = await setupTest(c, registry);
		const handle = client.rejectingOpen.getOrCreate([
			"rejecting-open",
			randomUUID(),
		]);

		await expect(handle.harness.root()).rejects.toThrow("init rejected");

		rejectOpenHook = false;
		const root = await handle.harness.root();

		// A replacement harness after a failed session follows the same rule.
		rejectOpenHook = true;
		await handle.closeHarness();
		await expect(handle.harness.root()).rejects.toThrow("init rejected");
		rejectOpenHook = false;
		expect(await handle.harness.root()).toEqual(root);
	} finally {
		rejectOpenHook = false;
	}
}, 60_000);

test("a wake whose onWake rejects does not resume retained work", async (c) => {
	rejectWake = false;
	rejectingWakeCalls = 0;
	rejectingWakeStepRuns = 0;
	try {
		const { client } = await setupTest(c, registry);
		const key = ["rejecting-wake", randomUUID()];
		const handle = client.rejectingWake.getOrCreate(key);
		const root = await handle.harness.root();
		await handle.conversation.submit(root.id, {
			type: "input",
			content: "run the step",
		});
		await vi.waitFor(() => expect(rejectingWakeStepRuns).toBe(1));
		// Every wake from here calls onWake, which rejects.
		const callsBeforeWake = rejectingWakeCalls;
		rejectWake = true;
		// The actor sleeps and stops the running step; the run stays stored.
		await handle.nap();
		await sleeps.waitFor(key, 1);

		// The next wake rejects, and the retained step must not rerun.
		await handle.harness.inspect().catch(() => {});
		await vi.waitFor(() =>
			expect(rejectingWakeCalls).toBeGreaterThan(callsBeforeWake),
		);
		await delay(1_500);
		expect(rejectingWakeStepRuns).toBe(1);
	} finally {
		rejectWake = false;
	}
}, 60_000);

test("a wake whose open fails after Pi Durable opened never runs the interrupted work in two harnesses", async (c) => {
	const { client } = await setupTest(c, registry);
	const key = ["partial-open", randomUUID()];
	const handle = client.partialOpen.getOrCreate(key);
	const root = await handle.harness.root();
	const submission = await handle.conversation.submit(root.id, {
		type: "input",
		content: "run the step",
	});
	await vi.waitFor(() => expect(stepRuns).toBe(1));
	await handle.breakWatchTable();
	await handle.nap();
	await sleeps.waitFor(key, 1);

	// Wakes the actor. Its open and the action's own open both fail after `Harness.open`.
	await handle.repairWatchTable();
	// Opens Pi Durable, which resumes the interrupted run.
	await handle.harness.inspect();
	await vi.waitFor(() => expect(stepRuns).toBeGreaterThanOrEqual(2), {
		timeout: 10_000,
	});
	// A second harness would rerun the step in this time too.
	await delay(1_500);
	expect(stepRuns).toBe(2);

	releaseRerun.resolve();
	expect(await handle.submission.wait(submission.id)).toMatchObject({
		status: "done",
	});
	const { messages } = await handle.conversation.context(root.id);
	expect(
		messages.filter((message) => message.role === "toolResult"),
	).toMatchObject([{ isError: false }]);
	expect(stepRuns).toBe(2);
	releaseRerun = Promise.withResolvers();
}, 60_000);

test("an actor that sleeps and wakes many times while a long Pi sleep is pending keeps one pi.wake", async (c) => {
	const { client } = await setupTest(c, registry);
	const key = ["far-sleep", randomUUID()];
	const handle = client.farSleep.getOrCreate(key);
	const root = await handle.harness.root();
	await handle.conversation.submit(root.id, {
		type: "input",
		content: "flaky",
	});
	await vi.waitFor(async () => {
		const { tasks } = await handle.harness.inspect();
		expect(tasks.some((task) => task.state.kind === "sleeping")).toBe(true);
	});

	for (let cycle = 1; cycle <= 4; cycle++) {
		await sleeps.waitFor(key, cycle);
		// Wakes the actor, which goes back to sleep once idle.
		await handle.harness.usage();
	}
	expect(wakesAtSleep.get(JSON.stringify(key))).toEqual([1, 1, 1, 1]);
}, 60_000);

test("a storage failure while a sleep drains never leaves a harness running the actor's work after it stopped", async (c) => {
	const { client } = await setupTest(c, registry);
	const handle = client.drainFailure.getOrCreate([
		"drain-failure",
		randomUUID(),
	]);
	const root = await handle.harness.root();
	await handle.failCommitsOfPoison();
	const submission = await handle.conversation.submit(root.id, {
		type: "input",
		content: "run the step",
	});
	await vi.waitFor(() => expect(drainEvents).toEqual(["wake", "tool"]));

	const poisoned = handle.writePoisonDuringSleep();
	await vi.waitFor(() => expect(poisonAdmitted).toBe(true));
	await handle.nap();
	await expect(poisoned).rejects.toThrow();

	// Call nothing: the recovery wake resumes the run in a new generation.
	await vi.waitFor(
		() =>
			expect(drainEvents.filter((event) => event === "tool")).toHaveLength(2),
		{ timeout: 45_000, interval: 250 },
	);
	expect(drainEvents.slice(0, 5)).toEqual([
		"wake",
		"tool",
		"sleep",
		"wake",
		"tool",
	]);
	expect(await handle.submission.wait(submission.id)).toMatchObject({
		status: "done",
	});
	sleepStarted = Promise.withResolvers();
}, 90_000);

test("work the app starts in onSleep that outlasts the drain finishes by itself after the actor wakes, with no call", async (c) => {
	const { client } = await setupTest(c, registry);
	// Wakes the actor; it goes to sleep once idle, and its onSleep starts the work.
	await client.workOnSleep
		.getOrCreate(["work-on-sleep", randomUUID()])
		.harness.root();

	await vi.waitFor(() => expect(sleepWorkEvents).toContain("answer"), {
		timeout: 45_000,
		interval: 250,
	});
	expect(sleepWorkEvents).toEqual(["wake", "tool", "wake", "tool", "answer"]);
}, 60_000);

test("a sleep with both active work and an earlier Pi sleep wakes on the earlier sleep, well before the recovery wake", async (c) => {
	const { client } = await setupTest(c, registry);
	// Wakes the actor; it goes to sleep once idle, and onSleep starts both active work and a short retry sleep.
	await client.earlySleepAtShutdown
		.getOrCreate(["early-sleep", randomUUID()])
		.harness.root();

	await vi.waitFor(() => expect(earlySleepStartedAt).toBeDefined(), {
		timeout: 10_000,
		interval: 50,
	});
	await vi.waitFor(
		() =>
			expect(earlySleepAnswers.map((answer) => answer.text)).toEqual([
				"recovered",
			]),
		{ timeout: 10_000, interval: 100 },
	);
	expect(
		(earlySleepAnswers[0]?.at ?? Number.POSITIVE_INFINITY) -
			(earlySleepStartedAt ?? 0),
	).toBeLessThan(10_000);
}, 60_000);

test("a client gets prompt's answer even when the actor starts sleeping while the run is finishing", async (c) => {
	promptTailLineHeld = Promise.withResolvers();
	promptTailReleaseLine = Promise.withResolvers();
	promptTailPromptConnected = undefined;
	promptTailSleepStarted = Promise.withResolvers();

	const { client } = await setupTest(c, registry);
	const key = ["prompt-tail-sleep", randomUUID()];
	const handle = client.promptTailSleep.getOrCreate(key);
	const requestId = randomUUID();
	expect(await handle.prompt("say hello", { requestId })).toMatchObject({
		status: "done",
		text: "Hi there!",
	});
	// Sleep and wake into a fresh harness so the submission is read from storage rather than memory.
	await handle.nap();
	await sleeps.waitFor(key, 1);
	promptTailSleepStarted = Promise.withResolvers();

	const holding = handle.holdLine();
	await promptTailLineHeld.promise;
	promptTailPromptConnected = Promise.withResolvers();
	const prompted = handle.prompt("say hello", { requestId });
	await promptTailPromptConnected.promise;
	await handle.nap();
	await promptTailSleepStarted.promise;
	promptTailReleaseLine.resolve();
	await holding;

	expect(await prompted).toMatchObject({
		status: "done",
		text: "Hi there!",
	});
	await sleeps.waitFor(key, 2);
}, 60_000);

test("an app action calling c.pi.close() reopens the harness from storage and the next action succeeds", async (c) => {
	const { client } = await setupTest(c, registry);
	const handle = client.appClose.getOrCreate(["app-close", randomUUID()]);
	const root = await handle.harness.root();
	expect(await handle.prompt("say hello")).toMatchObject({
		status: "done",
		text: "Hi there!",
	});

	await handle.closeHarness();

	expect(await handle.prompt("say hello")).toMatchObject({
		status: "done",
		text: "Hi there!",
	});
	const { messages } = await handle.conversation.context(root.id);
	expect(messages.filter((m) => m.role === "assistant")).toHaveLength(2);
}, 60_000);

test("reading c.pi while the harness is reopening throws that Pi Durable is opening", async (c) => {
	const { client } = await setupTest(c, registry);
	const handle = client.appClose.getOrCreate(["read-opening", randomUUID()]);
	await handle.harness.root();

	await expect(handle.closeAndReadPi()).rejects.toMatchObject({
		group: "user",
		message: "Pi Durable is opening; try again.",
	});
	expect(await handle.prompt("say hello")).toMatchObject({
		status: "done",
		text: "Hi there!",
	});
}, 60_000);

test("a failed commit reopens only after the old harness closes and still reports to onReport", async (c) => {
	poisonStepRuns = 0;
	slowStepRuns = 0;
	slowStepAborted = Promise.withResolvers();
	releaseSlowStep = Promise.withResolvers();
	reopenReports.length = 0;

	const { client } = await setupTest(c, registry);
	const handle = client.reopenAfterClosed.getOrCreate([
		"reopen-after-closed",
		randomUUID(),
	]);
	const root = await handle.harness.root();
	await handle.failCommitsOfPoison();
	const submission = await handle.conversation.submit(root.id, {
		type: "input",
		content: "poison with slow tool",
	});

	// poison_step fails the Session; slow_step receives abort and holds the old harness's `closed` open.
	await slowStepAborted.promise;
	expect(reopenReports).toContain("storage_failed");
	// Start a call while the old harness is still closing; it must wait for the reopen instead of failing.
	const nextRoot = handle.harness.root();
	expect(poisonStepRuns).toBe(1);
	expect(slowStepRuns).toBe(1);

	releaseSlowStep.resolve();
	expect(await nextRoot).toEqual(root);
	await vi.waitFor(
		() => {
			expect(poisonStepRuns).toBe(2);
			expect(slowStepRuns).toBe(2);
		},
		{ timeout: 10_000 },
	);
	expect(await handle.submission.wait(submission.id)).toMatchObject({
		status: "done",
	});
}, 60_000);

test("a prompt waiting on a sleeping run rejects when the actor sleeps, and the run finishes after wake", async (c) => {
	parkedAnswers.length = 0;

	const { client } = await setupTest(c, registry);
	const key = ["parked-prompt-sleep", randomUUID()];
	const handle = client.parkedPromptSleep.getOrCreate(key);

	const prompted = handle.prompt("flaky");
	await vi.waitFor(async () => {
		const { tasks } = await handle.harness.inspect();
		expect(tasks.some((task) => task.state.kind === "sleeping")).toBe(true);
	});

	await handle.nap();
	await expect(prompted).rejects.toMatchObject({
		group: "user",
		message: "Pi Durable is closed because the actor is going to sleep.",
	});

	await sleeps.waitFor(key, 1);
	await vi.waitFor(() => expect(parkedAnswers).toEqual(["recovered"]), {
		timeout: 20_000,
		interval: 100,
	});
}, 60_000);
