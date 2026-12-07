import { createClient } from "rivetkit/client";
import type { registry } from "./agentos";

const client = createClient<typeof registry>();
const agent = client.agent.getOrCreate(["repo-123"]);

// The agent writes the file with its write tool, then runs ls with bash in the agentOS VM.
const result = await agent.prompt("Create TODO.md with three tasks for a todo app, then run ls and show me the output.");

console.log(result.status === "done" ? result.text : `Unanswered: ${result.reason}`);
