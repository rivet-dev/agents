import { verify } from "@octokit/webhooks-methods";
import { Hono } from "hono";
import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const botLogin = process.env.GITHUB_BOT_LOGIN ?? "";
const client = createClient<typeof registry>();

export const github = new Hono();

github.post("/webhook", async (c) => {
	const body = await c.req.text();
	// GitHub signs the raw body with the webhook secret.
	if (!(await verify(process.env.GITHUB_WEBHOOK_SECRET ?? "", body, c.req.header("x-hub-signature-256") ?? ""))) {
		return c.text("invalid signature", 401);
	}
	if (c.req.header("x-github-event") !== "issue_comment") return c.body(null, 202);

	const { action, comment, issue, repository } = JSON.parse(body);
	// Only new comments that mention the bot. Skipping the bot's own comments stops reply loops.
	if (action === "created" && comment.user.login !== botLogin && comment.body.includes(`@${botLogin}`)) {
		const agent = client.agent.getOrCreate([repository.owner.login, repository.name, String(issue.number)]);
		// Returns without waiting for the answer. A redelivery carries the same
		// comment id, and the requestId makes it a no-op.
		await agent.submit(comment.body, { requestId: String(comment.id) });
	}
	return c.body(null, 202);
});
