import { createClient } from "rivetkit/client";
import type { registry } from "./server";

const client = createClient<typeof registry>();

// One Actor per session. Use the same id later to come back to this session.
const session = client.qoderSession.getOrCreate(["session-123"]).connect();

// Qoder CLI's events arrive while it works.
session.on("output", (event) => console.log(JSON.stringify(event)));

try {
	const answer = await session.prompt("Explain binary search in two sentences.");
	console.log(answer);

	// Qoder can resolve "it" because the Actor resumes the same CLI session.
	const followUp = await session.prompt("What is its worst-case time complexity?");
	console.log(followUp);
	console.log(await session.getTranscript());
} finally {
	await session.dispose();
}
