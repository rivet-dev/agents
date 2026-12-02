import {
	BACKGROUND_CONTEXT,
	type Context,
	withContextValue,
} from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type ConversationDocToken,
	configure,
	Harness,
	type HarnessInspection,
	type HarnessOptions,
	type HarnessSettings,
	type ModelRef,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { Sandbox, SandboxProvider } from "@rivet-dev/sandbox-adapter";
import { sandboxEnv } from "@rivet-dev/sandbox-adapter/pi";
import { type ActorContext, UserError } from "rivetkit";
import type { DatabaseProvider, RawAccess } from "rivetkit/db";
import type { PiAccess } from "./actor.js";
import { actorSqlite } from "./actor-sqlite.js";
import { PI_ACTOR_CONTEXT, type PiHooks, type PiTool } from "./actor-tools.js";
import {
	ANSWER_EXTENSION,
	type PiOnAnswer,
	withAnswerHook,
} from "./answers.js";
import { SourceCredentialStore } from "./credentials.js";
import { databaseEnv } from "./database-env.js";
import { toClientError } from "./errors.js";
import {
	type CloseReason,
	type HostEvent,
	type HostState,
	type OpenHarness,
	type PiClosedReason,
	type PiStop,
	step,
} from "./host.js";
import {
	createActorModelRuntime,
	emptyCredentialStore,
	type PiModelOptions,
} from "./models.js";
import { loadPiSandbox, savePiSandbox } from "./storage.js";
import { createPiTelemetry, withCallerSpan } from "./tracing.js";
import { WakeSlot } from "./wake.js";
import {
	type ConnectionWatches,
	createConnectionWatches,
	reattachWatches,
	stopAllWatches,
} from "./watches.js";

export type { PiStop } from "./host.js";

export type PiDatabaseProvider = DatabaseProvider<RawAccess>;

/** The actor context shape every Pi helper works against. */
export type PiContext = ActorContext<
	any,
	any,
	any,
	any,
	any,
	PiDatabaseProvider,
	any,
	any
>;

/** The sandbox Pi's tools run in for this actor generation. */
export interface ConnectedSandbox {
	provider: SandboxProvider;
	id: string;
	sandbox: Sandbox;
}

/**
 * Options accepted by `pi()` on top of ordinary actor config. The Pi
 * Durable options keep the names and types of `HarnessOptions`.
 */
export interface PiOptions extends PiModelOptions {
	/**
	 * Pi Durable's extension registry: tools, hooks, sections, tasks, and
	 * documents. Optional when `tools` and `hooks` are all the actor needs.
	 */
	registry?: HarnessOptions["registry"];
	/**
	 * Tools defined like actions, by name. `execute(c, args, api, context)`
	 * gets the actor's context first. They are installed as the extension
	 * `rivet-pi-actor`, which conversations that use the default selection get.
	 */
	tools?: Record<string, PiTool<any>>;
	/**
	 * Pi Durable's hooks with the actor's context first, such as
	 * `beforeTool(c, call, api, context)`. Installed with `tools`.
	 */
	hooks?: PiHooks<any>;
	/** pi-ai model access. Without it, the actor builds it from `model`, `providers`, `apiKeys`, and `credentials`. */
	models?: Models;
	settings?: HarnessSettings;
	/**
	 * Builds a conversation's environment. Without it, the actor builds one from
	 * `sandbox`, or stores files in its own database when there is no sandbox.
	 */
	env?: HarnessOptions["env"];
	conversationCreated?: HarnessOptions["conversationCreated"];
	now?: HarnessOptions["now"];
	onReport?: HarnessOptions["onReport"];
	/** The starting thinking level of every new conversation. */
	thinkingLevel?: ModelThinkingLevel;
	/**
	 * Runs the tools of Pi's `CodingTools` extension in a sandbox. Used only
	 * when `env` is omitted. Without a sandbox, files live in the actor's
	 * database and there is no shell.
	 */
	sandbox?: SandboxProvider;
	/** App documents that clients may read by `kind` with `harness.snapshot`. */
	documents?: readonly ConversationDocToken<any>[];
	/**
	 * Called with the actor's context for every final answer, such as to text
	 * it to the user. A run that resumes after a crash can call it again for
	 * the same answer if it didn't return. A throw goes to `onReport` and
	 * leaves the run as it is.
	 */
	onAnswer?: PiOnAnswer;
}

