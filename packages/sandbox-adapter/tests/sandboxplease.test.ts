import { SandboxPlease } from "sandboxplease";
import { describe, expect, test, vi } from "vitest";
import type { SandboxActorContext } from "../src/index.js";
import {
	type SandboxPleaseProviderOptions,
	sandboxpleaseProvider,
} from "../src/sandboxplease.js";

const context: SandboxActorContext = {
	actorId: "sandboxplease-provider-test",
	client: () => undefined,
};
const id = "test-sandbox";
const running = { id, status: "running" };
const paused = { id, status: "paused" };
const killed = { id, status: "killed" };

function fixture(create?: SandboxPleaseProviderOptions["create"]) {
	const fetch = vi.fn<typeof globalThis.fetch>();
	const client = new SandboxPlease({
		apiKey: "test-key",
		fetch,
		maxRetries: 0,
	});
	return { fetch, provider: sandboxpleaseProvider({ client, create }) };
}

function output(stdout = "", stderr = "", exitCode = 0) {
	return new Response(
		`${[
			{ type: "stdout", data: stdout },
			{ type: "stderr", data: stderr },
			{ type: "exit", exit_code: exitCode },
		]
			.map((event) => JSON.stringify(event))
			.join("\n")}\n`,
	);
}

describe("sandboxplease provider", () => {
	test("preserves create options and requires pause", async () => {
		const { provider, fetch } = fixture({
			template: "provider-default",
			idleTimeout: 45,
			provider: {
				only: ["e2b"],
				require: ["internet"],
				allow_fallbacks: false,
			},
		});
		fetch.mockResolvedValueOnce(Response.json(running));
		await expect(provider.create(context)).resolves.toBe(id);
		expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
			template: "provider-default",
			idle_timeout: 45,
			provider: {
				only: ["e2b"],
				require: ["internet", "pause"],
				allow_fallbacks: false,
			},
		});
	});

	test("resumes paused sandboxes and discovers the working directory", async () => {
		const { provider, fetch } = fixture();
		fetch
			.mockResolvedValueOnce(Response.json(paused))
			.mockResolvedValueOnce(Response.json(running))
			.mockResolvedValueOnce(output("/home/user\n"));
		const sandbox = await provider.connect(context, id);
		expect(sandbox?.cwd).toBe("/home/user");
		expect(fetch.mock.calls[1]?.[0]).toMatch(/\/resume$/);
		expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toMatchObject({
			cmd: 'cd -- "$HOME" && pwd',
			cwd: "/",
		});
	});

	test("suspends running sandboxes and destroys paused sandboxes", async () => {
		const { provider, fetch } = fixture();
		fetch
			.mockResolvedValueOnce(Response.json(running))
			.mockResolvedValueOnce(Response.json(paused))
			.mockResolvedValueOnce(Response.json(paused))
			.mockResolvedValueOnce(Response.json(killed));
		await provider.suspend?.(context, id);
		await provider.destroy?.(context, id);
		expect(fetch.mock.calls[1]?.[0]).toMatch(/\/pause$/);
		expect(fetch.mock.calls[3]?.[1]?.method).toBe("DELETE");
	});

	test("handles ended or missing sandboxes and surfaces authentication errors", async () => {
		const { provider, fetch } = fixture();
		fetch
			.mockResolvedValueOnce(Response.json(killed))
			.mockResolvedValueOnce(Response.json(paused))
			.mockResolvedValueOnce(
				Response.json({ error: "not_found" }, { status: 404 }),
			)
			.mockResolvedValueOnce(
				Response.json({ error: "unauthorized" }, { status: 401 }),
			);
		await expect(provider.connect(context, id)).resolves.toBeUndefined();
		await expect(provider.suspend?.(context, id)).resolves.toBeUndefined();
		await expect(provider.destroy?.(context, id)).resolves.toBeUndefined();
		await expect(provider.connect(context, id)).rejects.toMatchObject({
			status: 401,
		});
		expect(fetch).toHaveBeenCalledTimes(4);
	});

	async function connected() {
		const { provider, fetch } = fixture();
		fetch
			.mockResolvedValueOnce(Response.json(running))
			.mockResolvedValueOnce(output("/home/user\n"));
		const sandbox = await provider.connect(context, id);
		if (!sandbox) throw new Error("sandbox did not connect");
		fetch.mockClear();
		return { sandbox, fetch };
	}

	test("streams both channels and preserves nonzero exits", async () => {
		const { sandbox, fetch } = await connected();
		fetch.mockResolvedValueOnce(output("out", "err", 7));
		const onData = vi.fn();
		await expect(
			sandbox.exec("command", {
				cwd: "/tmp",
				env: { TEST: "value" },
				timeoutMs: 1200,
				onData,
			}),
		).resolves.toEqual({
			stdout: "out",
			stderr: "err",
			exitCode: 7,
			timedOut: false,
		});
		expect(onData.mock.calls).toEqual([
			[Buffer.from("out")],
			[Buffer.from("err")],
		]);
		expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
			cmd: "command",
			cwd: "/tmp",
			env: { TEST: "value" },
			timeout: 2,
			stream: true,
		});
	});

	test("maps an exec deadline to timedOut", async () => {
		const { sandbox, fetch } = await connected();
		fetch.mockResolvedValueOnce(
			new Response(
				`${JSON.stringify({
					type: "error",
					code: "deadline_exceeded",
					message: "deadline exceeded",
				})}\n`,
			),
		);
		await expect(
			sandbox.exec("sleep 10", { cwd: "/", timeoutMs: 1 }),
		).resolves.toEqual({
			exitCode: null,
			timedOut: true,
			stdout: "",
			stderr: "",
		});
	});

	test("aborts the wait and stops forwarding output", async () => {
		const { sandbox, fetch } = await connected();
		const abort = new AbortController();
		const onData = vi.fn();
		fetch.mockImplementationOnce(async () => {
			abort.abort();
			return output("late");
		});
		await expect(
			sandbox.exec("command", {
				cwd: "/",
				signal: abort.signal,
				onData,
			}),
		).rejects.toThrow("aborted");
		await expect(
			sandbox.exec("command", {
				cwd: "/",
				signal: abort.signal,
			}),
		).rejects.toThrow("aborted");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(onData).not.toHaveBeenCalled();
	});

	test("reads bytes and writes text using the SDK file operations", async () => {
		const { sandbox, fetch } = await connected();
		const bytes = new Uint8Array([0, 255]);
		fetch
			.mockResolvedValueOnce(new Response(null))
			.mockResolvedValueOnce(new Response(bytes))
			.mockResolvedValueOnce(Response.json({ data: [{ name: "test file" }] }));
		const path = "/workspace/test file";
		await sandbox.writeFile(path, "hello");
		await expect(sandbox.readFile(path)).resolves.toEqual(bytes);
		await expect(sandbox.readdir("/workspace")).resolves.toEqual(["test file"]);
		expect(fetch.mock.calls[0]?.[0]).toMatch(
			/path=%2Fworkspace%2Ftest%20file$/,
		);
		expect(fetch.mock.calls[0]?.[1]).toMatchObject({
			method: "PUT",
			body: "hello",
		});
	});

	test("quotes paths for directory and existence checks", async () => {
		const { sandbox, fetch } = await connected();
		fetch
			.mockResolvedValueOnce(output("directory\n"))
			.mockResolvedValueOnce(output("", "", 1));
		await expect(sandbox.stat("/workspace/it's here")).resolves.toEqual({
			isDirectory: true,
		});
		await expect(sandbox.exists("/workspace/missing")).resolves.toBe(false);
		expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).cmd).toBe(
			"LC_ALL=C stat -L -c %F -- '/workspace/it'\\''s here'",
		);
	});
});

