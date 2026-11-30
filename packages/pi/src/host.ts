import type { Harness } from "@earendil-works/pi-durable";
import type { WakeSlot } from "./wake.js";

/** How an actor generation stops. */
export type PiStop =
	| { reason: "sleep"; drainUntil: number }
	| { reason: "destroy" };

/** A fully opened harness paired with its wake slot. */
export interface OpenHarness {
	readonly harness: Harness;
	readonly wake: WakeSlot;
}

/**
 * Host lifecycle for one actor generation. Only `open` and `draining` hold a
 * harness, and at most one open runs at a time, so one actor never runs two
 * harnesses on its SQLite.
 */
export type HostState =
	| { readonly kind: "idle" }
	| { readonly kind: "opening" }
	| { readonly kind: "open"; readonly open: OpenHarness }
	| { readonly kind: "failed"; readonly error: unknown }
	| { readonly kind: "draining"; readonly open: OpenHarness }
	| { readonly kind: "closed"; readonly reason: PiClosedReason };

export type PiClosedReason = "sleeping" | "destroyed";

export type HostEvent =
	| { readonly kind: "open"; readonly resume: boolean }
	| { readonly kind: "opened"; readonly open: OpenHarness }
	| { readonly kind: "openFailed"; readonly error: unknown }
	| { readonly kind: "ended"; readonly open: OpenHarness }
	| { readonly kind: "stop"; readonly stop: PiStop }
	| { readonly kind: "drained" };

/** Side effect to run after a transition. */
export type HostAct =
	| { readonly kind: "none" }
	| {
			readonly kind: "open";
			readonly resume: boolean;
			readonly after?: OpenHarness;
	  }
	| {
			readonly kind: "close";
			readonly open: OpenHarness;
			readonly reason: CloseReason;
	  };

export type CloseReason = "sleep" | "destroy" | "discard";

export class IllegalHostTransition extends Error {
	constructor(
		readonly state: HostState["kind"],
		readonly event: HostEvent["kind"],
	) {
		super(`pi durable host cannot take ${event} while ${state}`);
		this.name = "IllegalHostTransition";
	}
}

const NONE: HostAct = { kind: "none" };
const OPENING: HostState = { kind: "opening" };

/** Pure state transition. Throws `IllegalHostTransition` on any illegal move. */
export function step(
	state: HostState,
	event: HostEvent,
): { state: HostState; act: HostAct } {
	switch (event.kind) {
		case "open":
			if (state.kind === "idle" || state.kind === "failed") {
				return { state: OPENING, act: { kind: "open", resume: event.resume } };
			}
			break;
		case "opened":
			if (state.kind === "opening") {
				return { state: { kind: "open", open: event.open }, act: NONE };
			}
			break;
		case "openFailed":
			if (state.kind === "opening") {
				return { state: { kind: "failed", error: event.error }, act: NONE };
			}
			break;
		case "ended":
			// Only the active harness reopens; a draining or closed generation stops.
			if (state.kind === "open" && state.open === event.open) {
				return {
					state: OPENING,
					act: { kind: "open", resume: true, after: event.open },
				};
			}
			return { state, act: NONE };
		case "stop": {
			const reason = event.stop.reason === "sleep" ? "sleeping" : "destroyed";
			if (state.kind === "open") {
				return event.stop.reason === "sleep"
					? { state: { kind: "draining", open: state.open }, act: NONE }
					: {
							state: { kind: "closed", reason },
							act: { kind: "close", open: state.open, reason: "destroy" },
						};
			}
			if (state.kind === "idle" || state.kind === "failed") {
				return { state: { kind: "closed", reason }, act: NONE };
			}
			break;
		}
		case "drained":
			if (state.kind === "draining") {
				return {
					state: { kind: "closed", reason: "sleeping" },
					act: { kind: "close", open: state.open, reason: "sleep" },
				};
			}
			break;
	}
	throw new IllegalHostTransition(state.kind, event.kind);
}
