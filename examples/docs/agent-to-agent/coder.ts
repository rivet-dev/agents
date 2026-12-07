import { obj, str } from "@earendil-works/pi-schema";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { pi } from "@rivet-dev/pi";
import { e2bProvider } from "@rivet-dev/sandbox-adapter/e2b";
import { createClient } from "rivetkit/client";
import type { registry } from "./server";

// docs:start tool
const requestReview = defineTool({
	name: "request_review",
	description: "Send a finished branch to the repository's reviewer. Don't wait for the review.",
	parameters: obj({ repo: str(), branch: str(), summary: str() }),
	// A rerun after a crash reaches the same request through the memo below.
	replay: "safe",
	execute: async ({ repo, branch, summary }, api, context) => {
		// The memo is saved with this tool call, so a rerun sends the same request id.
		const requestId = await api.memo("review-request", crypto.randomUUID(), context);
		await client.reviewer
			.getOrCreate([repo])
			.requestReview(`Review the ${branch} branch of https://github.com/${repo}: ${summary}`, requestId);
		return { output: [{ type: "text", text: `Sent ${branch} for review.` }] };
	},
});
// docs:end tool

const extensions = createRegistry();
extensions.install(CodingTools);
extensions.install(defineExtension({ name: "review", tools: [requestReview] }));

export const coder = pi({
	model: "anthropic/claude-opus-5-5",
	registry: extensions,
	sandbox: e2bProvider(),
});

const client = createClient<typeof registry>();
