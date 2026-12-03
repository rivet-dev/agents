import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	type ConversationView,
	defineDoc,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { expect, test, vi } from "vitest";
import { type PiViewFrame, pi } from "../src/index.js";
import { createMockModel } from "./helpers/mock-model.js";

const Poison = defineDoc<{ value: string }>({
	kind: "app.poison",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ value: "" }),
	checkpointWhen: () => false,
});

const mock = createMockModel();
mock.reply("one", fauxAssistantMessage("answer one"));
mock.reply("two", fauxAssistantMessage("answer two"));
mock.reply("three", fauxAssistantMessage("answer three"));
mock.reply(
	"fail",
	fauxAssistantMessage("", {
		stopReason: "error",
		errorMessage: "overloaded_error: Overloaded",
	}),
);

const agent = pi({
	model: "mock/mock-model",
	providers: { mock: mock.providerConfig },
	apiKeys: { mock: "mock" },
	settings: { retry: { enabled: false } },
	documents: [Poison],
	actions: {
		// A commit storage rejects fails Pi Durable, which reopens from storage
		// and reattaches the stored watches of the connections still open.
		reopenAfterFailedCommit: async (c) => {
			await c.db.execute(
				`CREATE TRIGGER IF NOT EXISTS test_fail_poison BEFORE INSERT ON pi_documents
				 WHEN NEW.kind = '"app.poison"' BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END`,
			);
			try {
				await c.pi.commit(async (tx) => {
					(await tx.doc(Poison, ROOT_CONVERSATION_ID)).value = "x";
				}, BACKGROUND_CONTEXT);
			} catch {
				return "reopened";
			}
			return "committed";
		},
	},
});
const registry = setup({ use: { agent } });

/** A connection to a new agent whose root conversation has three answered prompts, with the frames it receives. */
async function withTranscript(
	c: Parameters<typeof setupTest>[0],
	name: string,
) {
	const { client } = await setupTest(c, registry);
	const conn = client.agent.getOrCreate([name, randomUUID()]).connect();
	const frames: PiViewFrame[] = [];
	// SAFETY: RivetKit types event payloads as unknown on the client, and pi() sends only PiViewFrame on pi.view.
	conn.on("pi.view", (frame) => void frames.push(frame as PiViewFrame));
	const root = await conn.harness.root();
	for (const content of ["one", "two", "three"]) {
		expect(await conn.prompt(content)).toMatchObject({ status: "done" });
	}
	const newest = (
		await conn.conversation.entries(root.id, { order: "descending" }, 3)
	).items.map((entry) => entry.id);
	return { conn, root, frames, newest };
}

/** The view of the `seq` 0 frame a reattach sends. */
async function reattached(frames: PiViewFrame[]): Promise<ConversationView> {
	let view: ConversationView | undefined;
	await vi.waitFor(() => {
		view = frames.find((frame) => frame.seq === 0)?.value;
		expect(view).toBeDefined();
	});
	return view as ConversationView;
}

test("a watch window bounds the first value to the newest entries", async (c) => {
	const { conn, root, newest } = await withTranscript(c, "window");

	const { value } = await conn.conversation.watch(root.id, { min: 2, max: 4 });
	expect(value.entries.map((entry) => entry.id)).toEqual(
		newest.slice(0, 2).reverse(),
	);
	await conn.dispose();
});

test("a watch window survives a reopen of Pi Durable: the fresh view the connection gets has the same bounds", async (c) => {
	const { conn, root, frames, newest } = await withTranscript(c, "survive");
	await conn.conversation.watch(root.id, { min: 2, max: 2 });

	frames.length = 0;
	expect(await conn.reopenAfterFailedCommit()).toBe("reopened");

	const view = await reattached(frames);
	expect(view.entries.map((entry) => entry.id)).toEqual(
		newest.slice(0, 2).reverse(),
	);
	await conn.dispose();
});

test("watching again with new bounds replaces the stored ones, so a reopen uses the new bounds", async (c) => {
	const { conn, root, frames, newest } = await withTranscript(c, "rewatch");
	await conn.conversation.watch(root.id, { min: 1, max: 1 });
	await conn.conversation.watch(root.id, { min: 3, max: 3 });

	frames.length = 0;
	expect(await conn.reopenAfterFailedCommit()).toBe("reopened");

	const view = await reattached(frames);
	expect(view.entries.map((entry) => entry.id)).toEqual([...newest].reverse());
	await conn.dispose();
});

test("a window Pi refuses rejects the watch, and no watch starts or comes back after a reopen", async (c) => {
	const { conn, root, frames } = await withTranscript(c, "bad-window");

	await expect(conn.conversation.watch(root.id, { min: 0 })).rejects.toThrow();
	expect(await conn.reopenAfterFailedCommit()).toBe("reopened");
	expect(await conn.prompt("one")).toMatchObject({ status: "done" });

	// A watch, live or brought back by the reopen, would have sent the run's frames by now.
	expect(frames).toEqual([]);
	await conn.dispose();
});

test("a window Pi refuses leaves the connection's active watch streaming with its stored bounds", async (c) => {
	const { conn, root, frames, newest } = await withTranscript(
		c,
		"bad-over-active",
	);
	await conn.conversation.watch(root.id, { min: 2, max: 4 });

	await expect(conn.conversation.watch(root.id, { min: 0 })).rejects.toThrow();
	frames.length = 0;
	expect(await conn.prompt("one")).toMatchObject({ status: "done" });
	await vi.waitFor(() =>
		expect(frames.some((frame) => frame.seq > 0)).toBe(true),
	);

	frames.length = 0;
	expect(await conn.reopenAfterFailedCommit()).toBe("reopened");
	const view = await reattached(frames);
	expect(view.entries).toHaveLength(2);
	expect(view.entries.map((entry) => entry.id)).not.toContain(newest[2]);
	await conn.dispose();
});

test("a watch from an entry starts there, and a reopen sends a fresh view with the stored bounds, not from that entry", async (c) => {
	const { conn, root, frames, newest } = await withTranscript(c, "from");

	const from = newest[2];
	const { value } = await conn.conversation.watch(root.id, {
		min: 1,
		max: 4,
		from,
	});
	expect(value.entries.map((entry) => entry.id)).toEqual([...newest].reverse());

	frames.length = 0;
	expect(await conn.reopenAfterFailedCommit()).toBe("reopened");
	const view = await reattached(frames);
	expect(view.entries.map((entry) => entry.id)).toEqual([newest[0]]);
	await conn.dispose();
});
