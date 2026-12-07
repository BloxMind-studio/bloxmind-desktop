import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { access } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  CallToolResultSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
  type Tool,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";

import {
  BLOXMIND_TOOL_NAMES,
  BLOXMIND_TOOLS,
  type BloxMindToolContext,
  callBloxMindTool,
} from "./bloxmindTools.js";
import {
  classifyStudioMcpStartFailure,
  describeConnectFailure,
  describeMissingHelper,
  type ProcessExit,
  stateForFailure,
  StudioMcpConnectError,
  StudioMcpHelperMissingError,
  StudioMcpNotInstalledError,
  StudioMcpStartFailure,
} from "./errors.js";
import { resolveStudioMcpHelper, type StudioMcpHelper } from "./studioMcpHelper.js";
import type { StudioMcpStatus } from "./types.js";
import { ensureFolder } from "./workspaceFolders.js";

/**
 * Roblox Studio MCP broker.
 *
 * Loopback HTTP (streamable MCP) in front of Studio's own stdio MCP helper. Every
 * guard here is load-bearing: loopback is not a trust boundary, because any local
 * process and any web page that can reach 127.0.0.1 could otherwise drive the
 * user's open Studio session.
 */

const LOOPBACK = "127.0.0.1";
/** Request bodies are JSON-RPC; scripted Studio tools can carry large sources. */
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** Bound the sessions a misbehaving local client can open. */
const MAX_SESSIONS = 32;
const STDERR_TAIL_LENGTH = 300;

export interface StudioMcpBrokerInfo {
  url: string;
  /**
   * The raw bearer token. Kept for callers that build their own header; the
   * ready-made `headers` entry is preferred.
   */
  token: string;
  /**
   * The bearer token every request must carry. Loopback alone is not a
   * boundary: any local process, and any web page that can reach
   * 127.0.0.1, could otherwise drive the user's open Studio session.
   */
  headers: Record<string, string>;
}

/** Per-call controls. A cancelled MCP request or an elapsed deadline aborts through this. */
export interface ToolCallOptions {
  signal?: AbortSignal;
}

/** A Studio tool that never answers would otherwise hold a session open forever. */
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 5 * 60_000;

/**
 * Identical read-only calls that keep failing are paused instead of retried forever.
 * A caller looping on the same arguments (the same script_read, say) otherwise floods
 * Studio and the log without ever making progress.
 */
export const IDENTICAL_FAILURE_LIMIT = 3;
export const IDENTICAL_FAILURE_COOLDOWN_MS = 30_000;

export interface RetryGuardOptions {
  /** Consecutive identical failures before an identical read-only call is paused. */
  maxIdenticalFailures?: number;
  /** How long an identical call stays paused before one probe is allowed through again. */
  cooldownMs?: number;
  now?: () => number;
}

export interface StudioMcpUpstream {
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<CallToolResult>;
  close(): Promise<void>;
  listTools(): Promise<{ tools: Tool[] }>;
  onToolsChanged(listener: () => void): void;
  /** Called when the upstream connection closes on its own. */
  onClose?(listener: () => void): void;
  /** Resolves once the upstream can serve requests. The broker refuses new sessions until then. */
  ready?(): Promise<unknown>;
  status?(): StudioMcpStatus;
}

export interface StudioMcpBrokerService {
  readonly info: StudioMcpBrokerInfo;
  readonly callTool: (
    name: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ) => Promise<CallToolResult>;
  readonly listTools: () => Promise<Tool[]>;
  readonly status: () => StudioMcpStatus;
}

export interface StudioMcpBrokerResource extends StudioMcpBrokerService {
  close(): Promise<void>;
}

/** Keeps the helper's exit status, which the SDK drops, so start failures can report it. */
class ObservedStdioClientTransport extends StdioClientTransport {
  exit: ProcessExit | undefined;

