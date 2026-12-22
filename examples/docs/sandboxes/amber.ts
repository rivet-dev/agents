import { createRegistry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { pi } from "@rivet-dev/pi";
import { amberProvider } from "@rivet-dev/sandbox-adapter/amber";
import { setup } from "rivetkit";

// read, write, edit, and bash, running in the sandbox
const extensions = createRegistry();
extensions.install(CodingTools);

const agent = pi({
	model: "anthropic/claude-opus-5-5",
	registry: extensions,
	// Amber: `npm add @amber-sandbox/sdk` and set AMBER_API_KEY.
	sandbox: amberProvider(),
});

export const registry = setup({ use: { agent } });

registry.start();
