import { pi } from "@rivet-dev/pi";
import { setup } from "rivetkit";
import { sendSms } from "./sms";

// One agent per user, keyed by their phone number.
const agent = pi({
	model: "anthropic/claude-opus-5-5",
	// Runs in the agent's Actor for every final answer, with no client waiting.
	onAnswer: async (c, answer) => {
		const [phone] = c.key;
		await sendSms(phone, answer.text ?? "Sorry, I couldn't answer that.");
	},
});

export const registry = setup({ use: { agent } });

registry.start();