/** `PiOptions` as `pi()` resolved them: the registry includes the app's `tools` and `hooks`. */
export type ResolvedPiOptions = PiOptions & {
	registry: HarnessOptions["registry"];
};

/** Per-actor-generation state, stored on `c.vars` under `PI_RUNTIME`. */
export interface PiRuntime {
	readonly options: ResolvedPiOptions;
	/** Where Pi Durable stands in this generation. Only `dispatch` changes it. */
	host: HostState;
	/** Calls using the harness. A sleep drains them, so it never closes under a call it admitted. */
	calls: number;
	/** Resolves at the next change of `host` or `calls`. */
	changed: PromiseWithResolvers<void>;
	sandbox?: Promise<ConnectedSandbox>;
	/**
	 * The `onWake` context. Background work (keep-awake, scheduled wakes, the
	 * sandbox, opening) uses it, because an action's context is cancelled
	 * with the action.
	 */
	actor?: PiContext;
	/** Open Pi watches of connections, for this generation. */
	watches: ConnectionWatches;
}

export const PI_RUNTIME: unique symbol = Symbol.for("@rivet-dev/pi/runtime");

export function createPiRuntime(options: ResolvedPiOptions): PiRuntime {
	return {
		options,
		host: { kind: "idle" },
		calls: 0,
		changed: Promise.withResolvers(),
		watches: createConnectionWatches(),
	};
}

export function piRuntime(c: PiContext): PiRuntime {
	const runtime = (
		c.vars as Record<symbol, PiRuntime | undefined> | undefined
	)?.[PI_RUNTIME];
	if (!runtime) {
		throw new Error(
			"pi() runtime state is missing from actor vars; this actor was not created with pi()",
		);
	}
	return runtime;
}

/**
 * Applies `event` to the host state, then does what the transition asks.
 * Resolves once a close it asks for is done; an open runs on its own and
 * reports back as `opened` or `openFailed`.
 */
function dispatch(runtime: PiRuntime, event: HostEvent): Promise<void> {
	const { state, act } = step(runtime.host, event);
	runtime.host = state;
	notify(runtime);
	switch (act.kind) {
		case "none":
			return Promise.resolve();
		case "open":
			void openInto(runtime, act.resume, act.after);
			return Promise.resolve();
		case "close":
			return closeOpenHarness(act.open, runtime.watches, act.reason);
	}
}

function notify(runtime: PiRuntime): void {
	const changed = runtime.changed;
	runtime.changed = Promise.withResolvers();
	changed.resolve();
}

/** Resumes `open` only if it is still the active harness (not draining or closed). */
function resumeIfOpen(runtime: PiRuntime, open: OpenHarness): Promise<void> {
	return runtime.host.kind === "open" && runtime.host.open === open
		? open.wake.resume()
		: Promise.resolve();
}

/** Waits until no open is in progress. */
async function settled(runtime: PiRuntime): Promise<void> {
	while (runtime.host.kind === "opening") await runtime.changed.promise;
}

/** Opens a harness and reports back as `opened` or `openFailed`. Never rejects. */
async function openInto(
	runtime: PiRuntime,
	resume: boolean,
	after: OpenHarness | undefined,
): Promise<void> {
	let event: HostEvent;
	try {
		const c = backgroundContext(runtime);
		if (after) {
			// The Session is closing itself; end its watches and wait until its
			// close (including running tasks and Storage) finished before reopening.
			await closeOpenHarness(after, runtime.watches, "discard").catch(() => {});
			const end = await after.harness.closed;
			if (end.kind === "closed") {
				c.log.error({
					msg: "c.pi.close() is not supported; pi() owns the harness",
				});
			} else {
				c.log.warn({
					msg: "pi durable stopped after a failed commit, reopening it from storage",
					error: end.error,
				});
			}
		}
		event = { kind: "opened", open: await openHarness(c, runtime) };
	} catch (error) {
		event = { kind: "openFailed", error: toClientError(error) };
	}
	try {
		await dispatch(runtime, event);
		if (resume && event.kind === "opened") {
			await resumeIfOpen(runtime, event.open);
		}
	} catch (error) {
		runtime.actor?.log.error({
			msg: "pi durable could not finish opening",
			error,
		});
	}
}

