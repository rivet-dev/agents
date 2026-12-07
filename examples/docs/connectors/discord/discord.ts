import { InteractionResponseType, InteractionType, verifyKey } from "discord-interactions";
import { Hono } from "hono";
import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();

export const discord = new Hono();

discord.post("/interactions", async (c) => {
	const body = await c.req.text();
	// Discord signs the timestamp and raw body with Ed25519, checked against the app's public key.
	const signature = c.req.header("x-signature-ed25519") ?? "";
	const timestamp = c.req.header("x-signature-timestamp") ?? "";
	if (!(await verifyKey(body, signature, timestamp, process.env.DISCORD_PUBLIC_KEY ?? ""))) {
		return c.text("invalid signature", 401);
	}

	const interaction = JSON.parse(body);
	if (interaction.type === InteractionType.PING) return c.json({ type: InteractionResponseType.PONG });

	if (interaction.type === InteractionType.APPLICATION_COMMAND && interaction.data.name === "ask") {
		const prompt = interaction.data.options?.find((option: { name: string }) => option.name === "prompt")?.value;
		const agent = client.agent.getOrCreate([interaction.channel_id]);
		await agent.receive({
			interactionId: interaction.id,
			applicationId: interaction.application_id,
			token: interaction.token,
			prompt: String(prompt ?? ""),
		});
		// Shows "thinking" in Discord until the agent edits the message.
		return c.json({ type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE });
	}

	return c.text("unhandled interaction", 400);
});
