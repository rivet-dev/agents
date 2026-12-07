import { pi } from "@rivet-dev/pi";
import { postReply } from "./reply";

// One agent per Slack thread, keyed by team, channel, and thread timestamp.
export const agent = pi({
	model: "anthropic/claude-opus-5-5",
	// Runs for every answer, so follow-ups sent during a run get their own reply.
	onAnswer: async (c, answer) => {
		const [, channel, threadTs] = c.key;
		await postReply(channel, threadTs, answer.text);
	},
});
