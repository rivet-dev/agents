import type { Harness, Wake } from "@earendil-works/pi-durable";
import type { CloseReason } from "./host.js";
import type { PiContext } from "./runtime.js";

/** The internal action a scheduled wake calls. */
export const WAKE_ACTION = "pi.wake";

/**
 * How far ahead the recovery wake is scheduled while Pi work is active. An
 * actor whose process dies during a run resumes within about this long, plus
 * the time the engine takes to find the process gone.
 */
const RECOVERY_WAKE_MS = 15_000;

/** The one `pi.wake` an actor keeps. */
type Scheduled =
	| { readonly kind: "none" }
	| { readonly kind: "armed"; readonly at: number; readonly id: string };

/** The wake Pi's value asks for. `early`: work is active, so an earlier wake still ahead serves too. */
type Want =
	| { readonly kind: "none" }
	| { readonly kind: "at"; readonly at: number; readonly early: boolean };

/** The next schedule change, decided before it is made. */
type WritePlan =
	| { readonly kind: "done" }
	| { readonly kind: "write"; readonly at: number }
	| { readonly kind: "cancel"; readonly id: string };

const NONE = { kind: "none" } as const;

function targetAt(
	busy: boolean,
	at: number | undefined,
	now: number,
): number | undefined {
	const heartbeat = busy ? now + RECOVERY_WAKE_MS : undefined;
	return heartbeat === undefined || at === undefined
		? (heartbeat ?? at)
		: Math.min(heartbeat, at);
}

function writeFailedRecently(
	failedAt: number | undefined,
	now: number,
): boolean {
	return failedAt !== undefined && now - failedAt < RECOVERY_WAKE_MS;
}

function plan(
	scheduled: Scheduled,
	want: Want,
	now: number,
	failedAt: number | undefined,
): WritePlan {
	if (want.kind === "none") {
		return scheduled.kind === "armed"
			? { kind: "cancel", id: scheduled.id }
			: { kind: "done" };
	}
	if (writeFailedRecently(failedAt, now)) {
		return { kind: "done" };
	}
	if (
		scheduled.kind === "armed" &&
		(want.early
			? scheduled.at <= want.at && scheduled.at > now
			: scheduled.at === want.at)
	) {
		return { kind: "done" };
	}
	return { kind: "write", at: want.at };
}

/**
 * Keeps the actor awake while Pi Durable can run work, and keeps one
 * `pi.wake` scheduled, as Pi Durable's host contract asks
 * (`HarnessOptions.onWake`). Pi calls `onWake` after open and whenever
 * `harness.wake()` changes: `active` while some task can run now or is
 * running, and `at`, the earliest sleep.
 *
 * The wake is at the earliest sleep, and while work is active no later than
 * `RECOVERY_WAKE_MS` ahead. Keep-awake only lasts while the process does, so
 * that recovery wake is what resumes work a crash cut off. A stop keeps the
 * wake, so a sleep that cut work off resumes it too.
 *
 * Schedule writes run one at a time, each toward the latest value: a new
 * wake is written before the old one is cancelled, so work never goes without
 * one. A slot adopts the `pi.wake` an earlier harness or generation left
 * before it writes, so an actor never keeps more than one.
 *
 * Pi runs a sleep only once its time has passed, and reports a wake only when
 * the value changes. So a wake that fires early, even by a millisecond,
 * re-reads the value and schedules again.
 *
 * A call that can start work holds the wake as if work were active, from
 * before it runs until it returns, so the recovery wake is already armed when
 * its work starts. An idle actor pays one arm and one clear per such call.
 *
 * Uses one clock (`now`, Pi's `options.now ?? Date.now`) everywhere so
 * comparisons against Pi's `at` stay in one domain; RivetKit's scheduler runs
 * on the wall clock, which matches `Date.now`.
 */
export class WakeSlot {
	readonly #c: PiContext;
	readonly #now: () => number;
	#harness: Harness | undefined;
	#latest: Wake = { active: false };
	#scheduled: Scheduled = NONE;
	/** When a schedule write last failed. Until `RECOVERY_WAKE_MS` later, keep-awake and a timer stand in. */
	#failedAt: number | undefined;
	/** Calls between `hold` and its release. */
	#holds = 0;
	/** Set once the actor starts to stop or the harness closes. Nothing is written after it. */
	#stopped = false;
	/** Set when the harness's Session begins closing; Pi Durable refuses `wake()` after it. */
	#ended = false;
	/** Resolves once the `pi.wake` an earlier harness left is adopted. Writes wait for it. */
	readonly #adopted: Promise<void>;
	/** The running write loop. */
	#writing: Promise<void> | undefined;
	/** Resolves at the next change of `#scheduled` or the end of the write loop. */
	#stepped = Promise.withResolvers<void>();
	#release: (() => void) | undefined;
	#timer: { at: number; handle: ReturnType<typeof setTimeout> } | undefined;
	readonly #listeners = new Set<() => void>();
	readonly #onAbort = () => this.#stop();