function backgroundContext(runtime: PiRuntime): PiContext {
	if (!runtime.actor) {
		throw new Error("pi() opened Pi Durable before the actor's onWake ran");
	}
	return runtime.actor;
}

/**
 * Uses this generation's open harness, opening it when none is. `use` runs in
 * the same turn that found the harness, so a drain that starts later sees
 * what it did. An open this call started or waited for that fails throws its
 * error; a closed generation throws why it closed.
 */
async function admit<T>(
	runtime: PiRuntime,
	{ resume }: { resume: boolean },
	use: (open: OpenHarness) => T,
): Promise<T> {
	let waited = false;
	for (;;) {
		const host = runtime.host;
		switch (host.kind) {
			case "open":
			case "draining":
				return use(host.open);
			case "closed":
				throw piClosed(host.reason);
			case "failed":
				if (waited) throw host.error;
				await dispatch(runtime, { kind: "open", resume });
				break;
			case "idle":
				await dispatch(runtime, { kind: "open", resume });
				break;
			case "opening":
				waited = true;
				await runtime.changed.promise;
				break;
		}
	}
}

/**
 * Opens the harness on wake without resuming interrupted work, so the app's
 * `onWake` runs first. The caller calls `resumeOnWake` after it. The wake
 * context becomes the context of all background work.
 */
export async function openOnWake(c: PiContext): Promise<OpenHarness> {
	const runtime = piRuntime(c);
	runtime.actor = c;
	exposePi(c);
	return admit(runtime, { resume: false }, (open) => open);
}

/** Resumes the work `openOnWake` left, once its wake is armed. */
export async function resumeOnWake(
	c: PiContext,
	open: OpenHarness,
): Promise<void> {
	await resumeIfOpen(piRuntime(c), open);
}

/**
 * Runs an action against the harness. Calls stay counted from admission until
 * they return, so a sleep's drain never closes the harness under an admitted
 * call. Calls use `BACKGROUND_CONTEXT`, so a wait such as `prompt` lasts until
 * the run settles or the action times out, including while a stopping actor
 * drains the run. RivetKit's action signal also fires when the actor starts to
 * stop, so it cannot cancel a wait.
 */
export async function withHarness<T>(
	c: PiContext,
	run: (harness: Harness, context: Context, waiting: Waiting) => Promise<T>,
	{ startsWork = false }: { startsWork?: boolean } = {},
): Promise<T> {
	const runtime = piRuntime(c);
	const { open, release } = await admit(runtime, { resume: true }, (open) => {
		runtime.calls += 1;
		return { open, release: releaseCall(runtime) };
	});
	let unhold = () => {};
	try {
		if (startsWork) unhold = await open.wake.hold();
		const context = withCallerSpan(c.actorId, BACKGROUND_CONTEXT);
		const result = await run(open.harness, context, (wait) => {
			unhold();
			return wait();
		});
		unhold();
		await settleWake(runtime, open);
		return result;
	} catch (error) {
		if (runtime.host.kind === "closed" && !(error instanceof UserError)) {
			throw piClosed(runtime.host.reason);
		}
		throw toClientError(error);
	} finally {
		unhold();
		release();
	}
}

/**
 * Waits until the wake for the work a call started is written, so a crash
 * right after the reply still resumes that work.
 */
async function settleWake(
	runtime: PiRuntime,
	open: OpenHarness,
): Promise<void> {
	const host = runtime.host;
	if (host.kind === "open" && host.open === open) await open.wake.sync();
}

