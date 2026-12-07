import { applyImmutable } from "@earendil-works/chord/delta";
import { contentText } from "@earendil-works/pi-ai";
import type { LiveState } from "@earendil-works/pi-durable";
import type { PiViewFrame } from "@rivet-dev/pi";
import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();
const conn = client.agent.getOrCreate(["user-123"]).connect();

// Watch the conversation. Each change then arrives as a `pi.view` event.
const root = await conn.harness.root();
let { value: view } = await conn.conversation.watch(root.id);

conn.on("pi.view", (frame) => {
	const { value, ops = [] } = frame as PiViewFrame;
	view = value ?? applyImmutable(view, ops);

	// The answer the model is writing right now.
	const partial = (view.docs["pi.live"] as LiveState).generation?.message;
	if (partial) console.log(contentText(partial.content, ""));
});

await conn.prompt("Write a haiku about durable agents.");
await conn.dispose();
