import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { dockerProvider } from "@rivet-dev/sandbox-adapter/docker";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { pi } from "../../src/index.js";
import { createMockModel, toolCall } from "./mock-model.js";

/**
 * Shared Pi actor for `sandbox-sleep-crash.test.ts`, backed by a real Docker
 * sandbox and a mock model that emits one `bash` tool call.
 */
export function sandboxCrashAgent(options?: {
	onWake?: () => void;
	onSleep?: (c: { key: unknown[] }) => void;
}) {
	const mock = createMockModel();
	mock.reply(
		"run a shell command",
		toolCall("bash", { command: "echo ok" }),
		fauxAssistantMessage("done"),
	);
	const registry = createRegistry();
	registry.install(CodingTools);

	const agent = pi({
		model: "mock/mock-model",
		providers: { mock: mock.providerConfig },
		apiKeys: { mock: "mock" },
		registry,
		sandbox: dockerProvider({ image: "alpine:3.22", network: "none" }),
		onWake: options?.onWake,
		onSleep: options?.onSleep,
		actions: {
			actorId: (c) => c.actorId,
			sleepNow: (c) => {
				c.sleep();
			},
			destroyNow: (c) => {
				c.destroy();
			},
		},
	});
	return setup({ use: { agent } });
}

// When invoked directly as a child process, run one prompt that creates and
// uses the Docker sandbox, print the actor id and READY, then hang until the
// parent kills this process and its engine (so onSleep never runs).
if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const key = process.argv[2] ?? "sandbox-sleep-crash";
	const { client } = await setupTest(
		{ onTestFinished() {} } as unknown as Parameters<typeof setupTest>[0],
		sandboxCrashAgent(),
	);
	const handle = client.agent.getOrCreate([key]);
	const result = await handle.prompt("run a shell command");
	if (result.status !== "done") {
		throw new Error(`expected prompt status "done", got ${result.status}`);
	}
	const actorId = await handle.actorId();
	process.stdout.write(`ACTOR_ID ${actorId}\nREADY\n`);
	await new Promise(() => {});
}
