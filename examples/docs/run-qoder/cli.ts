import type { Sandbox } from "@rivet-dev/sandbox-adapter";
import { UserError } from "rivetkit";

// docs:start command
// Install a private, versioned copy so the desktop editor's "qoder" command cannot run here.
const version = "1.2.1";
const prefix = `"$HOME/.local/share/qoder-example/${version}"`;
const cli = `${prefix}/node_modules/.bin/qodercli`;
export const INSTALL = `test -x ${cli} || npm install --no-audit --no-fund --prefix ${prefix} @qoder-ai/qodercli@${version}`;

// Quote each argument for the sandbox shell. The option terminator also protects prompts starting with "-".
function quote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function command(prompt: string, sessionId: string | null): string {
	const resume = sessionId ? ` --resume ${quote(sessionId)}` : "";
	return `${cli} -p --output-format stream-json${resume} -- ${quote(prompt)}`;
}

export function cliEnv(): Record<string, string> {
	const token = process.env.QODER_PERSONAL_ACCESS_TOKEN?.trim();
	if (!token) throw new UserError("Set QODER_PERSONAL_ACCESS_TOKEN on the worker.");
	return { QODER_PERSONAL_ACCESS_TOKEN: token };
}
// docs:end command

// docs:start events
// Forward each native event, including assistant messages and tool calls, without changing its shape.
export interface CliEvent {
	type: string;
	subtype?: string;
	session_id?: string;
	is_error?: boolean;
	result?: string;
}

export function readEvent(line: string): CliEvent | undefined {
	// The adapter delivers stderr diagnostics on the same stream as JSON output.
	try {
		const event = JSON.parse(line);
		if (typeof event?.type === "string") return event;
	} catch {
		// Skip non-JSON diagnostics.
	}
}

export async function runQoder(
	sandbox: Pick<Sandbox, "exec" | "cwd">,
	prompt: string,
	previousId: string | null,
	env: Record<string, string>,
	signal: AbortSignal,
	onEvent: (event: CliEvent) => void,
) {
	const decoder = new TextDecoder();
	let pending = "";
	let sessionId = previousId;
	let final: CliEvent | undefined;

	function consume(line: string) {
		const event = readEvent(line);
		if (!event) return;
		if (event.type === "system" && event.subtype === "init" && event.session_id) sessionId = event.session_id;
		if (event.type === "result") final = event;
		onEvent(event);
	}

	const result = await sandbox.exec(command(prompt, previousId), {
		cwd: sandbox.cwd,
		env,
		signal,
		timeoutMs: PROMPT_TIMEOUT_MS,
		onData(chunk) {
			pending += decoder.decode(chunk, { stream: true });
			const lines = pending.split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) consume(line);
		},
	});
	consume(pending + decoder.decode());

	if (result.timedOut) throw new UserError("Qoder CLI timed out.");
	if (result.exitCode !== 0 || final?.is_error || (final?.subtype !== undefined && final.subtype !== "success")) {
		if (/not logged in|authentication required/i.test(result.stderr)) {
			throw new UserError("Check QODER_PERSONAL_ACCESS_TOKEN on the worker.");
		}
		throw new UserError(result.exitCode === 0 ? "Qoder CLI failed to complete the turn." : `Qoder CLI failed with exit code ${result.exitCode}.`);
	}
	sessionId = final?.session_id || sessionId;
	if (typeof sessionId !== "string" || !sessionId || typeof final?.result !== "string") {
		throw new UserError("Qoder CLI did not return a complete session result.");
	}
	return { sessionId, answer: final.result };
}
// docs:end events

export const PROMPT_TIMEOUT_MS = 30 * 60_000;
