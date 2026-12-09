import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * BloxMind's own tools, served beside Studio's official MCP tools.
 *
 * Studio's `execute_luau` starts a fresh Luau environment on every call, which
 * makes multi-stage builds expensive: the model has to re-send the same builder
 * source, rename modules to get a fresh `require`, and flatten tables because
 * non-array keys are dropped. These tools add a persistent kernel, run scripts
 * from the workspace, audit geometry, expose the Studio tool catalog, and use
 * Studio's own undo history. Each one forwards to the same `execute_luau` the
 * model already has, so it works with whatever Studio build is connected.
 */

const KERNEL_FOLDER = "BloxMindTools";
const KERNEL_NAME = "LuauKernel";
const KERNEL_VERSION = "3";

/**
 * Globals the kernel environment must expose to snippets. The same list is used
 * to capture the host environment inside the wrapper, because some Studio builds
 * run required modules without game/workspace/pcall in their global table.
 */
const KERNEL_GLOBAL_NAMES = [
  "game",
  "workspace",
  "script",
  "pcall",
  "xpcall",
  "error",
  "assert",
  "pairs",
  "ipairs",
  "next",
  "select",
  "type",
  "typeof",
  "tostring",
  "tonumber",
  "setmetatable",
  "getmetatable",
  "rawget",
  "rawset",
  "rawequal",
  "unpack",
  "print",
  "warn",
  "require",
  "task",
  "wait",
  "spawn",
  "delay",
  "tick",
  "time",
  "string",
  "table",
  "math",
  "os",
  "coroutine",
  "utf8",
  "bit32",
  "Instance",
  "Enum",
  "Vector2",
  "Vector3",
  "CFrame",
  "Color3",
  "BrickColor",
  "UDim",
  "UDim2",
  "Rect",
  "Ray",
  "Region3",
  "TweenInfo",
  "NumberRange",
  "NumberSequence",
  "NumberSequenceKeypoint",
  "ColorSequence",
  "ColorSequenceKeypoint",
  "PhysicalProperties",
  "Random",
  "DateTime",
  "RaycastParams",
  "OverlapParams",
] as const;

const KERNEL_GLOBAL_TABLE = KERNEL_GLOBAL_NAMES.map((name) => `  ${name} = ${name},`).join("\n");

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;

export interface BloxMindToolCallOptions {
  signal?: AbortSignal;
}

export interface BloxMindToolContext {
  /** The BloxMind workspace (~/BloxMind); required only for path-based scripts. */
  workspace?: string;
  /** Calls a Studio MCP tool; already guarded (timeout, retry pause, abort). */
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: BloxMindToolCallOptions,
  ): Promise<CallToolResult>;
  /** Lists the Studio MCP tools currently connected. */
  listTools(): Promise<Tool[]>;
}

/** JSON text in, CallToolResult out. */
function textResult(value: string, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: value }],
  };
}

function errorResult(message: string): CallToolResult {
  return textResult(message, true);
}

function textOf(result: CallToolResult): string {
  return (result.content ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
    .trim();
}

/** Studio prefixes some JSON with a note ("Note: Output limited to N nodes"); parse from the value. */
function parseMcpText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {}
  const starts = [text.indexOf("["), text.indexOf("{")].filter((index) => index >= 0);
  if (starts.length > 0) {
    try {
      return JSON.parse(text.slice(Math.min(...starts)));
    } catch {}
  }
  return text;
}

function mcpData(result: CallToolResult): unknown {
  for (const part of result.content ?? []) {
    if ((part as { type: string }).type === "json") {
      return (part as { json?: unknown }).json;
    }
    if (part.type === "text") return parseMcpText(part.text);
  }
  return null;
}

const mcpError = (result: CallToolResult): string | null =>
  result.isError === true ? textOf(result) || "Studio returned an error" : null;

interface StudioTarget {
  key: string;
  label: string;
}

function studioTarget(studio: unknown): StudioTarget | null {
  if (!studio || typeof studio !== "object") return null;
  const row = studio as Record<string, unknown>;
  const raw = row.studio_id ?? row.studioId ?? row.id;
  const key =
    typeof raw === "string" && raw.trim()
      ? raw.trim()
      : typeof raw === "number" && Number.isFinite(raw)
        ? String(raw)
        : null;
  if (!key) return null;
  const label = row.name ?? row.place_name ?? row.placeName;
  return { key, label: typeof label === "string" && label ? label : key };
}

async function listStudios(
  context: BloxMindToolContext,
  options?: BloxMindToolCallOptions,
): Promise<StudioTarget[]> {
  const result = await context.callTool("list_roblox_studios", {}, options);
  const error = mcpError(result);
  if (error) throw new Error(error);
  const data = mcpData(result) ?? {};
  const rows = Array.isArray(data)
    ? data
    : Array.isArray((data as { studios?: unknown }).studios)
      ? (data as { studios: unknown[] }).studios
      : [];
  return rows.flatMap((row) => studioTarget(row) ?? []);
}

/** The Studio a call targets: the one passed in, or the only one open. */
async function resolveStudio(
  args: Record<string, unknown>,
  context: BloxMindToolContext,
  options?: BloxMindToolCallOptions,
): Promise<string> {
  const requested = args.studio_id;
  if (typeof requested === "string" && requested.trim()) return requested.trim();
  if (typeof requested === "number" && Number.isFinite(requested)) return String(requested);
  const studios = await listStudios(context, options);
  if (studios.length === 1) return studios[0].key;
  if (studios.length === 0) {
    throw new Error("No Roblox Studio is open. Open the place in Studio and try again.");
  }
  const list = studios.map((studio) => `${studio.key} (${studio.label})`).join(", ");
  throw new Error(`Several Studios are open; pass studio_id. Open: ${list}`);
}

function resolveDatamodel(args: Record<string, unknown>): "Edit" | "Server" | "Client" {
  const value = args.datamodel_type;
  if (value === undefined) return "Edit";
  if (value === "Edit" || value === "Server" || value === "Client") return value;
  throw new Error('datamodel_type must be "Edit", "Server" or "Client".');
}

function insideWorkspace(workspace: string, path: string): string {
  const root = resolve(workspace);
  const target = resolve(path);
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Script paths must stay inside the BloxMind workspace.");
  }
  return target;
}

