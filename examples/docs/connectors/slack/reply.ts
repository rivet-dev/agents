import { WebClient } from "@slack/web-api";

// The client waits and retries when Slack rate limits a call.
const web = new WebClient(process.env.SLACK_BOT_TOKEN);

export async function postReply(channel: string, threadTs: string, text: string | undefined) {
	await web.chat.postMessage({
		channel,
		// Posting with thread_ts keeps the answer in the thread.
		thread_ts: threadTs,
		text: text ?? "I finished without a reply.",
	});
}
