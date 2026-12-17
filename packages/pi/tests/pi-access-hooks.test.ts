import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { defineDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { expect, test, vi } from "vitest";
import { pi } from "../src/index.js";
import { createMockModel, toolCall } from "./helpers/mock-model.js";

/** What each hook read from `c.pi`, by actor key, in this process where the actors run. */
const seen = new Map<string, Record<string, string>>();
const record = (key: string[], hook: string, value: string) => {
	const id = key.join("/");
	seen.set(id, { ...seen.get(id), [hook]: value });
};

const agent = pi({
	createVars: () => ({ count: 0 }),
	run: async (c) => {
		record(c.key, "run", String((await c.pi.root(BACKGROUND_CONTEXT)).id));
	},
	onBeforeActionResponse: async (c, name, _args, output) => {
		if (name !== "bump") return output;
		const root = await c.pi.root(BACKGROUND_CONTEXT);
		return { ...(output as object), rootId: root.id } as typeof output;
	},
	onRequest: async (c) =>
		new Response(String((await c.pi.root(BACKGROUND_CONTEXT)).id)),
	onWebSocket: async (c, websocket) => {
		const root = await c.pi.root(BACKGROUND_CONTEXT);
		websocket.send(String(root.id));
	},
	actions: {
		bump: (c) => {
			c.vars.count += 1;
			return { count: c.vars.count };
		},
	},
});

/** Its `run` lasts until Pi Durable closes, like a loop that waits on Pi. */
const waiting = pi({
	createVars: () => ({ generation: randomUUID() }),
	// Long enough that a sleep held to the drain deadline (45 s here) shows.
	options: { sleepGracePeriod: 60_000 },
	run: async (c) => {
		await new Promise<void>((resolve) => c.pi.subscribeClose(() => resolve()));
	},
	actions: {
		generation: (c) => c.vars.generation,
		nap: (c) => {
			c.sleep();
		},
	},
});

const SocketTodos = defineDoc<{ items: string[] }>({
	kind: "app.socketTodos",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ items: [] }),
	checkpointWhen: () => false,
});

/** Resolves once a socket message's work has started. */
let socketWorkStarted = Promise.withResolvers<void>();
/** Holds a socket message's work until the actor is going to sleep. */
let finishSocketWork = Promise.withResolvers<void>();

/**
 * Each message on its raw WebSocket adds a todo through `c.pi`, as an action
 * would. Path `/listener` handles it with `addEventListener`, `/onmessage`
 * with `onmessage`. A listener the app removed must not add one.
 */
const socketTodos = pi({
	documents: [SocketTodos],
	onSleep: () => {
		// Long enough for a sleep that does not wait for the message to close Pi Durable first.
		setTimeout(() => finishSocketWork.resolve(), 1_000);
	},
	onWebSocket: (c, websocket) => {
		const addTodo = async (item: string) => {
			const root = await c.pi.root(BACKGROUND_CONTEXT);
			await root.commit(async (tx) => {
				(await tx.doc(SocketTodos, root.id)).items.push(item);
			}, BACKGROUND_CONTEXT);
		};
		const onMessage = async (event: { data: unknown }) => {
			socketWorkStarted.resolve();
			await finishSocketWork.promise;
			await addTodo(String(event.data));
		};
		const removed = () => addTodo("removed listener ran");
		websocket.addEventListener("message", removed);
		websocket.removeEventListener("message", removed);
		if (new URL(c.request?.url ?? "http://actor/").pathname === "/onmessage") {
			websocket.onmessage = onMessage;
			if (websocket.onmessage !== onMessage) {
				websocket.close(1011, "onmessage reads back another function");
			}
		} else {
			websocket.addEventListener("message", onMessage);
		}
	},
	actions: {
		nap: (c) => {
			c.sleep();
		},
	},
});

const mock = createMockModel();
mock.reply("work", toolCall("stuck", {}), fauxAssistantMessage("done"));

/** Resolves once the tool `stuck` runs. */
let toolStarted = Promise.withResolvers<void>();
/** Ends `stuck`, which ignores its abort. Pi Durable cannot reopen before that. */
let finishTool = Promise.withResolvers<void>();