	constructor(c: PiContext, now: () => number) {
		this.#c = c;
		this.#now = now;
		this.#adopted = this.#adopt();
		// Keep-awake only blocks idle sleep. Once shutdown starts it would only delay it.
		// A reopen during a drain gets a signal that is already aborted.
		if (c.abortSignal.aborted) this.#stop();
		else c.abortSignal.addEventListener("abort", this.#onAbort, { once: true });
	}

	/** `HarnessOptions.onWake`. */
	readonly onWake = (wake: Wake): void => {
		this.#latest = wake;
		this.#apply();
		for (const listener of this.#listeners) listener();
	};

	attach(harness: Harness): void {
		this.#harness = harness;
	}

	/** Calls `listener` whenever Pi's wake value changes, and once the harness ended. Returns a function that stops it. */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Pi's wake value, or `undefined` once the harness ended. */
	read(): Wake | undefined {
		return this.#ended ? undefined : this.#harness?.wake();
	}

	/** The harness's Session closed. Its wake stays, and the next open adopts it. */
	end(): void {
		this.#ended = true;
		this.#stop();
		for (const listener of this.#listeners) listener();
	}

	/**
	 * Reads Pi's wake value now and waits until the wake it asks for is
	 * written. Pi reports a change in a microtask after its commit, so a call
	 * that just returned reads it here.
	 */
	async sync(): Promise<void> {
		const harness = this.#harness;
		if (this.#stopped || !harness) return;
		this.#latest = harness.wake();
		this.#apply();
		await this.#written();
	}

	/**
	 * Arms the wake for Pi's current value, then resumes Pi's work, as Pi
	 * Durable's host contract asks: a crash right after `resume()` still finds
	 * a wake. Runs on open, and when `pi.wake` or the fallback timer fires.
	 */
	async resume(): Promise<void> {
		const harness = this.#harness;
		if (this.#stopped || !harness) return;
		this.#clearTimer();
		// A wake that came due is spent, whether or not RivetKit removed it yet,
		// so a new one is written for the work it resumes.
		const scheduled = this.#scheduled;
		if (scheduled.kind === "armed" && scheduled.at <= this.#now()) {
			this.#scheduled = NONE;
		}
		await this.sync();
		// A stop that started meanwhile leaves the work to the next generation.
		if (this.#stopped) return;
		harness.resume();
		this.#latest = harness.wake();
		this.#apply();
	}

	/**
	 * Arms a recovery wake before a call that can start work, as Pi Durable's
	 * host contract asks. RivetKit resolves `c.schedule.at` before the alarm
	 * reaches the control plane, so a wake armed only after the call can be
	 * lost with the process. Armed first, it has the call's whole duration to
	 * arrive. Returns the function that ends the hold.
	 */
	async hold(): Promise<() => void> {
		if (this.#stopped || !this.#harness) return () => {};
		this.#holds += 1;
		this.#apply();
		await this.#written();
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holds -= 1;
		};
	}

	/**
	 * Stops the slot for a harness that is about to close, and returns what
	 * to run once it closed. A sleep leaves exactly the wake the stored work
	 * needs (`#reconcile`). Otherwise closing with nothing left to wake for
	 * clears the wake. An ended harness refuses `wake()`; its wake stays, and
	 * the next open adopts it.
	 *
	 * Pi reads no `wake()` and reports no `onWake` once its close begins, but
	 * commits admitted before that still land during the close, such as from a
	 * call the drain stopped waiting for. So a sleep reads the value before the
	 * close and counts the commits after it: any commit counts as active work.
	 */
	async close(reason: CloseReason): Promise<() => Promise<void>> {
		this.#c.abortSignal.removeEventListener("abort", this.#onAbort);
		this.#stop();
		await this.#writing;
		const harness = this.#harness;
		const wake = this.read();
		if (!harness || !wake) return async () => {};
		if (reason !== "sleep") {
			await this.#clearIfIdle(wake);
			return async () => {};
		}
		let committed = false;
		const commits = harness.observeCommits({
			advance: () => {
				committed = true;
			},
			end: () => {},
		});
		return async () => {
			commits.detach();
			const last = committed ? { active: true, at: wake.at } : wake;
			if (!(await this.#reconcile(last))) await this.#clearIfIdle(last);
		};
	}

	async #clearIfIdle({ active, at }: Wake): Promise<void> {
		const scheduled = this.#scheduled;
		if (!active && at === undefined && scheduled.kind === "armed") {
			await this.#cancel(scheduled.id);
			this.#scheduled = NONE;
		}
	}

	/**
	 * Makes the stored `pi.wake` rows serve `wake` as the actor sleeps. Work
	 * that started during the drain, such as from the app's `onSleep`, wrote
	 * no wake, because the slot stopped when the stop began. A row written now
	 * still wakes the next generation: RivetKit pushes the alarm to the engine
	 * after the sleep hooks and before teardown (rivetkit-core `task.rs`, sleep
	 * shutdown). Returns `false` when the rows cannot be read.
	 */
	async #reconcile({ active, at }: Wake): Promise<boolean> {
		const now = this.#now();
		const target = targetAt(active, at, now);
		let rows: { id: string; runAt: number }[];
		try {
			rows = (await this.#c.schedule.list()).filter(
				(event) => event.action === WAKE_ACTION,
			);
		} catch (error) {
			this.#c.log.warn({
				msg: "pi durable could not read the actor's schedule as it sleeps, so it keeps the wake it has",
				error,
			});
			return false;
		}
		if (target === undefined) {
			for (const row of rows) await this.#cancel(row.id);
			this.#scheduled = NONE;
			return true;
		}
		// A row that came due is spent, whether or not RivetKit removed it yet.
		if (rows.some((row) => row.runAt > now && row.runAt <= target)) return true;
		try {
			await this.#c.schedule.at(target, WAKE_ACTION);
		} catch (error) {
			this.#c.log.warn({
				msg: "pi durable could not schedule its wake as it sleeps",
				error,
			});
		}
		return true;
	}

	#want(now: number): Want {
		const { active, at } = this.#latest;
		const busy = active || this.#holds > 0;
		const target = targetAt(busy, at, now);
		return target === undefined
			? NONE
			: { kind: "at", at: target, early: busy };
	}

	#apply(): void {
		if (this.#stopped) return;
		// Active work keeps the actor awake, and so does a wake still being written:
		// the actor may sleep only once its wake is written.
		if (this.#latest.active || this.#want(this.#now()).kind === "at") {
			this.#stayAwake();
		}
		this.#writing ??= this.#write();
	}

	/**
	 * Waits until no write is left for the latest value. Cancelling the wake it
	 * replaces goes on in the background, so a call never waits for it.
	 */
	async #written(): Promise<void> {
		while (this.#writing && !this.#stopped) {
			const now = this.#now();
			if (
				plan(this.#scheduled, this.#want(now), now, this.#failedAt).kind !==
				"write"
			) {
				return;
			}
			await this.#stepped.promise;
		}
	}

	#step(scheduled: Scheduled): void {
		this.#scheduled = scheduled;
		const stepped = this.#stepped;
		this.#stepped = Promise.withResolvers();
		stepped.resolve();
	}

