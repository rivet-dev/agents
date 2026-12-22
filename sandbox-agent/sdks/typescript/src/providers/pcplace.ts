import { SandboxDestroyedError } from "../client.ts";
import { DEFAULT_AGENTS, SANDBOX_AGENT_INSTALL_SCRIPT } from "./shared.ts";
import type { SandboxProvider } from "./types.ts";

const DEFAULT_API_URL = "https://api.pc.place";
const DEFAULT_AGENT_PORT = 3000;
const DEFAULT_CWD = "/home/pc";
const DEFAULT_START_TIMEOUT_MS = 300_000;
const NODE_VERSION = "v26.15.1";
const TOKEN_FILE = "$HOME/.config/sandbox-agent/pcplace-token";

type MaybePromise<T> = T | Promise<T>;

/** The body of `POST /v1/pcs`. See https://pc.place/docs/agents.md. */
export interface PcPlaceCreateOverrides {
  /** RAM: `1gb`, `2gb`, `4gb`, `8gb`, `16gb`, or `32gb`. Defaults to `4gb`. */
  size?: string;
  /** One of your images (`POST /v1/images`) to boot the PC from. */
  image?: string;
  /** An SSH public key line for the user `pc`. */
  ssh_key?: string;
  /** Volumes of yours to put in the PC, such as `[{ name: "workspace", path: "/data" }]`. */
  volumes?: { name: string; path: string; read_only?: boolean; sub_path?: string }[];
}

export interface PcPlaceProviderOptions {
  /** API token (`pcp_…`). Defaults to `PCPLACE_API_KEY`. */
  apiKey?: string | (() => MaybePromise<string>);
  /** Defaults to `PCPLACE_API_URL`, then `https://api.pc.place`. */
  apiUrl?: string;
  fetch?: typeof globalThis.fetch;
  create?: PcPlaceCreateOverrides | (() => MaybePromise<PcPlaceCreateOverrides>);
  /** Environment variables for the server and the agents it runs, such as `ANTHROPIC_API_KEY`. */
  env?: Record<string, string> | (() => MaybePromise<Record<string, string>>);
  /** Agents installed when the PC is created. Defaults to Claude Code and Codex. */
  installAgents?: string[];
  agentPort?: number;
  startTimeoutMs?: number;
}

export interface PcPlaceSandboxProvider extends SandboxProvider {
  /** The server's token, read from the PC. */
  getToken(sandboxId: string): Promise<string>;
}

interface PcPlacePc {
  name: string;
  state: string;
}

interface PcPlaceExecResult {
  exit_code: number | null;
  stdout: string;
  stderr: string;
}

class PcPlaceApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PcPlaceApiError";
    this.status = status;
  }
}

