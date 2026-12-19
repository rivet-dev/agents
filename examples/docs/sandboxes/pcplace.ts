import { createRegistry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { pi } from "@rivet-dev/pi";
import { pcplaceProvider } from "@rivet-dev/sandbox-adapter/pcplace";
import { setup } from "rivetkit";

// read, write, edit, and bash, running in the sandbox
const extensions = createRegistry();
extensions.install(CodingTools);

const agent = pi({
	model: "anthropic/claude-opus-5-5",
	registry: extensions,
	// PC Place: set PCPLACE_API_KEY. The PC is paused while the agent sleeps.
	sandbox: pcplaceProvider({ create: { size: "2gb" } }),
});

export const registry = setup({ use: { agent } });

registry.start();
