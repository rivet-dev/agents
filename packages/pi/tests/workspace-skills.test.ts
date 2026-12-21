import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineExtension,
	section,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { afterAll, expect, test } from "vitest";
import { pi } from "../src/index.js";
import { localSandboxProvider } from "./helpers/local-sandbox.js";
import { createMockModel, toolCall } from "./helpers/mock-model.js";

const mock = createMockModel();
mock.reply(
	"add a skill",
	toolCall("write", {
		path: "skills/release-notes/SKILL.md",
		content:
			"---\nname: release-notes\ndescription: Write release notes.\n---\nSteps.",
	}),
	fauxAssistantMessage("Added."),
);
mock.reply("hello", fauxAssistantMessage("Hi."));

// The section of the skills docs example (examples/docs/skills/server.ts).
const skills = defineExtension({
	name: "skills",
	sections: [
		section("skills", async (input, context) => {
			if (!input.env) return undefined;
			const dir = await input.env.listDir(
				posix.join(input.env.cwd, "skills"),
				context,
			);
			if (!dir.ok) return undefined;
			const lines: string[] = [];
			for (const entry of dir.value) {
				if (entry.kind !== "directory") continue;
				const path = posix.join(entry.path, "SKILL.md");
				const file = await input.env.readTextFile(path, context);
				if (!file.ok) continue;
				const description =
					file.value.match(/^description:\s*(.+)$/m)?.[1] ?? "";
				lines.push(
					`- ${entry.name}: ${description} Read ${path} before you use it.`,
				);
			}
			return lines.length > 0
				? `Skills you can use:\n${lines.join("\n")}`
				: undefined;
		}),
	],
});
const extensions = createRegistry();
extensions.install(CodingTools);
extensions.install(skills);

const sandboxes = await mkdtemp(join(tmpdir(), "pi-skills-"));
afterAll(() => rm(sandboxes, { recursive: true, force: true }));
const models = {
	model: "mock/mock-model",
	providers: { mock: mock.providerConfig },
	apiKeys: { mock: "mock" },
	registry: extensions,
};
const withSandbox = pi({ ...models, sandbox: localSandboxProvider(sandboxes) });
const withoutSandbox = pi(models);
const registry = setup({ use: { withSandbox, withoutSandbox } });

test.for([
	"withSandbox",
	"withoutSandbox",
] as const)("a skill the agent writes to its workspace (%s) is in the system prompt of its next model call", async (name, c) => {
	const { client } = await setupTest(c, registry);
	const agent = client[name].getOrCreate([randomUUID()]);
	const before = mock.requests.length;
	await agent.prompt("add a skill");
	await agent.prompt("hello");
	const calls = mock.requests.slice(before);
	expect(calls[0]?.system).not.toContain("release-notes");
	expect(calls.at(-1)?.system).toContain(
		"- release-notes: Write release notes. Read",
	);
});