/**
 * Runs a wait on a run, such as `submission.wait`, after releasing the
 * recovery-wake hold. The call stays counted until it returns.
 */
export type Waiting = <W>(wait: () => Promise<W>) => Promise<W>;

/** Returns a one-shot releaser for a call already added to `runtime.calls`. */
function releaseCall(runtime: PiRuntime): () => void {
	let counted = true;
	return () => {
		if (!counted) return;
		counted = false;
		runtime.calls -= 1;
		notify(runtime);
	};
}

/**
 * Runs one of the app's own actions or hooks with the harness on `c.pi`. The
 * error reaches the client as from a built-in action. Code that never reads
 * `c.pi` runs even when Pi Durable is closed or cannot open; reading `c.pi`
 * throws the cause. Shutdown hooks pass `opensHarness: false`, so they use a
 * harness that is already open and never open and resume one only to close it.
 */
export async function withPiAccess<T>(
	c: PiContext,
	body: () => T | Promise<T>,
	{ opensHarness = true }: { opensHarness?: boolean } = {},
): Promise<T> {
	const runtime = piRuntime(c);
	exposePi(c);
	const host = runtime.host;
	// Hooks such as onDisconnect still run after Pi Durable closed; only using c.pi fails.
	if (
		host.kind === "closed" ||
		(!opensHarness && (host.kind === "idle" || host.kind === "failed"))
	) {
		return body();
	}
	let open: OpenHarness;
	let release: () => void;
	try {
		({ open, release } = await admit(runtime, { resume: true }, (open) => {
			runtime.calls += 1;
			return { open, release: releaseCall(runtime) };
		}));
	} catch (error) {
		c.log.warn({
			msg: "pi durable could not open; reading c.pi throws this error",
			error,
		});
		return body();
	}
	let unhold = () => {};
	try {
		// The body may start work through `c.pi`, such as a signal. A shutdown
		// hook runs as the actor stops, when nothing arms a wake anymore.
		if (opensHarness) unhold = await open.wake.hold();
		const result = await body();
		unhold();
		if (opensHarness) await settleWake(runtime, open);
		return result;
	} catch (error) {
		throw toClientError(error);
	} finally {
		unhold();
		release();
	}
}

function harnessNotOpen() {
	return new UserError(
		"Pi Durable is not open in this actor generation, so this hook cannot use c.pi.",
	);
}

/** What a call gets once Pi Durable is closed for this generation. */
function piClosed(reason: PiClosedReason) {
	return new UserError(
		reason === "sleeping"
			? "Pi Durable is closed because the actor is going to sleep."
			: "Pi Durable is closed because the actor was destroyed.",
	);
}

/**
 * Opens a harness and finishes every open step, or closes it again: a
 * harness that did not finish opening never stays open beside the next one.
 */
async function openHarness(
	c: PiContext,
	runtime: PiRuntime,
): Promise<OpenHarness> {
	const options = runtime.options;
	const storage = await SqliteStorage.open(
		actorSqlite(c.db, (body) =>
			// An older RivetKit has no such call, so it traces Pi's storage.
			c.run?.runOutsideWorkflowSpan
				? c.run.runOutsideWorkflowSpan(body)
				: body(),
		),
	);
	const { registry, settings } = options.onAnswer
		? // `c.pi` is set once the harness opens, before any answer.
			withAnswerHook(
				options,
				c as PiContext & PiAccess,
				options.onAnswer,
				(error) => {
					c.log.error({ msg: "pi onAnswer failed", error: String(error) });
					options.onReport?.({
						kind: "extension_error",
						extension: ANSWER_EXTENSION,
						error,
					});
				},
			)
		: options;
	const wake = new WakeSlot(c, options.now ?? Date.now);
	let harness: Harness;
	try {
		harness = await Harness.open(
			storage,
			{
				models: options.models ?? (await createModels(c, options)),
				registry,
				settings,
				env:
					options.env ??
					(options.sandbox
						? sandboxEnvBuilder(c, runtime, options.sandbox)
						: (target) =>
								databaseEnv(c.db, {
									id: `pi-files:${c.actorId}`,
									cwd: target.cwd,
								})),
				conversationCreated: startingAgent(options),
				now: options.now,
				onWake: wake.onWake,
				telemetry: createPiTelemetry(c.actorId),
				onReport: options.onReport,
			},
			// Pi derives the context of every task, tool, and hook from this one, so
			// the app's `tools` and `hooks` read the actor's context from it.
			withContextValue(PI_ACTOR_CONTEXT, c, BACKGROUND_CONTEXT),
		);
	} catch (error) {
		await wake.close("discard");
		throw error;
	}
	const open: OpenHarness = { harness, wake };
	wake.attach(harness);
	try {
		// Pi Durable closes its Session itself after a failed commit, or if app
		// code calls `c.pi.close()`. The listener runs synchronously as close
		// begins, before the failed call returns, so the next call waits for the reopen.
		harness.subscribeClose(() => {
			wake.end();
			void dispatch(runtime, { kind: "ended", open });
		});
		reportBlockedTasks(c, await harness.inspect(BACKGROUND_CONTEXT));
		await reattachWatches(
			c,
			runtime.watches,
			harness,
			documentsByKind(options),
		);
	} catch (error) {
		await closeOpenHarness(open, runtime.watches, "discard").catch(() => {});
		throw error;
	}
	return open;
}

