import type { Sandbox, SandboxActorContext } from "@rivet-dev/sandbox-adapter";
import { e2bProvider } from "@rivet-dev/sandbox-adapter/e2b";
import { actor, event, UserError } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";
import { type CliEvent, cliEnv, INSTALL, PROMPT_TIMEOUT_MS, runQoder } from "./cli";

// docs:start provider
// E2B pauses the sandbox while the Actor sleeps. The timeout keeps it running through a long task.
const provider = e2bProvider({ create: { timeoutMs: 60 * 60_000 } });
// docs:end provider

// docs:start db
type Turn = {
	role: "user" | "assistant";
	text: string;
};

// One per session, keyed by your session id.
export const qoderSession = actor({
	db: db({
		onMigrate: async (db) => {
			await db.execute(
				"CREATE TABLE IF NOT EXISTS session (id INTEGER PRIMARY KEY CHECK (id = 1), sandbox_id TEXT, cli_session_id TEXT)",
			);
			await db.execute("INSERT OR IGNORE INTO session (id) VALUES (1)");
			await db.execute(
				"CREATE TABLE IF NOT EXISTS transcript (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, text TEXT NOT NULL)",
			);
		},
	}),
	events: {
		// Each JSON event Qoder CLI prints, as it arrives.
		output: event<CliEvent>(),
	},
	// Set while a prompt runs, so a second prompt can't start a second CLI in the same sandbox.
	createVars: () => ({ running: false }),
	options: { actionTimeout: PROMPT_TIMEOUT_MS + 180_000 },
	// docs:end db
	actions: {
		// docs:start prompt
		// Runs one prompt and returns the final answer. Events reach connected clients as they arrive.
		prompt: async (c, text: string) => {
			if (c.vars.running) throw new UserError("A prompt is already running in this session.");
			c.vars.running = true;
			try {
				const env = cliEnv();
				const sandbox = await openSandbox(c, c.abortSignal);
				const [session] = await c.db.execute<{ cli_session_id: string | null }>(
					"SELECT cli_session_id FROM session WHERE id = 1",
				);
				const { sessionId, answer } = await runQoder(
					sandbox,
					text,
					session?.cli_session_id ?? null,
					env,
					c.abortSignal,
					(event) => c.broadcast("output", event),
				);
				// Advance the resume id and transcript together.
				await c.db.transaction(async (tx) => {
					await tx.execute("UPDATE session SET cli_session_id = ? WHERE id = 1", sessionId);
					await tx.execute(
						"INSERT INTO transcript (role, text) VALUES ('user', ?), ('assistant', ?)",
						text,
						answer,
					);
				});
				return answer;
			} finally {
				c.vars.running = false;
			}
		},
		// docs:end prompt
		getTranscript: (c) => c.db.execute<Turn>("SELECT role, text FROM transcript ORDER BY id"),
	},
	// docs:start lifecycle
	// The sandbox pauses while the Actor sleeps and is deleted along with the Actor.
	onSleep: async (c) => {
		const sandboxId = await savedSandboxId(c.db);
		if (sandboxId) await provider.suspend?.(c, sandboxId);
	},
	onDestroy: async (c) => {
		const sandboxId = await savedSandboxId(c.db);
		if (sandboxId) await provider.destroy?.(c, sandboxId);
	},
	// docs:end lifecycle
});

// docs:start sandbox
// Connects to this session's sandbox. The first prompt creates it.
async function openSandbox(c: SandboxActorContext & { db: RawAccess }, signal: AbortSignal): Promise<Sandbox> {
	signal.throwIfAborted();
	const sandboxId = await savedSandboxId(c.db);
	let sandbox = sandboxId ? await provider.connect(c, sandboxId) : undefined;
	if (!sandbox) {
		// A new sandbox has none of the earlier files, so the conversation starts over too.
		signal.throwIfAborted();
		const created = await provider.create(c);
		try {
			signal.throwIfAborted();
			await c.db.execute("UPDATE session SET sandbox_id = ?, cli_session_id = NULL WHERE id = 1", created);
		} catch (error) {
			// The Actor cannot clean up a sandbox whose id was never saved.
			try {
				await provider.destroy?.(c, created);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], `Could not save or delete sandbox ${created}.`);
			}
			throw error;
		}
		sandbox = await provider.connect(c, created);
		if (!sandbox) throw new Error(`Sandbox ${created} was not found right after it was created.`);
	}
	signal.throwIfAborted();
	const install = await sandbox.exec(INSTALL, { cwd: sandbox.cwd, signal, timeoutMs: 120_000 });
	if (install.timedOut || install.exitCode !== 0) {
		throw new UserError("Installing Qoder CLI failed. Check Node.js, npm and registry access in the sandbox.");
	}
	return sandbox;
}

async function savedSandboxId(db: RawAccess): Promise<string | null> {
	const [session] = await db.execute<{ sandbox_id: string | null }>("SELECT sandbox_id FROM session WHERE id = 1");
	return session?.sandbox_id ?? null;
}
// docs:end sandbox
