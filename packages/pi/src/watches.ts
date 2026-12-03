import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isReplace, type Op } from "@earendil-works/chord/delta";
import type {
	ConversationDocToken,
	ConversationId,
	ConversationView,
	ConversationWindow,
	Harness,
	JsonObject,
	TaskGraph,
	WatchHandle,
} from "@earendil-works/pi-durable";
import type { PiContext } from "./runtime.js";
import {
	deleteConnectionWatches,
	deleteWatch,
	loadWatches,
	saveWatch,
	type WatchSpec,
} from "./storage.js";

/**
 * `seq` 0 carries the view; later frames carry Chord operations. `value.entries`
 * holds the newest entries, not the whole transcript. Page older ones with
 * `conversation.entries`.
 */
export type PiViewFrame = {
	conversationId: ConversationId;
	seq: number;
	value?: ConversationView;
	ops?: readonly Op[];
};
/** `seq` 0 carries the whole graph; later frames carry Chord operations. */
export type PiTaskGraphFrame = {
	seq: number;
	value?: TaskGraph;
	ops?: readonly Op[];
};
/**
 * Every frame carries the document's whole value. `null` means the document
 * does not exist: it was retired, or, in a `seq` 0 frame, it was never created.
 */
export type PiDocFrame = {
	kind: string;
	conversationId: ConversationId;
	seq: number;
	value: JsonObject | null;
};

/**
 * Events a watching connection receives. `seq` counts frames per watch: the
 * action's result is frame 0, and later frames count from 1. A frame with
 * `seq` 0 replaces everything the client had, as after a reattach on wake. A
 * client that sees a gap calls the watch action again.
 */
export type PiWatchEvents = {
	"pi.view": PiViewFrame;
	"pi.taskGraph": PiTaskGraphFrame;
	"pi.doc": PiDocFrame;
};

type ActiveWatch = { stop(): Promise<void> };

/** The open Pi watches of this actor generation. */
export type ConnectionWatches = {
	/** Open watches by connection id and watch key. */
	byConnection: Map<string, Map<string, ActiveWatch>>;
	/** Watch changes run one at a time, so overlapping calls cannot leave a stream that nothing stops. */
	queue: Promise<unknown>;
};

export function createConnectionWatches(): ConnectionWatches {
	return { byConnection: new Map(), queue: Promise.resolve() };
}

function serially<T>(
	watches: ConnectionWatches,
	change: () => Promise<T>,
): Promise<T> {
	const run = watches.queue.then(change);
	watches.queue = run.catch(() => {});
	return run;
}

type Documents = ReadonlyMap<string, ConversationDocToken<any>>;

function watchKey(spec: WatchSpec): string {
	switch (spec.kind) {
		case "view":
			return `${spec.kind}:${spec.conversationId}`;
		case "taskGraph":
			return spec.kind;
		case "doc":
			return `doc:${spec.conversationId}:${spec.docKind}`;
	}
}

/**
 * Starts a watch for a connection, stored so it comes back after sleep, and
 * returns the value it starts from. Watching the same thing again restarts
 * it with a fresh value and replaces the stored spec. `window` is the first
 * value's window. `requireTarget` runs in the queue too, so a watch and an
 * unwatch take effect in the order they reach this queue. A watch Pi refuses,
 * such as for a bad window, is not stored, and the one before it keeps going.
 */
export async function watch(
	actor: PiContext,
	watches: ConnectionWatches,
	harness: Harness,
	documents: Documents,
	connId: string,
	spec: WatchSpec,
	requireTarget: () => Promise<void>,
	window?: ConversationWindow,
): Promise<unknown> {
	const key = watchKey(spec);
	return serially(watches, async () => {
		await requireTarget();
		const initial = await attach(
			actor,
			watches,
			harness,
			documents,
			connId,
			key,
			spec,
			false,
			window,
		);
		try {
			await saveWatch(actor.db, { connId, key, spec });
		} catch (error) {
			const active = watches.byConnection.get(connId)?.get(key);
			watches.byConnection.get(connId)?.delete(key);
			await active?.stop();
			throw error;
		}
		return initial;
	});
}