/** App documents by `kind`, for clients that name a document. */
export function documentsByKind(
	options: ResolvedPiOptions,
): ReadonlyMap<string, ConversationDocToken<any>> {
	return new Map(
		(options.documents ?? []).map((doc) => [doc.definition.kind, doc]),
	);
}

async function closeOpenHarness(
	open: OpenHarness,
	watches: ConnectionWatches,
	reason: CloseReason,
): Promise<void> {
	const closed = await open.wake.close(reason);
	try {
		await stopAllWatches(watches);
		await open.harness.close(BACKGROUND_CONTEXT);
	} finally {
		await closed();
	}
}

async function createModels(
	c: PiContext,
	options: ResolvedPiOptions,
): Promise<Models> {
	const credentials = options.credentials
		? new SourceCredentialStore(options.credentials(c))
		: emptyCredentialStore;
	return createActorModelRuntime(
		{ providers: options.providers, apiKeys: options.apiKeys },
		credentials,
	);
}

/** Parses `provider/modelId`. */
export function parseModelRef(name: string): ModelRef {
	const slash = name.indexOf("/");
	if (slash <= 0 || slash === name.length - 1) {
		throw new Error(`pi() model must be provider/modelId, received ${name}`);
	}
	return { provider: name.slice(0, slash), modelId: name.slice(slash + 1) };
}

/**
 * `model` and `thinkingLevel` start every new conversation: root, created, and
 * forked. A fork already has its parent's agent, so it keeps it. The app's own
 * `conversationCreated` runs after this.
 */
function startingAgent(
	options: ResolvedPiOptions,
): HarnessOptions["conversationCreated"] {
	const model =
		options.model === undefined ? undefined : parseModelRef(options.model);
	const thinkingLevel = options.thinkingLevel;
	const created = options.conversationCreated;
	if (model === undefined && thinkingLevel === undefined) return created;
	return async (tx, conversation) => {
		const agent = await tx.doc(AgentDoc, conversation.id);
		await configure(tx, conversation.id, {
			model: agent.model === undefined ? model : undefined,
			thinkingLevel:
				agent.thinkingLevel === undefined ? thinkingLevel : undefined,
		});
		await created?.(tx, conversation);
	};
}

/**
 * Builds the sandbox env without connecting, so a model request or a custom
 * tool call never creates a sandbox. The sandbox connects on the first file
 * or shell operation. A provider that does not report its working directory
 * connects first, because the env needs that directory.
 */
