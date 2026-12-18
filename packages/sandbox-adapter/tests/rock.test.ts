import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
		.mockResolvedValueOnce(success({ sandbox_id: "box" }))
		.mockResolvedValueOnce(
			success({ ...running, is_alive: false, state: "pending" }),
		)
		.mockResolvedValueOnce(success(running))
		.mockResolvedValueOnce(success({ exit_code: 0, stdout: "" }))
		.mockResolvedValueOnce(success(running))
		.mockResolvedValueOnce(success("stopped"))
		.mockResolvedValueOnce(success("deleted"));
	const provider = rockProvider(options);
	const id = await provider.create(ctx);
	expect(id).toBe("box");
	expect(fetch.mock.calls[0][0]).toBe(
		"https://gateway.test/tenant/apis/envs/sandbox/v1/start_async",
	);
	expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
		"X-API-Key": "test-key",
		"X-Cluster": "cpu",
	});
	expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
		image: "python:3",
	});
	expect(fetch.mock.calls[1][0]).toContain(
		"get_status?sandbox_id=box&include_all_states=true",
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
		.mockResolvedValueOnce(success(running))
		.mockResolvedValueOnce(success(running))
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
it("does not attempt to delete an unknown allocation", async () => {
	const fetch = mock().mockResolvedValueOnce(success({}));
	await expect(rockProvider(options).create(ctx)).rejects.toThrow("sandbox ID");
	expect(fetch).toHaveBeenCalledTimes(1);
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
async function local() {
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
		try {
			const { stdout, stderr } = await promisify(execFile)(program, args, {
				cwd,
				env: { PATH: process.env.PATH, TMPDIR: cwd },
			});
			return success({ stdout, stderr, exit_code: 0 });
		} catch (error) {
			return success({ exit_code: 1, stderr: String(error) });
		}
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
it("cleans up after a startup timeout with a fresh request deadline", async () => {
	const fetch = mock()
		.mockResolvedValueOnce(success(running))
		.mockResolvedValueOnce(
			success({ ...running, state: "pending", is_alive: false }),
		)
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
		.mockResolvedValueOnce(success(running))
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