  override async start(): Promise<void> {
    await super.start();
    const child = (this as unknown as { _process?: import("node:child_process").ChildProcess })
      ._process;
    child?.once("exit", (code, signal) => {
      this.exit = { code, signal };
    });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** JSON with object keys sorted, so argument order does not defeat the retry guard. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}

function errorTextOf(result: CallToolResult): string {
  const text = result.content.find(
    (part): part is Extract<(typeof result.content)[number], { type: "text" }> =>
      part.type === "text",
  )?.text;
  return (text ?? "Studio returned an error").slice(0, 300);
}

function summarizeToolResult(name: string, result: CallToolResult): string {
  if (name !== "list_roblox_studios") return result.isError ? " error=true" : "";
  const text = result.content.find(
    (part): part is Extract<(typeof result.content)[number], { type: "text" }> =>
      part.type === "text",
  )?.text;
  if (!text) return ` error=${result.isError === true} studios=unknown`;
  try {
    const value = JSON.parse(text) as { studios?: unknown[] };
    return ` error=${result.isError === true} studios=${Array.isArray(value.studios) ? value.studios.length : "unknown"}`;
  } catch {
    return ` error=${result.isError === true} studios=unparseable`;
  }
}

/** The MCP SDK client speaking stdio to Studio's own helper process. */
export class SdkStudioMcpUpstream implements StudioMcpUpstream {
  private readonly client = new Client(
    { name: "BloxMind-studio-broker", version: "1.0.0" },
    { capabilities: {} },
  );

  private constructor() {}

  static async connect(helper: StudioMcpHelper, cwd: string): Promise<SdkStudioMcpUpstream> {
    const { installPath, source } = helper;
    if (source === "missing") {
      throw new StudioMcpHelperMissingError(describeMissingHelper(helper.searched ?? []));
    }
    const [executable, ...args] = helper.command;
    if (!executable) throw new Error("Studio MCP command is empty");
    if (installPath && !(await exists(installPath))) {
      throw new StudioMcpNotInstalledError(`Studio MCP helper not found at ${installPath}`);
    }
    if (source) process.stderr.write(`[studio-mcp] starting helper source=${source}\n`);

    // Spawned directly, not through a shell, so paths with spaces need no quoting.
    const transport = new ObservedStdioClientTransport({
      command: executable,
      args,
      cwd,
      stderr: "pipe",
    });
    let stderrTail = "";
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      const message = chunk.toString().trimEnd();
      if (!message) return;
      process.stderr.write(`[studio-mcp] ${message}\n`);
      stderrTail = `${stderrTail}\n${message}`.slice(-STDERR_TAIL_LENGTH);
    });

    const upstream = new SdkStudioMcpUpstream();
    try {
      await upstream.client.connect(transport);
    } catch (cause) {
      await transport.close().catch(() => undefined);
      if (classifyStudioMcpStartFailure(cause) === "not_installed") throw cause;
      throw new StudioMcpConnectError(
        describeConnectFailure(cause, transport.exit, stderrTail, source),
        cause,
      );
    }
    return upstream;
  }

  onClose(listener: () => void): void {
    this.client.onclose = listener;
  }

  onToolsChanged(listener: () => void): void {
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, listener);
  }

  async listTools() {
    return this.client.listTools();
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<CallToolResult> {
    const startedAt = performance.now();
    process.stderr.write(`[studio-mcp] call ${name}\n`);
    const result = await this.client.callTool(
      { name, arguments: args },
      CallToolResultSchema,
      options?.signal ? { signal: options.signal } : undefined,
    );
    const parsed = CallToolResultSchema.parse(result);
    const summary = summarizeToolResult(name, parsed);
    process.stderr.write(
      `[studio-mcp] result ${name} ${Math.round(performance.now() - startedAt)}ms${summary}\n`,
    );
    return parsed;
  }

  async close() {
    await this.client.close();
  }
}

export interface StudioMcpConnectionOptions {
  /** Least time between on-demand reconnects once the startup attempts are over. */
  reconnectIntervalMs?: number;
  now?: () => number;
}

