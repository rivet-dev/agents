import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { rockProvider } from "../src/rock.js";

const ctx = { actorId: "actor", client: () => null };
const options = {
	baseUrl: "https://gateway.test/tenant/",
	image: "python:3",
	apiKey: "test-key",
	cluster: "cpu",
};
const success = (result: unknown) =>
	Response.json({ status: "Success", result });
const failure = (error: string) => Response.json({ status: "Failed", error });
const running = { sandbox_id: "box", state: "running", is_alive: true };
const missing = () => failure("Sandbox box not found");
const dirs: string[] = [];
afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
	);
});
function mock() {
	const fetch = vi.fn<typeof globalThis.fetch>();
	vi.stubGlobal("fetch", fetch);
	return fetch;
}
const start: typeof globalThis.fetch = async (_, init) =>
	success({ sandbox_id: JSON.parse(String(init?.body)).sandbox_id });
function statusForRequest(info: object): typeof globalThis.fetch {
	return async (url) =>
		success({
			...info,
			sandbox_id: new URL(String(url)).searchParams.get("sandbox_id"),
		});
}
const pending = { state: "pending", is_alive: false };
const missingForRequest: typeof globalThis.fetch = async (url) =>
	failure(
		`Sandbox ${new URL(String(url)).searchParams.get("sandbox_id")} not found`,
	);
it.each([
	{ cwd: "relative" },
	{ startupTimeoutMs: 0 },
	{ image: " " },
	{ baseUrl: "file:///tmp" },
])("rejects invalid options %j", (invalid) => {
	expect(() => rockProvider({ ...options, ...invalid })).toThrow();
});
it("routes requests to the cluster, waits for readiness and stops before deleting", async () => {
	const fetch = mock()
		.mockImplementationOnce(start)
		.mockImplementationOnce(statusForRequest(pending))
		.mockImplementationOnce(statusForRequest(running))
		.mockResolvedValueOnce(success({ exit_code: 0, stdout: "" }))
		.mockImplementationOnce(statusForRequest(running))
		.mockResolvedValueOnce(success("stopped"))
		.mockResolvedValueOnce(success("deleted"));
	const provider = rockProvider(options);
	const id = await provider.create(ctx);
	expect(id).toMatch(/^[a-f0-9]{32}$/);
	expect(fetch.mock.calls[0][0]).toBe(
		"https://gateway.test/tenant/apis/envs/sandbox/v1/start_async",
	);
	expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
		"X-API-Key": "test-key",
		"X-Cluster": "cpu",
		"ROUTE-KEY": id,
	});
	expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
		image: "python:3",
		sandbox_id: id,
	});
	expect(fetch.mock.calls[1][0]).toContain(
		`get_status?sandbox_id=${id}&include_all_states=true`,
	);
	await provider.destroy?.(ctx, id);
	expect(
		fetch.mock.calls
			.slice(-2)
			.map(([url]) => new URL(String(url)).pathname.split("/").pop()),
	).toEqual(["stop", "delete"]);
});
it("cleans up an allocated sandbox if workspace creation fails", async () => {
	const fetch = mock()
		.mockImplementationOnce(start)
		.mockImplementationOnce(statusForRequest(running))
		.mockResolvedValueOnce(
			success({ exit_code: 1, stderr: "permission denied" }),
		)
		.mockResolvedValueOnce(success("stopped"))
		.mockResolvedValueOnce(success("deleted"));
	await expect(rockProvider(options).create(ctx)).rejects.toThrow(
		"permission denied",
	);
	expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/\/delete$/);
});
it("never destroys an unexpected ID returned by start_async", async () => {
	const fetch = mock()
		.mockResolvedValueOnce(success({ sandbox_id: "foreign" }))
		.mockImplementation(missingForRequest);
	await expect(rockProvider(options).create(ctx)).rejects.toThrow(
		"sandbox ID mismatch",
	);
	for (const [url] of fetch.mock.calls.slice(1)) {
		expect(url).toContain("get_status?");
		expect(url).not.toContain("foreign");
	}
});
it("never attempts cleanup on a sandbox ID conflict", async () => {
	const fetch = mock().mockImplementationOnce(async (_, init) =>
		failure(
			`Sandbox ${JSON.parse(String(init?.body)).sandbox_id} already exists`,
		),
	);
	await expect(rockProvider(options).create(ctx)).rejects.toThrow(
		"already exists",
	);
	expect(fetch).toHaveBeenCalledTimes(1);
});
it("reconciles the requested sandbox ID after a lost allocation response", async () => {
	const fetch = mock()
		.mockRejectedValueOnce(new Error("response lost"))
		.mockImplementationOnce(missingForRequest)
		.mockImplementationOnce(statusForRequest(running))
		.mockResolvedValueOnce(success("stopped"))
		.mockResolvedValueOnce(success("deleted"));
	await expect(rockProvider(options).create(ctx)).rejects.toThrow(
		"response lost",
	);
	const id = JSON.parse(String(fetch.mock.calls[0][1]?.body)).sandbox_id;
	expect(id).toMatch(/^[a-f0-9]{32}$/);
	expect(fetch.mock.calls[1][0]).toContain(`get_status?sandbox_id=${id}&`);
	expect(fetch.mock.calls[2][0]).toContain(`get_status?sandbox_id=${id}&`);
	expect(
		fetch.mock.calls
			.slice(3)
			.map(([url, init]) => [
				new URL(String(url)).pathname.split("/").pop(),
				JSON.parse(String(init?.body)).sandbox_id,
			]),
	).toEqual([
		["stop", id],
		["delete", id],
	]);
});
it.each([
	["image_pull", "failed"],
	["docker_run", "timeout"],
])("reports a terminal %s phase while pending and cleans up", async (name, status) => {
	const fetch = mock()
		.mockImplementationOnce(start)
		.mockImplementationOnce(
			statusForRequest({
				...pending,
				status: { [name]: { status, message: "worker failure" } },
			}),
		)
		.mockResolvedValueOnce(success("stopped"))
		.mockResolvedValueOnce(success("deleted"));
	await expect(
		rockProvider({ ...options, startupTimeoutMs: 500 }).create(ctx),
	).rejects.toThrow(`${name}: worker failure`);
	expect(fetch.mock.calls[2][0]).toMatch(/\/stop$/);
	expect(fetch.mock.calls[3][0]).toMatch(/\/delete$/);
});
it("treats missing and deleted sandboxes idempotently", async () => {
	const fetch = mock()
		.mockResolvedValueOnce(missing())
		.mockResolvedValueOnce(success({ ...running, state: "deleted" }))
		.mockResolvedValueOnce(missing());
	const provider = rockProvider(options);
	expect(await provider.connect(ctx, "box")).toBeUndefined();
	expect(await provider.connect(ctx, "box")).toBeUndefined();
	await provider.destroy?.(ctx, "box");
	expect(fetch).toHaveBeenCalledTimes(3);
});
it.each([
	401, 403, 404, 429, 500,
])("propagates HTTP %i instead of replacing the sandbox", async (status) => {
	mock().mockImplementation(async () => new Response(null, { status }));
	const p = rockProvider(options);
	await expect(p.connect(ctx, "box")).rejects.toThrow(String(status));
	await expect(p.destroy?.(ctx, "box")).rejects.toThrow(String(status));
});
it("rejects mismatched IDs, stopped sandboxes and gateway failures", async () => {
	mock()
		.mockResolvedValueOnce(success({ ...running, sandbox_id: "another" }))
		.mockResolvedValueOnce(success({ ...running, state: "stopped" }))
		.mockResolvedValueOnce(failure("invalid credentials"))
		.mockRejectedValueOnce(new Error("offline"));
	const provider = rockProvider(options);
	for (const message of [
		"mismatch",
		"not running",
		"invalid credentials",
		"offline",
	])
		await expect(provider.connect(ctx, "box")).rejects.toThrow(message);
});