/** Reads a workspace script, accepting absolute paths, file:// links and workspace-relative names. */
async function readScript(
  workspace: string | undefined,
  requested: string,
): Promise<{ code: string; path: string }> {
  if (!workspace) {
    throw new Error("No BloxMind workspace is available, so path-based scripts can't be read.");
  }
  const raw = requested.startsWith("file:") ? fileURLToPath(requested) : requested;
  const candidates = isAbsolute(raw)
    ? [raw]
    : [join(workspace, raw), join(workspace, "scripts", raw)];
  let lastError: unknown;
  for (const candidate of candidates) {
    const path = insideWorkspace(workspace, candidate);
    try {
      const contents = await readFile(path, "utf8");
      const bytes = Buffer.byteLength(contents, "utf8");
      if (bytes > MAX_SCRIPT_BYTES) {
        throw new Error(
          `Script is ${Math.round(bytes / 1024)} KB; the limit is ${MAX_SCRIPT_BYTES / 1024} KB.`,
        );
      }
      return { code: contents.replace(/^\uFEFF/, ""), path };
    } catch (cause) {
      lastError = cause;
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Could not read script ${requested}: ${message}`);
}

/** A Luau JSON encoder shared by the kernel and the audit. Keeps non-array table keys. */
const LUAU_JSON_ENCODER = `
local function __bmEscape(text)
  text = string.gsub(text, "\\\\", "\\\\\\\\")
  text = string.gsub(text, '"', '\\\\"')
  text = string.gsub(text, "\\n", "\\\\n")
  text = string.gsub(text, "\\r", "\\\\r")
  text = string.gsub(text, "\\t", "\\\\t")
  return '"' .. text .. '"'
end

local function __bmEncode(value, depth, seen)
  local kind = type(value)
  if value == nil then return "null" end
  if kind == "boolean" then
    if value then return "true" else return "false" end
  end
  if kind == "number" then
    if value ~= value or value == math.huge or value == -math.huge then
      return __bmEscape(tostring(value))
    end
    if value == math.floor(value) and math.abs(value) < 1e15 then
      return string.format("%d", value)
    end
    return string.format("%.14g", value)
  end
  if kind == "string" then return __bmEscape(value) end
  if kind == "table" then
    if seen[value] then return __bmEscape("<cycle>") end
    if depth >= 8 then return __bmEscape("<depth>") end
    seen[value] = true
    local count = 0
    local arrayLength = #value
    for _ in pairs(value) do count += 1 end
    local pieces = {}
    if count == arrayLength then
      for index = 1, arrayLength do
        pieces[index] = __bmEncode(value[index], depth + 1, seen)
      end
      seen[value] = nil
      return "[" .. table.concat(pieces, ",") .. "]"
    end
    for key, entry in pairs(value) do
      local keyText = type(key) == "string" and key or tostring(key)
      pieces[#pieces + 1] = __bmEscape(keyText) .. ":" .. __bmEncode(entry, depth + 1, seen)
    end
    seen[value] = nil
    return "{" .. table.concat(pieces, ",") .. "}"
  end
  local valueType = typeof(value)
  if valueType == "Instance" then return __bmEscape(value:GetFullName()) end
  if valueType == "Vector3" then
    return string.format("[%g,%g,%g]", value.X, value.Y, value.Z)
  end
  if valueType == "Vector2" then
    return string.format("[%g,%g]", value.X, value.Y)
  end
  if valueType == "CFrame" then
    local position = value.Position
    return string.format("[%g,%g,%g]", position.X, position.Y, position.Z)
  end
  if valueType == "Color3" then
    return string.format("[%g,%g,%g]", value.R, value.G, value.B)
  end
  if valueType == "EnumItem" then return __bmEscape(tostring(value)) end
  return __bmEscape(tostring(value))
end

local function __bmJson(value)
  return __bmEncode(value, 0, {})
end
`;

/**
 * The kernel ModuleScript. It lives in ServerStorage, because that is the only
 * place `require` keeps working across edit-mode `execute_luau` calls. Its
 * environment table is what makes variables persist between snippets.
 */
export const LUAU_KERNEL_SOURCE = `-- BloxMind persistent Luau kernel (v${KERNEL_VERSION}). Managed by BloxMind; safe to delete.
local Kernel = {}
Kernel.version = "${KERNEL_VERSION}"
Kernel.calls = 0

-- The snippet environment must inherit the plugin's globals (game, workspace,
-- Instance, pcall...). In some Studio builds _G is nil even though getfenv works,
-- and a bare {__index = _G} then leaves snippets with plain Lua and no DataModel.
-- Capture the real environment, and keep an explicit fallback for the globals the
-- kernel itself depends on.
local hostEnv = nil
do
  local ok, env = false, nil
  if type(getfenv) == "function" then
    ok, env = pcall(getfenv, 1)
  end
  if (not ok or type(env) ~= "table") and type(_G) == "table" then
    env = _G
  end
  if type(env) == "table" then
    hostEnv = env
  end
end

local fallbackGlobals = {
${KERNEL_GLOBAL_TABLE}
}

-- __index functions are called with (table, key); binding only one parameter made
-- the key the environment table itself, so every global lookup missed.
local function kernelLookup(_, key)
  local host = Kernel.host
  if host ~= nil then
    local value = host[key]
    if value ~= nil then return value end
  end
  if hostEnv ~= nil then
    local value = hostEnv[key]
    if value ~= nil then return value end
  end
  return fallbackGlobals[key]
end

local function kernelNewEnv()
  return setmetatable({}, { __index = kernelLookup })
end

-- The wrapper passes the globals from the execute_luau host on every call, because
-- some Studio builds load required modules with a stripped global table (no game,
-- workspace or pcall) even though the host code itself has them.
function Kernel.setHost(host)
  if type(host) ~= "table" then return end
  Kernel.host = host
  Kernel.hasDataModel = host.game ~= nil and host.workspace ~= nil
end

Kernel.hasDataModel = game ~= nil and workspace ~= nil
Kernel.env = Kernel.env or kernelNewEnv()
${LUAU_JSON_ENCODER}

-- Cheap DataModel fingerprint so the wrapper can tell whether a snippet changed
-- anything. Redo replays the last changed snippet because Studio's own redo stack
-- is cleared by the MCP transport between calls.
local function hashText(hash, text)
  for index = 1, #text do
    hash = (hash * 31 + string.byte(text, index)) % 4294967296
  end
  return hash
end

function Kernel.fingerprint()
  local gameRef = kernelLookup(nil, "game")
  if gameRef == nil then return "unavailable" end
  local ok, descendants = pcall(function() return gameRef:GetDescendants() end)
  if not ok or type(descendants) ~= "table" then return "unavailable" end
  local hash = 5381
  for _, instance in ipairs(descendants) do
    local parts = { instance.ClassName or "?", instance.Name or "?" }
    if instance:IsA("BasePart") then
      parts[#parts + 1] = tostring(instance.CFrame)
      parts[#parts + 1] = tostring(instance.Size)
      parts[#parts + 1] = tostring(instance.Color)
      parts[#parts + 1] = tostring(instance.Material)
      parts[#parts + 1] = tostring(instance.Transparency)
      parts[#parts + 1] = tostring(instance.Anchored)
      parts[#parts + 1] = tostring(instance.CanCollide)
    elseif instance:IsA("LuaSourceContainer") then
      local sourceOk, source = pcall(function() return instance.Source end)
      parts[#parts + 1] = sourceOk and tostring(source) or "?"
    end
    parts[#parts + 1] = instance.Parent and instance.Parent.Name or "nil"
    hash = hashText(hash, table.concat(parts, "|"))
  end
  return tostring(hash) .. ":" .. tostring(#descendants)
end

function Kernel.run(code)
  Kernel.calls += 1
  local logs = {}
  if not Kernel.hasDataModel then
    return __bmJson({
      ok = false,
      phase = "environment",
      error = "The kernel has no DataModel globals (game/workspace). This Studio build strips the environment of required modules.",
      logs = logs,
    })
  end
  -- Fingerprint fresh on every run: edits made outside the kernel (manual edits,
  -- multi_edit, imports) would otherwise make the remembered hash stale and the
  -- snippet would be credited with changes it did not make.
  local before = Kernel.fingerprint()
  local env = Kernel.env
  env.print = function(...)
    local pieces = {}
    for index = 1, select("#", ...) do
      pieces[index] = tostring(select(index, ...))
    end
    local line = table.concat(pieces, " ")
    logs[#logs + 1] = line
    print(line)
  end
  env.warn = function(...)
    local pieces = {}
    for index = 1, select("#", ...) do
      pieces[index] = tostring(select(index, ...))
    end
    local line = "[warn] " .. table.concat(pieces, " ")
    logs[#logs + 1] = line
    warn(line)
  end
  local compile, compileError = loadstring(code, "=BloxMind")
  if not compile then
    env.print = nil
    env.warn = nil
    return __bmJson({
      ok = false,
      phase = "compile",
      error = tostring(compileError),
      logs = logs,
      changed = false,
      fingerprint = before,
      fingerprint_before = before,
    })
  end
  setfenv(compile, env)
  local history = kernelLookup(nil, "game"):GetService("ChangeHistoryService")
  local recording = nil
  pcall(function()
    recording = history:TryBeginRecording("BloxMind snippet")
  end)
  local packed = table.pack(pcall(compile))
  if recording then
    local committed = packed[1]
    local finished = pcall(function()
      local operation = committed
          and Enum.FinishRecordingOperation.Commit
        or Enum.FinishRecordingOperation.Cancel
      history:FinishRecording(recording, operation)
    end)
    if not finished then
      -- Older Studio builds only have the single-argument form. An unfinished
      -- recording would block every later waypoint, so always try to close it.
      pcall(function() history:FinishRecording(recording) end)
    end
  end
  env.print = nil
  env.warn = nil
  local after = Kernel.fingerprint()
  local changed = before ~= after
  if not packed[1] then
    return __bmJson({
      ok = false,
      phase = "runtime",
      error = tostring(packed[2]),
      logs = logs,
      changed = changed,
      fingerprint = after,
      fingerprint_before = before,
    })
  end
  local values = {}
  for index = 2, packed.n do
    values[#values + 1] = packed[index]
  end
  return __bmJson({
    ok = true,
    calls = Kernel.calls,
    logs = logs,
    result = values[1],
    values = values,
    changed = changed,
    fingerprint = after,
    fingerprint_before = before,
  })
end
function Kernel.reset()
  Kernel.env = kernelNewEnv()
  Kernel.calls = 0
  return __bmJson({ ok = true })
end
Kernel.available = type(loadstring) == "function"
  and type(setfenv) == "function"
if not Kernel.available then
  function Kernel.run()
    return __bmJson({
      ok = false,
      phase = "kernel",
      kernel_unavailable = true,
      error = "This Studio session does not expose loadstring/setfenv to execute_luau, so the persistent kernel can't run.",
    })
  end
end
return Kernel
`;

const KERNEL_STATUS = `
local ss = game:GetService("ServerStorage")
local folder = ss:FindFirstChild(${JSON.stringify(KERNEL_FOLDER)})
if folder and not folder:IsA("Folder") then return "conflict" end
if not folder then return "create" end
local kernel = folder:FindFirstChild(${JSON.stringify(KERNEL_NAME)})
if not kernel then return "create" end
if not kernel:IsA("ModuleScript") then return "conflict" end
if kernel:GetAttribute("BloxMindKernelVersion") ~= ${JSON.stringify(KERNEL_VERSION)} then return "create" end
return "ready"
`;

const KERNEL_CREATE = `
local ss = game:GetService("ServerStorage")
local folder = ss:FindFirstChild(${JSON.stringify(KERNEL_FOLDER)})
if folder and not folder:IsA("Folder") then return "__BLOXMIND_CONFLICT__" end
if not folder then
  folder = Instance.new("Folder")
  folder.Name = ${JSON.stringify(KERNEL_FOLDER)}
  folder.Parent = ss
end
local existing = folder:FindFirstChild(${JSON.stringify(KERNEL_NAME)})
if existing then
  if not existing:IsA("ModuleScript") then return "__BLOXMIND_CONFLICT__" end
  existing:Destroy()
end
local kernel = Instance.new("ModuleScript")
kernel.Name = ${JSON.stringify(KERNEL_NAME)}
kernel.Archivable = false
kernel:SetAttribute("BloxMindKernelVersion", ${JSON.stringify(KERNEL_VERSION)})
kernel.Source = ${luauLiteral(LUAU_KERNEL_SOURCE)}
kernel.Parent = folder
return "created"
`;

/**
 * A Luau string literal for arbitrary text. JSON.stringify is not enough: it
 * emits `\u00XX` for control characters, which Luau does not parse. Encoding
 * UTF-8 bytes keeps every snippet valid, including tabs and non-ASCII comments.
 */
function luauLiteral(text: string): string {
  let literal = '"';
  for (const byte of Buffer.from(text, "utf8")) {
    if (byte === 0x22) literal += '\\"';
    else if (byte === 0x5c) literal += "\\\\";
    else if (byte === 0x0a) literal += "\\n";
    else if (byte === 0x0d) literal += "\\r";
    else if (byte === 0x09) literal += "\\t";
    else if (byte >= 0x20 && byte < 0x7f) literal += String.fromCharCode(byte);
    else literal += `\\${byte.toString().padStart(3, "0")}`;
  }
  return `${literal}"`;
}

/** A Luau table literal for a JSON-like value. JSON syntax is not valid Luau. */
function luauValue(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (typeof value === "string") return luauLiteral(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `{${value.map(luauValue).join(", ")}}`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return `{${entries
      .map(([key, entry]) => `[${luauLiteral(key)}] = ${luauValue(entry)}`)
      .join(", ")}}`;
  }
  return "nil";
}

function kernelRunScript(code: string, reset: boolean): string {
  return `
local ss = game:GetService("ServerStorage")
local folder = ss:FindFirstChild(${JSON.stringify(KERNEL_FOLDER)})
local kernel = folder and folder:FindFirstChild(${JSON.stringify(KERNEL_NAME)})
if not kernel then return "__BLOXMIND_NO_KERNEL__" end
local ok, loaded = pcall(require, kernel)
if not ok then return "__BLOXMIND_REQUIRE_FAILED__" .. tostring(loaded) end
if type(loaded) ~= "table" or type(loaded.run) ~= "function" then return "__BLOXMIND_BAD_KERNEL__" end
local host = {
${KERNEL_GLOBAL_TABLE}
}
if type(loaded.setHost) == "function" then loaded.setHost(host) end
${
  reset
    ? "return loaded.reset()"
    : `return loaded.run(${luauLiteral(code)})`
}
`;
}

/** A permanent restriction (not a transient Studio busy/offline error). */
const PERMANENT_KERNEL_FAILURE =
  /capab|require|loadstring|setfenv|permission|not allowed|security|sandbox/i;

interface KernelEnvelope {
  ok?: boolean;
  phase?: string;
  error?: string;
  logs?: string[];
  result?: unknown;
  values?: unknown[];
  calls?: number;
  changed?: boolean;
  fingerprint?: string;
  fingerprint_before?: string | null;
  kernel_unavailable?: boolean;
}

function kernelEnvelope(data: unknown): KernelEnvelope | null {
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      return parsed && typeof parsed === "object" ? (parsed as KernelEnvelope) : null;
    } catch {
      return null;
    }
  }
  return data && typeof data === "object" ? (data as KernelEnvelope) : null;
}

function lineOf(error: string): number | null {
  const match = /(?:^|\n)BloxMind:(\d+):/.exec(error);
  return match ? Number(match[1]) : null;
}

const kernelUnsupported = new Set<string>();

/**
 * Studio's own redo stack is cleared by the MCP transport on every call, so a
 * later bloxmind_redo can never replay it. Keep the snippets that actually changed
 * the DataModel here and re-run them instead; undoing a snippet moves it to redo.
 * Each entry remembers the fingerprint from just before it ran, so an undo that
 * also removed someone else's edit is not mistaken for one of ours.
 */
interface SnippetEntry {
  code: string;
  before: string | null;
}

interface SnippetHistory {
  undo: SnippetEntry[];
  redo: SnippetEntry[];
}

const SNIPPET_HISTORY_LIMIT = 50;
const snippetHistories = new Map<string, SnippetHistory>();

function snippetHistory(key: string): SnippetHistory {
  let history = snippetHistories.get(key);
  if (!history) {
    history = { undo: [], redo: [] };
    snippetHistories.set(key, history);
  }
  return history;
}

function rememberSnippet(key: string, code: string, before: string | null): void {
  if (!code.trim()) return;
  const history = snippetHistory(key);
  history.undo.push({ code, before });
  if (history.undo.length > SNIPPET_HISTORY_LIMIT) history.undo.shift();
  history.redo.length = 0;
}

/**
 * Moves the snippets that the undo actually reverted onto the redo stack. When the
 * current fingerprint matches an earlier entry, every entry above it was undone.
 * A fingerprint that matches nothing means a foreign edit was undone, so the
 * snippet stacks stay untouched and redo falls back to Studio's own history.
 */
function markUndoneSnippets(key: string, current: string | null, steps: number): SnippetEntry[] {
  const history = snippetHistory(key);
  if (history.undo.length === 0) return [];
  if (current === null) {
    const moved = history.undo.splice(Math.max(0, history.undo.length - steps), steps);
    history.redo.push(...moved);
    return moved;
  }
  let match = -1;
  for (let index = history.undo.length - 1; index >= 0; index -= 1) {
    if (history.undo[index].before === current) {
      match = index;
      break;
    }
  }
  if (match === -1) return [];
  // The entry whose before-state we are back at was undone too, along with every
  // entry after it.
  const moved = history.undo.splice(match);
  history.redo.push(...moved);
  return moved;
}

/** Puts replayed snippets back on the undo stack without truncating pending redo. */
function restoreSnippets(key: string, entries: readonly SnippetEntry[]): void {
  const history = snippetHistory(key);
  history.undo.push(...entries);
  if (history.undo.length > SNIPPET_HISTORY_LIMIT) {
    history.undo.splice(0, history.undo.length - SNIPPET_HISTORY_LIMIT);
  }
}

async function executeWithKernel(
  context: BloxMindToolContext,
  studio: string,
  datamodel: "Edit" | "Server" | "Client",
  code: string,
  reset: boolean,
  options?: BloxMindToolCallOptions,
  recordHistory = true,
): Promise<CallToolResult> {
  const startedAt = Date.now();
  const key = `${studio}|${datamodel}`;
  const call = (script: string) =>
    context.callTool(
      "execute_luau",
      { studio_id: studio, datamodel_type: datamodel, code: script },
      options,
    );
  const note = (value: string) => (reset ? `${value} The kernel state is cleared.` : value);

  if (!kernelUnsupported.has(key)) {
    let setup = "";
    try {
      const statusResult = await call(KERNEL_STATUS);
      const statusError = mcpError(statusResult);
      if (statusError) setup = statusError;
      else {
        const status = mcpData(statusResult);
        if (status === "conflict") {
          setup = `A non-BloxMind instance occupies ServerStorage.${KERNEL_FOLDER}.`;
        } else if (status === "create") {
          const created = await call(KERNEL_CREATE);
          const createError = mcpError(created);
          if (createError) setup = createError;
          else if (mcpData(created) === "__BLOXMIND_CONFLICT__") {
            setup = `A non-BloxMind instance occupies ServerStorage.${KERNEL_FOLDER}.`;
          }
        }
      }
    } catch (cause) {
      setup = cause instanceof Error ? cause.message : String(cause);
    }

    if (!setup) {
      const runResult = await call(kernelRunScript(code, reset));
      const runError = mcpError(runResult);
      if (runError) {
        // The kernel wrapper itself failed (usually require is blocked). The snippet has not
        // run, so falling back is safe.
        setup = runError;
      } else {
        const raw = mcpData(runResult);
        if (typeof raw === "string" && raw.startsWith("__BLOXMIND_REQUIRE_FAILED__")) {
          setup = raw;
        } else if (raw === "__BLOXMIND_NO_KERNEL__") {
          setup = "The kernel module disappeared from ServerStorage.";
        } else if (raw === "__BLOXMIND_BAD_KERNEL__") {
          setup = "The kernel module in ServerStorage is not the BloxMind kernel.";
        } else if (raw === "__BLOXMIND_CONFLICT__") {
          setup = `A non-BloxMind instance occupies ServerStorage.${KERNEL_FOLDER}.`;
        } else {
          const envelope = kernelEnvelope(raw);
          if (envelope?.kernel_unavailable) {
            setup = envelope.error ?? "The persistent kernel is unavailable in this Studio session.";
          } else if (envelope) {
            const error = typeof envelope.error === "string" ? envelope.error : null;
            const fingerprint = typeof envelope.fingerprint === "string" ? envelope.fingerprint : null;
            if (recordHistory && envelope.ok === true && envelope.changed === true) {
              rememberSnippet(
                key,
                code,
                typeof envelope.fingerprint_before === "string"
                  ? envelope.fingerprint_before
                  : null,
              );
            }
            return textResult(
              JSON.stringify(
                {
                  ok: envelope.ok === true,
                  mode: "persistent",
                  datamodel_type: datamodel,
                  studio_id: studio,
                  calls: envelope.calls,
                  ...(fingerprint ? { fingerprint } : {}),
                  ...(error ? { error, line: lineOf(error) } : {}),
                  logs: Array.isArray(envelope.logs) ? envelope.logs : [],
                  ...(envelope.result !== undefined ? { result: envelope.result } : {}),
                  ...(Array.isArray(envelope.values) && envelope.values.length > 1
                    ? { values: envelope.values }
                    : {}),
                  elapsed_ms: Date.now() - startedAt,
                },
                null,
                2,
              ),
            );
          } else {
            return textResult(
              JSON.stringify(
                {
                  ok: true,
                  mode: "persistent",
                  datamodel_type: datamodel,
                  studio_id: studio,
                  result: raw,
                  note: "The kernel returned a non-JSON value.",
                  elapsed_ms: Date.now() - startedAt,
                },
                null,
                2,
              ),
            );
          }
        }
      }
    }

    if (setup && PERMANENT_KERNEL_FAILURE.test(setup)) kernelUnsupported.add(key);
    if (setup) {
      // Fall through to a stateless run, with the setup failure as a note.
      const directResult = await call(code);
      const directError = mcpError(directResult);
      const data = directError ? null : mcpData(directResult);
      return textResult(
        JSON.stringify(
          {
            ok: directError === null,
            mode: "stateless",
            datamodel_type: datamodel,
            studio_id: studio,
            ...(directError ? { error: directError } : { result: data }),
            logs: [],
            note: note(
              `Persistent state is unavailable here (${setup}). This run used a fresh environment.`,
            ),
            elapsed_ms: Date.now() - startedAt,
          },
          null,
          2,
        ),
      );
    }
  }

  const directResult = await call(code);
  const directError = mcpError(directResult);
  const data = directError ? null : mcpData(directResult);
  return textResult(
    JSON.stringify(
      {
        ok: directError === null,
        mode: "stateless",
        datamodel_type: datamodel,
        studio_id: studio,
        ...(directError ? { error: directError } : { result: data }),
        logs: [],
        note: note("This Studio session runs each snippet in a fresh environment."),
        elapsed_ms: Date.now() - startedAt,
      },
      null,
      2,
    ),
  );
}

/** Runs a snippet through the kernel without touching the snippet history. */
async function kernelRunQuietly(
  context: BloxMindToolContext,
  studio: string,
  datamodel: "Edit" | "Server" | "Client",
  code: string,
  options: BloxMindToolCallOptions | undefined,
): Promise<Record<string, unknown> | null> {
  const result = await executeWithKernel(
    context,
    studio,
    datamodel,
    code,
    false,
    options,
    false,
  );
  try {
    const parsed = JSON.parse(textOf(result)) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function undoRedo(
  args: Record<string, unknown>,
  context: BloxMindToolContext,
  options: BloxMindToolCallOptions | undefined,
  direction: "undo" | "redo",
): Promise<CallToolResult> {
  const studio = await resolveStudio(args, context, options);
  const datamodel = resolveDatamodel(args);
  const key = `${studio}|${datamodel}`;
  const rawSteps = Number(args.steps ?? 1);
  const steps = Number.isInteger(rawSteps) ? Math.min(Math.max(rawSteps, 1), 20) : 1;

  if (direction === "redo") {
    const history = snippetHistory(key);
    if (history.redo.length > 0) {
      // Studio's redo stack does not survive the MCP transport, so replay the snippet.
      const batch = history.redo.slice(0, steps);
      const replayed: SnippetEntry[] = [];
      let failure: string | null = null;
      for (const entry of batch) {
        const outcome = await kernelRunQuietly(context, studio, datamodel, entry.code, options);
        if (outcome?.ok === true) {
          replayed.push(entry);
          continue;
        }
        failure =
          typeof outcome?.error === "string" ? outcome.error : "the replayed snippet failed";
        break;
      }
      history.redo.splice(0, replayed.length + (failure ? 1 : 0));
      restoreSnippets(key, replayed);
      const base = { studio_id: studio, datamodel_type: datamodel, mode: "replay" as const };
      if (!failure) {
        return textResult(JSON.stringify({ ...base, ok: true, redone: replayed.length }, null, 2));
      }
      const error =
        replayed.length === 0
          ? `Redo failed: ${failure}`
          : `Redo stopped after ${replayed.length} of ${batch.length} snippets: ${failure}`;
      return textResult(
        JSON.stringify({ ...base, ok: false, error, redone: replayed.length }, null, 2),
        true,
      );
    }
  }

  const method = direction === "undo" ? "Undo" : "Redo";
  const can = direction === "undo" ? "GetCanUndo" : "GetCanRedo";
  const field = direction === "undo" ? "undone" : "redone";
  const code = `
local history = game:GetService("ChangeHistoryService")
if not history:${can}() then
  return __bmJson({ ok = false, error = "Nothing to ${direction}.", ${direction === "undo" ? "canUndo" : "canRedo"} = false })
end
local done = 0
for _ = 1, ${steps} do
  local ok, failure = pcall(function() history:${method}() end)
  if not ok then
    return __bmJson({ ok = false, error = tostring(failure), ${field} = done })
  end
  done += 1
  if not history:${can}() then break end
end
return __bmJson({ ok = true, ${field} = done })
`;
  // The undo script needs the encoder, because Studio drops non-array table keys.
  const script = `${LUAU_JSON_ENCODER}\n${code}`;
  const result = await context.callTool(
    "execute_luau",
    { studio_id: studio, datamodel_type: datamodel, code: script },
    options,
  );
  const error = mcpError(result);
  if (error) return errorResult(error);
  const data = mcpData(result);
  const response: Record<string, unknown> = {
    studio_id: studio,
    datamodel_type: datamodel,
    ...(data && typeof data === "object" ? (data as Record<string, unknown>) : { result: data }),
  };
  if (direction === "undo" && response.ok === true && Number(response.undone) > 0) {
    // Compare the DataModel to each snippet's fingerprint: only entries Studio really
    // reverted move to the redo stack, so a foreign edit that got undone is not
    // replayed as if BloxMind had made it.
    const quiet = await kernelRunQuietly(context, studio, datamodel, "return nil", options);
    const fingerprint = typeof quiet?.fingerprint === "string" ? quiet.fingerprint : null;
    const moved = markUndoneSnippets(key, fingerprint, Number(response.undone));
    if (moved.length > 0) response.redo_available = moved.length;
  }
  return textResult(JSON.stringify(response, null, 2));
}

function toolSignature(tool: Tool): string {
  const schema = (tool.inputSchema ?? {}) as {
    required?: string[];
    properties?: Record<string, { type?: string | string[]; description?: string }>;
  };
  const required = new Set(schema.required ?? []);
  const args = Object.entries(schema.properties ?? {}).map(([name, property]) => {
    const type = Array.isArray(property.type)
      ? property.type.join("|")
      : (property.type ?? "any");
    return `${name}${required.has(name) ? "" : "?"}: ${type}`;
  });
  const description = (tool.description ?? "")
    .split("\n")[0]
    .trim()
    .slice(0, 180);
  const readOnly = tool.annotations?.readOnlyHint === true ? " [read-only]" : "";
  return `${tool.name}(${args.join(", ")})${readOnly} — ${description}`;
}

const GEOMETRY_AUDIT = `
local args = __BLOXMIND_GEOMETRY_ARGS__
${LUAU_JSON_ENCODER}

local requested = {}
for _, name in ipairs(args.checks) do requested[name] = true end
local function wants(name)
  return requested[name] == true
end

local function resolvePath(path)
  local current = game
  local first = true
  for part in string.gmatch(path, "[^%.]+") do
    if first and part == "game" then
      first = false
    else
      local nextInstance = nil
      if first and part == "workspace" then
        nextInstance = workspace
      else
        nextInstance = current:FindFirstChild(part)
        if not nextInstance and first and current == game then
          local serviceName = string.upper(string.sub(part, 1, 1)) .. string.sub(part, 2)
          local ok, service = pcall(function() return game:GetService(serviceName) end)
          if ok then nextInstance = service end
        end
      end
      if not nextInstance then error("Not found: " .. path) end
      current = nextInstance
      first = false
    end
  end
  return current
end

local startedAt = tick()
local scope = resolvePath(args.scope)
local ignored = {}
for _, path in ipairs(args.ignore or {}) do
  local ok, instance = pcall(resolvePath, path)
  if ok and instance then ignored[#ignored + 1] = instance end
end
local function isIgnored(instance)
  for _, root in ipairs(ignored) do
    if instance == root or instance:IsDescendantOf(root) then return true end
  end
  return false
end

local parts = {}
local truncatedParts = false
for _, descendant in ipairs(scope:GetDescendants()) do
  if descendant:IsA("BasePart") and not descendant:IsA("Terrain") and not isIgnored(descendant) then
    if #parts >= args.maxParts then
      truncatedParts = true
      break
    end
    parts[#parts + 1] = descendant
  end
end

-- Kit-built scenes put one part per material inside a single Model, so shells of the
-- same building legitimately interpenetrate. Overlaps default to ignoring those.
local function assemblyOf(part)
  local current = part
  while current and current ~= game do
    if current:IsA("Model") then return current end
    current = current.Parent
  end
  return nil
end

local function boxOf(part)
  local cframe = part.CFrame
  local half = part.Size * 0.5
  local minX, minY, minZ = math.huge, math.huge, math.huge
  local maxX, maxY, maxZ = -math.huge, -math.huge, -math.huge
  for _, sx in ipairs({ -1, 1 }) do
    for _, sy in ipairs({ -1, 1 }) do
      for _, sz in ipairs({ -1, 1 }) do
        local point = cframe:PointToWorldSpace(Vector3.new(half.X * sx, half.Y * sy, half.Z * sz))
        minX = math.min(minX, point.X)
        minY = math.min(minY, point.Y)
        minZ = math.min(minZ, point.Z)
        maxX = math.max(maxX, point.X)
        maxY = math.max(maxY, point.Y)
        maxZ = math.max(maxZ, point.Z)
      end
    end
  end
  return { min = Vector3.new(minX, minY, minZ), max = Vector3.new(maxX, maxY, maxZ) }
end

local boxes = {}
for index, part in ipairs(parts) do boxes[index] = boxOf(part) end

local function axisValue(vector, axis)
  if axis == "X" then return vector.X end
  if axis == "Y" then return vector.Y end
  return vector.Z
end

local function overlapLength(a, b, axis)
  return math.min(axisValue(a.max, axis), axisValue(b.max, axis))
    - math.max(axisValue(a.min, axis), axisValue(b.min, axis))
end

local function intersects(a, b, epsilon)
  return overlapLength(a, b, "X") > epsilon
    and overlapLength(a, b, "Y") > epsilon
    and overlapLength(a, b, "Z") > epsilon
end

local function isRightAngled(part)
  local rx, ry, rz = part.CFrame:ToEulerAnglesXYZ()
  local quarter = math.pi / 2
  local function near(angle)
    local k = math.floor(angle / quarter + 0.5)
    return math.abs(angle - k * quarter) < 0.004
  end
  return near(rx) and near(ry) and near(rz)
end

-- A pair of axis-aligned boxes can z-fight when two faces with the *same* normal are
-- coplanar (both minima or both maxima on one axis) and the other two axes overlap.
-- Opposite-facing coplanar faces are just two surfaces touching (adjacent paving,
-- stacked parts); they do not flicker, so they are counted separately and left out
-- of the actionable list. The area is the actual shared face overlap, not the plane.
local function coplanarFace(a, b)
  for _, axis in ipairs({ "X", "Y", "Z" }) do
    local other1, other2 = "Y", "Z"
    if axis == "Y" then other1, other2 = "X", "Z" end
    if axis == "Z" then other1, other2 = "X", "Y" end
    local overlap1 = overlapLength(a, b, other1)
    local overlap2 = overlapLength(a, b, other2)
    if overlap1 > 0.1 and overlap2 > 0.1 then
      local sameMin = math.abs(axisValue(a.min, axis) - axisValue(b.min, axis)) <= 0.01
      local sameMax = math.abs(axisValue(a.max, axis) - axisValue(b.max, axis)) <= 0.01
      if sameMin or sameMax then
        return axis, "same_normal", overlap1 * overlap2
      end
      local opposite = math.abs(axisValue(a.min, axis) - axisValue(b.max, axis)) <= 0.01
        or math.abs(axisValue(a.max, axis) - axisValue(b.min, axis)) <= 0.01
      if opposite then
        return axis, "opposite_normal", overlap1 * overlap2
      end
    end
  end
  return nil
end

local function isOpaque(part)
  return part.Transparency < 0.99
end

local CELL = 16
local buckets = {}
local large = {}
local function cellKey(x, y, z) return x .. ":" .. y .. ":" .. z end
for index, box in ipairs(boxes) do
  local pad = 0.1
  local x1 = math.floor((box.min.X - pad) / CELL)
  local y1 = math.floor((box.min.Y - pad) / CELL)
  local z1 = math.floor((box.min.Z - pad) / CELL)
  local x2 = math.floor((box.max.X + pad) / CELL)
  local y2 = math.floor((box.max.Y + pad) / CELL)
  local z2 = math.floor((box.max.Z + pad) / CELL)
  if (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1) > 512 then
    large[#large + 1] = index
  else
    for x = x1, x2 do
      for y = y1, y2 do
        for z = z1, z2 do
          local key = cellKey(x, y, z)
          local bucket = buckets[key]
          if not bucket then
            bucket = {}
            buckets[key] = bucket
          end
          bucket[#bucket + 1] = index
        end
      end
    end
  end
end

local checkedPairs = {}
local overlapPairs = {}
local overlapCount = 0
local zfightPairs = {}
local zfightCount = 0
local adjacentCoplanar = 0
local rotatedSkipped = 0
local minOverlap = args.minOverlap
local eps = 0.05

local function consider(i, j)
  if i == j then return end
  local key = i < j and (i .. ":" .. j) or (j .. ":" .. i)
  if checkedPairs[key] then return end
  checkedPairs[key] = true
  local a, b = boxes[i], boxes[j]
  if not intersects(a, b, eps) and not coplanarFace(a, b) then return end
  local partA, partB = parts[i], parts[j]
  if partA:IsAncestorOf(partB) or partB:IsAncestorOf(partA) then return end
  if wants("overlaps") and intersects(a, b, eps) then
    local sameAssembly = assemblyOf(partA) ~= nil and assemblyOf(partA) == assemblyOf(partB)
    if not (args.ignoreSameModel and sameAssembly) then
      local dx, dy, dz = overlapLength(a, b, "X"), overlapLength(a, b, "Y"), overlapLength(a, b, "Z")
      local volume = dx * dy * dz
      if volume >= minOverlap then
        overlapCount += 1
        if #overlapPairs < args.maxPairs then
          overlapPairs[#overlapPairs + 1] = {
            a = partA:GetFullName(),
            b = partB:GetFullName(),
            volume = math.floor(volume * 1000 + 0.5) / 1000,
            overlap = {
              math.floor(dx * 1000 + 0.5) / 1000,
              math.floor(dy * 1000 + 0.5) / 1000,
              math.floor(dz * 1000 + 0.5) / 1000,
            },
          }
        end
      end
    end
  end
  if wants("zfighting") and isOpaque(partA) and isOpaque(partB) then
    if isRightAngled(partA) and isRightAngled(partB) then
      local axis, face, area = coplanarFace(a, b)
      if axis then
        if face == "same_normal" then
          zfightCount += 1
          if #zfightPairs < args.maxPairs then
            zfightPairs[#zfightPairs + 1] = {
              a = partA:GetFullName(),
              b = partB:GetFullName(),
              axis = axis,
              face = face,
              area = math.floor(area * 1000 + 0.5) / 1000,
            }
          end
        else
          adjacentCoplanar += 1
        end
      end
    else
      rotatedSkipped += 1
    end
  end
end

for _, bucket in pairs(buckets) do
  for first = 1, #bucket do
    for second = first + 1, #bucket do
      consider(bucket[first], bucket[second])
    end
  end
end
for _, largeIndex in ipairs(large) do
  for other = 1, #parts do
    consider(largeIndex, other)
  end
end

table.sort(overlapPairs, function(left, right) return left.volume > right.volume end)
table.sort(zfightPairs, function(left, right) return left.area > right.area end)

local duplicateGroupsByKey = {}
local duplicateOrder = {}
if wants("duplicates") then
  for index, part in ipairs(parts) do
    local cframe = part.CFrame
    local position = cframe.Position
    local rx, ry, rz = cframe:ToEulerAnglesXYZ()
    local function round(value) return string.format("%.2f", value) end
    local key = table.concat({
      part.ClassName,
      round(part.Size.X), round(part.Size.Y), round(part.Size.Z),
      round(position.X), round(position.Y), round(position.Z),
      round(rx), round(ry), round(rz),
    }, "|")
    local group = duplicateGroupsByKey[key]
    if not group then
      group = { count = 0, names = {} }
      duplicateGroupsByKey[key] = group
      duplicateOrder[#duplicateOrder + 1] = group
    end
    group.count += 1
    if #group.names < 5 then group.names[#group.names + 1] = part:GetFullName() end
  end
end
local duplicateGroups = {}
local duplicateCount = 0
for _, group in ipairs(duplicateOrder) do
  if group.count > 1 then
    duplicateCount += group.count
    if #duplicateGroups < args.maxPairs then
      duplicateGroups[#duplicateGroups + 1] = group
    end
  end
end

local floating = {}
local floatingCount = 0
local floatChecks = 0
if wants("floating") then
  -- Judge support per assembly, not per part: a bin lid sits on its bin and a
  -- roof sits on walls, so only the lowest part of each Model needs ground below.
  local floatGroups = {}
  local floatGroupOrder = {}
  for index, part in ipairs(parts) do
    local assembly = assemblyOf(part)
    local key = assembly or part
    local group = floatGroups[key]
    if not group then
      group = {
        model = assembly,
        lowest = index,
        name = assembly and assembly:GetFullName() or part:GetFullName(),
      }
      floatGroups[key] = group
      floatGroupOrder[#floatGroupOrder + 1] = group
    end
    if boxes[index].min.Y < boxes[group.lowest].min.Y then
      group.lowest = index
    end
  end

  local params = RaycastParams.new()
  params.FilterType = Enum.RaycastFilterType.Exclude
  params.IgnoreWater = true
  for _, group in ipairs(floatGroupOrder) do
    if floatChecks >= args.maxFloatChecks then break end
    floatChecks += 1
    local index = group.lowest
    local part = parts[index]
    local box = boxes[index]
    local center = (box.min + box.max) * 0.5
    local halfHeight = (box.max.Y - box.min.Y) * 0.5
    params.FilterDescendantsInstances = { group.model or part }
    local reach = halfHeight + args.maxDrop
    local hit = workspace:Raycast(center, Vector3.new(0, -reach, 0), params)
    if not hit then
      local ok, touching = pcall(function() return part:GetTouchingParts() end)
      if not (ok and #touching > 0) then
        floatingCount += 1
        if #floating < args.maxPairs then
          floating[#floating + 1] = {
            path = group.name,
            part = part:GetFullName(),
            anchored = part.Anchored,
            canCollide = part.CanCollide,
            bottom = math.floor(box.min.Y * 100 + 0.5) / 100,
          }
        end
      end
    end
  end
end

local outOfBounds = {}
local outOfBoundsCount = 0
if wants("outOfBounds") and args.bounds then
  local minBound, maxBound = args.bounds.min, args.bounds.max
  for index, part in ipairs(parts) do
    local box = boxes[index]
    if box.min.X < minBound[1] - 0.05 or box.min.Y < minBound[2] - 0.05 or box.min.Z < minBound[3] - 0.05
      or box.max.X > maxBound[1] + 0.05 or box.max.Y > maxBound[2] + 0.05 or box.max.Z > maxBound[3] + 0.05 then
      outOfBoundsCount += 1
      if #outOfBounds < args.maxPairs then
        outOfBounds[#outOfBounds + 1] = part:GetFullName()
      end
    end
  end
end

return __bmJson({
  scope = scope:GetFullName(),
  part_count = #parts,
  parts_truncated = truncatedParts,
  elapsed_ms = math.floor((tick() - startedAt) * 1000 + 0.5),
  overlaps = {
    count = overlapCount,
    pairs = overlapPairs,
    truncated = overlapCount > #overlapPairs,
    ignore_same_model = args.ignoreSameModel,
  },
  duplicates = {
    count = duplicateCount,
    groups = duplicateGroups,
    truncated = duplicateCount > #duplicateGroups,
  },
  z_fighting = {
    count = zfightCount,
    pairs = zfightPairs,
    truncated = zfightCount > #zfightPairs,
    rotated_pairs_skipped = rotatedSkipped,
    adjacent_coplanar = adjacentCoplanar,
  },
  floating = {
    count = floatingCount,
    checked = floatChecks,
    parts = floating,
    truncated = floatingCount > #floating,
  },
  out_of_bounds = {
    count = outOfBoundsCount,
    parts = outOfBounds,
    truncated = outOfBoundsCount > #outOfBounds,
  },
})
`;

/** Normalises the geometry audit arguments before they are embedded in Luau. */
function geometryArgs(args: Record<string, unknown>): Record<string, unknown> {
  const requested = Array.isArray(args.checks)
    ? args.checks.filter((value): value is string => typeof value === "string")
    : [];
  const checks = requested.length > 0 ? requested : ["overlaps", "duplicates", "zfighting", "floating"];
  const maxPairs = Number(args.max_pairs ?? 40);
  const minOverlap = Number(args.min_overlap ?? 0.1);
  const maxDrop = Number(args.max_drop ?? 1);
  const bounds = args.bounds as { min?: unknown; max?: unknown } | undefined;
  const triple = (value: unknown): [number, number, number] | null => {
    if (!Array.isArray(value) || value.length !== 3) return null;
    const numbers = value.map(Number);
    return numbers.every((number) => Number.isFinite(number))
      ? (numbers as [number, number, number])
      : null;
  };
  const min = triple(bounds?.min);
  const max = triple(bounds?.max);
  const ignore = Array.isArray(args.ignore)
    ? args.ignore.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  return {
    scope: typeof args.scope === "string" && args.scope.trim() ? args.scope.trim() : "workspace",
    checks,
    ignore,
    ignoreSameModel: args.ignore_same_model !== false,
    maxPairs: Number.isInteger(maxPairs) ? Math.min(Math.max(maxPairs, 1), 500) : 40,
    minOverlap: Number.isFinite(minOverlap) ? Math.max(minOverlap, 0) : 0.1,
    maxDrop: Number.isFinite(maxDrop) ? Math.min(Math.max(maxDrop, 0.05), 5000) : 1,
    maxParts: 8000,
    maxFloatChecks: 2000,
    ...(min && max ? { bounds: { min, max } } : {}),
  };
}

export const BLOXMIND_TOOLS: readonly Tool[] = [
  {
    name: "bloxmind_luau",
    description:
      "Run Luau in Studio with a persistent kernel: variables, functions and requires from earlier calls stay available, so multi-stage builds don't re-send their whole source and don't need renamed modules to bust the require cache. Prints and returned values (including tables with non-array keys) come back as JSON with line-accurate errors. Prefer this over execute_luau for anything spanning more than one call. Pass path instead of code to run a workspace script (for example scripts/city.luau), so edits stay on disk and can be re-run.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Luau snippet to run in the persistent kernel." },
        path: {
          type: "string",
          description:
            "Workspace-relative or absolute .luau/.lua file to run instead of code, e.g. scripts/city.luau.",
        },
        reset: {
          type: "boolean",
          description: "Clear all variables and functions from the kernel before running.",
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to run in. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_geometry_qa",
    description:
      "Audit built geometry numerically and return compact JSON: overlapping part pairs (with overlap volume), duplicate parts, coplanar same-normal z-fighting faces, unsupported assemblies, and parts outside optional bounds. Run it after assembling a scene instead of hand-rolling AABB math, then fix what it reports before calling the build done. Overlaps inside one Model (kit shells) are ignored by default; floating is judged per Model from its lowest part.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description: 'Dot path to audit, such as "workspace" or "workspace.City". Defaults to workspace.',
        },
        ignore: {
          type: "array",
          items: { type: "string" },
          description:
            'Dot paths to skip entirely, such as ["workspace.City.Boundary"] or ["workspace.City.Debug"].',
        },
        checks: {
          type: "array",
          items: { type: "string" },
          description:
            'Checks to run: "overlaps", "duplicates", "zfighting", "floating", "outOfBounds".',
        },
        bounds: {
          type: "object",
          description: "Optional world-space bounds; reports parts that extend past them.",
          properties: {
            min: { type: "array", items: { type: "number" } },
            max: { type: "array", items: { type: "number" } },
          },
        },
        max_pairs: {
          type: "number",
          description: "Maximum entries returned per check (default 40, max 500).",
        },
        min_overlap: {
          type: "number",
          description: "Minimum overlap volume in cubic studs to report (default 0.1).",
        },
        ignore_same_model: {
          type: "boolean",
          description:
            "Skip overlaps between parts in the same Model (default true; kit shells legitimately interpenetrate). Set false to see every overlap.",
        },
        max_drop: {
          type: "number",
          description:
            "Gap below an assembly's lowest part still counted as support (default 1 stud).",
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to audit. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_undo",
    description:
      "Undo the last Studio change (or several), using Studio's own undo history. After a destructive stage fails halfway, undo it before fixing the cause and retrying. The snippets BloxMind ran are kept so bloxmind_redo can replay them, because Studio's own redo stack does not survive the next tool call. This can also undo the user's last manual edit, so use it only when a build stage failed.",
    inputSchema: {
      type: "object",
      properties: {
        steps: { type: "number", description: "How many undo steps to take (default 1, max 20)." },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to undo in. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_redo",
    description:
      "Redo the last change that bloxmind_undo reverted. BloxMind replays the snippet it ran, since Studio's redo stack is cleared between calls; otherwise it falls back to Studio's own redo history.",
    inputSchema: {
      type: "object",
      properties: {
        steps: { type: "number", description: "How many redo steps to take (default 1, max 20)." },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to redo in. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_tools",
    description:
      "List the connected Studio MCP tools with compact argument signatures and descriptions, in one call. Use this when starting Studio work instead of calling search() repeatedly to discover tool names.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Only include tool names containing this text (case-insensitive).",
        },
      },
      additionalProperties: false,
    },
  },
];

/** Tool names this module handles; null means the call belongs to Studio. */
export const BLOXMIND_TOOL_NAMES = new Set(BLOXMIND_TOOLS.map((tool) => tool.name));

export async function callBloxMindTool(
  name: string,
  args: Record<string, unknown>,
  context: BloxMindToolContext,
  options?: BloxMindToolCallOptions,
): Promise<CallToolResult | null> {
  switch (name) {
    case "bloxmind_luau": {
      const code = typeof args.code === "string" ? args.code : null;
      const path = typeof args.path === "string" ? args.path : null;
      if (code && path) return errorResult("Pass either code or path, not both.");
      if (!code && !path) return errorResult("Pass code, or path to a script in the workspace.");
      const script = path ? await readScript(context.workspace, path) : { code: code ?? "", path: null };
      const studio = await resolveStudio(args, context, options);
      const datamodel = resolveDatamodel(args);
      const result = await executeWithKernel(
        context,
        studio,
        datamodel,
        script.code,
        args.reset === true,
        options,
      );
      if (!script.path || result.isError) return result;
      const parsed = (() => {
        try {
          return JSON.parse(textOf(result)) as Record<string, unknown>;
        } catch {
          return null;
        }
      })();
      if (!parsed) return result;
      return textResult(JSON.stringify({ ...parsed, path: script.path }, null, 2));
    }
    case "bloxmind_geometry_qa": {
      const studio = await resolveStudio(args, context, options);
      const datamodel = resolveDatamodel(args);
      const argsJson = luauValue(geometryArgs(args));
      const script = GEOMETRY_AUDIT.replace("__BLOXMIND_GEOMETRY_ARGS__", argsJson);
      const result = await context.callTool(
        "execute_luau",
        { studio_id: studio, datamodel_type: datamodel, code: script },
        options,
      );
      const error = mcpError(result);
      if (error) return errorResult(error);
      const data = mcpData(result);
      if (typeof data === "string") return textResult(data);
      const report = data && typeof data === "object" ? data : { result: data };
      return textResult(
        JSON.stringify({ studio_id: studio, datamodel_type: datamodel, ...report }, null, 2),
      );
    }
    case "bloxmind_undo":
      return undoRedo(args, context, options, "undo");
    case "bloxmind_redo":
      return undoRedo(args, context, options, "redo");
    case "bloxmind_tools": {
      const tools = await context.listTools();
      const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
      const matching = tools.filter((tool) => !filter || tool.name.toLowerCase().includes(filter));
      if (matching.length === 0) {
        return textResult(
          filter
            ? `No Studio tools match "${filter}". ${tools.length} tools are connected.`
            : "No Studio tools are connected. Open Roblox Studio and check the connection.",
        );
      }
      return textResult(
        [
          `Studio tools (${matching.length}${filter ? ` matching "${filter}"` : ""}). ? marks an optional argument.`,
          ...matching.map((tool) => toolSignature(tool)),
        ].join("\n"),
      );
    }
    default:
      return null;
  }
}
