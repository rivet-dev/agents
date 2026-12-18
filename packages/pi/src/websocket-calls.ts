import type { UniversalWebSocket } from "rivetkit";
import { countPiCall, type PiRuntime } from "./runtime.js";

type WebSocketListener = (event: any) => void | Promise<void>;

const HANDLER_PROPERTIES = [
	"onopen",
	"onmessage",
	"onclose",
	"onerror",
] as const;

/**
 * Counts each listener call on a raw WebSocket as a Pi call, from when it
 * runs until the promise it returns settles, as an action is counted. A
 * sleep's drain then waits for the work a message started before it closes
 * Pi Durable. Listeners still run synchronously and in order, and
 * `removeEventListener` and the `on*` getters take the app's own functions.
 * `runtime` is read once at setup: a close event can arrive after RivetKit
 * cleared the actor's vars.
 */
export function countWebSocketListenerCalls(
	runtime: PiRuntime,
	websocket: UniversalWebSocket,
): void {
	const counted = new WeakMap<WebSocketListener, WebSocketListener>();
	const count = (listener: WebSocketListener): WebSocketListener => {
		let countedListener = counted.get(listener);
		if (!countedListener) {
			countedListener = function (this: unknown, event) {
				const release = countPiCall(runtime);
				try {
					const result = listener.call(this, event);
					Promise.resolve(result).then(release, release);
					return result;
				} catch (error) {
					release();
					throw error;
				}
			};
			counted.set(listener, countedListener);
		}
		return countedListener;
	};

	const add = websocket.addEventListener as (...args: unknown[]) => void;
	const remove = websocket.removeEventListener as (...args: unknown[]) => void;
	websocket.addEventListener = (type, listener, ...options: unknown[]) =>
		add.call(websocket, type, count(listener), ...options);
	websocket.removeEventListener = (type, listener, ...options: unknown[]) =>
		remove.call(websocket, type, counted.get(listener) ?? listener, ...options);

	for (const property of HANDLER_PROPERTIES) {
		const set = inheritedSetter(websocket, property);
		if (!set) continue;
		let handler = websocket[property] ?? null;
		Object.defineProperty(websocket, property, {
			configurable: true,
			enumerable: true,
			get: () => handler,
			set: (value: WebSocketListener | null) => {
				handler = value;
				set.call(websocket, typeof value === "function" ? count(value) : value);
			},
		});
	}
}

/** The setter `property` has on `object`'s prototype chain, such as `onmessage` on a WebSocket class. */
function inheritedSetter(
	object: object,
	property: string,
): ((value: unknown) => void) | undefined {
	for (
		let prototype = Object.getPrototypeOf(object);
		prototype;
		prototype = Object.getPrototypeOf(prototype)
	) {
		const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
		if (descriptor) return descriptor.set;
	}
	return undefined;
}
