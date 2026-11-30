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
import { setup } from "rivetkit";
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
mock.reply(
	"run the step",
	toolCall("step", {}),
	fauxAssistantMessage("step finished"),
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

const registry = setup({
	use: {
		partialOpen,
		farSleep,
		drainFailure,
		workOnSleep,
		earlySleepAtShutdown,
	},
});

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
