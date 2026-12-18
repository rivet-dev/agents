import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createQoderSession, type QoderEvent, type QoderSessionOptions, SandboxAgent, SandboxAgentError } from "../src/index.ts";
import { local } from "../src/providers/local.ts";

const cwd = "/tmp/project with spaces";
const init = { type: "control_response", response: { subtype: "success", request_id: "init" } };
const result = { type: "result", subtype: "success", session_id: "session-1", result: "done" };
const permission = {
  type: "control_request",
  request_id: "permission-1",
  request: { subtype: "can_use_tool", tool_name: "Read", tool_use_id: "tool-1", input: { path: "README.md" } },
};

async function fixture() {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let seq = 0;
  const writes: { message?: { content: unknown }; request?: { type: string } }[] = [];
  const requests: string[] = [];
  const daemon: QoderEvent[] = [];
  let fragments = Buffer.alloc(0);
  let launch: unknown;
  const state = {
    path: "/opt/managed cli/qodercli",
    running: true,
    init: true,
    failFollow: false,
    failWrite: false,
    maxInputBytesPerRequest: 65536,
    protocol: 2,
    startupOutput: "",
  };
  let cachedPath: string | undefined;
  const encoder = new TextEncoder();
  function chunk(bytes: Uint8Array, source = "stdout", sequence = ++seq) {
    const entry = { sequence, stream: source, data: Buffer.from(bytes).toString("base64"), encoding: "base64", timestampMs: 0 };
    stream.enqueue(encoder.encode(`event: log\nid: ${sequence}\ndata: ${JSON.stringify(entry)}\n\n`));
  }
  function emit(...events: unknown[]) {
    chunk(encoder.encode(`${events.map((e) => JSON.stringify(e)).join("\n")}\n`));
  }
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = options?.method ?? "GET";
    requests.push(`${method} ${path}`);
    const body = options?.body ? JSON.parse(String(options.body)) : null;
    if (path === "/v1/agents/qoder") {
      expect(url.searchParams.get("config")).toBe("true");
      if (cachedPath === undefined || url.searchParams.get("no_cache") === "true") cachedPath = state.path;
      return Response.json({ installed: !!state.path, path: cachedPath });
    }
    if (path === "/v1/processes/config") return Response.json({ maxInputBytesPerRequest: state.maxInputBytesPerRequest });
    if (path === "/v1/processes") {
      launch = body;
      return Response.json({ id: "p" });
    }
    if (path === "/v1/processes/p/logs") {
      if (url.searchParams.get("follow") !== "true") return Response.json({ entries: [] });
      if (state.failFollow) throw new Error("SSE unavailable");
      return new Response(
        new ReadableStream({
          start(c) {
            stream = c;
            if (state.startupOutput) chunk(encoder.encode(state.startupOutput));
            options?.signal?.addEventListener("abort", () => {
              try {
                c.close();
              } catch {}
            });
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    if (path === "/v1/processes/p/input") {
      if (state.failWrite) throw new Error("stdin failed");
      const bytes = Buffer.from(body.data, body.encoding);
      if (bytes.length > state.maxInputBytesPerRequest) return new Response(null, { status: 413 });
      fragments = Buffer.concat([fragments, bytes]);
      if (fragments.at(-1) !== 10) return Response.json({ bytesWritten: bytes.length });
      const message = JSON.parse(fragments.toString("utf8"));
      fragments = Buffer.alloc(0);
      const success = { subtype: "success", request_id: message.request_id };
      if (message.request?.type === "daemon.initialize") {
        daemon.push(message);
        if (state.startupOutput) return Response.json({ bytesWritten: bytes.length });
        if (state.protocol === 0) chunk(encoder.encode("Usage: qodercli [options] [command] [query...]\n"));
        else
          emit({
            type: "control_response",
            response: { ...success, response: { daemon_protocol_version: state.protocol, capabilities: ["multi_session_v2"] } },
          });
      } else if (message.request?.type === "daemon.open_session") {
        daemon.push(message);
        emit({ type: "control_response", session_id: "session-1", response: success });
      } else {
        writes.push(message);
        if (message.request?.type === "initialize" && state.init) emit(init);
      }
      return Response.json({ bytesWritten: bytes.length });
    }
    if (path === "/v1/processes/p/kill") {
      state.running = false;
      return Response.json({ status: "exited" });
    }
    if (path === "/v1/processes/p")
      return method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ status: state.running ? "running" : "exited", exitCode: 1 });
    throw new Error(`Unexpected path: ${path}`);
  };
  const client = await SandboxAgent.connect({ baseUrl: "http://test.local", fetch: fetcher, skipHealthCheck: true });
  return {
    client,
    state,
    writes,
    daemon,
    requests,
    chunk,
    emit,
    end: () => stream.close(),
    launch: () => launch,
    open: (options: Partial<QoderSessionOptions> = {}) => createQoderSession(client, { cwd, ...options }),
  };
}

function delayNextInput(client: SandboxAgent, phase: "request" | "response") {
  const send = client.sendProcessInput.bind(client);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(client, "sendProcessInput").mockImplementationOnce(async (...args) => {
    if (phase === "request") await gate;
    const response = await send(...args);
    if (phase === "response") await gate;
    return response;
  });
  return release;
}

describe("Qoder native stream-json", () => {
  it("uses only the process API, sends literal JSONL and preserves split UTF-8 and tool events across turns", async () => {
    const f = await fixture();
    const events: QoderEvent[] = [];
    const session = await f.open({ resume: "session-1", model: "model", onEvent: (event) => events.push(event) });
    expect(f.launch()).toEqual({
      command: "/bin/bash",
      cwd,
      tty: false,
      interactive: true,
      args: ["-c", expect.any(String), "qoder", f.state.path],
    });
    expect(f.daemon).toMatchObject([
      { request: { type: "daemon.initialize", daemon_protocol_version: 2, auth: { type: "qodercli" }, capabilities: ["multi_session_v2"] } },
      {
        request: {
          type: "daemon.open_session",
          cwd,
          worker_args: [
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--permission-prompt-tool",
            "stdio",
            "--include-partial-messages",
            "--resume",
            "session-1",
            "--model",
            "model",
          ],
        },
      },
    ]);
    expect(f.writes[0]).toEqual({
      session_id: "session-1",
      type: "control_request",
      request_id: "init",
      request: { type: "initialize", subtype: "initialize" },
    });
    const prompt = "--help 'quoted' $(echo wrong)\n第二行";
    const first = session.send(prompt);
    await expect(session.send("race")).rejects.toThrow("active turn");
    await vi.waitFor(() => expect(f.writes).toHaveLength(2));
    expect(f.writes[1].message?.content).toEqual([{ type: "text", text: prompt }]);
    const msg = {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "中文" },
          { type: "tool_use", id: "t" },
        ],
      },
    };
    const bytes = Buffer.from(`${JSON.stringify(msg)}\n`);
    const i = bytes.indexOf("中") + 1;
    f.chunk(bytes.subarray(0, i));
    f.chunk(Buffer.from("diagnostic"), "stderr");
    f.chunk(bytes.subarray(i));
    f.emit({ type: "stream_event", event: { delta: "ok" } }, result);
    expect(await first).toEqual(result);
    expect(events).toEqual([msg, { type: "stream_event", event: { delta: "ok" } }, result]);
    expect(session.sessionId).toBe("session-1");
    const second = session.send("follow-up");
    f.emit({ ...result, result: "second" });
    expect((await second).result).toBe("second");
    await Promise.all([session.close(), session.close()]);
    expect(f.requests.filter((p) => p.includes("/kill"))).toHaveLength(1);
    expect(f.requests.at(-1)).toBe("DELETE /v1/processes/p");
    expect(f.requests.some((p) => p.includes("/acp") || p.includes("/opencode"))).toBe(false);
    await expect(session.send("closed")).rejects.toThrow("closed");
  });
  it("chunks multibyte prompts and approved inputs at the configured byte limit", async () => {
    const f = await fixture();
    f.state.maxInputBytesPerRequest = 4093;
    const session = await f.open({ canUseTool: () => true });
    const text = "中文😀".repeat(8000);
    const turn = session.send(text);
    f.emit({ ...permission, request: { ...permission.request, input: { text } } });
    await vi.waitFor(() => expect(f.writes).toHaveLength(3));
    expect(f.writes[1]).toMatchObject({ session_id: "session-1", message: { content: [{ text }] } });
    expect(f.writes[2]).toMatchObject({ response: { response: { updatedInput: { text } } } });
    f.emit(result);
    await turn;
    const next = session.send("again");
    f.emit({ ...result, session_id: "other", result: "wrong" }, result);
    expect(await next).toEqual(result);
    await session.close();
  });
  it("rejects an oversized native frame before sending any bytes and accepts the next prompt", async () => {
    const f = await fixture();
    const session = await f.open();
    const encode = vi.spyOn(TextEncoder.prototype, "encode").mockReturnValueOnce(new Uint8Array(64 * 1024 * 1024 + 2));
    try {
      await expect(session.send("oversized")).rejects.toThrow("64 MiB");
    } finally {
      encode.mockRestore();
    }
    expect(f.writes).toHaveLength(1);
    const next = session.send("retry");
    await vi.waitFor(() => expect(f.writes).toHaveLength(2));
    f.emit(result);
    expect(await next).toEqual(result);
    await session.close();
  });
  it.each([0, 1])("rejects incompatible CLI protocol %s before opening a worker", async (protocol) => {
    const f = await fixture();
    f.state.protocol = protocol;
    await expect(f.open()).rejects.toThrow(/protocol/i);
    expect(f.daemon).toHaveLength(1);
    expect(f.state.running).toBe(false);
  });
  it.each(["Usage: qodercli\n", "Usage: qodercli"])("recognizes older CLI output replayed at subscription time (%j)", async (output) => {
    const f = await fixture();
    f.state.startupOutput = output;
    f.state.running = false;
    await expect(f.open()).rejects.toThrow(/install-agent qoder --reinstall/);
    expect(f.requests.at(-1)).toBe("DELETE /v1/processes/p");
  });
  it("fails immediately when the daemon reports a failed worker", async () => {
    const f = await fixture();
    const session = await f.open();
    const turn = session.send("work");
    f.emit({
      type: "status_event",
      status: "daemon.session_updated",
      data: { local_session_id: "session-1", state: "failed", error: { message: "worker exited" } },
    });
    await expect(turn).rejects.toThrow("worker exited");
    await session.close();
  });
  it.each(["allow", "deny", "absent", "throws"])("handles permission decision %s", async (decision) => {
    const f = await fixture();
    const session = await f.open({
      canUseTool:
        decision === "absent"
          ? undefined
          : async (request) => {
              if (decision === "throws") throw new Error("callback failed");
              request.input.path = "changed";
              return decision === "allow";
            },
    });
    const turn = session.send("read");
    f.emit(permission);
    await vi.waitFor(() => expect(f.writes).toHaveLength(3));
    expect(f.writes[2]).toEqual({
      session_id: "session-1",
      type: "control_response",
      response: {
        request_id: "permission-1",
        subtype: "success",
        response:
          decision === "allow"
            ? { behavior: "allow", toolUseID: "tool-1", updatedInput: { path: "README.md" } }
            : { behavior: "deny", toolUseID: "tool-1", message: "Denied by host" },
      },
    });
    f.emit(result);
    await turn;
    await session.close();
  });
  it("serializes an immediate interrupt behind a delayed prompt", async () => {
    const f = await fixture();
    const session = await f.open();
    const release = delayNextInput(f.client, "request");
    const turn = session.send("slow network");
    const cancel = session.cancel();
    release();
    await cancel;
    expect(f.writes[1]).toMatchObject({ type: "user" });
    expect(f.writes[2]).toMatchObject({ request: { type: "interrupt", cancel_queued: true } });
    f.emit({ type: "control_response", response: { request_id: "interrupt-1", subtype: "success", response: { cancelled: ["queued-id"] } } });
    await expect(turn).rejects.toThrow(/cancelled/i);
    await session.close();
  });
  it("discards interrupts for a completed turn before writing a follow-up", async () => {
    const f = await fixture();
    const session = await f.open();
    const release = delayNextInput(f.client, "response");
    const first = session.send("fast result");
    await vi.waitFor(() => expect(f.writes).toHaveLength(2));
    const cancel = session.cancel();
    f.emit(result);
    await first;
    const next = session.send("next");
    release();
    await cancel;
    await vi.waitFor(() => expect(f.writes[2]).toMatchObject({ type: "user" }));
    expect(f.writes).toHaveLength(3);
    f.emit(result);
    await next;
    await session.close();
  });
  it("drops a permission response revoked while a previous stdin write is in flight", async () => {
    const f = await fixture();
    const canUseTool = vi.fn(() => true);
    const session = await f.open({ canUseTool });
    const release = delayNextInput(f.client, "response");
    const turn = session.send("read");
    await vi.waitFor(() => expect(f.writes).toHaveLength(2));
    f.emit(permission);
    await vi.waitFor(() => expect(canUseTool).toHaveBeenCalledOnce());
    f.emit({ type: "control_cancel_request", request_id: permission.request_id }, result);
    await turn;
    release();
    const next = session.send("next");
    await vi.waitFor(() => expect(f.writes[2]).toMatchObject({ type: "user" }));
    expect(f.writes).toHaveLength(3);
    f.emit(result);
    await next;
    await session.close();
  });
  it("treats a process removed by the sandbox as already closed", async () => {
    const f = await fixture();
    const session = await f.open();
    const remove = vi.spyOn(f.client, "deleteProcess").mockRejectedValue(new SandboxAgentError(404, undefined, new Response(null, { status: 404 })));
    await session.close();
    await session.close();
    expect(remove).toHaveBeenCalledOnce();
  });
  it("allows a later close to retry cleanup after the server recovers", async () => {
    const f = await fixture();
    const session = await f.open();
    const lookup = vi.spyOn(f.client, "getProcess").mockRejectedValue(new Error("offline"));
    await expect(session.close()).rejects.toThrow("offline");
    lookup.mockRestore();
    await Promise.all([session.close(), session.close()]);
    expect(f.requests.filter((path) => path.includes("/kill"))).toHaveLength(1);
    expect(f.requests.at(-1)).toBe("DELETE /v1/processes/p");
    await expect(session.send("closed")).rejects.toThrow("closed");
  });
  it("retries transient cleanup failures even if initialization never returns a session", async () => {
    const f = await fixture();
    f.state.failFollow = true;
    vi.spyOn(f.client, "getProcess").mockRejectedValueOnce(new Error("offline"));
    await expect(f.open()).rejects.toThrow("SSE unavailable");
    expect(f.state.running).toBe(false);
    expect(f.requests.at(-1)).toBe("DELETE /v1/processes/p");
  });
  it.each([
    [{ errors: ["Operation aborted", "Turn stopped"] }, "Operation aborted\nTurn stopped"],
    [{ error_message: "Model unavailable" }, "Model unavailable"],
  ] as const)("preserves native result diagnostics %o", async (details, message) => {
    const f = await fixture();
    const session = await f.open();
    const turn = session.send("fail");
    const event = { type: "result", subtype: "error_during_execution", is_error: true, ...details };
    f.emit(event);
    await expect(turn).rejects.toMatchObject({ message, cause: event });
    await session.close();
  });
  it("ignores late approvals and sends one native interrupt", async () => {
    const f = await fixture();
    let approve!: (choice: boolean) => void;
    const session = await f.open({
      canUseTool: () =>
        new Promise((resolve) => {
          approve = resolve;
        }),
    });
    const turn = session.send("wait");
    f.emit(permission);
    await vi.waitFor(() => expect(approve).toBeDefined());
    await session.cancel();
    await session.cancel();
    approve(true);
    expect(f.writes.at(-1)?.request).toEqual({ type: "interrupt", subtype: "interrupt", cancel_queued: true });
    f.emit({ type: "control_response", response: { request_id: "interrupt-1", subtype: "success" } }, { ...result, is_error: true, result: "cancelled" });
    await expect(turn).rejects.toThrow("cancelled");
    expect(f.writes).toHaveLength(3);
    await session.close();
  });
  it.each(["malformed", "gap", "disconnect", "stdin", "close"])("rejects an unfinished turn on %s and releases the process", async (mode) => {
    const f = await fixture();
    const session = await f.open();
    f.state.failWrite = mode === "stdin";
    const turn = session.send("wait");
    const rejected = expect(turn).rejects.toThrow();
    if (mode === "malformed") f.chunk(Buffer.from("bad json\n"));
    if (mode === "gap") f.chunk(Buffer.from("{}\n"), "stdout", 8);
    if (mode === "disconnect") f.end();
    if (mode === "close") await session.close();
    await rejected;
    await session.close();
    expect(f.requests.at(-1)).toBe("DELETE /v1/processes/p");
  });
  it("times out stalled turns", async () => {
    const f = await fixture();
    const session = await f.open({ timeoutMs: 15 });
    await expect(session.send("wait")).rejects.toThrow("timed out");
    await session.close();
  });
  it("detects authentication failure even when the log stream stays open", async () => {
    const f = await fixture();
    f.state.init = false;
    const opening = f.open();
    await vi.waitFor(() => expect(f.writes).toHaveLength(1));
    f.chunk(Buffer.from("Not logged in · Please run /login"), "stderr");
    f.state.running = false;
    await expect(opening).rejects.toThrow("QODER_PERSONAL_ACCESS_TOKEN");
    expect(f.requests.at(-1)).toBe("DELETE /v1/processes/p");
  });
  it("discovers an external CLI installation after a cached miss without restarting the server", async () => {
    const f = await fixture();
    f.state.path = "";
    await expect(f.open()).rejects.toThrow("install-agent qoder");
    f.state.path = "/new/bin/qodercli";
    const session = await f.open();
    try {
      expect(f.launch()).toMatchObject({ args: expect.arrayContaining([f.state.path]) });
    } finally {
      await session.close();
    }
  });
  it("cleans up after failure to subscribe and reports missing installs", async () => {
    const f = await fixture();
    f.state.path = "";
    await expect(f.open()).rejects.toThrow("install-agent qoder");
    expect(f.requests).toHaveLength(1);
    f.state.path = "qodercli";
    f.state.failFollow = true;
    await expect(f.open()).rejects.toThrow("SSE unavailable");
    expect(f.requests.at(-1)).toBe("DELETE /v1/processes/p");
  });
});

