export type DiscordCommand = { interactionId: string; applicationId: string; token: string; prompt: string };

// Edits the deferred "thinking" message. The interaction token works for 15 minutes and needs no bot token.
export async function editReply(command: DiscordCommand, text: string | undefined) {
	const url = `https://discord.com/api/v10/webhooks/${command.applicationId}/${command.token}/messages/@original`;
	const response = await fetch(url, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			// A message holds at most 2,000 characters.
			content: (text ?? "I finished without a reply.").slice(0, 2000),
			// Stops the model's text from pinging @everyone, roles, or users.
			allowed_mentions: { parse: [] },
		}),
	});
	if (!response.ok) throw new Error(`Discord returned ${response.status}.`);
}
