import { Octokit } from "@octokit/rest";

const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN });

export async function postReply(owner: string, repo: string, issueNumber: number, text: string | undefined) {
	// Pull requests are issues to this API, so the same call comments on both.
	await octokit.rest.issues.createComment({
		owner,
		repo,
		issue_number: issueNumber,
		// A comment holds at most 65,536 characters.
		body: (text ?? "I finished without a reply.").slice(0, 65536),
	});
}
