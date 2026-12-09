import {
	AmberApiError,
	AmberClient,
	AmberConflictError,
	AmberNotFoundError,
	ExecResult,
} from "@amber-sandbox/sdk";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { type AmberProviderOptions, amberProvider } from "../src/amber.js";
import type { Sandbox, SandboxActorContext } from "../src/index.js";

const context: SandboxActorContext = {
	actorId: "amber-provider-test",
	client: () => undefined,
};

const notFound = () =>
	new AmberNotFoundError({ status: 404, code: "not_found", message: "gone" });

/** Records the calls the provider makes. A sandbox's commands answer from `answer`. */
class FakeAmber {
	boxes = new Map<string, Record<string, unknown>>();
	calls: unknown[][] = [];
	createError: Error | undefined;
	placeBeforeError = false;
	answer = (_argv: string[]) => new ExecResult({ exitCode: 0 });
	runs = new Map<string, (result: ExecResult) => void>();
	/** Commands wait for this before they answer. */
	gate: Promise<void> | undefined;
	attachError: Error | undefined;
	stopError: Error | undefined;
	/** The output stream of a stopped run never ends, as a stream whose socket hangs. */
	hungAttach = false;
	/** Sandboxes whose lease ended. Amber keeps them for a while, but refuses a new lease. */
	expired = new Set<string>();
	/** Lease writes wait for this before Amber answers them. */
	leaseGate: Promise<void> | undefined;
	leaseError: Error | undefined;
	/** Runs while a detached run starts. */
	onStart = () => {};

	client() {
		return this as unknown as AmberClient;
	}

	async create(options: Record<string, unknown>) {
		this.calls.push(["create", options]);
		const id = `box_${this.boxes.size + 1}`;
		if (this.createError && !this.placeBeforeError) throw this.createError;
		this.boxes.set(id, options);
		if (this.createError) throw this.createError;
		return { id };
	}

	async list(options: { labels: Record<string, string> }) {
		return [...this.boxes]
			.filter(([, box]) =>
				Object.entries(options.labels).every(
					([key, value]) =>
						(box.labels as Record<string, string>)[key] === value,
				),
			)
			.map(([id]) => ({ id, state: "running" }));
	}

	async delete(id: string) {
		this.calls.push(["delete", id]);
		if (!this.boxes.delete(id)) throw notFound();
	}

	async extendLease(id: string, ttl: number | null) {
		this.calls.push(["lease", id, ttl]);
		await this.leaseGate;
		if (this.leaseError) throw this.leaseError;
		if (!this.boxes.has(id)) throw notFound();
		if (this.expired.has(id))
			throw new AmberConflictError({
				status: 409,
				code: "lease_expired",
				message: "This sandbox lease has expired.",
			});
	}

	attachSandbox(id: string) {
		const fake = this;
		return {
			id,
			async exec(argv: string[], options: Record<string, unknown>) {
				fake.calls.push(["exec", argv, options]);
				await fake.gate;
				return fake.answer(argv);
			},
			async execDetached(argv: string[], options: Record<string, unknown>) {
				fake.calls.push(["execDetached", argv, options]);
				fake.onStart();
				return { runId: "run_1", sandboxId: id, raw: {} };
			},
			attach(runId: string, options: Record<string, unknown>) {
				fake.calls.push(["attach", runId, options]);
				if (fake.attachError) return Promise.reject(fake.attachError);
				return new Promise<ExecResult>((resolve) =>
					fake.runs.set(runId, resolve),
				);
			},
			async stop(runId: string) {
				fake.calls.push(["stop", runId]);
				if (fake.stopError) throw fake.stopError;
				const result = new ExecResult({
					exitCode: null,
					signal: 9,
					stopped: true,
				});
				if (!fake.hungAttach) fake.runs.get(runId)?.(result);
				return result;
			},
		};
	}
}

async function connected(fake: FakeAmber, options: AmberProviderOptions = {}) {
	const provider = amberProvider({ client: fake.client(), ...options });
	const id = await provider.create(context);
	const sandbox = await provider.connect(context, id);
	if (!sandbox) throw new Error("new sandbox did not connect");
	return { provider, id, sandbox };
}

