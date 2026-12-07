import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();

// Called by your SMS provider for each incoming text. It starts the run and returns
// right away. The message id as the requestId makes a redelivered webhook a no-op.
export async function onIncomingSms(from: string, body: string, messageId: string) {
	await client.agent.getOrCreate([from]).submit(body, { requestId: messageId });
}