	/** Writes toward the latest value until the schedule serves it. */
	async #write(): Promise<void> {
		try {
			await this.#adopted;
			for (;;) {
				if (this.#stopped) return;
				const now = this.#now();
				const next = plan(
					this.#scheduled,
					this.#want(now),
					now,
					this.#failedAt,
				);
				if (next.kind === "done") return this.#settled(now);
				if (next.kind === "cancel") {
					await this.#cancel(next.id);
					this.#step(NONE);
					continue;
				}
				const previous = this.#scheduled;
				try {
					const id = await this.#c.schedule.at(next.at, WAKE_ACTION);
					this.#failedAt = undefined;
					this.#step({ kind: "armed", at: next.at, id });
				} catch (error) {
					this.#c.log.warn({
						msg: "pi durable could not schedule its wake, so the actor stays awake and a timer resumes its work",
						error,
					});
					this.#failedAt = this.#now();
					this.#step(this.#scheduled);
					continue;
				}
				if (previous.kind === "armed") await this.#cancel(previous.id);
			}
		} finally {
			this.#writing = undefined;
			this.#step(this.#scheduled);
		}
	}

	/** Once the schedule serves the latest value. */
	#settled(now: number): void {
		if (
			writeFailedRecently(this.#failedAt, now) &&
			this.#want(now).kind === "at"
		) {
			this.#stayAwake();
			if (this.#latest.at !== undefined) this.#armTimer(this.#latest.at);
			else this.#clearTimer();
			return;
		}
		this.#clearTimer();
		if (!this.#latest.active) this.#letGo();
	}

	async #adopt(): Promise<void> {
		try {
			const wakes = (await this.#c.schedule.list())
				.filter((event) => event.action === WAKE_ACTION)
				.sort((a, b) => a.runAt - b.runAt);
			const [kept, ...extra] = wakes;
			if (kept)
				this.#scheduled = { kind: "armed", at: kept.runAt, id: kept.id };
			for (const event of extra) await this.#cancel(event.id);
		} catch (error) {
			this.#c.log.warn({
				msg: "pi durable could not read the actor's schedule, so it may keep an earlier wake too",
				error,
			});
		}
	}

	#cancel(id: string): Promise<unknown> {
		return this.#c.schedule.cancel(id).catch(() => false);
	}

	#stop(): void {
		this.#stopped = true;
		this.#clearTimer();
		// The wake stays, so work a stop cut off resumes.
		this.#letGo();
	}

	#stayAwake(): void {
		if (this.#release) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#release = resolve;
		void this.#c.keepAwake(promise);
	}

	#letGo(): void {
		this.#release?.();
		this.#release = undefined;
	}

	#armTimer(at: number): void {
		if (this.#timer?.at === at) return;
		this.#clearTimer();
		// setTimeout fires at once past 2^31 - 1 ms, so a far sleep re-arms from here.
		const delay = Math.min(Math.max(0, at - this.#now()), 2 ** 31 - 1);
		this.#timer = {
			at,
			handle: setTimeout(() => void this.resume(), delay),
		};
	}

	#clearTimer(): void {
		if (this.#timer) clearTimeout(this.#timer.handle);
		this.#timer = undefined;
	}
}
