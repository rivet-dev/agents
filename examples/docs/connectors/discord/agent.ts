import { pi } from "@rivet-dev/pi";
import { type DiscordCommand, editReply } from "./reply";
import type { registry } from "./server";

// One agent per Discord channel, keyed by the channel id.
export const agent = pi({
	model: "anthropic/claude-opus-5-5",
	actions: {
		// Schedules the answer and returns, so the route can defer within three seconds.
		receive: async (c, command: DiscordCommand) => {
			await c.schedule.after(0, "reply", command);
		},
		// Each /ask has its own deferred message, so this waits for that prompt's answer and edits it.
		reply: async (c, command: DiscordCommand): Promise<void> => {
			const self = c.client<typeof registry>().agent.getForId(c.actorId);
			// An /ask sent during a run waits as a follow-up.
			// The interaction id stops a duplicate from running the agent twice.
			const result = await self.prompt(command.prompt, { requestId: command.interactionId });
			await editReply(command, result.status === "done" ? result.text : undefined);
		},
	},
});