export async function unwatch(
	actor: PiContext,
	watches: ConnectionWatches,
	connId: string,
	spec: WatchSpec,
): Promise<void> {
	const key = watchKey(spec);
	await serially(watches, async () => {
		const active = watches.byConnection.get(connId)?.get(key);
		watches.byConnection.get(connId)?.delete(key);
		await active?.stop();
		await deleteWatch(actor.db, connId, key);
	});
}

/** Ends every watch of a connection that left. */
export async function unwatchConnection(
	actor: PiContext,
	watches: ConnectionWatches,
	connId: string,
): Promise<void> {
	await serially(watches, async () => {
		const active = [...(watches.byConnection.get(connId)?.values() ?? [])];
		watches.byConnection.delete(connId);
		await Promise.all(active.map((watch) => watch.stop()));
		await deleteConnectionWatches(actor.db, connId);
	});
}

/** Ends every watch of this generation, without forgetting them. Called when the harness closes. */
export async function stopAllWatches(
	watches: ConnectionWatches,
): Promise<void> {
	await serially(watches, async () => {
		const active = [...watches.byConnection.values()].flatMap((byKey) => [
			...byKey.values(),
		]);
		watches.byConnection.clear();
		await Promise.all(active.map((watch) => watch.stop()));
	});
}

/**
 * Restarts the stored watches of connections that are still open, after wake
 * or a reopen. Each sends its whole value as a `seq` 0 frame. Watches of
 * connections that are gone are forgotten.
 */
export async function reattachWatches(
	actor: PiContext,
	watches: ConnectionWatches,
	harness: Harness,
	documents: Documents,
): Promise<void> {
	await serially(watches, async () => {
		const open = new Set(actor.conns.keys());
		for (const stored of await loadWatches(actor.db)) {
			if (!open.has(stored.connId) || stored.spec.kind === "events") {
				await deleteWatch(actor.db, stored.connId, stored.key);
				continue;
			}
			try {
				await attach(
					actor,
					watches,
					harness,
					documents,
					stored.connId,
					stored.key,
					stored.spec,
					true,
				);
			} catch (error) {
				actor.log.warn({
					msg: "pi durable could not reattach a watch after wake",
					connId: stored.connId,
					watch: stored.key,
					error,
				});
			}
		}
	});
}

async function attach(
	actor: PiContext,
	watches: ConnectionWatches,
	harness: Harness,
	documents: Documents,
	connId: string,
	key: string,
	spec: WatchSpec,
	resend: boolean,
	window?: ConversationWindow,
): Promise<unknown> {
	let seq = 0;
	let active: ActiveWatch | undefined;
	const send = <K extends keyof PiWatchEvents>(
		name: K,
		frame: Omit<PiWatchEvents[K], "seq">,
	) => {
		const conn = actor.conns.get(connId);
		if (!conn) {
			void active?.stop();
			return;
		}
		conn.send(name, { ...frame, seq: seq++ });
	};
	// Started before the watch it replaces stops, so a watch Pi refuses leaves that one running.
	const started = await start(
		actor.log,
		harness,
		documents,
		spec,
		send,
		resend,
		window,
	);
	active = started;
	if (!resend) seq = 1;
	const byKey =
		watches.byConnection.get(connId) ?? new Map<string, ActiveWatch>();
	watches.byConnection.set(connId, byKey);
	await byKey.get(key)?.stop();
	byKey.set(key, started);
	return started.initial;
}

type Send = <K extends keyof PiWatchEvents>(
	name: K,
	frame: Omit<PiWatchEvents[K], "seq">,
) => void;