function sandboxEnvBuilder(
	c: PiContext,
	runtime: PiRuntime,
	provider: SandboxProvider,
): NonNullable<HarnessOptions["env"]> {
	const connect = async () => {
		runtime.sandbox ??= connectSandbox(c, provider).catch((error: unknown) => {
			runtime.sandbox = undefined;
			throw error;
		});
		return (await runtime.sandbox).sandbox;
	};
	return async (target): Promise<ExecutionEnv> => {
		const root = provider.cwd ?? (await connect()).cwd;
		return sandboxEnv(connect, {
			id: `${provider.name}:${c.actorId}`,
			root,
			cwd: target.cwd,
		});
	};
}

function reportBlockedTasks(c: PiContext, inspection: HarnessInspection): void {
	for (const task of inspection.tasks) {
		if (task.state.kind !== "blocked") continue;
		c.log.warn({
			msg: "pi durable task is blocked and does not keep the actor awake; inspect it with harness.inspect",
			taskId: task.record.id,
			kind: task.record.kind,
			reason: task.state.reason,
			error: task.state.error,
		});
	}
}

/**
 * Waits until no run is active and no admitted call is using the harness, or
 * until `drainUntil` passes, then synchronously transitions the host to closed
 * and closes the harness. Idle sleep has no live work, so it waits only for a
 * call that arrived as the sleep started. The deadline ends before RivetKit's,
 * so closing still fits in the grace period. Pi's records are already stored,
 * and the next wake resumes the work. A harness that ends meanwhile has nothing
 * left to drain.
 */
async function drainAndClose(
	c: PiContext,
	runtime: PiRuntime,
	open: OpenHarness,
	drainUntil: number,
): Promise<void> {
	let changed = () => {};
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let commits: { detach(): void } | undefined;
	let unsubscribeWake: (() => void) | undefined;
	let drainError: unknown;

	try {
		if (open.wake.read()) {
			commits = open.harness.observeCommits({
				advance: () => changed(),
				end: () => changed(),
			});
			// Pi can settle its wake value after the last commit, so its change counts too.
			unsubscribeWake = open.wake.onChange(() => changed());
			timer = setTimeout(
				() => {
					timedOut = true;
					changed();
				},
				Math.max(0, drainUntil - Date.now()),
			);
			while (!timedOut) {
				// Armed before the check, so a change during the check is not missed.
				const next = Promise.race([
					new Promise<void>((resolve) => {
						changed = resolve;
					}),
					runtime.changed.promise,
				]);
				const wake = open.wake.read();
				if (!wake || (runtime.calls === 0 && !wake.active)) break;
				await next;
			}
			if (timedOut) {
				c.log.warn({
					msg: "pi durable run still active at the end of the grace period; it resumes on wake",
				});
			}
		}
	} catch (error) {
		drainError = error;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		commits?.detach();
		unsubscribeWake?.();
	}
	// Runs in the same synchronous turn as the final idle check, so no call can
	// be admitted while `draining` after the drain finished.
	await dispatch(runtime, { kind: "drained" });
	if (drainError !== undefined) throw drainError;
}

/**
 * Closes Pi Durable for this actor generation. On sleep it drains first. On
 * destroy it stops running work at once. Records of interrupted work stay
 * running, and the next open resumes them. Then suspends the sandbox on
 * sleep, or destroys it on destroy.
 */
export async function closeHarness(c: PiContext, stop: PiStop): Promise<void> {
	const runtime = piRuntime(c);
	const options = runtime.options;
	const errors: unknown[] = [];
	// An open in progress finishes first, so the stop closes what it opened.
	await settled(runtime);
	await dispatch(runtime, { kind: "stop", stop }).catch((error: unknown) =>
		errors.push(error),
	);
	const host = runtime.host;
	if (host.kind === "draining" && stop.reason === "sleep") {
		await drainAndClose(c, runtime, host.open, stop.drainUntil).catch(
			(error: unknown) => errors.push(error),
		);
	}

	const provider = options.sandbox;
	if (provider) {
		await closeSandbox(c, provider, runtime.sandbox, stop).catch(
			(error: unknown) => errors.push(error),
		);
	}

	if (errors.length === 1) throw errors[0];
	if (errors.length > 1)
		throw new AggregateError(errors, "pi durable shutdown failed");
}