// Run the exact argv sent to ROCK against an isolated temporary workspace.
// Only the HTTP boundary is mocked. No cluster account is needed.
async function local(
	afterExecute?: (
		script: string,
		signal: AbortSignal,
		stdout: string,
	) => Promise<void>,
) {
	const cwd = await mkdtemp(join(tmpdir(), "rock-test-"));
	dirs.push(cwd);
	const fetch = mock().mockImplementation(async (url, init) => {
		if (String(url).includes("/get_status?")) return success(running);
		expect(String(url)).toMatch(/\/execute$/);
		const body = JSON.parse(String(init?.body));
		expect(body).toMatchObject({
			sandbox_id: "box",
			shell: false,
			check: false,
		});
		const [program, ...args] = body.command;
		expect(program).toBe("python3");
		let response: { stdout: string; stderr: string };
		try {
			response = await promisify(execFile)(program, args, {
				cwd,
				env: { PATH: process.env.PATH, TMPDIR: cwd },
			});
		} catch (error) {
			return success({ exit_code: 1, stderr: String(error) });
		}
		if (!init?.signal) throw new Error("expected request deadline");
		await afterExecute?.(args[1], init.signal, response.stdout);
		return success({ ...response, exit_code: 0 });
	});
	const provider = rockProvider({ ...options, cwd });
	const box = await provider.connect(ctx, "box");
	if (!box) throw new Error("missing sandbox");
	return { box, cwd, fetch, provider };
}
it("preserves bytes, unusual paths, large and empty writes across reconnects", async () => {
	const { box, cwd, provider } = await local();
	const dir = join(cwd, "dir ' $HOME");
	const path = join(dir, "file\nname");
	await box.mkdir(dir);
	expect(await box.exists(path)).toBe(false);
	const content = "岩".repeat(45000);
	await box.writeFile(path, content);
	const next = await provider.connect(ctx, "box");
	expect(await next?.readFile(path)).toEqual(Buffer.from(content));
	expect(await box.readdir(dir)).toEqual(["file\nname"]);
	expect(await box.stat(dir)).toEqual({ isDirectory: true });
	expect(await box.stat(path)).toEqual({ isDirectory: false });
	await box.writeFile(path, "");
	expect(await box.readFile(path)).toHaveLength(0);
	await expect(box.stat(join(dir, "missing"))).rejects.toThrow();
});
it("streams both channels, preserves cwd and env, and returns nonzero exits", async () => {
	const { box, cwd } = await local();
	const chunks: Uint8Array[] = [];
	const result = await box.exec(
		'printf "%s" "$NAME"; printf error >&2; exit 7',
		{ cwd, env: { NAME: "a '$HOME" }, onData: (data) => chunks.push(data) },
	);
	expect(result).toEqual({
		exitCode: 7,
		timedOut: false,
		stdout: "a '$HOME",
		stderr: "error",
	});
	expect(Buffer.concat(chunks).toString()).toContain("error");
});
it("drains multiple output pages without duplication", async () => {
	const { box, cwd } = await local();
	const result = await box.exec('python3 -c \'print("x"*150000,end="")\'', {
		cwd,
	});
	expect(result.stdout).toBe("x".repeat(150000));
});
it.each([
	["kill -TERM $$", null],
	["kill -TERM 0", null],
	["exit 143", 143],
] as const)("distinguishes signal death from exit codes for %s", async (command, exitCode) => {
	const { box, cwd } = await local();
	expect(await box.exec(command, { cwd, timeoutMs: 3000 })).toMatchObject({
		exitCode,
		timedOut: false,
	});
	expect(await readdir(cwd)).toEqual([]);
});

