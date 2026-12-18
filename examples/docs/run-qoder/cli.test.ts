import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Sandbox, SandboxExecResult } from "@rivet-dev/sandbox-adapter";
import { e2bProvider } from "@rivet-dev/sandbox-adapter/e2b";
import { Sandbox as E2BSandbox } from "e2b";
import { type CliEvent, cliEnv, command, INSTALL, PROMPT_TIMEOUT_MS, runQoder } from "./cli";

test("install once and pass the prompt and resume id literally to the native CLI", (t) => {
	const home = mkdtempSync(join(tmpdir(), "qoder user's home "));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeFileSync(join(home, "npm"), `#!/bin/sh
set -eu
[ "$1" = install ] && [ "$4" = --prefix ] && [ "$6" = @qoder-ai/qodercli@1.2.1 ] || exit 1
mkdir -p "$5/node_modules/.bin"
cat > "$5/node_modules/.bin/qodercli" <<'EOF'
#!/bin/sh
printf '%s\\0' "$@"
EOF
chmod +x "$5/node_modules/.bin/qodercli"
echo installed
`, { mode: 0o755 });
	const shell = (script: string) => execFileSync("sh", ["-c", script], {
		env: { HOME: home, PATH: `${home}:/usr/bin:/bin` }, encoding: "utf8",
	});
	assert.equal(shell(INSTALL), "installed\n");
	assert.equal(shell(INSTALL), "");
	const prompt = "--help 'quoted' $(echo wrong)\nsecond line";
	const args = ["-p", "--output-format", "stream-json"];
	assert.deepEqual(shell(command(prompt, null)).split("\0"), [...args, "--", prompt, ""]);
	const id = "session's id";
	assert.deepEqual(shell(command(prompt, id)).split("\0"), [...args, "--resume", id, "--", prompt, ""]);
});

test("require a token and pass only Qoder's credential to the prompt process", (t) => {
	const old = process.env.QODER_PERSONAL_ACCESS_TOKEN;
	t.after(() => {
		if (old === undefined) delete process.env.QODER_PERSONAL_ACCESS_TOKEN;
		else process.env.QODER_PERSONAL_ACCESS_TOKEN = old;
	});
	process.env.QODER_PERSONAL_ACCESS_TOKEN = " ";
	assert.throws(cliEnv, /QODER_PERSONAL_ACCESS_TOKEN/);
	process.env.QODER_PERSONAL_ACCESS_TOKEN = "test-token";
	assert.deepEqual(cliEnv(), { QODER_PERSONAL_ACCESS_TOKEN: "test-token" });
});

const ok = { stdout: "", stderr: "", exitCode: 0, timedOut: false };
const signal = new AbortController().signal;
const env = { QODER_PERSONAL_ACCESS_TOKEN: "fixture" };

test("stream split UTF-8 and tool events, flush the last result and resume the session", async () => {
	const events: CliEvent[] = [];
	const tool = { type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } };
	const sandbox: Pick<Sandbox, "exec" | "cwd"> = {
		cwd: "/work",
		async exec(script, options) {
			assert.equal(options.cwd, "/work");
			assert.equal(options.env, env);
			assert.equal(options.signal, signal);
			assert.equal(options.timeoutMs, PROMPT_TIMEOUT_MS);
			if (!events.length) {
				assert.equal(script, command("first", null));
				const stream = [
					"diagnostic", "null", "{}",
					JSON.stringify({ type: "system", subtype: "init", session_id: "abc" }),
					JSON.stringify(tool),
					JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "你好" }),
				].join("\r\n");
				for (const byte of Buffer.from(stream)) options.onStdout?.(Uint8Array.of(byte));
				assert.deepEqual(events[1], tool);
			} else {
				assert.equal(script, command("next", "abc"));
				options.onStdout?.(Buffer.from('{"type":"result","session_id":"abc","result":"done"}\n'));
			}
			return ok;
		},
	};
	const output = (event: CliEvent) => events.push(event);
	const first = await runQoder(sandbox, "first", null, env, signal, output);
	assert.deepEqual(first, { sessionId: "abc", answer: "你好" });
	assert.equal((await runQoder(sandbox, "next", first.sessionId, env, signal, output)).answer, "done");
	assert.deepEqual(events.map((event) => event.type), ["system", "assistant", "result", "result"]);
});