/**
 * The broker's single upstream. It connects to Studio's MCP helper, reconnects on demand if
 * the helper closes or never started, and tracks a status the host can show.
 */
export class StudioMcpConnection implements StudioMcpUpstream {
  private current: StudioMcpUpstream | undefined;
  private pending: Promise<StudioMcpUpstream> | undefined;
  private state: StudioMcpStatus["state"] = "starting";
  private startupFinished = false;
  private closed = false;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private lastError: unknown = new Error("Studio MCP is still starting");
  private readonly toolsListeners = new Set<() => void>();
  private readonly reconnectIntervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly connectUpstream: () => Promise<StudioMcpUpstream>,
    options: StudioMcpConnectionOptions = {},
  ) {
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  status(): StudioMcpStatus {
    return { state: this.state };
  }

  /** Makes one connection attempt, shared by everyone who asks while it runs. */
  attempt(): Promise<StudioMcpUpstream> {
    if (this.current) return Promise.resolve(this.current);
    if (this.pending) return this.pending;
    this.lastAttemptAt = this.now();
    const pending = this.connectUpstream().then(
      async (upstream) => {
        if (this.closed) {
          await upstream.close();
          throw new Error("Studio MCP connection closed");
        }
        this.current = upstream;
        this.state = "connected";
        upstream.onToolsChanged(() => {
          for (const listener of this.toolsListeners) listener();
        });
        upstream.onClose?.(() => {
          if (this.current !== upstream) return;
          this.current = undefined;
          this.lastError = new Error("Studio MCP helper closed");
          if (this.startupFinished) this.state = "unavailable";
        });
        return upstream;
      },
      (cause: unknown) => {
        this.lastError = cause;
        if (this.startupFinished) this.state = stateForFailure(cause);
        throw cause;
      },
    );
    this.pending = pending;
    pending
      .finally(() => {
        if (this.pending === pending) this.pending = undefined;
      })
      .catch(() => undefined);
    return pending;
  }

  /** Records how the startup attempts ended. Later requests reconnect on demand. */
  finishStartup(failure: StudioMcpStartFailure | null): void {
    this.startupFinished = true;
    if (failure) this.state = stateForFailure(failure.cause);
    else if (this.current) this.state = "connected";
  }

  /**
   * Returns a connected upstream, or fails fast. While the startup retries run, requests join
   * an attempt in flight instead of starting their own. After that, requests reconnect at most
   * once per interval so a polling client can't spawn a helper on every call.
   */
  async ready(): Promise<StudioMcpUpstream> {
    if (this.current) return this.current;
    if (this.pending) return this.pending;
    if (this.closed || !this.startupFinished) throw this.lastError;
    if (this.now() - this.lastAttemptAt < this.reconnectIntervalMs) throw this.lastError;
    return this.attempt();
  }

  onToolsChanged(listener: () => void): void {
    this.toolsListeners.add(listener);
  }

  async listTools() {
    return (await this.ready()).listTools();
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<CallToolResult> {
    const client = await this.ready();
    return options ? client.callTool(name, args, options) : client.callTool(name, args);
  }

  async close(): Promise<void> {
    this.closed = true;
    const current = this.current;
    this.current = undefined;
    await current?.close();
  }
}

class RequestTooLargeError extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      // Keep draining so the 413 response can be written, but never buffer more than the cap.
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) throw new RequestTooLargeError("Request body too large");
  return chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function hasValidToken(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const given = Buffer.from(provided, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function reject(res: ServerResponse, statusCode: number, message: string) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32_000, message }, id: null }));
}

