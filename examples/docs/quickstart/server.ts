import { pi } from "@rivet-dev/pi";
import { setup } from "rivetkit";

// One agent per user, keyed by the user's ID.
const agent = pi({
	model: "anthropic/claude-opus-5-5",
});

export const registry = setup({ use: { agent } });

registry.start();
