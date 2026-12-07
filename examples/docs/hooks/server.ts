import { num, obj, str } from "@earendil-works/pi-schema";
import { pi } from "@rivet-dev/pi";
import { setup } from "rivetkit";

const agent = pi({
	model: "anthropic/claude-opus-5-5",
	tools: {
		refund: {
			description: "Refund part or all of an order.",
			parameters: obj({ orderId: str(), amount: num() }),
			execute: async (c, args) => ({
				output: [{ type: "text", text: `Refunded $${args.amount} on order ${args.orderId}.` }],
			}),
		},
	},
	hooks: {
		// Runs before every tool call. A blocked call never runs: the model gets the message instead.
		beforeTool: (c, call) => {
			if (call.name === "refund" && Number(call.arguments.amount) > 100) {
				return { block: "Refunds over $100 need a person to approve them." };
			}
		},
	},
});

export const registry = setup({ use: { agent } });

registry.start();