const OPEN_BLENDER_TOOL: Tool = {
  name: "bloxmind_open_blender",
  description:
    "Open the Blender installed by BloxMind so its 3D tools can be used. Call this when Blender isn't running and a 3D task needs it.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

export interface StartStudioMcpBrokerOptions {
  /** Fixed bearer token. Defaults to a fresh per-launch credential. */
  token?: string;
  /**
   * The BloxMind workspace. Path-based Luau scripts are read from here; when it
   * is absent they are refused and the rest of the tools still work.
   */
  workspace?: string;
  /** Opens the Blender installed by the host app, exposed to the agent as a tool. */
  openBlender?: () => Promise<void>;
  /**
   * How long one tool call may take before it is cancelled and reported as an error. Studio tools
   * can legitimately run for minutes (scripting, playtests), so the default is generous; the point
   * is that nothing waits forever.
   */
  toolCallTimeoutMs?: number;
  /** Pauses identical read-only calls after repeated failures. See {@link RetryGuardOptions}. */
  retryGuard?: RetryGuardOptions;
}

export async function startStudioMcpBroker(
  upstream: StudioMcpUpstream,
  options: StartStudioMcpBrokerOptions = {},
): Promise<StudioMcpBrokerResource> {
  process.stderr.write("[studio-mcp] broker starting\n");
  // Per-launch credential. It is only shared with the OpenCode config the app
  // writes, so a stray local client cannot join the user's session.
  const token = options.token ?? randomBytes(32).toString("base64url");
  const sessions = new Map<
    string,
    { server: Server; transport: StreamableHTTPServerTransport }
  >();
  // Every tool call that is still running, so closing the broker cancels them
  // instead of leaving a helper spawning work nobody will read.
  const inFlight = new Set<AbortController>();
  const toolCallTimeoutMs = options.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
  let closing = false;

  // --- Identical-failure retry guard (read-only tools only) ---
  const guardNow = options.retryGuard?.now ?? Date.now;
  const guardLimit = options.retryGuard?.maxIdenticalFailures ?? IDENTICAL_FAILURE_LIMIT;
  const guardCooldownMs = options.retryGuard?.cooldownMs ?? IDENTICAL_FAILURE_COOLDOWN_MS;
  const failures = new Map<
    string,
    { count: number; lastAt: number; errorText: string; logged: boolean }
  >();
  let readOnlyTools: Set<string> | null = null;
  upstream.onToolsChanged(() => {
    readOnlyTools = null;
  });

  async function isReadOnlyTool(name: string): Promise<boolean> {
    if (!readOnlyTools) {
      try {
        const listed = await upstream.listTools();
        readOnlyTools = new Set(
          listed.tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name),
        );
      } catch {
        return false;
      }
    }
    return readOnlyTools.has(name);
  }

  function recordFailure(key: string, errorText: string): void {
    const now = guardNow();
    const previous = failures.get(key);
    failures.set(key, {
      count: (previous?.count ?? 0) + 1,
      lastAt: now,
      errorText,
      logged: previous !== undefined && now - previous.lastAt < guardCooldownMs ? previous.logged : false,
    });
    // Bound the memory a long session can spend on failure bookkeeping.
    while (failures.size > 500) {
      const oldest = failures.keys().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
  }

  async function callToolGuarded(
    name: string,
    args: Record<string, unknown>,
    callOptions?: ToolCallOptions,
  ): Promise<CallToolResult> {
    const invoke = () =>
      callOptions ? upstream.callTool(name, args, callOptions) : upstream.callTool(name, args);
    if (!(await isReadOnlyTool(name))) return invoke();

    const key = `${name}\n${createHash("sha1").update(stableStringify(args)).digest("base64")}`;
    const entry = failures.get(key);
    if (entry && entry.count >= guardLimit && guardNow() - entry.lastAt < guardCooldownMs) {
      if (!entry.logged) {
        process.stderr.write(
          `[studio-mcp] pausing identical failing call ${name} after ${entry.count} failures\n`,
        );
        entry.logged = true;
      }
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text:
              `BloxMind paused this identical call: ${name} already failed ${entry.count} times ` +
              `with the same arguments. Last error: ${entry.errorText} ` +
              `Change the arguments, fix the problem in Studio, or wait a few seconds and try again — ` +
              `retrying the exact same call will keep failing.`,
          },
        ],
      };
    }

    try {
      const result = await invoke();
      if (result.isError) recordFailure(key, errorTextOf(result));
      else failures.delete(key);
      return result;
    } catch (cause) {
      recordFailure(key, cause instanceof Error ? cause.message : String(cause));
      throw cause;
    }
  }

  // BloxMind's own tools sit beside Studio's. They call the same guarded upstream, so
  // the call timeout, cancellation and identical-failure guard cover them too.
  const bloxmindContext: BloxMindToolContext = {
    workspace: options.workspace,
    callTool: (name, args, callOptions) => callToolGuarded(name, args, callOptions),
    listTools: async () => [...(await upstream.listTools()).tools, ...BLOXMIND_TOOLS],
  };

  function makeSession() {
    const server = new Server(
      { name: "BloxMind-studio-broker", version: "1.0.0" },
      { capabilities: { tools: { listChanged: true } } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const listed = await upstream.listTools();
      return {
        tools: [
          ...listed.tools,
          ...BLOXMIND_TOOLS,
          ...(options.openBlender ? [OPEN_BLENDER_TOOL] : []),
        ],
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const toolName = request.params.name;
      if (toolName === OPEN_BLENDER_TOOL.name && options.openBlender) {
        try {
          await options.openBlender();
          return { content: [{ type: "text" as const, text: "Blender is opening." }] };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: error instanceof Error ? error.message : "Blender couldn't be opened",
              },
            ],
          };
        }
      }

      // One controller per call: the client cancelling the request and our own
      // deadline both abort the helper call, so neither can run forever.
      const controller = new AbortController();
      const abortFromClient = () => controller.abort(extra.signal?.reason);
      if (extra.signal?.aborted) abortFromClient();
      else extra.signal?.addEventListener("abort", abortFromClient, { once: true });
      let timedOut = false;
      const deadline = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, toolCallTimeoutMs);
      inFlight.add(controller);
      try {
        const args = request.params.arguments ?? {};
        const bloxmindResult = BLOXMIND_TOOL_NAMES.has(toolName)
          ? await callBloxMindTool(toolName, args, bloxmindContext, { signal: controller.signal })
          : null;
        if (bloxmindResult) return bloxmindResult;
        return await callToolGuarded(toolName, args, {
          signal: controller.signal,
        });
      } catch (cause) {
        if (controller.signal.aborted) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: timedOut
                  ? `Studio tool ${toolName} did not finish within ${Math.round(toolCallTimeoutMs / 1000)} seconds and was cancelled.`
                  : `Studio tool ${toolName} was cancelled.`,
              },
            ],
          };
        }
        throw cause;
      } finally {
        clearTimeout(deadline);
        inFlight.delete(controller);
        extra.signal?.removeEventListener("abort", abortFromClient);
      }
    });
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (sessionId): void => {
        sessions.set(sessionId, { server, transport });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    return { server, transport };
  }

  upstream.onToolsChanged(() => {
    for (const { server } of sessions.values()) void server.sendToolListChanged();
  });

  let boundPort = 0;
  const httpServer = createServer(async (req, res) => {
    try {
      // DNS-rebinding guard: only the loopback origin the broker advertised
      // is a valid Host. A browser pointed at an attacker-controlled domain
      // that resolves to 127.0.0.1 sends that domain as Host and is rejected.
      const host = req.headers.host?.toLowerCase();
      if (
        host !== `${LOOPBACK}:${boundPort}` &&
        host !== `localhost:${boundPort}` &&
        host !== `[::1]:${boundPort}`
      ) {
        return reject(res, 403, "Forbidden host");
      }
      if (req.url !== "/mcp") return reject(res, 404, "Not found");
      if (!hasValidToken(req.headers.authorization, `Bearer ${token}`)) {
        res.setHeader("www-authenticate", "Bearer");
        return reject(res, 401, "Unauthorized");
      }
      const sessionId = req.headers["mcp-session-id"];
      let session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      let body: unknown;
      if (req.method === "POST") body = await readJson(req);

      if (!session && req.method === "POST" && isInitializeRequest(body)) {
        if (sessions.size >= MAX_SESSIONS) {
          return reject(res, 503, "Too many MCP sessions");
        }
        try {
          await upstream.ready?.();
        } catch {
          return reject(res, 503, "Roblox Studio MCP is not available");
        }
        session = makeSession();
        await session.server.connect(session.transport);
      }
      if (!session) return reject(res, 400, "A valid MCP session is required");
      await session.transport.handleRequest(req, res, body);
    } catch (cause) {
      if (!res.headersSent) {
        reject(
          res,
          cause instanceof RequestTooLargeError ? 413 : 500,
          cause instanceof RequestTooLargeError
            ? "Request body too large"
            : "MCP broker request failed",
        );
      }
    }
  });

  await new Promise<void>((resolve, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(0, LOOPBACK, () => resolve());
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("Broker did not bind a TCP port");
  boundPort = address.port;

  process.stderr.write(`[studio-mcp] broker listening on ${LOOPBACK}:${address.port}\n`);
  return {
    info: {
      url: `http://${LOOPBACK}:${address.port}/mcp`,
      token,
      headers: { Authorization: `Bearer ${token}` },
    },
    callTool: (name, args, callOptions) => {
      if (closing) return Promise.reject(new Error("The Studio MCP broker is closed"));
      // Forward the options only when there are any, so host calls keep their existing shape.
      return callToolGuarded(name, args, callOptions);
    },
    listTools: async () => (await upstream.listTools()).tools,
    status: () => upstream.status?.() ?? { state: "connected" },
    close: async () => {
      if (closing) return;
      closing = true;
      // Cancel calls still running, then drop the streams so close() can finish
      // even when a client keeps a keep-alive connection open.
      for (const controller of inFlight) controller.abort();
      inFlight.clear();
      for (const { server, transport } of sessions.values()) {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
      sessions.clear();
      // Stop accepting, then drop the remaining sockets before awaiting, otherwise a
      // keep-alive or streaming client would hold close() open indefinitely.
      const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
      httpServer.closeAllConnections?.();
      await closed;
      await upstream.close();
    },
  };
}

export interface StudioMcpBrokerOptions {
  workspace: string;
  platform?: NodeJS.Platform;
  localAppData?: string;
  comSpec?: string;
  systemRoot?: string;
}

/**
 * Builds the broker plus a connection to Studio's helper. Used by hosts that do not manage the
 * Effect layer (the standalone CLI); the desktop builds its own layer around the same pieces.
 */
export async function createStudioMcpBroker(
  options: StudioMcpBrokerOptions,
): Promise<{ broker: StudioMcpBrokerResource; connection: StudioMcpConnection }> {
  const movedAside = await ensureFolder(options.workspace, options.workspace);
  if (movedAside) {
    process.stderr.write(`[workspace] Moved a file in the way to ${movedAside}\n`);
  }
  // Scripts kept on disk are the point of bloxmind_luau path=...; make the folder
  // available up front so the first file write doesn't fail.
  try {
    const scriptsMoved = await ensureFolder(options.workspace, join(options.workspace, "scripts"));
    if (scriptsMoved) {
      process.stderr.write(`[workspace] Moved a file in the way to ${scriptsMoved}\n`);
    }
  } catch {
    // A read-only workspace still gets every other tool; the agent can create it later.
  }
  const environment = {
    localAppData: options.localAppData,
    comSpec: options.comSpec,
    systemRoot: options.systemRoot,
  };
  // Found again on every attempt, so a Studio update between attempts is picked up.
  const connection = new StudioMcpConnection(async () =>
    SdkStudioMcpUpstream.connect(
      await resolveStudioMcpHelper(options.platform ?? process.platform, environment),
      options.workspace,
    ),
  );
  const broker = await startStudioMcpBroker(connection, { workspace: options.workspace });
  return { broker, connection };
}
