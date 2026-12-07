import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();

export const slack = new Hono();

slack.post("/events", async (c) => {
	const body = await c.req.text();
	const timestamp = c.req.header("x-slack-request-timestamp") ?? "";
	if (!verifySlackSignature(body, timestamp, c.req.header("x-slack-signature") ?? "")) {
		return c.text("invalid signature", 401);
	}

	const payload = JSON.parse(body);
	if (payload.type === "url_verification") return c.json({ challenge: payload.challenge });

	const event = payload.event;
	if (payload.type === "event_callback" && event?.type === "app_mention") {
		// A mention outside a thread starts a thread under itself.
		const threadTs = event.thread_ts ?? event.ts;
		const agent = client.agent.getOrCreate([payload.team_id, event.channel, threadTs]);
		// Returns without waiting for the answer. Slack retries an event with the
		// same event_id, and the requestId makes the retry a no-op.
		await agent.submit(event.text, { requestId: payload.event_id });
	}
	return c.body(null, 200);
});

// Slack signs "v0:<timestamp>:<body>" with the app's signing secret.
function verifySlackSignature(body: string, timestamp: string, signature: string): boolean {
	if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 60 * 5) return false;
	const secret = process.env.SLACK_SIGNING_SECRET ?? "";
	const expected = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
	return expected.length === signature.length && timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}
