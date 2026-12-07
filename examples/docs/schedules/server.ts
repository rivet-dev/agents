import { createRegistry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { int, obj, str } from "@earendil-works/pi-schema";
import { pi } from "@rivet-dev/pi";
import { e2bProvider } from "@rivet-dev/sandbox-adapter/e2b";
import { setup } from "rivetkit";

const extensions = createRegistry();
extensions.install(CodingTools);

const agent = pi({
	model: "anthropic/claude-sonnet-5-5",
	registry: extensions,
	sandbox: e2bProvider(),
	// docs:start cron
	// Runs once, when the agent is created.
	onCreate: async (c) => {
		const [repo] = c.key;
		await c.cron.set({
			name: "morning-triage",
			expression: "0 9 * * *",
			action: "prompt",
			args: [`Clone https://github.com/${repo}, run its test suite, and summarize any failures.`],
		});
	},
	// docs:end cron
	// docs:start follow-up
	tools: {
		check_back_later: {
			description: "Run again later to check on something that isn't finished yet, such as a CI run.",
			parameters: obj({
				minutes: int({ minimum: 1, maximum: 24 * 60 }),
				note: str({ description: "What to check. It becomes the prompt of the later run." }),
			}),
			execute: async (c, { minutes, note }) => {
				// A one-shot schedule on this agent. It survives sleep and restarts.
				await c.schedule.after(minutes * 60_000, "prompt", note);
				return { output: [{ type: "text", text: `Scheduled a check in ${minutes} minutes.` }] };
			},
		},
	},
	// docs:end follow-up
});

export const registry = setup({ use: { agent } });

registry.start();