test("E2B stderr cannot corrupt a split stdout event or supply a result", async (t) => {
	const result = { type: "result", session_id: "real", result: "done" };
	const stdout = JSON.stringify(result) + "\n";
	const stderr = '{"type":"result","session_id":"wrong","result":"diagnostic"}\n';
	t.mock.method(E2BSandbox, "connect", async () => ({
		commands: {
			async run(_command: string, callbacks: { onStdout(data: string): void; onStderr(data: string): void }) {
				callbacks.onStdout(stdout.slice(0, 12));
				callbacks.onStderr("warning\n");
				callbacks.onStdout(stdout.slice(12));
				callbacks.onStderr(stderr);
				return { wait: async () => ({ ...ok, stdout, stderr }) };
			},
		},
	}));
	const sandbox = await e2bProvider().connect({ actorId: "test", client: () => undefined }, "sandbox");
	assert.ok(sandbox);
	const events: CliEvent[] = [];
	const answer = await runQoder(sandbox, "prompt", null, env, signal, (event) => events.push(event));
	assert.deepEqual(answer, { sessionId: "real", answer: "done" });
	assert.deepEqual(events, [result]);
});

test("existing E2B onData callbacks receive only bytes for both streams", async (t) => {
	t.mock.method(E2BSandbox, "connect", async () => ({
		commands: {
			async run(_command: string, callbacks: { onStdout(data: string): void; onStderr(data: string): void }) {
				callbacks.onStdout("out");
				callbacks.onStderr("err");
				return { wait: async () => ok };
			},
		},
	}));
	const sandbox = await e2bProvider().connect({ actorId: "test", client: () => undefined }, "sandbox");
	assert.ok(sandbox);
	const chunks: Uint8Array[] = [];
	await sandbox.exec("test", { cwd: sandbox.cwd, onData: chunks.push.bind(chunks) });
	assert.equal(Buffer.concat(chunks).toString(), "outerr");
});

for (const stage of ["before", "during"]) {
	test(`abort ${stage} E2B startup never leaves a running Qoder process`, async (t) => {
		const abort = new AbortController();
		let starts = 0;
		let kills = 0;
		t.mock.method(E2BSandbox, "connect", async () => ({
			commands: {
				async run() {
					starts++;
					abort.abort();
					return { wait: async () => ok, kill: async () => { kills++; return true; } };
				},
			},
		}));
		const sandbox = await e2bProvider().connect({ actorId: "test", client: () => undefined }, "sandbox");
		assert.ok(sandbox);
		if (stage === "before") abort.abort();
		await assert.rejects(runQoder(sandbox, "prompt", null, env, abort.signal, () => {}), /aborted/i);
		assert.equal(starts, stage === "before" ? 0 : 1);
		assert.equal(kills, starts);
	});
}

test("reject failed and incomplete turns even when the process exits cleanly", async () => {
	function turn(event: Partial<CliEvent>, result: Partial<SandboxExecResult> = {}) {
		return runQoder({
			cwd: "/work",
			async exec(_, options) {
				options.onStdout?.(Buffer.from(JSON.stringify({ type: "result", session_id: "s", result: "text", ...event })));
				return { ...ok, ...result };
			},
		}, "prompt", null, env, signal, () => {});
	}
	await assert.rejects(turn({ subtype: "success", is_error: true }), /failed/);
	await assert.rejects(turn({ subtype: "error_during_execution" }), /failed/);
	await assert.rejects(turn({ type: "assistant" }), /complete session/);
	await assert.rejects(turn({ session_id: undefined }), /complete session/);
	await assert.rejects(turn({}, { exitCode: 1 }), /failed/);
	await assert.rejects(turn({}, { exitCode: 1, stderr: "Not logged in" }), /QODER_PERSONAL_ACCESS_TOKEN/);
	await assert.rejects(turn({}, { exitCode: null, timedOut: true }), /timed out/);
});
