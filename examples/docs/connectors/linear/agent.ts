import { pi } from "@rivet-dev/pi";
import { postReply } from "./reply";

// One agent per Linear issue, keyed by the issue id.
export const agent = pi({
	model: "anthropic/claude-opus-5-5",
	// Runs for every answer, so follow-ups sent during a run get their own reply.
	onAnswer: async (c, answer) => {
		const [issueId] = c.key;
		await postReply(issueId, answer.text);
	},
});