describe("amber provider", () => {
	test("a new sandbox is labelled, reaches the internet, and holds a lease until the actor connects", async () => {
		const fake = new FakeAmber();
		const { id } = await connected(fake, { size: "s" });
		const [, options] = fake.calls[0] as [string, Record<string, unknown>];
		const labels = options.labels as Record<string, string>;
		expect(options).toMatchObject({
			size: "s",
			network: "public",
			ttlSeconds: 3600,
		});
		expect(labels.created_by).toBe("rivet");
		expect(labels.create_id).toMatch(/^[0-9a-f]{16}$/);
		// Connecting clears the lease, so the sandbox lives until the actor is destroyed.
		expect(fake.calls[1]).toEqual(["lease", id, null]);
	});

	test("with ttlSeconds, the lease is set on connect and renewed when more than half spent", async () => {
		vi.useFakeTimers();
		try {
			const fake = new FakeAmber();
			const { id, sandbox } = await connected(fake, { ttlSeconds: 600 });
			expect(fake.calls[0]).toMatchObject(["create", { ttlSeconds: 600 }]);
			expect(fake.calls[1]).toEqual(["lease", id, 600]);
			vi.advanceTimersByTime(299_000);
			await sandbox.exists("/tmp");
			expect(fake.calls.filter(([kind]) => kind === "lease")).toHaveLength(1);
			vi.advanceTimersByTime(2_000);
			await sandbox.exists("/tmp");
			expect(fake.calls.filter(([kind]) => kind === "lease")).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	test("a create that fails after Amber placed the sandbox deletes it and keeps the error", async () => {
		const fake = new FakeAmber();
		fake.createError = new Error("504 after placement");
		fake.placeBeforeError = true;
		const provider = amberProvider({ client: fake.client() });
		await expect(provider.create(context)).rejects.toThrow(
			"504 after placement",
		);
		expect(fake.boxes.size).toBe(0);
		expect(fake.calls.at(-1)).toEqual(["delete", "box_1"]);
	});

	test("a sandbox whose lease ended is deleted and connects as undefined", async () => {
		const fake = new FakeAmber();
		const { provider, id } = await connected(fake, { ttlSeconds: 60 });
		fake.expired.add(id);
		expect(await provider.connect(context, id)).toBeUndefined();
		expect(fake.calls.at(-1)).toEqual(["delete", id]);
		expect(fake.boxes.has(id)).toBe(false);
	});

	test("a sandbox that no longer exists connects as undefined, and destroying it again succeeds", async () => {
		const fake = new FakeAmber();
		const { provider, id } = await connected(fake);
		await provider.destroy?.(context, id);
		expect(await provider.connect(context, id)).toBeUndefined();
		await expect(provider.destroy?.(context, id)).resolves.toBeUndefined();
	});

	test("commands run under /bin/sh as the agent user, and a timeout reports a null exit code", async () => {
		const fake = new FakeAmber();
		const { sandbox } = await connected(fake);
		fake.answer = () =>
			new ExecResult({
				exitCode: null,
				signal: 9,
				timedOut: true,
				stdout: Buffer.from("partial\n"),
			});
		const result = await sandbox.exec("sleep 5", {
			cwd: "/work",
			env: { A: "1" },
			timeoutMs: 1_000,
		});
		expect(result).toEqual({
			exitCode: null,
			timedOut: true,
			stdout: "partial\n",
			stderr: "",
		});
		expect(fake.calls.at(-1)).toMatchObject([
			"exec",
			["/bin/sh", "-c", "sleep 5"],
			{ cwd: "/work", env: { A: "1" }, user: "agent", timeoutMs: 1_000 },
		]);
	});

	test("an abort stops the detached run and rejects with aborted", async () => {
		const fake = new FakeAmber();
		const { sandbox } = await connected(fake);
		const controller = new AbortController();
		const running = sandbox.exec("sleep 300", {
			cwd: sandbox.cwd,
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(fake.runs.has("run_1")).toBe(true));
		controller.abort();
		await expect(running).rejects.toThrow("aborted");
		expect(fake.calls.at(-1)).toEqual(["stop", "run_1"]);
		await expect(
			sandbox.exec("true", { cwd: sandbox.cwd, signal: controller.signal }),
		).rejects.toThrow("aborted");
		expect(fake.calls.at(-1)).toEqual(["stop", "run_1"]);
	});

	test("an abort rejects once Amber confirms the stop, even when the output stream hangs", async () => {
		for (const stopError of [undefined, notFound()]) {
			const fake = new FakeAmber();
			const { sandbox } = await connected(fake);
			fake.hungAttach = true;
			fake.stopError = stopError;
			const controller = new AbortController();
			const running = sandbox.exec("sleep 300", {
				cwd: sandbox.cwd,
				signal: controller.signal,
			});
			await vi.waitFor(() => expect(fake.runs.has("run_1")).toBe(true));
			controller.abort();
			await expect(running).rejects.toThrow("aborted");
			expect(fake.calls.at(-1)).toEqual(["stop", "run_1"]);
		}
	});

	test("a stop that fails is reported, not hidden behind aborted", async () => {
		const fake = new FakeAmber();
		const { sandbox } = await connected(fake);
		fake.stopError = new AmberApiError({
			status: 503,
			code: "service_unreachable",
			message: "the sandbox could not be reached",
		});
		const controller = new AbortController();
		const running = sandbox.exec("sleep 300", {
			cwd: sandbox.cwd,
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(fake.runs.has("run_1")).toBe(true));
		controller.abort();
		await expect(running).rejects.toThrow("service_unreachable");
	});

	test("the abort signal reaches the output stream, and an abort during the start never opens it", async () => {
		const fake = new FakeAmber();
		const { sandbox } = await connected(fake);
		const controller = new AbortController();
		const running = sandbox.exec("sleep 300", {
			cwd: sandbox.cwd,
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(fake.runs.has("run_1")).toBe(true));
		const attach = fake.calls.find(([kind]) => kind === "attach");
		expect((attach?.[2] as { signal?: AbortSignal }).signal).toBe(
			controller.signal,
		);
		controller.abort();
		await expect(running).rejects.toThrow("aborted");

		const early = new AbortController();
		fake.onStart = () => early.abort();
		const before = fake.calls.length;
		await expect(
			sandbox.exec("sleep 300", { cwd: sandbox.cwd, signal: early.signal }),
		).rejects.toThrow("aborted");
		expect(fake.calls.slice(before).map(([kind]) => kind)).toEqual([
			"execDetached",
			"stop",
		]);
	});

	test("an output stream that fails and a stop that fails are both reported", async () => {
		const fake = new FakeAmber();
		const { sandbox } = await connected(fake);
		const streamError = new Error("stream dropped");
		const stopError = new AmberApiError({
			status: 503,
			code: "service_unreachable",
			message: "the sandbox could not be reached",
		});
		fake.attachError = streamError;
		fake.stopError = stopError;
		const error = await sandbox
			.exec("sleep 300", {
				cwd: sandbox.cwd,
				signal: new AbortController().signal,
			})
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors).toEqual([streamError, stopError]);
		expect((error as Error).message).toContain("stream dropped");
		expect((error as Error).message).toContain(
			"did not confirm that the command stopped",
		);
		expect((error as Error).message).toContain("service_unreachable");
	});

	test("with ttlSeconds, commands share one renewal timer, and a slow renewal is not repeated", async () => {
		vi.useFakeTimers();
		try {
			const fake = new FakeAmber();
			const { sandbox } = await connected(fake, { ttlSeconds: 10 });
			const writes = () =>
				fake.calls.filter(([kind]) => kind === "lease").length - 1;
			const gate = () => {
				let open = () => {};
				const closed = new Promise<void>((resolve) => {
					open = resolve;
				});
				return { closed, open };
			};
			const first = gate();
			const second = gate();
			fake.gate = first.closed;
			const one = sandbox.exec("sleep 60", { cwd: sandbox.cwd });
			await vi.advanceTimersByTimeAsync(2_500);
			fake.gate = second.closed;
			const two = sandbox.exec("sleep 60", { cwd: sandbox.cwd });
			// One timer for both commands: writes at 5 s and 10 s, not also at 7.5 s and 12.5 s.
			await vi.advanceTimersByTimeAsync(10_000);
			expect(writes()).toBe(2);
			// Amber answers slowly: the write at 15 s is the only one until it is answered.
			const site = gate();
			fake.leaseGate = site.closed;
			await vi.advanceTimersByTimeAsync(15_000);
			expect(writes()).toBe(3);
			site.open();
			fake.leaseGate = undefined;
			// The first command ends, and the timer goes on for the second.
			first.open();
			await one;
			await vi.advanceTimersByTimeAsync(5_000);
			expect(writes()).toBe(4);
			// The last command ends, and the timer stops.
			second.open();
			await two;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(writes()).toBe(4);
		} finally {
			vi.useRealTimers();
		}
	});

	test("with ttlSeconds, a renewal that fails is tried again on the next tick", async () => {
		vi.useFakeTimers();
		try {
			const fake = new FakeAmber();
			const { sandbox } = await connected(fake, { ttlSeconds: 10 });
			const writes = () =>
				fake.calls.filter(([kind]) => kind === "lease").length - 1;
			let finish = () => {};
			fake.gate = new Promise<void>((resolve) => {
				finish = resolve;
			});
			fake.leaseError = new Error("the site could not be reached");
			const running = sandbox.exec("sleep 60", { cwd: sandbox.cwd });
			await vi.advanceTimersByTimeAsync(5_000);
			expect(writes()).toBe(1);
			fake.leaseError = undefined;
			await vi.advanceTimersByTimeAsync(5_000);
			expect(writes()).toBe(2);
			finish();
			await running;
		} finally {
			vi.useRealTimers();
		}
	});

	test("an output stream that fails stops the run before the error is reported", async () => {
		const fake = new FakeAmber();
		const { sandbox } = await connected(fake);
		fake.attachError = new Error("stream dropped");
		await expect(
			sandbox.exec("sleep 300", {
				cwd: sandbox.cwd,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("stream dropped");
		expect(fake.calls.at(-1)).toEqual(["stop", "run_1"]);
	});

	test("with ttlSeconds, the lease is renewed while a long command runs, and not after it", async () => {
		vi.useFakeTimers();
		try {
			const fake = new FakeAmber();
			const { sandbox } = await connected(fake, { ttlSeconds: 10 });
			const leases = () =>
				fake.calls.filter(([kind]) => kind === "lease").length;
			let finish = () => {};
			fake.gate = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const running = sandbox.exec("sleep 60", { cwd: sandbox.cwd });
			await vi.advanceTimersByTimeAsync(25_000);
			expect(leases()).toBe(6);
			finish();
			await running;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(leases()).toBe(6);
		} finally {
			vi.useRealTimers();
		}
	});

	test("errors the provider writes hide addresses, internal hosts and tokens", async () => {
		const fake = new FakeAmber();
		const { sandbox } = await connected(fake);
		const token = "a".repeat(64);
		fake.answer = () =>
			new ExecResult({
				exitCode: 1,
				stderr: Buffer.from(`mkdir: 10.1.2.3:443 node.door.ac0.app ${token}\n`),
			});
		const error = await sandbox.mkdir("/x").catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		for (const leak of ["10.1.2.3", "node.door.ac0.app", token])
			expect((error as Error).message).not.toContain(leak);
		fake.answer = () => {
			throw new AmberApiError({
				status: 422,
				code: "not_started",
				message:
					"/bin/sh could not be started: No such file or directory (os error 2)",
			});
		};
		await expect(
			sandbox.exec("pwd", { cwd: "/srv/node.door.ac0.app/10.1.2.3" }),
		).rejects.toThrow(
			"could not start /bin/sh in /srv/[redacted]/[redacted]: No such file or directory",
		);
	});

	test("a missing working directory is named in the error", async () => {
		const fake = new FakeAmber();
		const { sandbox } = await connected(fake);
		fake.answer = () => {
			throw new AmberApiError({
				status: 422,
				code: "not_started",
				message:
					"/bin/sh could not be started: No such file or directory (os error 2)",
			});
		};
		await expect(sandbox.exec("pwd", { cwd: "/gone" })).rejects.toThrow(
			"could not start /bin/sh in /gone: No such file or directory",
		);
	});
});

// Runs against Amber when AMBER_API_KEY is set. Each test sandbox is deleted afterwards.
describe.skipIf(!process.env.AMBER_API_KEY)("amber provider on Amber", () => {
	let client: AmberClient;
	const created: { provider: ReturnType<typeof amberProvider>; id: string }[] =
		[];
	let sandbox: Sandbox;

	async function start(options: AmberProviderOptions = {}) {
		const provider = amberProvider({ client, ...options });
		const id = await provider.create(context);
		created.push({ provider, id });
		const connected = await provider.connect(context, id);
		if (!connected) throw new Error("new sandbox did not connect");
		return { provider, id, sandbox: connected };
	}

	beforeAll(async () => {
		client = new AmberClient();
		({ sandbox } = await start());
	});

	afterAll(async () => {
		await Promise.all(
			created.map(({ provider, id }) => provider.destroy?.(context, id)),
		);
		client?.close();
	});

	test("exec returns separate stdout and stderr, the exit code, cwd, and env", async () => {
		await sandbox.mkdir("/home/agent/sub");
		const result = await sandbox.exec(
			'echo "$GREETING"; pwd; echo oops >&2; exit 3',
			{
				cwd: "/home/agent/sub",
				env: { GREETING: "hello" },
			},
		);
		expect(result).toEqual({
			exitCode: 3,
			timedOut: false,
			stdout: "hello\n/home/agent/sub\n",
			stderr: "oops\n",
		});
	});

	test("output streams before the command ends, and aborting kills it and ends its output", async () => {
		const controller = new AbortController();
		const chunks: string[] = [];
		const running = sandbox.exec(
			"echo $$ > /tmp/pid; echo started; while :; do echo tick; sleep 0.05; done",
			{
				cwd: sandbox.cwd,
				signal: controller.signal,
				onData: (chunk) => chunks.push(Buffer.from(chunk).toString()),
			},
		);
		await vi.waitFor(() => expect(chunks.join("")).toContain("tick"), {
			timeout: 30_000,
		});
		controller.abort();
		const seen = chunks.length;
		await expect(running).rejects.toThrow("aborted");
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(chunks.length).toBe(seen);
		const alive = await sandbox.exec('kill -0 "$(cat /tmp/pid)"', {
			cwd: sandbox.cwd,
		});
		expect(alive.exitCode).not.toBe(0);
	});

	test("a timeout kills the command and reports it", async () => {
		const result = await sandbox.exec("echo partial; sleep 30", {
			cwd: sandbox.cwd,
			timeoutMs: 1_000,
			signal: new AbortController().signal,
		});
		expect(result).toEqual({
			exitCode: null,
			timedOut: true,
			stdout: "partial\n",
			stderr: "",
		});
	});

	test("files round trip, and a missing file fails", async () => {
		await sandbox.mkdir("/home/agent/dir/nested");
		await sandbox.writeFile("/home/agent/dir/a b.txt", "héllo\r\n");
		await sandbox.writeFile("/home/agent/dir/.hidden", "");
		expect(
			Buffer.from(await sandbox.readFile("/home/agent/dir/a b.txt")).toString(),
		).toBe("héllo\r\n");
		expect((await sandbox.readdir("/home/agent/dir")).sort()).toEqual([
			".hidden",
			"a b.txt",
			"nested",
		]);
		expect(await sandbox.stat("/home/agent/dir")).toEqual({
			isDirectory: true,
		});
		expect(await sandbox.stat("/home/agent/dir/a b.txt")).toEqual({
			isDirectory: false,
		});
		expect(await sandbox.exists("/home/agent/dir/.hidden")).toBe(true);
		expect(await sandbox.exists("/home/agent/missing")).toBe(false);
		await expect(sandbox.readFile("/home/agent/missing")).rejects.toThrow(
			"No such file or directory",
		);
		await expect(sandbox.stat("/home/agent/missing")).rejects.toThrow(
			"No such file or directory",
		);
	});

	test("the sandbox reaches the internet", async () => {
		const result = await sandbox.exec(
			"curl -sS --max-time 8 -o /dev/null https://pypi.org/simple/",
			{ cwd: sandbox.cwd },
		);
		expect(result).toMatchObject({ exitCode: 0, stderr: "" });
	});

	test("a destroyed sandbox connects as undefined", async () => {
		const { provider, id } = await start();
		await provider.destroy?.(context, id);
		expect(await provider.connect(context, id)).toBeUndefined();
	});

	test("a sandbox whose lease ended connects as undefined", async () => {
		const { provider, id } = await start({ ttlSeconds: 2 });
		await new Promise((resolve) => setTimeout(resolve, 4_000));
		expect(await provider.connect(context, id)).toBeUndefined();
	});
});
