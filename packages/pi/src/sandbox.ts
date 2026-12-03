import type { HarnessOptions } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Sandbox, SandboxProvider } from "@rivet-dev/sandbox-adapter";
import { sandboxEnv } from "@rivet-dev/sandbox-adapter/pi";
import type { PiStop } from "./host.js";
import type { PiContext } from "./runtime.js";
import { loadPiSandbox, savePiSandbox } from "./storage.js";

type Connected = { readonly id: string; readonly sandbox: Sandbox };

type SlotState =
	| { readonly kind: "idle" }
	| { readonly kind: "connecting"; readonly promise: Promise<Connected> }
	| {
			readonly kind: "connected";
			readonly id: string;
			readonly sandbox: Sandbox;
	  }
	| { readonly kind: "closed" };

const IDLE: SlotState = { kind: "idle" };
const CLOSED: SlotState = { kind: "closed" };

function sandboxClosed(): Error {
	return new Error("pi sandbox is closed");
}

/** Owns the sandbox connection for one actor generation. */
export class SandboxSlot {
	readonly #provider: SandboxProvider;
	#state: SlotState = IDLE;

	constructor(provider: SandboxProvider) {
		this.#provider = provider;
	}

	/** Builds a lazy execution env that connects only when a tool needs the sandbox. */
	env(c: PiContext): NonNullable<HarnessOptions["env"]> {
		const connect = () => this.connect(c);
		return async (target): Promise<ExecutionEnv> => {
			const root = this.#provider.cwd ?? (await connect()).cwd;
			return sandboxEnv(connect, {
				id: `${this.#provider.name}:${c.actorId}`,
				root,
				cwd: target.cwd,
			});
		};
	}

	/** Connects to or creates the actor's sandbox, sharing one in-flight attempt. */
	connect(c: PiContext): Promise<Sandbox> {
		switch (this.#state.kind) {
			case "connected":
				return Promise.resolve(this.#state.sandbox);
			case "closed":
				return Promise.reject(sandboxClosed());
			case "connecting":
				return this.#state.promise.then((connected) => connected.sandbox);
			case "idle": {
				const promise = this.#open(c);
				this.#state = { kind: "connecting", promise };
				promise.then(
					(connected) => {
						if (
							this.#state.kind === "connecting" &&
							this.#state.promise === promise
						) {
							this.#state = { kind: "connected", ...connected };
						}
					},
					() => {
						if (
							this.#state.kind === "connecting" &&
							this.#state.promise === promise
						) {
							this.#state = IDLE;
						}
					},
				);
				return promise.then((connected) => connected.sandbox);
			}
		}
	}

	/** Stops future connects, then suspends (sleep) or destroys (destroy) the actor's sandbox. */
	async close(c: PiContext, stop: PiStop): Promise<void> {
		const prev = this.#state;
		if (prev.kind === "closed") return;
		this.#state = CLOSED;
		const finish =
			stop.reason === "sleep" ? this.#provider.suspend : this.#provider.destroy;
		let id: string | undefined;
		if (prev.kind === "connected") {
			id = prev.id;
		} else if (prev.kind === "connecting") {
			id = (await prev.promise.catch(() => undefined))?.id;
		}
		if (!finish) return;
		if (id === undefined) {
			const stored = await loadPiSandbox(c.db);
			if (stored?.provider === this.#provider.name) id = stored.id;
		}
		if (id !== undefined) await finish.call(this.#provider, c, id);
	}

	#checkOpen(): void {
		if (this.#state.kind === "closed") throw sandboxClosed();
	}

	async #open(c: PiContext): Promise<Connected> {
		const existing = await loadPiSandbox(c.db);
		this.#checkOpen();
		if (existing && existing.provider !== this.#provider.name) {
			throw new Error(
				`pi sandbox was created by provider ${existing.provider}, but the actor now uses ${this.#provider.name}`,
			);
		}
		if (existing) {
			const sandbox = await this.#provider.connect(c, existing.id);
			this.#checkOpen();
			if (sandbox) return { id: existing.id, sandbox };
			c.log.warn({
				msg: "pi sandbox no longer exists, creating a new one; files from the previous sandbox are lost",
				provider: this.#provider.name,
				sandboxId: existing.id,
			});
		}
		const id = await this.#provider.create(c);
		// Save right after create so a concurrent close still finds and cleans up this sandbox.
		await savePiSandbox(c.db, { provider: this.#provider.name, id });
		this.#checkOpen();
		const sandbox = await this.#provider.connect(c, id);
		this.#checkOpen();
		if (!sandbox) {
			throw new Error(
				`pi sandbox ${this.#provider.name}/${id} was not found right after it was created`,
			);
		}
		return { id, sandbox };
	}
}
