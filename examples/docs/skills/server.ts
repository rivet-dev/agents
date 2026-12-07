import { posix } from "node:path";
import { createRegistry, defineExtension, section } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { pi } from "@rivet-dev/pi";
import { e2bProvider } from "@rivet-dev/sandbox-adapter/e2b";
import { setup } from "rivetkit";

// Skills live in the sandbox as skills/<name>/SKILL.md. The prompt lists each skill's
// description, and the agent reads the full SKILL.md with `read` when it needs one.
const skills = defineExtension({
	name: "skills",
	sections: [
		section("skills", async (input, context) => {
			if (!input.env) return undefined;
			const dir = await input.env.listDir(posix.join(input.env.cwd, "skills"), context);
			if (!dir.ok) return undefined;
			const lines: string[] = [];
			for (const entry of dir.value) {
				if (entry.kind !== "directory") continue;
				const path = posix.join(entry.path, "SKILL.md");
				const file = await input.env.readTextFile(path, context);
				if (!file.ok) continue;
				const description = file.value.match(/^description:\s*(.+)$/m)?.[1] ?? "";
				lines.push(`- ${entry.name}: ${description} Read ${path} before you use it.`);
			}
			return lines.length > 0 ? `Skills you can use:\n${lines.join("\n")}` : undefined;
		}),
	],
});

const extensions = createRegistry();
extensions.install(CodingTools);
extensions.install(skills);

const agent = pi({
	model: "anthropic/claude-opus-5-5",
	registry: extensions,
	sandbox: e2bProvider(),
});

export const registry = setup({ use: { agent } });

registry.start();
