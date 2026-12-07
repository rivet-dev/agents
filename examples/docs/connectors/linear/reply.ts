import { LinearClient } from "@linear/sdk";

export const linear = new LinearClient({ apiKey: process.env.LINEAR_API_KEY });

export async function postReply(issueId: string, text: string | undefined) {
	await linear.createComment({ issueId, body: text ?? "I finished without a reply." });
}