test.skipIf(process.env.SANDBOXPLEASE_LIVE !== "1")(
	"sandboxplease E2B smoke",
	async () => {
		const client = new SandboxPlease({
			baseURL: "https://api.sandboxplease.com",
		});
		const provider = sandboxpleaseProvider({
			client,
			create: {
				size: "small",
				timeout: 300,
				provider: { only: ["e2b"], allow_fallbacks: false },
			},
		});
		const sandboxId = await provider.create(context);
		console.log(`created ${sandboxId}`);
		try {
			const remote = await client.sandboxes.get(sandboxId);
			expect(remote.provider).toBe("e2b");
			console.log(`provider=${remote.provider} size=${remote.size.name}`);

			const sandbox = await provider.connect(context, sandboxId);
			if (!sandbox) throw new Error("sandbox did not connect");
			const result = await sandbox.exec("printf 'hello from Rivet\\n'", {
				cwd: sandbox.cwd,
			});
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("hello from Rivet\n");
			console.log(
				`exec exit=${result.exitCode} stdout=${result.stdout.trim()}`,
			);

			const path = `${sandbox.cwd}/smoke/output.txt`;
			await sandbox.writeFile(path, "SandboxPlease file round trip");
			const text = Buffer.from(await sandbox.readFile(path)).toString();
			expect(text).toBe("SandboxPlease file round trip");
			console.log(`file ${path} read=${text}`);
		} finally {
			await provider.destroy?.(context, sandboxId);
			const ended = await client.sandboxes.get(sandboxId);
			expect(ended.status).toBe("killed");
			console.log(`killed ${sandboxId} cost_usd=${ended.info.cost}`);
		}
	},
);