/** Starts the Pi watch. With `resend`, the initial value goes out as the first frame. */
async function start(
	log: PiContext["log"],
	harness: Harness,
	documents: Documents,
	spec: WatchSpec,
	send: Send,
	resend: boolean,
	window: ConversationWindow | undefined,
): Promise<ActiveWatch & { initial: unknown }> {
	const context = BACKGROUND_CONTEXT;
	switch (spec.kind) {
		case "view": {
			const conversationId = spec.conversationId;
			const conversation = await harness.conversation(conversationId, context);
			if (!conversation)
				throw new Error(`conversation ${conversationId} does not exist`);
			// A reattach has no `window`, so it keeps the stored bounds.
			const view = await conversation.watch(context, window ?? spec.window);
			if (resend) send("pi.view", { conversationId, value: view.value });
			view.start(async (call) => {
				if (call.kind === "value")
					send("pi.view", { conversationId, ops: call.ops });
			});
			return {
				initial: { value: view.value },
				stop: async () => void (await view.stop()),
			};
		}
		case "taskGraph": {
			const graph = await harness.watchTaskGraph(context);
			if (resend) send("pi.taskGraph", { value: graph.value });
			graph.start(async (call) => {
				if (call.kind === "value") send("pi.taskGraph", { ops: call.ops });
			});
			return {
				initial: { value: graph.value },
				stop: async () => void (await graph.stop()),
			};
		}
		case "doc":
			return startDoc(log, harness, documents, spec, send, resend);
	}
}

/**
 * Pi's `watchDoc` never creates a document. While the document does not exist,
 * the watch attaches when a commit creates it, and its value is the next frame.
 * Once attached, the watch follows the document through retirements.
 */
async function startDoc(
	log: PiContext["log"],
	harness: Harness,
	documents: Documents,
	spec: Extract<WatchSpec, { kind: "doc" }>,
	send: Send,
	resend: boolean,
): Promise<ActiveWatch & { initial: unknown }> {
	const token = documents.get(spec.docKind);
	if (!token)
		throw new Error(
			`document ${spec.docKind} is not listed in pi({ documents })`,
		);
	const { docKind: kind, conversationId } = spec;
	let docWatch: WatchHandle<Readonly<JsonObject>> | undefined;
	let observation: { detach(): void } | undefined;
	let stopped = false;

	const follow = (
		handle: WatchHandle<Readonly<JsonObject>>,
		sendFirst: boolean,
	) => {
		docWatch = handle;
		if (sendFirst)
			send("pi.doc", { kind, conversationId, value: handle.value });
		handle.start(async (call) => {
			if (call.kind !== "value") return;
			// A retirement keeps the last value and adds no ops. A later document at this address arrives as a root replacement.
			const retired = call.retired && !call.ops.some(isReplace);
			send("pi.doc", {
				kind,
				conversationId,
				value: retired ? null : call.value,
			});
		});
	};

	const awaitCreation = () => {
		let attaching = false;
		const attachCreated = async () => {
			try {
				const handle = await harness.watchDoc(
					token,
					conversationId,
					BACKGROUND_CONTEXT,
				);
				if (stopped) {
					await handle?.stop();
					return;
				}
				if (!handle) {
					attaching = false;
					return;
				}
				observation?.detach();
				observation = undefined;
				follow(handle, true);
			} catch (error) {
				// The next write to the document tries again.
				attaching = false;
				log.warn({
					msg: "pi durable could not attach a document watch",
					kind,
					conversationId,
					error,
				});
			}
		};
		observation = harness.observeCommits({
			advance: (publication) => {
				const created = publication.changes.some(
					(change) =>
						change.type === "document" &&
						change.kind === "change" &&
						change.record.kind === kind &&
						change.conversationId === conversationId,
				);
				if (!created || attaching) return;
				attaching = true;
				// Commit observers must not call Pi Durable, so the watch attaches after this returns.
				queueMicrotask(() => void attachCreated());
			},
			end: () => {},
		});
	};

	const existing = await harness.watchDoc(
		token,
		conversationId,
		BACKGROUND_CONTEXT,
	);
	if (existing) {
		follow(existing, resend);
	} else {
		if (resend) send("pi.doc", { kind, conversationId, value: null });
		awaitCreation();
	}
	return {
		initial: { value: existing?.value },
		stop: async () => {
			stopped = true;
			observation?.detach();
			await docWatch?.stop();
		},
	};
}
