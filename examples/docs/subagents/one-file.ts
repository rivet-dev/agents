import { createRegistry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, oneOf, str } from "@earendil-works/pi-schema";
import { pi } from "@rivet-dev/pi";
import { e2bProvider } from "@rivet-dev/sandbox-adapter/e2b";
import { type Registry, setup } from "rivetkit";

// Specialist: answers order questions with its own tool and a cheaper model.
const orders = pi({
	model: "openai/gpt-5.4-mini",
	tools: {
		getOrderStatus: {
			description: "Look up the status of an order.",
			parameters: obj({ orderId: str() }),
			execute: async (c, args) => ({ output: [{ type: "text", text: `Order ${args.orderId} has shipped.` }] }),
		},
	},
});

// Specialist: reads and runs code in its own sandbox.
const codingTools = createRegistry();
codingTools.install(CodingTools);
const engineering = pi({ model: "anthropic/claude-opus-5-5", registry: codingTools, sandbox: e2bProvider() });

// Lead agent: hands a focused question to a specialist and gets back only the answer.
const support = pi({
	model: "anthropic/claude-opus-5-5",
	tools: {
		askSpecialist: {
			description:
				"Hand one focused question to a specialist. Use orders for order status and refunds, and engineering for bugs that need someone to read or run the code.",
			parameters: obj({
				specialist: oneOf(["orders", "engineering"]),
				question: str({ description: "Everything the specialist needs. It can't see this conversation." }),
			}),
			// Rerun after a crash. The memo gives the rerun the same id, so the same specialist answers once.
			replay: "safe",
			execute: async (c, args, api, context) => {
				const id = await api.memo("specialist-id", crypto.randomUUID(), context);
				const client = c.client<Registry<{ orders: typeof orders; engineering: typeof engineering }>>();
				const result = await client[args.specialist].getOrCreate([id]).prompt(args.question, { requestId: id });
				const text = result.status === "done" ? (result.text ?? "") : `The specialist did not answer: ${result.reason}`;
				return { output: [{ type: "text", text }] };
			},
		},
	},
});

export const registry = setup({ use: { support, orders, engineering } });

registry.start();
