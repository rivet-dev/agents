import type { UniversalWebSocket } from "rivetkit";
import { countPiCall, type PiRuntime, waitForReopen } from "./runtime.js";

type WebSocketListener = (event: any) => void | Promise<void>;

/**
 * Runs a raw WebSocket's listeners as Pi calls. Each call counts until the
 * promise it returns settles, so a sleep's drain waits for the work a message
 * started. While Pi Durable reopens after a failed commit, events wait for it
 * in order, as actions do. Otherwise listeners run synchronously.
 * `removeEventListener` and the `on*` getters take the app's own functions.
 * `runtime` is read once at setup: a close event can arrive after RivetKit
 * cleared the actor's vars.
 */
export function runWebSocketListenersAsPiCalls(
	runtime: PiRuntime,
	websocket: UniversalWebSocket,
): void {
	const add = websocket.addEventListener.bind(websocket);
	const remove = websocket.removeEventListener.bind(websocket);
	const prototype = Object.getPrototypeOf(websocket);
	const wrappers = new WeakMap<WebSocketListener, WebSocketListener>();
	let reopened: Promise<void> | undefined;
	let replaying = false;

	const count = <T>(result: T): T => {
		const release = countPiCall(runtime);
		Promise.resolve(result).then(release, release);
		return result;
	};
	const wrap = (listener: WebSocketListener): WebSocketListener => {
		const wrapper =
			wrappers.get(listener) ??
			((event) =>
				reopened !== undefined && !replaying
					? undefined
					: count(listener(event)));
		wrappers.set(listener, wrapper);
		return wrapper;
	};
	// Added before the app's listeners, so it decides first. It holds the event
	// and not each listener call, so a listener the app swaps meanwhile gets it.
	const holdWhileReopening: WebSocketListener = (event) => {
		if (replaying) return;
		// Only a message asks for work; a close must not open Pi Durable again.
		const retry = event.type === "message";
		reopened ??= waitForReopen(runtime, { retry })?.finally(() => {
			reopened = undefined;
		});
		if (!reopened) return;
		return count(
			reopened.then(() => {
				replaying = true;
				// RivetKit catches what listeners throw.
				websocket.dispatchEvent(event);
				replaying = false;
			}),
		);
	};

	for (const type of ["open", "message", "close", "error"]) {
		add(type, holdWhileReopening);
		const property = `on${type}`;
		let handler: WebSocketListener | null = null;
		Object.defineProperty(websocket, property, {
			configurable: true,
			enumerable: true,
			get: () => handler,
			set: (value: WebSocketListener | null) => {
				handler = value;
				Reflect.set(prototype, property, value && wrap(value), websocket);
			},
		});
	}
	websocket.addEventListener = (type: string, listener: WebSocketListener) =>
		add(type, wrap(listener));
	websocket.removeEventListener = (type: string, listener: WebSocketListener) =>
		remove(type, wrappers.get(listener) ?? listener);
}