async function resolveValue<T>(value: T | (() => MaybePromise<T>) | undefined, fallback: T): Promise<T> {
  if (value === undefined) return fallback;
  if (typeof value === "function") return await (value as () => MaybePromise<T>)();
  return value;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Runs Sandbox Agent on a PC Place PC, an always-on Linux VM (Ubuntu 24.04).
 * The server listens with a token of its own on the PC's public HTTPS port
 * address, `https://<port>-<name>.on.pc.place`. Pausing keeps the PC's memory,
 * so the server and its sessions carry on after a resume.
 */
export function pcplace(options: PcPlaceProviderOptions = {}): PcPlaceSandboxProvider {
  const apiUrl = (options.apiUrl ?? process.env.PCPLACE_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const fetcher = options.fetch ?? globalThis.fetch;
  const agentPort = options.agentPort ?? DEFAULT_AGENT_PORT;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const installAgents = options.installAgents ?? [...DEFAULT_AGENTS];
  const tokens = new Map<string, string>();

  const request = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
    const apiKey = await resolveValue(options.apiKey, process.env.PCPLACE_API_KEY ?? "");
    if (!apiKey) throw new Error("pcplace provider needs an API token: pass apiKey or set PCPLACE_API_KEY");
    const response = await fetcher(`${apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
      let message = text;
      try {
        message = (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {}
      throw new PcPlaceApiError(response.status, `pcplace ${method} ${path} failed (${response.status}): ${message}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  };

  const pcPath = (name: string) => `/v1/pcs/${encodeURIComponent(name)}`;

  const getPc = async (name: string): Promise<PcPlacePc | undefined> => {
    try {
      return await request<PcPlacePc>("GET", pcPath(name));
    } catch (error) {
      if (error instanceof PcPlaceApiError && error.status === 404) return undefined;
      throw error;
    }
  };

  /** Runs a shell command as the user `pc` and fails on a non-zero exit. */
  const run = async (name: string, command: string, timeoutSeconds = 60): Promise<string> => {
    const result = await request<PcPlaceExecResult>("POST", `${pcPath(name)}/exec`, {
      command: `export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"; ${command}`,
      timeout: timeoutSeconds,
    });
    if (result.exit_code !== 0) {
      throw new Error(`pcplace command failed on ${name} (exit ${result.exit_code}): ${result.stderr.trim() || result.stdout.trim()}`);
    }
    return result.stdout;
  };

  /** Resumes a paused PC and waits for one still being made. */
  const waitUntilRunning = async (name: string): Promise<void> => {
    const deadline = Date.now() + startTimeoutMs;
    while (true) {
      const pc = await getPc(name);
      if (!pc || pc.state === "deleting") throw new SandboxDestroyedError(name, "pcplace");
      if (pc.state === "running") return;
      if (pc.state === "failed") throw new Error(`pcplace PC ${name} failed to start`);
      if (pc.state === "paused") {
        try {
          // Answers once the PC runs commands again.
          await request("POST", `${pcPath(name)}/start`);
          continue;
        } catch (error) {
          if (!(error instanceof PcPlaceApiError) || error.status !== 409) throw error;
        }
      }
      if (Date.now() >= deadline) throw new Error(`pcplace PC ${name} is still ${pc.state} after ${startTimeoutMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  };

  /** Starts the server unless it is already listening. The token stays on the PC, readable only by `pc`. */
  const startServer = async (name: string): Promise<void> => {
    const env = await resolveValue(options.env, {});
    const exports = Object.entries(env)
      .map(([key, value]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid environment variable name: ${key}`);
        return `export ${key}=${shellQuote(value)}; `;
      })
      .join("");
    await run(
      name,
      [
        `if curl -fsS -o /dev/null -H "Authorization: Bearer $(cat ${TOKEN_FILE} 2>/dev/null)" http://127.0.0.1:${agentPort}/v1/health; then exit 0; fi`,
        `if [ ! -s ${TOKEN_FILE} ]; then mkdir -p "$(dirname ${TOKEN_FILE})" && (umask 077; openssl rand -hex 24 > ${TOKEN_FILE}); fi`,
        // In an `if`, not after `||`: a backgrounded list would hold the request open.
        `if true; then ${exports}nohup setsid sandbox-agent server --token "$(cat ${TOKEN_FILE})" --host 0.0.0.0 --port ${agentPort} > /tmp/sandbox-agent.log 2>&1 < /dev/null & fi`,
        `for i in $(seq 100); do curl -fsS -o /dev/null -H "Authorization: Bearer $(cat ${TOKEN_FILE})" http://127.0.0.1:${agentPort}/v1/health && exit 0; sleep 0.1; done`,
        `tail -20 /tmp/sandbox-agent.log >&2; exit 1`,
      ].join("\n"),
    );
  };

  const provider: PcPlaceSandboxProvider = {
    name: "pcplace",
    defaultCwd: DEFAULT_CWD,
    async create(): Promise<string> {
      const createOptions = await resolveValue(options.create, {});
      const pc = await request<PcPlacePc>("POST", "/v1/pcs", { size: "4gb", ...createOptions }, { "Idempotency-Key": crypto.randomUUID() });
      try {
        await waitUntilRunning(pc.name);
        // Node for the agents' npm installs; PC Place PCs ship without it.
        await run(
          pc.name,
          [
            "set -e",
            `if ! command -v npm > /dev/null; then a=$(uname -m); case $a in x86_64) a=x64;; aarch64) a=arm64;; esac; curl -fsSL https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-$a.tar.xz | sudo tar -xJ -C /usr/local --strip-components=1 --exclude=CHANGELOG.md --exclude=LICENSE --exclude=README.md; fi`,
            `command -v sandbox-agent > /dev/null || curl -fsSL ${SANDBOX_AGENT_INSTALL_SCRIPT} | sh`,
            ...installAgents.map((agent) => `sandbox-agent install-agent ${shellQuote(agent)}`),
          ].join("\n"),
          600,
        );
        await startServer(pc.name);
      } catch (error) {
        // Delete a PC that never became usable, then report why.
        await request("DELETE", pcPath(pc.name)).catch(() => {});
        throw error;
      }
      return pc.name;
    },
    async destroy(sandboxId: string): Promise<void> {
      await provider.kill?.(sandboxId);
    },
    async reconnect(sandboxId: string): Promise<void> {
      await waitUntilRunning(sandboxId);
    },
    async pause(sandboxId: string): Promise<void> {
      const pc = await getPc(sandboxId);
      if (pc?.state !== "running") return;
      try {
        await request("POST", `${pcPath(sandboxId)}/pause`);
      } catch (error) {
        if (error instanceof PcPlaceApiError && error.status === 404) return;
        if ((await getPc(sandboxId))?.state === "paused") return;
        throw error;
      }
    },
    async kill(sandboxId: string): Promise<void> {
      tokens.delete(sandboxId);
      try {
        await request("DELETE", pcPath(sandboxId));
      } catch (error) {
        if (error instanceof PcPlaceApiError && error.status === 404) return;
        throw error;
      }
    },
    async getUrl(sandboxId: string): Promise<string> {
      return `https://${agentPort}-${sandboxId}.on.pc.place`;
    },
    async ensureServer(sandboxId: string): Promise<void> {
      await waitUntilRunning(sandboxId);
      await startServer(sandboxId);
    },
    async getToken(sandboxId: string): Promise<string> {
      let token = tokens.get(sandboxId);
      if (!token) {
        token = (await run(sandboxId, `cat ${TOKEN_FILE}`)).trim();
        tokens.set(sandboxId, token);
      }
      return token;
    },
  };

  return provider;
}