/**
 * Resumes Pi's due sleeps when the scheduled `pi.wake` fires. It never fails
 * on a draining or closed generation: the close leaves the wake the stored
 * work needs (`WakeSlot.close`), so there is nothing to do.
 */
export async function resumeDueSleeps(c: PiContext): Promise<void> {
	const runtime = piRuntime(c);
	if (runtime.host.kind === "draining" || runtime.host.kind === "closed")
		return;
	await withHarness(c, async () => {
		const host = runtime.host;
		if (host.kind === "open") {
			await host.open.wake.resume();
		}
	});
}

/** What a shutdown hook gets from `c.pi` once the actor has started to stop. */
export function piStopping() {
	return new UserError("Pi Durable is closed because the actor is stopping.");
}

/** Whether this generation's Pi Durable has closed. */
export function piClosedFor(c: PiContext): boolean {
	return piRuntime(c).host.kind === "closed";
}

/**
 * Gives `c` a `pi` that reads this generation's open harness, so every hook,
 * tool, and action sees the same one, also after a reopen. It never opens Pi
 * Durable. Reading it throws why there is none: `unavailable`, a closed
 * generation, the error that kept Pi Durable from opening, or an open still
 * in progress.
 */
export function exposePi(c: PiContext, unavailable?: unknown): void {
	const runtime = (
		c.vars as Record<symbol, PiRuntime | undefined> | undefined
	)?.[PI_RUNTIME];
	Object.defineProperty(c, "pi", {
		get: () => {
			if (unavailable !== undefined) throw unavailable;
			const host = runtime?.host ?? { kind: "idle" };
			switch (host.kind) {
				case "open":
				case "draining":
					return host.open.harness;
				case "closed":
					throw piClosed(host.reason);
				case "failed":
					throw host.error;
				case "opening":
					throw new UserError("Pi Durable is opening; try again.");
				case "idle":
					throw harnessNotOpen();
			}
		},
		configurable: true,
	});
}

/**
 * Connects to the actor's sandbox, creating one when none is stored or the
 * provider reports the stored one no longer exists. A new sandbox id is saved
 * as soon as `create` returns, so a failure later in the start reuses it. Any
 * other connect failure is thrown, so a temporary outage never replaces a
 * sandbox.
 */
export async function connectSandbox(
	c: PiContext,
	provider: SandboxProvider,
): Promise<ConnectedSandbox> {
	const existing = await loadPiSandbox(c.db);
	if (existing && existing.provider !== provider.name) {
		throw new Error(
			`pi sandbox was created by provider ${existing.provider}, but the actor now uses ${provider.name}`,
		);
	}
	if (existing) {
		const sandbox = await provider.connect(c, existing.id);
		if (sandbox) return { provider, id: existing.id, sandbox };
		c.log.warn({
			msg: "pi sandbox no longer exists, creating a new one; files from the previous sandbox are lost",
			provider: provider.name,
			sandboxId: existing.id,
		});
	}
	const id = await provider.create(c);
	await savePiSandbox(c.db, { provider: provider.name, id });
	const sandbox = await provider.connect(c, id);
	if (!sandbox) {
		throw new Error(
			`pi sandbox ${provider.name}/${id} was not found right after it was created`,
		);
	}
	return { provider, id, sandbox };
}

/**
 * Suspends the sandbox this generation connected when the actor sleeps. On
 * destroy it destroys the actor's sandbox, also one stored by an earlier
 * generation that this one never connected.
 */
export async function closeSandbox(
	c: PiContext,
	provider: SandboxProvider,
	connection: Promise<ConnectedSandbox> | undefined,
	stop: PiStop,
): Promise<void> {
	const connected = await connection?.catch(() => undefined);
	if (stop.reason === "sleep") {
		if (connected && provider.suspend) await provider.suspend(c, connected.id);
		return;
	}
	if (!provider.destroy) return;
	const stored = connected ? undefined : await loadPiSandbox(c.db);
	const id =
		connected?.id ??
		(stored?.provider === provider.name ? stored.id : undefined);
	if (id !== undefined) await provider.destroy(c, id);
}
