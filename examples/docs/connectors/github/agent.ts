import { pi } from "@rivet-dev/pi";
import { postReply } from "./reply";

// One agent per issue or pull request, keyed by owner, repository, and number.
export const agent = pi({
	model: "anthropic/claude-opus-5-5",
	// Runs for every answer, so follow-ups sent during a run get their own reply.
	onAnswer: async (c, answer) => {
		const [owner, repo, issueNumber] = c.key;
		await postReply(owner, repo, Number(issueNumber), answer.text);
	},
});