it.each([
	"abort",
	"timeout",
])("interrupts an in-flight poll on %s", async (mode) => {
	const controller = new AbortController();
	let blocked: AbortSignal | undefined;
	const { box, cwd } = await local(async (script, signal) => {
		if (!script.includes("def read(") || blocked) return;
		blocked = signal;
		if (mode === "abort") controller.abort();
		// Model a slow fetch that returns only after the command's side effect,
		// unless the request signal cancels it first.
		await delay(1800, undefined, { signal });
	});
	const result = box.exec("sleep 1.2; touch leaked", {
		cwd,
		signal: controller.signal,
		timeoutMs: mode === "timeout" ? 650 : 0,
	});
	if (mode === "abort") await expect(result).rejects.toThrow("aborted");
	else
		await expect(result).resolves.toMatchObject({
			exitCode: null,
			timedOut: true,
		});
	expect(blocked?.aborted).toBe(true);
	await delay(1300);
	expect(await readdir(cwd)).toEqual([]);
});

it.each([
	"aborted",
	"lost launch response",
])("stops a running command when launch is interrupted (%s)", async (error) => {
	const controller = new AbortController();
	const { box, cwd } = await local(async (script) => {
		if (!script.includes("subprocess.Popen")) return;
		await vi.waitFor(async () =>
			expect(await readdir(cwd)).toContain("started"),
		);
		if (error === "lost launch response") throw new Error(error);
		controller.abort();
		// Cleanup must start even if the transport ignores cancellation.
		await delay(1200);
	});
	await expect(
		box.exec("touch started; sleep 0.6; touch leaked", {
			cwd,
			signal: controller.signal,
		}),
	).rejects.toThrow(error);
	await delay(700);
	expect(await readdir(cwd)).toEqual(["started"]);
});

