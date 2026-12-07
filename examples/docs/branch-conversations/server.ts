import { pi } from "@rivet-dev/pi";
import { setup } from "rivetkit";

export const agent = pi({
	model: "anthropic/claude-opus-5-5",

	// Runs once, at the first start of a fork. A /btw fork that the client never
	// discards destroys itself after ten minutes. Fork input comes from the
	// caller, so check it before trusting it.
	onFork: async (c, fork) => {
		const input = fork.input as { kind?: unknown } | undefined;
		if (input?.kind === "btw") {
			await c.schedule.after(10 * 60_000, "discard");
		}
	},

	actions: {
		// The thread this one branched from, or null for an original thread.
		parent: (c) => c.forkChain.at(-1)?.actorId ?? null,
		// Destroys a fork. A fork keeps its storage until then.
		discard: (c) => {
			c.destroy();
		},
	},
});

export const registry = setup({ use: { agent } });

registry.start();