const binaryPath = process.env.SANDBOX_AGENT_BIN ?? fileURLToPath(new URL("../../../target/debug/sandbox-agent", import.meta.url));
it.runIf(process.platform !== "win32" && existsSync(binaryPath))("round-trips a native CLI process through the real server and SSE", async () => {
  const home = mkdtempSync(join(tmpdir(), "qoder native "));
  const cli = join(home, "qodercli");
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const assert=require("node:assert/strict");
if(process.argv.includes("--version")){console.log("1.2.1");process.exit(0);}
assert.deepEqual(process.argv.slice(2),["--sdk"]);
assert.equal(process.env.QODER_PERSONAL_ACCESS_TOKEN,undefined);
const emit=(frame)=>console.log(JSON.stringify(frame));
const done=(result)=>emit({type:"result",session_id:"native",result,subtype:"success"});
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const msg=JSON.parse(line);
 const success={subtype:"success",request_id:msg.request_id};
 if(msg.request?.type==="daemon.initialize"){
   assert.deepEqual(msg.request.auth,{type:"accessToken",accessToken:"fixture-pat"});
   return emit({type:"control_response",response:{...success,response:{daemon_protocol_version:2,capabilities:["multi_session_v2"]}}});
 }
 if(msg.request?.type==="daemon.open_session"){
   assert.equal(require("node:fs").realpathSync(msg.request.cwd),process.cwd());
   assert(msg.request.worker_args.includes("--permission-prompt-tool"));
   return emit({type:"control_response",session_id:"native",response:success});
 }
 assert.equal(msg.session_id,"native");
 if(msg.request?.type==="initialize"){
   emit({type:"control_response",response:{subtype:"success",request_id:msg.request_id}});
 }else if(msg.type==="user"){
   const text=msg.message.content[0].text;
   emit({type:"assistant",message:{content:text}});
   if(text==="wait")return;
   emit({type:"control_request",request_id:"r",request:{subtype:"can_use_tool",tool_name:"Read",input:{},tool_use_id:"t"}});
 }else if(msg.type==="control_response"){
   assert.equal(msg.response.response.toolUseID,"t");
   done(msg.response.response.behavior);
 }else if(msg.request?.type==="interrupt"){
   done("interrupted");
 }
});
`,
    { mode: 0o755 },
  );
  const client = await SandboxAgent.start({
    sandbox: local({
      binaryPath,
      env: { HOME: home, XDG_DATA_HOME: home, PATH: `${home}:${process.env.PATH}`, QODER_PERSONAL_ACCESS_TOKEN: "fixture-pat", QODER_CONFIG_DIR: home },
    }),
  });
  try {
    const events: QoderEvent[] = [];
    const session = await createQoderSession(client, {
      cwd: home,
      timeoutMs: 5000,
      onEvent: (e) => events.push(e),
      canUseTool: (req) => req.tool_name === "Read",
    });
    try {
      expect((await session.send("你好")).result).toBe("allow");
      expect(session.sessionId).toBe("native");
      expect(events[0].message).toEqual({ content: "你好" });
      expect((await session.send("😀".repeat(20000))).result).toBe("allow");
      const turn = session.send("wait");
      await vi.waitFor(() => expect(events.at(-1)?.message).toEqual({ content: "wait" }));
      await session.cancel();
      expect((await turn).result).toBe("interrupted");
    } finally {
      await session.close();
    }
    expect((await client.listProcesses()).processes.some((p) => p.id === session.processId)).toBe(false);
  } finally {
    await client.destroySandbox();
    rmSync(home, { force: true, recursive: true });
  }
});

it("rejects invalid deadlines before launching anything", async () => {
  const f = await fixture();
  await expect(f.open({ timeoutMs: 0 })).rejects.toThrow("timeoutMs");
  expect(f.requests).toHaveLength(0);
});
it("releases the process when initialization is rejected", async () => {
  const f = await fixture();
  f.state.init = false;
  const opening = f.open();
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  f.emit({ type: "control_response", response: { request_id: "init", subtype: "error", error: "invalid model" } });
  await expect(opening).rejects.toThrow("invalid model");
  expect(f.requests.at(-1)).toBe("DELETE /v1/processes/p");
});
it("does not answer revoked tool requests and rejects unknown controls", async () => {
  const f = await fixture();
  let approve!: (value: boolean) => void;
  const session = await f.open({
    canUseTool: () =>
      new Promise((resolve) => {
        approve = resolve;
      }),
  });
  const turn = session.send("wait");
  f.emit(
    permission,
    { type: "control_cancel_request", request_id: permission.request_id },
    { type: "control_request", request_id: "other", request: { type: "unsupported" } },
  );
  await vi.waitFor(() => expect(f.writes).toHaveLength(3));
  approve(true);
  f.emit(result);
  await turn;
  expect(f.writes).toHaveLength(3);
  expect(f.writes.at(-1)).toMatchObject({ type: "control_response", response: { request_id: "other", subtype: "error" } });
  await session.close();
});
it("rejects malformed tool requests before invoking the callback", async () => {
  const f = await fixture();
  const canUseTool = vi.fn(() => true);
  const session = await f.open({ canUseTool });
  const turn = session.send("read");
  f.emit({ ...permission, request: { subtype: "can_use_tool" } });
  await expect(turn).rejects.toThrow("Malformed Qoder permission");
  expect(canUseTool).not.toHaveBeenCalled();
  await session.close();
});
it("keeps the session usable after an error result", async () => {
  const f = await fixture();
  const session = await f.open();
  const first = session.send("bad");
  f.emit({ ...result, subtype: "error_during_execution", result: "failed turn" });
  await expect(first).rejects.toThrow("failed turn");
  const second = session.send("retry");
  f.emit(result);
  expect(await second).toEqual(result);
  await session.close();
});

// Exercise the actual installed CLI up to authentication without starting a paid turn.
const realCli = process.env.QODER_CLI_TEST_BIN ?? "";
it.runIf(process.platform !== "win32" && !!realCli && existsSync(binaryPath))(
  "negotiates with Qoder CLI in an isolated logged-out sandbox",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "qoder-offline-"));
    symlinkSync(realCli, join(home, "qodercli"));
    const client = await SandboxAgent.start({
      sandbox: local({
        binaryPath,
        env: {
          HOME: home,
          XDG_DATA_HOME: home,
          QODER_CONFIG_DIR: home,
          PATH: `${home}:${process.env.PATH}`,
          QODER_PERSONAL_ACCESS_TOKEN: "",
          QODER_SDK_AUTH_PAYLOAD_FILE: "",
        },
      }),
    });
    try {
      await expect(createQoderSession(client, { cwd: home })).rejects.toMatchObject({ cause: { type: "result", terminal_reason: "auth_required" } });
      expect((await client.listProcesses()).processes).toHaveLength(0);
    } finally {
      await client.destroySandbox();
      rmSync(home, { recursive: true, force: true });
    }
  },
  30000,
);

// Explicit opt-in because these turns use a real Qoder account.
it.runIf(process.env.QODER_LIVE_TEST === "1" && !!process.env.QODER_PERSONAL_ACCESS_TOKEN)(
  "runs and resumes a real Qoder conversation",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "qoder-live-"));
    const client = await SandboxAgent.start({ sandbox: local({ binaryPath, env: { HOME: home, XDG_DATA_HOME: home, QODER_CONFIG_DIR: home } }) });
    try {
      const first = await createQoderSession(client, { cwd: home });
      try {
        const reply = await first.send("Remember the word kumquat. Reply only with OK. Do not use tools.");
        expect(reply.type).toBe("result");
        expect(first.sessionId).toBeTruthy();
      } finally {
        await first.close();
      }
      const next = await createQoderSession(client, { cwd: home, resume: first.sessionId });
      try {
        const reply = await next.send("What word did I ask you to remember? Reply only with that word. Do not use tools.");
        expect(reply.result).toMatch(/kumquat/i);
      } finally {
        await next.close();
      }
    } finally {
      await client.destroySandbox();
      rmSync(home, { recursive: true, force: true });
    }
  },
  180000,
);