it("drains both channels past the deadline once the process has exited", async () => {
	let delayed = false,
		held = false;
	const { box, cwd } = await local(async (script, signal, stdout) => {
		if (!script.includes("def read(")) return;
		if (delayed && !held) {
			held = true;
			await delay(1100, undefined, { signal });
		}
		const [, , status, more] = JSON.parse(stdout);
		if (status && more) delayed = true;
	});
	const result = await box.exec(
		`python3 -c 'import sys; print("x"*1048576,end=""); print("e"*131072,file=sys.stderr,end="")'`,
		{ cwd, timeoutMs: 1000 },
	);
	expect(held).toBe(true);
	expect(result.timedOut).toBe(false);
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toBe("x".repeat(1048576));
	expect(result.stderr).toBe("e".repeat(131072));
});
it("aborts before starting a process", async () => {
	const { box, cwd, fetch } = await local();
	await expect(
		box.exec("exit 1", { cwd, signal: AbortSignal.abort() }),
	).rejects.toThrow("aborted");
	expect(fetch).toHaveBeenCalledTimes(1);
});
it("kills the process group on timeout or cancellation", async () => {
	const { box, cwd } = await local();
	const command = "echo started; sleep 2; touch leaked";
	const timed = await box.exec(command, { cwd, timeoutMs: 100 });
	expect(timed).toMatchObject({ timedOut: true, exitCode: null });
	const controller = new AbortController();
	await expect(
		box.exec(command, {
			cwd,
			signal: controller.signal,
			onData: () => controller.abort(),
		}),
	).rejects.toThrow("aborted");
	await new Promise((resolve) => setTimeout(resolve, 2100));
	expect(await box.exists(join(cwd, "leaked"))).toBe(false);
	expect(await box.readdir(cwd)).toEqual([]);
});
it("uses a fresh deadline to recover an allocation when start_async times out", async () => {
	const fetch = mock()
		.mockImplementationOnce(async (_, init) => {
			await delay(1000, undefined, { signal: init?.signal ?? undefined });
			throw new Error("expected a startup timeout");
		})
		.mockImplementationOnce(statusForRequest(pending))
		.mockResolvedValueOnce(success("stopped"))
		.mockResolvedValueOnce(success("deleted"));
	await expect(
		rockProvider({ ...options, startupTimeoutMs: 40 }).create(ctx),
	).rejects.toThrow(/aborted/i);
	expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
	expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(false);
	expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/\/delete$/);
});
it("cleans up after a startup timeout with a fresh request deadline", async () => {
	const fetch = mock()
		.mockImplementationOnce(start)
		.mockImplementationOnce(statusForRequest(pending))
		.mockResolvedValueOnce(success("stopped"))
		.mockResolvedValueOnce(success("deleted"));
	await expect(
		rockProvider({ ...options, startupTimeoutMs: 40 }).create(ctx),
	).rejects.toThrow();
	expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/\/delete$/);
	expect(fetch.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(false);
});
it("retains the setup and cleanup errors when the cluster rejects both", async () => {
	mock()
		.mockImplementationOnce(start)
		.mockResolvedValueOnce(failure("unavailable"))
		.mockResolvedValueOnce(failure("stop failed"));
	await expect(rockProvider(options).create(ctx)).rejects.toMatchObject({
		errors: [
			expect.objectContaining({
				message: expect.stringContaining("unavailable"),
			}),
			expect.objectContaining({
				message: expect.stringContaining("stop failed"),
			}),
		],
	});
});
it("deletes an already stopped sandbox without stopping twice", async () => {
	const fetch = mock()
		.mockResolvedValueOnce(success({ ...running, state: "stopped" }))
		.mockResolvedValueOnce(success("deleted"));
	await rockProvider(options).destroy?.(ctx, "box");
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(fetch.mock.calls[1][0]).toMatch(/\/delete$/);
});
it("returns arbitrary file bytes without decoding them as text", async () => {
	const { box, cwd } = await local();
	await box.exec('python3 -c \'open("bytes","wb").write(bytes(range(256)))\'', {
		cwd,
	});
	expect(await box.readFile(join(cwd, "bytes"))).toEqual(
		Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
	);
});
it.runIf(process.env.ROCK_TEST_URL && process.env.ROCK_TEST_IMAGE)(
	"runs against a configured ROCK cluster",
	async () => {
		const p = rockProvider({
			baseUrl: String(process.env.ROCK_TEST_URL),
			image: String(process.env.ROCK_TEST_IMAGE),
			apiKey: process.env.ROCK_TEST_API_KEY,
			cluster: process.env.ROCK_TEST_CLUSTER,
		});
		const id = await p.create(ctx);
		try {
			const box = await p.connect(ctx, id);
			if (!box) throw new Error("sandbox missing after creation");
			await box.writeFile(`${box.cwd}/hello`, "hello");
			const next = await p.connect(ctx, id);
			expect(
				await next?.exec("cat hello; printf err >&2; exit 7", { cwd: box.cwd }),
			).toEqual({
				stdout: "hello",
				stderr: "err",
				exitCode: 7,
				timedOut: false,
			});
		} finally {
			await p.destroy?.(ctx, id);
		}
		expect(await p.connect(ctx, id)).toBeUndefined();
	},
);