/** Its storage rejects the todo "bad", which makes Pi Durable reopen. */
const reopening = pi({
	model: "mock/mock-model",
	providers: { mock: mock.providerConfig },
	apiKeys: { mock: "mock" },
	documents: [SocketTodos],
	tools: {
		stuck: {
			description: "Runs until the test ends it",
			parameters: obj({}),
			replay: "safe",
			execute: async () => {
				toolStarted.resolve();
				await finishTool.promise;
				return { output: [{ type: "text", text: "finished" }] };
			},
		},
	},
	onWebSocket: (c, websocket) => {
		websocket.addEventListener("message", async (event) => {
			const item = String(event.data);
			try {
				const root = await c.pi.root(BACKGROUND_CONTEXT);
				await root.commit(async (tx) => {
					(await tx.doc(SocketTodos, root.id)).items.push(item);
				}, BACKGROUND_CONTEXT);
				websocket.send(`saved ${item}`);
			} catch (error) {
				websocket.send(`${item} failed: ${(error as Error).message}`);
			}
		});
	},
	actions: {
		rejectBadTodos: async (c) => {
			await c.db.execute(
				`CREATE TRIGGER test_reject_bad BEFORE INSERT ON pi_document_revisions
				 WHEN NEW.content LIKE '%"bad"%'
				 BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END`,
			);
		},
		work: async (c) => {
			const root = await c.pi.conversation(
				ROOT_CONVERSATION_ID,
				BACKGROUND_CONTEXT,
			);
			await root!.submit(
				{ type: "input", content: "work" },
				BACKGROUND_CONTEXT,
			);
		},
	},
});

const registry = setup({ use: { agent, waiting, socketTodos, reopening } });

test("run, onBeforeActionResponse, onRequest, and onWebSocket get c.pi", async (c) => {
	const { client } = await setupTest(c, registry);
	const key = ["hooks", randomUUID()];
	const handle = client.agent.getOrCreate(key);
	const rootId = (await handle.harness.root()).id;

	expect(await handle.bump()).toEqual({ count: 1, rootId });
	expect(await (await handle.fetch("/root")).text()).toBe(String(rootId));
	const websocket = await handle.webSocket("/root");
	const message = await new Promise<string>((resolve, reject) => {
		websocket.addEventListener("message", (event: { data: unknown }) =>
			resolve(String(event.data)),
		);
		websocket.addEventListener("close", () =>
			reject(new Error("the socket closed before onWebSocket sent")),
		);
	});
	websocket.close();
	expect(message).toBe(String(rootId));

	await vi.waitFor(() =>
		expect(seen.get(key.join("/"))).toEqual({ run: String(rootId) }),
	);
});

test.for(["/listener", "/onmessage"])(
	"a sleep waits for the work a raw WebSocket message started on %s, so its commit lands",
	{ timeout: 60_000 },
	async (path, c) => {
		socketWorkStarted = Promise.withResolvers();
		finishSocketWork = Promise.withResolvers();
		const { client } = await setupTest(c, registry);
		const handle = client.socketTodos.getOrCreate([
			"socket-todos",
			randomUUID(),
		]);
		const root = await handle.harness.root();

		const websocket = await handle.webSocket(path);
		await new Promise((resolve) =>
			websocket.addEventListener("open", resolve, { once: true }),
		);
		websocket.send("buy milk");
		await socketWorkStarted.promise;
		await handle.nap();

		// A read wakes the actor again once the sleep finished.
		await vi.waitFor(
			async () =>
				expect(
					await handle.harness.snapshot("app.socketTodos", root.id),
				).toEqual({ items: ["buy milk"] }),
			{ timeout: 20_000, interval: 250 },
		);
	},
);

test("raw WebSocket messages that arrive while Pi reopens after a failed commit are handled in order once it opened", async (c) => {
	toolStarted = Promise.withResolvers();
	finishTool = Promise.withResolvers();
	const { client } = await setupTest(c, registry);
	const handle = client.reopening.getOrCreate(["reopening", randomUUID()]);
	const root = await handle.harness.root();
	await handle.rejectBadTodos();
	const websocket = await handle.webSocket("/");
	const replies: string[] = [];
	websocket.addEventListener("message", (event: { data: unknown }) =>
		replies.push(String(event.data)),
	);
	await new Promise((resolve) =>
		websocket.addEventListener("open", resolve, { once: true }),
	);
	await handle.work();
	await toolStarted.promise;

	websocket.send("bad");
	await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 10_000 });
	expect(replies[0]).toMatch(/^bad failed/);
	websocket.send("buy milk");
	websocket.send("buy eggs");
	// Long enough for both to run, and fail, if they do not wait for the reopen.
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	finishTool.resolve();

	await vi.waitFor(() => expect(replies).toHaveLength(3), { timeout: 20_000 });
	expect(replies.slice(1)).toEqual(["saved buy milk", "saved buy eggs"]);
	expect(await handle.harness.snapshot("app.socketTodos", root.id)).toEqual({
		items: ["buy milk", "buy eggs"],
	});
});

test("a run that waits on Pi does not hold a sleep until the drain deadline", async (c) => {
	const { client } = await setupTest(c, registry);
	const handle = client.waiting.getOrCreate(["waiting", randomUUID()]);
	const before = await handle.generation();

	await handle.nap();
	// A new generation answers once the old one stopped. Pi has no work left, so
	// the stop needs only the close, not the drain's 45 seconds.
	await vi.waitFor(
		async () => expect(await handle.generation()).not.toBe(before),
		{ timeout: 30_000, interval: 250 },
	);
}, 60_000);
