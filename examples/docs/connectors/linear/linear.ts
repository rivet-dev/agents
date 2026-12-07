import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { createClient } from "rivetkit/client";
import { linear } from "./reply";
import type { registry } from "./server";

const trigger = process.env.LINEAR_TRIGGER ?? "@agent";
// The Linear user the API key belongs to, which posts the agent's replies.
const agentUserId = linear.viewer.then((viewer) => viewer.id);
const client = createClient<typeof registry>();

export const linearRoutes = new Hono();

linearRoutes.post("/webhook", async (c) => {
	const body = await c.req.text();
	if (!verifyLinearSignature(body, c.req.header("linear-signature") ?? "")) {
		return c.text("invalid signature", 401);
	}

	const payload = JSON.parse(body);
	// Rejects replayed deliveries. Linear sets webhookTimestamp when it sends, retries included.
	if (Math.abs(Date.now() - payload.webhookTimestamp) > 60 * 1000) return c.text("stale webhook", 401);

	const comment = payload.data;
	if (
		payload.type === "Comment" &&
		payload.action === "create" &&
		comment.issueId &&
		comment.body.includes(trigger) &&
		// Skipping the agent's own comments stops reply loops.
		comment.userId !== (await agentUserId)
	) {
		const agent = client.agent.getOrCreate([comment.issueId]);
		// Returns without waiting for the answer. A retried delivery carries the
		// same comment id, and the requestId makes it a no-op.
		await agent.submit(comment.body, { requestId: comment.id });
	}
	return c.body(null, 200);
});

// Linear signs the raw body with the webhook's signing secret, as hex.
function verifyLinearSignature(body: string, signature: string): boolean {
	const secret = process.env.LINEAR_WEBHOOK_SECRET ?? "";
	const expected = createHmac("sha256", secret).update(body).digest("hex");
	return expected.length === signature.length && timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}
