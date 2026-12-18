import { bytesToBase64, type ProcessLogSubscription, type SandboxAgent, SandboxAgentError } from "./client.ts";
import type { ProcessLogEntry } from "./types.ts";

export type QoderEvent = { type: string; [key: string]: unknown };
export interface QoderPermission {
  tool_name: string;
  tool_use_id: string;
  input: Record<string, unknown>;
  [key: string]: unknown;
}

export interface QoderSessionOptions {
  cwd: string;
  /** Resume a native Qoder session in the same sandbox. */
  resume?: string;
  model?: string;
  /** Deadline per prompt. Defaults to 30 minutes. */
  timeoutMs?: number;
  onEvent?: (event: QoderEvent) => void;
  /** Only an explicit true permits the original tool input. Defaults to deny. */
  canUseTool?: (request: QoderPermission) => boolean | Promise<boolean>;
}

export interface QoderSession {
  readonly processId: string;
  readonly sessionId?: string;
  send(prompt: string): Promise<QoderEvent>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

type ProcessClient = Pick<
  SandboxAgent,
  | "getAgent"
  | "getProcessConfig"
  | "getProcessLogs"
  | "createProcess"
  | "followProcessLogs"
  | "getProcess"
  | "sendProcessInput"
  | "killProcess"
  | "deleteProcess"
>;

const upgradeHint = "Qoder CLI must support SDK daemon protocol v2. Run sandbox-agent install-agent qoder --reinstall.";

// The daemon reads a saved login but requires a literal PAT in its handshake.
// Fill it in on the sandbox side only. Keep the CLI as the tracked PID so
// killProcess terminates it directly. Never pass a token through argv or HTTP.
const launchQoder = `if [ -z "$QODER_PERSONAL_ACCESS_TOKEN" ]; then exec "$1" --sdk; fi
IFS= read -r hello || exit 1
exec env -u QODER_PERSONAL_ACCESS_TOKEN "$1" --sdk < <(
  node -e '
    const hello = JSON.parse(process.argv[1]);
    const accessToken = process.env.QODER_PERSONAL_ACCESS_TOKEN.trim();
    if (accessToken) hello.request.auth = { type: "accessToken", accessToken };
    console.log(JSON.stringify(hello));
  ' "$hello" && exec env -u QODER_PERSONAL_ACCESS_TOKEN cat 2>/dev/null
)`;

/** Run one native Qoder JSONL conversation over the Sandbox Agent process API. */
export async function createQoderSession(client: ProcessClient, options: QoderSessionOptions): Promise<QoderSession> {
  const timeout = options.timeoutMs ?? 1_800_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error("Invalid Qoder timeoutMs");
  // A CLI installed outside the server cannot invalidate its cached executable path.
  const agent = await client.getAgent("qoder", { config: true, noCache: true });
  if (!agent.path) throw new Error("Qoder CLI not found. Run sandbox-agent install-agent qoder.");
  const { maxInputBytesPerRequest } = await client.getProcessConfig();
  if (!Number.isSafeInteger(maxInputBytesPerRequest) || maxInputBytesPerRequest < 1) throw new Error("Invalid process input limit");
  const chunkSize = Math.min(maxInputBytesPerRequest, 65536);
  const args = [
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--permission-prompt-tool",
    "stdio",
    "--include-partial-messages",
  ];
  if (options.resume) args.push("--resume", options.resume);
  if (options.model) args.push("--model", options.model);
  const { id } = await client.createProcess({
    command: "/bin/bash",
    args: ["-c", launchQoder, "qoder", agent.path],
    cwd: options.cwd,
    interactive: true,
    tty: false,
  });
  let sessionId: string | undefined;
  let subscription: ProcessLogSubscription | undefined;
  let closing: Promise<void> | undefined;
  let writeTail = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let monitor: ReturnType<typeof setTimeout> | undefined;
  let terminalError: Error | undefined;
  let pending: { resolve: (event: QoderEvent) => void; reject: (error: Error) => void; init?: string } | undefined;
  let interrupt: string | undefined;
  let counter = 0;
  const permissions = new Map<string, symbol>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffered = "";
  let diagnostics = "";
  let sequence = 0;

  async function cleanup() {
    // A transient failure during initialization can leave no session for the caller to close.
    for (let attempt = 0; ; attempt++) {
      try {
        if ((await client.getProcess(id)).status === "running") await client.killProcess(id, { waitMs: 2000 });
        await client.deleteProcess(id);
        return;
      } catch (error) {
        if (error instanceof SandboxAgentError && error.status === 404) return;
        if (attempt >= 1) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
  function close(reason = new Error("Qoder session closed")): Promise<void> {
    if (closing) return closing;
    if (!terminalError) {
      terminalError = reason;
      clearTimeout(timer);
      clearTimeout(monitor);
      permissions.clear();
      pending?.reject(reason);
      pending = undefined;
      subscription?.close();
    }
    closing = cleanup().catch((error) => {
      closing = undefined;
      throw error;
    });
    return closing;
  }
  function fail(error: unknown) {
    void close(error instanceof Error ? error : new Error(String(error))).catch(() => {});
  }
  // Concurrent HTTP requests can reach stdin out of order. Recheck revocable
  // controls when they reach the front of the queue, after earlier writes.
  function write(value: QoderEvent, valid?: () => boolean) {
    writeTail = writeTail.then(async () => {
      if (terminalError) throw terminalError;
      if (valid && !valid()) return;
      const data = `${JSON.stringify(sessionId ? { ...value, session_id: sessionId } : value)}\n`;
      const bytes = new TextEncoder().encode(data);
      // Qoder limits the entire encoded frame, excluding the terminating newline.
      if (bytes.length - 1 > 64 * 1024 * 1024) {
        const error = new Error("Qoder SDK input exceeds the 64 MiB frame limit");
        if (value.type !== "user") throw error;
        finish(value, error);
        return;
      }
      if (bytes.length <= chunkSize) {
        await client.sendProcessInput(id, { encoding: "utf8", data });
        return;
      }
      // Finish the entire line before any interrupt or subsequent permission response.
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        if (terminalError) throw terminalError;
        await client.sendProcessInput(id, { encoding: "base64", data: bytesToBase64(bytes.subarray(offset, offset + chunkSize)) });
      }
    });
    return writeTail;
  }
  function finish(event: QoderEvent, error?: Error) {
    const current = pending;
    pending = undefined;
    clearTimeout(timer);
    interrupt = undefined;
    permissions.clear();
    if (error) current?.reject(error);
    else current?.resolve(event);
  }
  async function permission(event: QoderEvent) {
    const key = event.request_id;
    const request = event.request as QoderPermission | undefined;
    if (typeof key !== "string" || !request) throw new Error("Malformed Qoder control request");
    if ((request.subtype ?? request.type) !== "can_use_tool") {
      await write({ type: "control_response", response: { request_id: key, subtype: "error", error: "Unsupported control request" } });
      return;
    }
    if (permissions.has(key)) return;
    if (
      typeof request.tool_name !== "string" ||
      typeof request.tool_use_id !== "string" ||
      !request.input ||
      typeof request.input !== "object" ||
      Array.isArray(request.input)
    )
      throw new Error("Malformed Qoder permission request");
    const token = Symbol();
    permissions.set(key, token);
    const toolUseID = request.tool_use_id;
    const input = structuredClone(request.input);
    let allowed = false;
    try {
      allowed = !!pending && !pending.init && !interrupt && (await options.canUseTool?.(request)) === true;
    } catch {
      // A failed host callback must never grant access.
    }
    const response = allowed ? { behavior: "allow", toolUseID, updatedInput: input } : { behavior: "deny", toolUseID, message: "Denied by host" };
    await write({ type: "control_response", response: { subtype: "success", request_id: key, response } }, () => permissions.get(key) === token);
    if (permissions.get(key) === token) permissions.delete(key);
  }
  function receive(event: QoderEvent) {
    if (!event || typeof event.type !== "string") throw new Error("Malformed Qoder event");
    if (event.type === "protocol_error") throw new Error(String(event.message || "Qoder protocol error"));
    if (event.type === "keep_alive") return;
    if (event.type === "status_event" && event.status === "daemon.session_updated") {
      const data = event.data as { local_session_id: string; state: string; error?: { message?: string } };
      if (data.local_session_id === sessionId && data.state === "failed") throw new Error(data.error?.message || "Qoder worker failed");
      return;
    }
    if (sessionId && event.session_id && event.session_id !== sessionId) return;
    if (event.type === "control_request") {
      void permission(event).catch(fail);
    } else if (event.type === "control_cancel_request" || event.type === "control_cancel") {
      permissions.delete(String(event.request_id));
    } else if (event.type === "control_response") {
      const response = event.response as { request_id: string; subtype: string; error?: string; response?: { cancelled?: string[] } };
      if (pending?.init && response.request_id === pending.init) {
        if (response.subtype !== "success") throw new Error(response.error || "Qoder initialization failed");
        finish(event);
      } else if (interrupt && response.request_id === interrupt) {
        if (response.subtype === "error") throw new Error(response.error || "Qoder interrupt failed");
        // A queued prompt cancelled before execution never produces a result.
        if (response.response?.cancelled?.length) finish(event, new Error("Qoder prompt cancelled"));
      }
    } else {
      options.onEvent?.(event);
      if (event.type === "result" && pending) {
        if (pending.init || event.is_error || String(event.subtype).startsWith("error")) {
          const errors = Array.isArray(event.errors) ? event.errors.filter((entry) => typeof entry === "string").join("\n") : "";
          const message = event.error_message || errors || event.result || event.subtype || "Qoder failed";
          finish(event, new Error(String(message), { cause: event }));
        } else finish(event);
      }
    }
  }
  function receiveLine(line: string) {
    if (!line.trim()) return;
    // Older CLIs can print usage before we even subscribe to the log replay.
    if (!sessionId && !line.trimStart().startsWith("{")) throw new Error(upgradeHint);
    receive(JSON.parse(line));
  }
  function log(entry: ProcessLogEntry) {
    if (terminalError || entry.sequence <= sequence) return;
    if (entry.sequence !== sequence + 1) throw new Error("Qoder process output was lost");
    sequence = entry.sequence;
    const bytes = Uint8Array.from(atob(entry.data), (c) => c.charCodeAt(0));
    if (entry.stream === "stderr") {
      diagnostics = (diagnostics + new TextDecoder().decode(bytes)).slice(-4096);
      return;
    }
    buffered += decoder.decode(bytes, { stream: true });
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) receiveLine(line);
  }
  // Process log SSE stays open even after a child exits.
  async function checkExit() {
    const info = await client.getProcess(id);
    if (terminalError) return;
    if (info.status === "exited") {
      // Drain buffered output that may still be in flight on the SSE connection.
      const logs = await client.getProcessLogs(id, { since: sequence });
      for (const entry of logs.entries) log(entry);
      receiveLine(buffered + decoder.decode());
      throw new Error(
        /not logged in|authentication required|QoderAuthError|QODER_PERSONAL_ACCESS_TOKEN/i.test(diagnostics)
          ? "Run qodercli login or set QODER_PERSONAL_ACCESS_TOKEN in the sandbox."
          : `Qoder CLI exited (code ${info.exitCode})`,
      );
    }
    monitor = setTimeout(() => void checkExit().catch(fail), 1000);
  }
  function request(value: QoderEvent, init?: string): Promise<QoderEvent> {
    if (terminalError) return Promise.reject(terminalError);
    if (pending) return Promise.reject(new Error("Qoder already has an active turn"));
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, init };
      timer = setTimeout(() => fail(new Error("Qoder request timed out")), init ? 30000 : timeout);
      void write(value).catch(fail);
    });
  }
  try {
    subscription = await client.followProcessLogs(id, log);
    void subscription.closed.then(() => fail(new Error("Qoder log stream closed")), fail);
    void checkExit().catch(fail);
    const initialize = (request_id: string, payload: QoderEvent) => request({ type: "control_request", request_id, request: payload }, request_id);
    const hello = await initialize("daemon", {
      type: "daemon.initialize",
      daemon_protocol_version: 2,
      sdk_version: "sandbox-agent",
      capabilities: ["multi_session_v2"],
      auth: { type: "qodercli" },
    });
    const negotiated = (hello.response as { response?: { daemon_protocol_version: number; capabilities: string[] } }).response;
    if (negotiated?.daemon_protocol_version !== 2 || !negotiated.capabilities?.includes("multi_session_v2")) {
      throw new Error(upgradeHint);
    }
    // The daemon resolves relative paths from the process cwd, already set above.
    const opened = await initialize("open", { type: "daemon.open_session", cwd: options.cwd.startsWith("/") ? options.cwd : ".", worker_args: args });
    if (typeof opened.session_id !== "string" || !opened.session_id) throw new Error("Missing Qoder session ID");
    sessionId = opened.session_id;
    await initialize("init", { type: "initialize", subtype: "initialize" });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
  return {
    processId: id,
    get sessionId() {
      return sessionId;
    },
    send(prompt) {
      return request({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] }, parent_tool_use_id: null });
    },
    async cancel() {
      if (!pending) return;
      if (interrupt) return writeTail;
      permissions.clear();
      const turn = pending;
      interrupt = `interrupt-${++counter}`;
      try {
        await write(
          { type: "control_request", request_id: interrupt, request: { type: "interrupt", subtype: "interrupt", cancel_queued: true } },
          () => pending === turn,
        );
      } catch (error) {
        fail(error);
        throw error;
      }
    },
    close: () => close(),
  };
}
