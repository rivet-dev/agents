import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();
const agent = client.agent.getOrCreate(["acme/app", "morning-triage"]);

// The cron calls this same action, so this is what a 9:00 run does.
const result = await agent.prompt("Clone https://github.com/acme/app, run its test suite, and summarize any failures.");
console.log(result.status === "done" ? result.text : `Unanswered: ${result.reason}`);
