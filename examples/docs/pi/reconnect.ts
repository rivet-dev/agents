import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import {
	ConversationTranscript,
	type ConversationView,
	type TranscriptItem,
} from "@earendil-works/pi-durable";
import type { PiViewFrame } from "@rivet-dev/pi";
import { createClient } from "rivetkit/client";
import type { registry } from "./server";

declare function render(items: readonly TranscriptItem[]): void;

const client = createClient<typeof registry>();
const conn = client.agent.getOrCreate(["user-123"]).connect();
const root = await conn.harness.root();

// Every entry this client has, across reconnects. It loads older ones through the entries action.
const transcript = new ConversationTranscript((query, limit) =>
	conn.conversation.entries(root.id, query, limit),
);

let view: ConversationView | undefined;
// Operations that arrive before the watch call returns.
let early: Op[] = [];

conn.on("pi.view", (frame) => {
	// RivetKit types event payloads as unknown, so name the frame's type.
	const { conversationId, value, ops = [] } = frame as PiViewFrame;
	if (conversationId !== root.id) return;
	if (value) view = value;
	else if (view) view = applyImmutable(view, ops);
	else return void early.push(...ops);
	render(transcript.merge(view).items);
});

// Runs on the first connect and on every reconnect. The first watch gets the
// newest 20 entries; a later one only what the client missed.
conn.onOpen(async () => {
	view = undefined;
	early = [];
	const { value } = await conn.conversation.watch(root.id, {
		min: 20,
		...transcript.resume,
	});
	view = applyImmutable(value, early);
	render(transcript.merge(view).items);
});