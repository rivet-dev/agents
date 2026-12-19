import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Sandbox, SandboxActorContext } from "../src/index.js";
import {
	type PcPlaceProviderOptions,
	pcplaceProvider,
} from "../src/pcplace.js";

// Runs against the live PC Place API with PCPLACE_API_KEY. Each PC is 1 GB
// and is deleted at the end.
const apiKey = process.env.PCPLACE_API_KEY;
const context: SandboxActorContext = {
	actorId: "pcplace-provider-test",
	client: () => undefined,
};

describe.skipIf(!apiKey)("pcplace provider", () => {
	const created: {
		provider: ReturnType<typeof pcplaceProvider>;
		id: string;
	}[] = [];
	let sandbox: Sandbox;

	async function start(options: PcPlaceProviderOptions = {}) {
		const provider = pcplaceProvider({ create: { size: "1gb" }, ...options });
		const id = await provider.create(context);
		created.push({ provider, id });
		const connected = await provider.connect(context, id);
		if (!connected) throw new Error("new sandbox did not connect");
		return { provider, id, sandbox: connected };
	}

	const run = (command: string, timeoutMs?: number) =>
		sandbox.exec(command, { cwd: sandbox.cwd, timeoutMs });

	beforeAll(async () => {
		({ sandbox } = await start());
	});

	afterAll(async () => {
		await Promise.all(
			created.map(({ provider, id }) => provider.destroy?.(context, id)),
		);
	});

	test("exec returns separate stdout and stderr, the exit code, cwd, and env", async () => {
		await sandbox.mkdir("/home/pc/sub");
		const result = await sandbox.exec(
			'echo "hello $NAME"; pwd; echo oops >&2; exit 3',
			{ cwd: "/home/pc/sub", env: { NAME: "it's me" } },
		);
		expect(result).toEqual({
			exitCode: 3,
			timedOut: false,
			stdout: "hello it's me\n/home/pc/sub\n",
			stderr: "oops\n",
		});
	});

	test("the command and env are not on any command line", async () => {
		const marker = `secret-${randomUUID()}`;
		const result = await sandbox.exec(
			'ps -eo args | grep -c "$MARKER" || true',
			{ cwd: sandbox.cwd, env: { MARKER: marker } },
		);
		// Only the grep itself.
		expect(result.stdout.trim()).toBe("1");
	});

	test("a missing cwd fails the command, not the call", async () => {
		const result = await sandbox.exec("echo never", { cwd: "/nope/missing" });
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("/nope/missing");
	});

	test("output streams before the command ends, and aborting kills it", async () => {
		const controller = new AbortController();
		const marker = `stream-${randomUUID()}`;
		let streamed: (chunk: string) => void = () => {};
		const firstChunk = new Promise<string>((resolve) => {
			streamed = resolve;
		});
		const pending = sandbox.exec(`echo ${marker}; sleep 301`, {
			cwd: sandbox.cwd,
			signal: controller.signal,
			onData: (chunk) => streamed(Buffer.from(chunk).toString()),
		});
		expect(await firstChunk).toBe(`${marker}\n`);
		const abortedAt = Date.now();
		controller.abort();
		await expect(pending).rejects.toThrow("aborted");
		expect(Date.now() - abortedAt).toBeLessThan(5_000);
		expect((await run("ps -eo args")).stdout).not.toContain("sleep 301");
	});

	test("a timeout kills the command and its children and reports it", async () => {
		const startedAt = Date.now();
		const result = await run(
			"echo started; (sleep 302; echo late); sleep 303",
			1500,
		);
		expect(Date.now() - startedAt).toBeLessThan(10_000);
		expect(result).toMatchObject({
			exitCode: null,
			timedOut: true,
			stdout: "started\n",
		});
		const ps = (await run("ps -eo args")).stdout;
		expect(ps).not.toContain("sleep 302");
		expect(ps).not.toContain("sleep 303");
	});

	test("a command longer than one request, with large output, keeps every byte", async () => {
		const result = await run(
			"sleep 7; head -c 3000000 /dev/zero | tr '\\0' a; echo; seq 1 50000 >&2",
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe(`${"a".repeat(3_000_000)}\n`);
		expect(result.stderr.split("\n").filter(Boolean)).toHaveLength(50_000);
	});

	test("a background process keeps running after the command returns", async () => {
		const result = await run("sleep 304 > /dev/null 2>&1 & echo started");
		expect(result).toMatchObject({ exitCode: 0, stdout: "started\n" });
		expect((await run("ps -eo args")).stdout).toContain("sleep 304");
		await run("pkill -f 'sleep 304'; true");
	});

	test("files round trip and missing files fail", async () => {
		const content = "line one\nline two with ünïcode\n";
		await sandbox.mkdir("/home/pc/files/nested");
		await sandbox.writeFile("/home/pc/files/a.txt", content);
		await sandbox.writeFile("/home/pc/files/.hidden", "");
		await sandbox.writeFile("/home/pc/files/odd name 'q'.txt", "x");
		expect(
			Buffer.from(await sandbox.readFile("/home/pc/files/a.txt")).toString(),
		).toBe(content);
		expect((await sandbox.readdir("/home/pc/files")).sort()).toEqual([
			".hidden",
			"a.txt",
			"nested",
			"odd name 'q'.txt",
		]);
		expect(await sandbox.stat("/home/pc/files/nested")).toEqual({
			isDirectory: true,
		});
		expect(await sandbox.stat("/home/pc/files/a.txt")).toEqual({
			isDirectory: false,
		});
		expect(await sandbox.exists("/home/pc/files/a.txt")).toBe(true);
		expect(await sandbox.exists("/home/pc/files/missing")).toBe(false);
		await expect(sandbox.readFile("/home/pc/files/missing")).rejects.toThrow(
			"ENOENT",
		);
		await expect(sandbox.readFile("/home/pc/files/nested")).rejects.toThrow(
			"EISDIR",
		);
		await expect(sandbox.stat("/home/pc/files/missing")).rejects.toThrow();
		await expect(
			sandbox.writeFile("/home/pc/missing/dir/a.txt", "x"),
		).rejects.toThrow();
	});

	test("large writes round trip and writes keep a file's mode", async () => {
		const big = `${"0123456789abcdef".repeat(128 * 1024)}ü\n`;
		await sandbox.writeFile("/home/pc/big.txt", big);
		expect(
			Buffer.from(await sandbox.readFile("/home/pc/big.txt")).toString(),
		).toBe(big);
		await sandbox.writeFile("/home/pc/run.sh", "echo one\n");
		await run("chmod 755 /home/pc/run.sh");
		await sandbox.writeFile("/home/pc/run.sh", "echo two\n");
		expect((await run("/home/pc/run.sh")).stdout).toBe("two\n");
	});

	test("a suspended sandbox keeps its files and a destroyed one is gone", async () => {
		const {
			provider,
			id,
			sandbox: first,
		} = await start({
			cwd: "/home/pc/project",
		});
		expect(await first.exists("/home/pc/project")).toBe(true);
		await first.writeFile("/home/pc/project/kept.txt", "kept");
		await provider.suspend?.(context, id);
		// A second suspend is a no-op.
		await provider.suspend?.(context, id);
		const resumed = await provider.connect(context, id);
		expect(
			Buffer.from(
				(await resumed?.readFile("/home/pc/project/kept.txt")) ?? [],
			).toString(),
		).toBe("kept");
		await provider.destroy?.(context, id);
		await provider.destroy?.(context, id);
		await provider.suspend?.(context, id);
		expect(await provider.connect(context, id)).toBeUndefined();
	});
});

test("the pcplace provider rejects a relative cwd", () => {
	expect(() => pcplaceProvider({ cwd: "work" })).toThrow();
});

test("the pcplace provider needs an API token", async () => {
	const provider = pcplaceProvider({
		apiKey: "",
		baseUrl: "http://127.0.0.1:9",
	});
	const saved = process.env.PCPLACE_API_KEY;
	delete process.env.PCPLACE_API_KEY;
	try {
		await expect(provider.create(context)).rejects.toThrow("PCPLACE_API_KEY");
	} finally {
		if (saved !== undefined) process.env.PCPLACE_API_KEY = saved;
	}
});
