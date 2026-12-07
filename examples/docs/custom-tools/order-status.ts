import { obj, str } from "@earendil-works/pi-schema";
import { pi } from "@rivet-dev/pi";
import { setup } from "rivetkit";

// Sample data for the tool. A real app would read its own database or API.
const ORDERS: Record<string, string> = {
	"A-1001": "shipped",
	"A-1002": "processing",
};

// A tool the model can call. It runs in your backend, not in a sandbox.
const agent = pi({
	model: "anthropic/claude-opus-5-5",
	tools: {
		getOrderStatus: {
			description: "Look up the status of an order.",
			parameters: obj({ orderId: str() }),
			// The tool runs in your backend. `c` is the agent's Actor context.
			execute: async (c, args) => {
				const status = ORDERS[args.orderId] ?? "not found";
				return { output: [{ type: "text", text: `Order ${args.orderId} is ${status}.` }] };
			},
		},
	},
});

export const registry = setup({ use: { agent } });
