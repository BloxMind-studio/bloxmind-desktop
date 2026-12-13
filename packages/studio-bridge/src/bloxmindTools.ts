import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
const KERNEL_VERSION = "5";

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
-- is cleared by the MCP transport between calls. Numeric hashing (no per-instance
-- string building) keeps this fast on multi-thousand-instance places; sub-micro
-- changes (under ~0.001 stud / 0.01 transparency) are deliberately invisible.
function Kernel.fingerprint()
  local gameRef = kernelLookup(nil, "game")
  if gameRef == nil then return "unavailable" end
  local ok, descendants = pcall(function() return gameRef:GetDescendants() end)
  if not ok or type(descendants) ~= "table" then return "unavailable" end
  local hash = 5381
  local function mixNumber(value)
    hash = (hash * 31 + math.floor(value)) % 4294967296
  end
  local nameHashes = {}
  local function mixName(text)
    local cached = nameHashes[text]
    if cached == nil then
      cached = 5381
      for index = 1, #text do
        cached = (cached * 31 + string.byte(text, index)) % 4294967296
      end
      nameHashes[text] = cached
    end
    hash = (hash * 31 + cached) % 4294967296
  end
  local function mixText(text)
    for index = 1, #text do
      hash = (hash * 31 + string.byte(text, index)) % 4294967296
    end
    hash = (hash * 31 + 124) % 4294967296
  end
  for _, instance in ipairs(descendants) do
    mixName(instance.ClassName or "?")
    mixName(instance.Name or "?")
    local parent = instance.Parent
    if parent then
      mixName(parent.Name or "?")
    else
      mixNumber(0)
    end
    if instance:IsA("BasePart") then
      -- GetComponents returns 12 values, so wrap them in a table.
      local components = { instance.CFrame:GetComponents() }
      for index = 1, 12 do
        mixNumber(components[index] * 1000)
      end
      local size = instance.Size
      mixNumber(size.X * 100)
      mixNumber(size.Y * 100)
      mixNumber(size.Z * 100)
      local color = instance.Color
      mixNumber(color.R * 255)
      mixNumber(color.G * 255)
      mixNumber(color.B * 255)
      mixNumber(instance.Material.Value)
      mixNumber(instance.Transparency * 100)
      mixNumber(instance.Reflectance * 100)
      if instance.Anchored then mixNumber(1) end
      if instance.CanCollide then mixNumber(2) end
    elseif instance:IsA("LuaSourceContainer") then
      local sourceOk, source = pcall(function() return instance.Source end)
      mixText(sourceOk and tostring(source) or "?")
    end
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
const SNIPPET_HISTORY_BYTE_CAP = 1_000_000;
const snippetHistories = new Map<string, SnippetHistory>();

/**
 * The in-memory stacks die with the app, which used to lose pending redos on every
 * restart. When the broker has a workspace, mirror the stacks to
 * .bloxmind/snippet-history.json (atomically via tmp+rename) and reload them on
 * first use per key. Persistence is best-effort: any IO failure just disables it.
 */
let persistedWorkspace: string | null = null;
let persistedHistories: Record<string, SnippetHistory> | null = null;

function sanitizeSnippetEntries(value: unknown): SnippetEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: SnippetEntry[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { code?: unknown; before?: unknown };
    if (typeof record.code !== "string") continue;
    entries.push({
      code: record.code,
      before: typeof record.before === "string" ? record.before : null,
    });
  }
  return entries.slice(-SNIPPET_HISTORY_LIMIT);
}

function loadPersistedHistories(workspace: string): Record<string, SnippetHistory> {
  if (persistedHistories && persistedWorkspace === workspace) return persistedHistories;
  const parsed: Record<string, SnippetHistory> = {};
  try {
    const file = join(workspace, ".bloxmind", "snippet-history.json");
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        const record = (value ?? {}) as { undo?: unknown; redo?: unknown };
        parsed[key] = {
          undo: sanitizeSnippetEntries(record.undo),
          redo: sanitizeSnippetEntries(record.redo),
        };
      }
    }
  } catch {
    // Corrupt or unreadable file: start empty rather than failing tool calls.
  }
  persistedWorkspace = workspace;
  persistedHistories = parsed;
  return parsed;
}

function persistSnippetHistory(key: string, workspace: string | undefined): void {
  if (!workspace) return;
  try {
    const all = loadPersistedHistories(workspace);
    const current = snippetHistories.get(key);
    if (!current) {
      delete all[key];
    } else {
      const entry: SnippetHistory = {
        undo: current.undo.slice(-SNIPPET_HISTORY_LIMIT),
        redo: current.redo.slice(-SNIPPET_HISTORY_LIMIT),
      };
      while (
        Buffer.byteLength(JSON.stringify(entry), "utf8") > SNIPPET_HISTORY_BYTE_CAP &&
        (entry.undo.length > 0 || entry.redo.length > 0)
      ) {
        if (entry.undo.length > 0) entry.undo.shift();
        else entry.redo.shift();
      }
      all[key] = entry;
    }
    const dir = join(workspace, ".bloxmind");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "snippet-history.json");
    const tempFile = `${file}.tmp`;
    writeFileSync(tempFile, JSON.stringify(all));
    renameSync(tempFile, file);
  } catch {
    // Best-effort only; in-memory history keeps working.
  }
}

function snippetHistory(key: string, workspace?: string): SnippetHistory {
  let history = snippetHistories.get(key);
  if (!history) {
    let initial: SnippetHistory = { undo: [], redo: [] };
    if (workspace) {
      const persisted = loadPersistedHistories(workspace)[key];
      if (persisted) initial = persisted;
    }
    history = initial;
    snippetHistories.set(key, history);
  }
  return history;
}

function rememberSnippet(
  key: string,
  code: string,
  before: string | null,
  workspace?: string,
): void {
  if (!code.trim()) return;
  const history = snippetHistory(key, workspace);
  history.undo.push({ code, before });
  if (history.undo.length > SNIPPET_HISTORY_LIMIT) history.undo.shift();
  history.redo.length = 0;
  persistSnippetHistory(key, workspace);
}

/**
 * Moves the snippets that the undo actually reverted onto the redo stack. When the
 * current fingerprint matches an earlier entry, every entry above it was undone.
 * A fingerprint that matches nothing means a foreign edit was undone, so the
 * snippet stacks stay untouched and redo falls back to Studio's own history.
 */
function markUndoneSnippets(
  key: string,
  current: string | null,
  steps: number,
  workspace?: string,
): SnippetEntry[] {
  const history = snippetHistory(key, workspace);
  if (history.undo.length === 0) return [];
  if (current === null) {
    const moved = history.undo.splice(Math.max(0, history.undo.length - steps), steps);
    history.redo.push(...moved);
    persistSnippetHistory(key, workspace);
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
  persistSnippetHistory(key, workspace);
  return moved;
}

/** Puts replayed snippets back on the undo stack without truncating pending redo. */
function restoreSnippets(
  key: string,
  entries: readonly SnippetEntry[],
  workspace?: string,
): void {
  const history = snippetHistory(key, workspace);
  history.undo.push(...entries);
  if (history.undo.length > SNIPPET_HISTORY_LIMIT) {
    history.undo.splice(0, history.undo.length - SNIPPET_HISTORY_LIMIT);
  }
  persistSnippetHistory(key, workspace);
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
                context.workspace,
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
    const history = snippetHistory(key, context.workspace);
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
      restoreSnippets(key, replayed, context.workspace);
      persistSnippetHistory(key, context.workspace);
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
    const moved = markUndoneSnippets(key, fingerprint, Number(response.undone), context.workspace);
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

const SCENE_RESOLVE_PATH = `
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
`;

/** Retints glass/window parts so imported buildings stop reading as black holes. */
const WINDOWS_FIX = `
local args = __BLOXMIND_WINDOWS_ARGS__
${LUAU_JSON_ENCODER}
${SCENE_RESOLVE_PATH}
local scope = resolvePath(args.scope)
local tint = Color3.fromRGB(args.tint[1], args.tint[2], args.tint[3])
local matched = 0
local updated = 0
local skippedTransparent = 0
local samples = {}
for _, instance in ipairs(scope:GetDescendants()) do
  if instance:IsA("BasePart") and not instance:IsA("Terrain") then
    local lower = string.lower(instance.Name)
    local named = string.find(lower, "window", 1, true) or string.find(lower, "glass", 1, true)
    if instance.Material == Enum.Material.Glass or named then
      if instance.Transparency > 0.9 then
        skippedTransparent += 1
      else
        matched += 1
        local same = instance.Color == tint
          and math.abs(instance.Transparency - args.transparency) < 0.001
          and math.abs(instance.Reflectance - args.reflectance) < 0.001
        instance.Color = tint
        instance.Transparency = args.transparency
        instance.Reflectance = args.reflectance
        if not same then
          updated += 1
          if #samples < 5 then samples[#samples + 1] = instance:GetFullName() end
        end
      end
    end
  end
end
return __bmJson({
  matched = matched,
  updated = updated,
  skippedTransparent = skippedTransparent,
  tint = args.tint,
  transparency = args.transparency,
  reflectance = args.reflectance,
  samples = samples,
})
`;

interface LightingPreset {
  clockTime: number;
  brightness: number;
  ambient: [number, number, number];
  outdoorAmbient: [number, number, number];
  environmentDiffuseScale: number;
  exposureCompensation: number;
  fogColor: [number, number, number];
  fogStart: number;
  fogEnd: number;
  atmosphere: {
    density: number;
    haze: number;
    glare: number;
    offset: number;
    color: [number, number, number];
    decay: [number, number, number];
  };
}

/** Named lighting moods for any map category; golden_hour is the city-tested default. */
const LIGHTING_PRESETS: Record<string, LightingPreset> = {
  golden_hour: {
    clockTime: 17.4,
    brightness: 2.6,
    ambient: [51, 54, 64],
    outdoorAmbient: [87, 89, 102],
    environmentDiffuseScale: 0.65,
    exposureCompensation: 0.12,
    fogColor: [184, 202, 219],
    fogStart: 350,
    fogEnd: 1700,
    atmosphere: {
      density: 0.28,
      haze: 2.4,
      glare: 0.3,
      offset: 0.25,
      color: [217, 212, 199],
      decay: [115, 120, 133],
    },
  },
  midday: {
    clockTime: 13,
    brightness: 2.4,
    ambient: [70, 72, 80],
    outdoorAmbient: [110, 112, 120],
    environmentDiffuseScale: 0.55,
    exposureCompensation: 0,
    fogColor: [200, 214, 228],
    fogStart: 500,
    fogEnd: 5000,
    atmosphere: {
      density: 0.22,
      haze: 1.2,
      glare: 0.12,
      offset: 0,
      color: [204, 212, 224],
      decay: [120, 130, 145],
    },
  },
  dawn: {
    clockTime: 7.3,
    brightness: 2,
    ambient: [64, 58, 66],
    outdoorAmbient: [96, 84, 92],
    environmentDiffuseScale: 0.5,
    exposureCompensation: 0.05,
    fogColor: [214, 186, 176],
    fogStart: 250,
    fogEnd: 1300,
    atmosphere: {
      density: 0.3,
      haze: 2.8,
      glare: 0.45,
      offset: 0.3,
      color: [232, 196, 178],
      decay: [150, 120, 120],
    },
  },
  overcast: {
    clockTime: 12.5,
    brightness: 1.5,
    ambient: [96, 98, 104],
    outdoorAmbient: [118, 120, 126],
    environmentDiffuseScale: 0.85,
    exposureCompensation: -0.05,
    fogColor: [178, 182, 188],
    fogStart: 150,
    fogEnd: 850,
    atmosphere: {
      density: 0.42,
      haze: 3.2,
      glare: 0,
      offset: 0,
      color: [190, 194, 200],
      decay: [140, 144, 150],
    },
  },
  dusk: {
    clockTime: 18.7,
    brightness: 1.7,
    ambient: [44, 42, 56],
    outdoorAmbient: [76, 66, 74],
    environmentDiffuseScale: 0.4,
    exposureCompensation: 0,
    fogColor: [198, 160, 142],
    fogStart: 300,
    fogEnd: 1500,
    atmosphere: {
      density: 0.3,
      haze: 2.2,
      glare: 0.55,
      offset: 0.35,
      color: [238, 178, 140],
      decay: [170, 110, 100],
    },
  },
  night: {
    clockTime: 0.2,
    brightness: 0.7,
    ambient: [22, 26, 38],
    outdoorAmbient: [34, 40, 56],
    environmentDiffuseScale: 0.25,
    exposureCompensation: 0.1,
    fogColor: [70, 82, 104],
    fogStart: 120,
    fogEnd: 800,
    atmosphere: {
      density: 0.35,
      haze: 2,
      glare: 0.2,
      offset: 0,
      color: [120, 135, 165],
      decay: [60, 70, 95],
    },
  },
};

const LIGHTING_FIX = `
local args = __BLOXMIND_LIGHTING_ARGS__
${LUAU_JSON_ENCODER}
local lighting = game:GetService("Lighting")
local atmosphere = lighting:FindFirstChildOfClass("Atmosphere")
if not atmosphere then
  atmosphere = Instance.new("Atmosphere")
  atmosphere.Parent = lighting
end
local preset = args.preset
local applied = {}
local errors = {}
local function set(label, fn)
  local ok, err = pcall(fn)
  if ok then
    applied[label] = true
  else
    errors[label] = tostring(err)
  end
end
local function rgb(values)
  return Color3.fromRGB(values[1], values[2], values[3])
end
set("ClockTime", function() lighting.ClockTime = preset.clockTime end)
set("Brightness", function() lighting.Brightness = preset.brightness end)
set("Ambient", function() lighting.Ambient = rgb(preset.ambient) end)
set("OutdoorAmbient", function() lighting.OutdoorAmbient = rgb(preset.outdoorAmbient) end)
set("EnvironmentDiffuseScale", function() lighting.EnvironmentDiffuseScale = preset.environmentDiffuseScale end)
set("ExposureCompensation", function() lighting.ExposureCompensation = preset.exposureCompensation end)
set("FogColor", function() lighting.FogColor = rgb(preset.fogColor) end)
set("FogStart", function() lighting.FogStart = preset.fogStart end)
set("FogEnd", function() lighting.FogEnd = preset.fogEnd end)
local atmo = preset.atmosphere
set("Atmosphere.Density", function() atmosphere.Density = atmo.density end)
set("Atmosphere.Haze", function() atmosphere.Haze = atmo.haze end)
set("Atmosphere.Glare", function() atmosphere.Glare = atmo.glare end)
set("Atmosphere.Offset", function() atmosphere.Offset = atmo.offset end)
set("Atmosphere.Color", function() atmosphere.Color = rgb(atmo.color) end)
set("Atmosphere.Decay", function() atmosphere.Decay = rgb(atmo.decay) end)
local function readNumber(getter)
  local ok, value = pcall(getter)
  return ok and value or nil
end
return __bmJson({
  preset = args.name,
  applied = applied,
  errors = errors,
  readback = {
    clockTime = readNumber(function() return lighting.ClockTime end),
    brightness = readNumber(function() return lighting.Brightness end),
    fogEnd = readNumber(function() return lighting.FogEnd end),
    outdoorAmbient = tostring(lighting.OutdoorAmbient),
    atmosphereHaze = readNumber(function() return atmosphere.Haze end),
  },
})
`;

/** Removes explicit backdrop paths and (re)builds deterministic distant hill rings. */
const HORIZON_FIX = `
local args = __BLOXMIND_HORIZON_ARGS__
${LUAU_JSON_ENCODER}
${SCENE_RESOLVE_PATH}
local removed = {}
for _, path in ipairs(args.remove or {}) do
  local ok, instance = pcall(resolvePath, path)
  if ok and instance and instance ~= workspace and instance:IsDescendantOf(workspace) then
    removed[#removed + 1] = instance:GetFullName()
    instance:Destroy()
  end
end

local hillsCreated = 0
if args.hills then
  local folder = workspace:FindFirstChild("BloxMindHorizon")
  if not folder then
    folder = Instance.new("Folder")
    folder.Name = "BloxMindHorizon"
    folder.Parent = workspace
  end
  for _, child in ipairs(folder:GetChildren()) do
    if child.Name == "Hill" then child:Destroy() end
  end

  local rings
  if args.style == "alpine" then
    rings = {
      { count = 16, radiusMin = 950, radiusMax = 1150, widthMin = 240, widthMax = 380, heightMin = 190, heightMax = 300, topMin = 80, topMax = 170, shadeMin = 0.36, shadeMax = 0.48 },
      { count = 10, radiusMin = 1400, radiusMax = 1650, widthMin = 420, widthMax = 640, heightMin = 260, heightMax = 380, topMin = 120, topMax = 220, shadeMin = 0.52, shadeMax = 0.60 },
    }
  else
    rings = {
      { count = 14, radiusMin = 980, radiusMax = 1160, widthMin = 300, widthMax = 520, heightMin = 90, heightMax = 170, topMin = 34, topMax = 76, shadeMin = 0.38, shadeMax = 0.50 },
      { count = 10, radiusMin = 1450, radiusMax = 1700, widthMin = 480, widthMax = 740, heightMin = 130, heightMax = 220, topMin = 60, topMax = 115, shadeMin = 0.52, shadeMax = 0.60 },
    }
  end

  math.randomseed(20261209)
  local function rand(minimum, maximum)
    return minimum + math.random() * (maximum - minimum)
  end
  local centerX = args.center[1]
  local centerZ = args.center[2]
  for _, ring in ipairs(rings) do
    for index = 1, ring.count do
      local angle = (index / ring.count) * math.pi * 2 + rand(-0.11, 0.11)
      local radius = rand(ring.radiusMin, ring.radiusMax)
      local sizeY = rand(ring.heightMin, ring.heightMax)
      local topY = rand(ring.topMin, ring.topMax)
      local shade = rand(ring.shadeMin, ring.shadeMax)
      local hill = Instance.new("Part")
      hill.Shape = Enum.PartType.Ball
      hill.Name = "Hill"
      hill.Size = Vector3.new(rand(ring.widthMin, ring.widthMax), sizeY, rand(ring.widthMin, ring.widthMax))
      hill.Color = Color3.new(shade - 0.04, shade + 0.05, shade - 0.02)
      hill.Material = Enum.Material.SmoothPlastic
      hill.Anchored = true
      hill.CanCollide = false
      hill.CastShadow = false
      hill.Position = Vector3.new(centerX + math.cos(angle) * radius, topY - sizeY / 2, centerZ + math.sin(angle) * radius)
      hill.Parent = folder
      hillsCreated += 1
    end
  end
end

return __bmJson({
  removed = removed,
  hillsCreated = hillsCreated,
  style = args.style,
  center = args.center,
})
`;

/**
 * Adds a wedge roof over a model's bounding box, or seats parts that float above
 * the parts they overlap. Axis-aligned assumption: rotated models approximate.
 */
const ROOF_FIX = `
local args = __BLOXMIND_ROOF_ARGS__
${LUAU_JSON_ENCODER}
${SCENE_RESOLVE_PATH}
local model = resolvePath(args.model)
local parts = {}
for _, descendant in ipairs(model:GetDescendants()) do
  if descendant:IsA("BasePart") and not descendant:IsA("Terrain") then
    parts[#parts + 1] = descendant
  end
end
if #parts == 0 then error("Model has no parts: " .. args.model) end

local function minX(part) return part.Position.X - part.Size.X / 2 end
local function maxX(part) return part.Position.X + part.Size.X / 2 end
local function minZ(part) return part.Position.Z - part.Size.Z / 2 end
local function maxZ(part) return part.Position.Z + part.Size.Z / 2 end
local function topOf(part) return part.Position.Y + part.Size.Y / 2 end
local function bottomOf(part) return part.Position.Y - part.Size.Y / 2 end

if args.mode == "seat" then
  local seated = {}
  for _ = 1, 2 do
    local changed = false
    for _, part in ipairs(parts) do
      local bottom = bottomOf(part)
      if bottom > 0.6 then
        local supportTop = nil
        for _, other in ipairs(parts) do
          if other ~= part then
            local otherTop = topOf(other)
            if otherTop <= bottom + 0.05 and (supportTop == nil or otherTop > supportTop) then
              local overlapX = math.min(maxX(part), maxX(other)) - math.max(minX(part), minX(other))
              local overlapZ = math.min(maxZ(part), maxZ(other)) - math.max(minZ(part), minZ(other))
              if overlapX > 0.1 and overlapZ > 0.1 then
                supportTop = otherTop
              end
            end
          end
        end
        if supportTop ~= nil then
          local gap = bottom - supportTop
          if gap > 0.25 and gap < 80 then
            part.CFrame = part.CFrame - Vector3.new(0, gap, 0)
            seated[#seated + 1] = part.Name .. " dropped " .. string.format("%.2f", gap)
            changed = true
          end
        end
      end
    end
    if not changed then break end
  end
  return __bmJson({ mode = "seat", seated = seated, count = #seated })
end

-- Remove roofs from earlier runs first, or the bounding box below would
-- include them and each re-run would ratchet the new roof upward.
for _, child in ipairs(model:GetChildren()) do
  if string.sub(child.Name, 1, 12) == "BloxMindRoof" then child:Destroy() end
end

local bboxCFrame, bboxSize = model:GetBoundingBox()
local centerX = bboxCFrame.Position.X
local centerZ = bboxCFrame.Position.Z
local topY = bboxCFrame.Position.Y + bboxSize.Y / 2
local spanX = bboxSize.X + args.overhang * 2
local spanZ = bboxSize.Z + args.overhang * 2
local height = args.height
if height <= 0 then
  height = math.clamp(math.min(bboxSize.X, bboxSize.Z) * 0.32, 5, 22)
end
local material = Enum.Material.Slate
local okMaterial, parsedMaterial = pcall(function() return Enum.Material[args.material] end)
if okMaterial and parsedMaterial then material = parsedMaterial end
local color = Color3.fromRGB(args.color[1], args.color[2], args.color[3])

local created = {}
local function wedge(name, size, cframe)
  local part = Instance.new("WedgePart")
  part.Name = name
  part.Size = size
  part.CFrame = cframe
  part.Material = material
  part.Color = color
  part.Anchored = true
  part.Parent = model
  created[#created + 1] = name
end

local flip = CFrame.Angles(0, math.rad(180), 0)
local halfTurn = CFrame.Angles(0, math.rad(90), 0)
local negHalfTurn = CFrame.Angles(0, math.rad(-90), 0)
local midY = topY + height / 2

if spanX >= spanZ then
  local runZ = spanZ / 2
  wedge("BloxMindRoofSouth", Vector3.new(spanX, height, runZ), CFrame.new(centerX, midY, centerZ + runZ / 2) * flip)
  wedge("BloxMindRoofNorth", Vector3.new(spanX, height, runZ), CFrame.new(centerX, midY, centerZ - runZ / 2))
  if args.style == "hip" then
    wedge("BloxMindRoofEast", Vector3.new(spanZ, height, runZ), CFrame.new(centerX + spanX / 2 - runZ / 2, midY, centerZ) * negHalfTurn)
    wedge("BloxMindRoofWest", Vector3.new(spanZ, height, runZ), CFrame.new(centerX - spanX / 2 + runZ / 2, midY, centerZ) * halfTurn)
  end
else
  local runX = spanX / 2
  wedge("BloxMindRoofEast", Vector3.new(spanZ, height, runX), CFrame.new(centerX + runX / 2, midY, centerZ) * negHalfTurn)
  wedge("BloxMindRoofWest", Vector3.new(spanZ, height, runX), CFrame.new(centerX - runX / 2, midY, centerZ) * halfTurn)
  if args.style == "hip" then
    local runZ = spanZ / 2
    wedge("BloxMindRoofSouth", Vector3.new(spanX, height, runZ), CFrame.new(centerX, midY, centerZ + spanZ / 2 - runZ / 2) * flip)
    wedge("BloxMindRoofNorth", Vector3.new(spanX, height, runZ), CFrame.new(centerX, midY, centerZ - spanZ / 2 + runZ / 2))
  end
end

return __bmJson({
  mode = "add",
  style = args.style,
  footprint = { spanX, spanZ },
  topY = topY,
  height = height,
  created = created,
})
`;

function rgbTriple(value: unknown, fallback: [number, number, number]): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) return fallback;
  const numbers = value.map((channel) => Number(channel));
  if (!numbers.every((channel) => Number.isFinite(channel))) return fallback;
  return numbers.map(
    (channel) => Math.min(255, Math.max(0, Math.round(channel))),
  ) as [number, number, number];
}

function finiteNumber(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clampNumber(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function windowsArgs(args: Record<string, unknown>): Record<string, unknown> {
  return {
    scope: typeof args.scope === "string" && args.scope.trim() ? args.scope.trim() : "workspace",
    tint: rgbTriple(args.tint, [165, 195, 220]),
    transparency: clampNumber(finiteNumber(args.transparency, 0.22), 0, 0.9),
    reflectance: clampNumber(finiteNumber(args.reflectance, 0.55), 0, 1),
  };
}

function lightingArgs(args: Record<string, unknown>): Record<string, unknown> {
  const requested = typeof args.preset === "string" ? args.preset.trim() : "";
  const name = Object.prototype.hasOwnProperty.call(LIGHTING_PRESETS, requested)
    ? requested
    : "golden_hour";
  return { name, preset: LIGHTING_PRESETS[name] };
}

function horizonArgs(args: Record<string, unknown>): Record<string, unknown> {
  const remove = Array.isArray(args.remove)
    ? args.remove.filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )
    : [];
  const centerValue = Array.isArray(args.center) ? args.center : [];
  const center: [number, number] = [
    clampNumber(finiteNumber(centerValue[0], 0), -100000, 100000),
    clampNumber(finiteNumber(centerValue[1], 0), -100000, 100000),
  ];
  return {
    remove,
    center,
    hills: args.hills !== false,
    style: args.style === "alpine" ? "alpine" : "rolling",
  };
}

function roofArgs(args: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof args.model !== "string" || !args.model.trim()) return null;
  const material =
    typeof args.material === "string" && /^[A-Za-z]+$/.test(args.material.trim())
      ? args.material.trim()
      : "Slate";
  return {
    model: args.model.trim(),
    mode: args.mode === "seat" ? "seat" : "add",
    style: args.style === "hip" ? "hip" : "gable",
    height: clampNumber(finiteNumber(args.height, 0), 0, 200),
    material,
    color: rgbTriple(args.color, [77, 84, 94]),
    overhang: clampNumber(finiteNumber(args.overhang, 2), 0, 20),
  };
}

/** Runs one of the general scene-fix scripts and formats the result like geometry QA. */
async function runSceneTool(
  args: Record<string, unknown>,
  context: BloxMindToolContext,
  options: BloxMindToolCallOptions | undefined,
  template: string,
  placeholder: string,
  scriptArgs: Record<string, unknown>,
): Promise<CallToolResult> {
  const studio = await resolveStudio(args, context, options);
  const datamodel = resolveDatamodel(args);
  const script = template.replace(placeholder, luauValue(scriptArgs));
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

interface PolishEffects {
  bloom?: { intensity: number; size: number; threshold: number };
  colorCorrection?: {
    saturation: number;
    contrast: number;
    brightness: number;
    tint: [number, number, number];
  };
  depthOfField?: {
    enabled: boolean;
    focusDistance: number;
    inFocusRadius: number;
    nearIntensity: number;
    farIntensity: number;
  };
  sunRays?: { intensity: number; spread: number };
}

/** Genre looks bundling a lighting preset with post-effects. */
const POLISH_PRESETS: Record<string, { lighting: string; effects: PolishEffects }> = {
  cozy_village: {
    lighting: "golden_hour",
    effects: {
      bloom: { intensity: 0.35, size: 24, threshold: 0.85 },
      colorCorrection: { saturation: 1.08, contrast: 1.05, brightness: 0.02, tint: [255, 242, 220] },
      sunRays: { intensity: 0.08, spread: 0.6 },
    },
  },
  horror: {
    lighting: "night",
    effects: {
      bloom: { intensity: 0.15, size: 24, threshold: 0.9 },
      colorCorrection: { saturation: 0.55, contrast: 1.18, brightness: -0.04, tint: [200, 214, 255] },
      depthOfField: {
        enabled: true,
        focusDistance: 30,
        inFocusRadius: 18,
        nearIntensity: 0.35,
        farIntensity: 0.35,
      },
      sunRays: { intensity: 0.02, spread: 0.4 },
    },
  },
  scifi_neon: {
    lighting: "dusk",
    effects: {
      bloom: { intensity: 0.9, size: 32, threshold: 0.6 },
      colorCorrection: { saturation: 1.25, contrast: 1.12, brightness: 0, tint: [235, 250, 255] },
      sunRays: { intensity: 0.05, spread: 0.5 },
    },
  },
  racing_noon: {
    lighting: "midday",
    effects: {
      bloom: { intensity: 0.25, size: 24, threshold: 1 },
      colorCorrection: { saturation: 1.12, contrast: 1.08, brightness: 0.01, tint: [255, 255, 250] },
      sunRays: { intensity: 0.12, spread: 0.7 },
    },
  },
  fantasy_epic: {
    lighting: "dawn",
    effects: {
      bloom: { intensity: 0.5, size: 28, threshold: 0.8 },
      colorCorrection: { saturation: 1.15, contrast: 1.06, brightness: 0.01, tint: [255, 240, 214] },
      depthOfField: {
        enabled: true,
        focusDistance: 40,
        inFocusRadius: 24,
        nearIntensity: 0.15,
        farIntensity: 0.2,
      },
      sunRays: { intensity: 0.15, spread: 0.8 },
    },
  },
  minimal_day: {
    lighting: "midday",
    effects: {
      bloom: { intensity: 0.15, size: 24, threshold: 1 },
      colorCorrection: { saturation: 0.96, contrast: 1, brightness: 0, tint: [255, 255, 255] },
    },
  },
};

const POLISH_FIX = `
local args = __BLOXMIND_POLISH_ARGS__
${LUAU_JSON_ENCODER}
local lighting = game:GetService("Lighting")
local atmosphere = lighting:FindFirstChildOfClass("Atmosphere")
if not atmosphere then
  atmosphere = Instance.new("Atmosphere")
  atmosphere.Parent = lighting
end
local applied = {}
local errors = {}
local function set(label, fn)
  local ok, err = pcall(fn)
  if ok then
    applied[label] = true
  else
    errors[label] = tostring(err)
  end
end
local function rgb(values)
  return Color3.fromRGB(values[1], values[2], values[3])
end
local preset = args.lighting
set("ClockTime", function() lighting.ClockTime = preset.clockTime end)
set("Brightness", function() lighting.Brightness = preset.brightness end)
set("Ambient", function() lighting.Ambient = rgb(preset.ambient) end)
set("OutdoorAmbient", function() lighting.OutdoorAmbient = rgb(preset.outdoorAmbient) end)
set("EnvironmentDiffuseScale", function() lighting.EnvironmentDiffuseScale = preset.environmentDiffuseScale end)
set("ExposureCompensation", function() lighting.ExposureCompensation = preset.exposureCompensation end)
set("FogColor", function() lighting.FogColor = rgb(preset.fogColor) end)
set("FogStart", function() lighting.FogStart = preset.fogStart end)
set("FogEnd", function() lighting.FogEnd = preset.fogEnd end)
local atmo = preset.atmosphere
set("Atmosphere.Density", function() atmosphere.Density = atmo.density end)
set("Atmosphere.Haze", function() atmosphere.Haze = atmo.haze end)
set("Atmosphere.Glare", function() atmosphere.Glare = atmo.glare end)
set("Atmosphere.Offset", function() atmosphere.Offset = atmo.offset end)
set("Atmosphere.Color", function() atmosphere.Color = rgb(atmo.color) end)
set("Atmosphere.Decay", function() atmosphere.Decay = rgb(atmo.decay) end)

local function ensure(className)
  local existing = lighting:FindFirstChildOfClass(className)
  if existing then return existing end
  local created = Instance.new(className)
  created.Parent = lighting
  return created
end
-- Explicit property names: Roblox member lookup is case sensitive, and preset keys
-- are lower-case for readability.
local PROPERTY = {
  bloom = { intensity = "Intensity", size = "Size", threshold = "Threshold" },
  colorCorrection = {
    saturation = "Saturation",
    contrast = "Contrast",
    brightness = "Brightness",
    tint = "TintColor",
  },
  depthOfField = {
    enabled = "Enabled",
    focusDistance = "FocusDistance",
    inFocusRadius = "InFocusRadius",
    nearIntensity = "NearIntensity",
    farIntensity = "FarIntensity",
  },
  sunRays = { intensity = "Intensity", spread = "Spread" },
}
local function applyProps(label, instance, props, names)
  for key, value in pairs(props) do
    local name = names[key] or key
    set(label .. "." .. name, function()
      if type(value) == "table" then
        instance[name] = Color3.fromRGB(value[1], value[2], value[3])
      else
        instance[name] = value
      end
    end)
  end
end

local effects = args.effects
local bloom = lighting:FindFirstChildOfClass("BloomEffect")
if effects.bloom then
  bloom = bloom or ensure("BloomEffect")
  applyProps("Bloom", bloom, effects.bloom, PROPERTY.bloom)
elseif bloom then
  set("Bloom.Intensity", function() bloom.Intensity = 0 end)
end

local correction = lighting:FindFirstChildOfClass("ColorCorrectionEffect")
if effects.colorCorrection then
  correction = correction or ensure("ColorCorrectionEffect")
  applyProps("ColorCorrection", correction, effects.colorCorrection, PROPERTY.colorCorrection)
elseif correction then
  set("ColorCorrection.Reset", function()
    correction.Saturation = 1
    correction.Contrast = 0
    correction.Brightness = 0
    correction.TintColor = Color3.fromRGB(255, 255, 255)
  end)
end

local dof = lighting:FindFirstChildOfClass("DepthOfFieldEffect")
if effects.depthOfField then
  dof = dof or ensure("DepthOfFieldEffect")
  applyProps("DepthOfField", dof, effects.depthOfField, PROPERTY.depthOfField)
elseif dof then
  set("DepthOfField.Enabled", function() dof.Enabled = false end)
end

local sunRays = lighting:FindFirstChildOfClass("SunRaysEffect")
if effects.sunRays then
  sunRays = sunRays or ensure("SunRaysEffect")
  applyProps("SunRays", sunRays, effects.sunRays, PROPERTY.sunRays)
elseif sunRays then
  set("SunRays.Intensity", function() sunRays.Intensity = 0 end)
end

local function readNumber(getter)
  local ok, value = pcall(getter)
  return ok and value or nil
end
return __bmJson({
  preset = args.name,
  applied = applied,
  errors = errors,
  readback = {
    clockTime = readNumber(function() return lighting.ClockTime end),
    bloomIntensity = bloom and readNumber(function() return bloom.Intensity end) or nil,
    saturation = correction and readNumber(function() return correction.Saturation end) or nil,
    depthOfFieldEnabled = dof and readNumber(function() return dof.Enabled end) or nil,
  },
})
`;

/** Applies a material-name palette to imported MeshParts (glTF drops PBR colours). */
const MATERIALS_FIX = `
local args = __BLOXMIND_MATERIALS_ARGS__
${LUAU_JSON_ENCODER}
${SCENE_RESOLVE_PATH}
local scope = resolvePath(args.scope)
local counts = {}
for key in pairs(args.palette) do counts[key] = 0 end
local matched = 0
local unmatchedMeshParts = 0
local samples = {}
for _, instance in ipairs(scope:GetDescendants()) do
  if instance:IsA("MeshPart") then
    local key = nil
    if args.match == "name" and args.palette[instance.Name] then
      key = instance.Name
    end
    if not key then
      local suffix = string.match(instance.Name, "([^_]+)$")
      if suffix and args.palette[suffix] then key = suffix end
    end
    if not key then
      local materialName = string.gsub(tostring(instance.Material), "Enum%.Material%.", "")
      if args.palette[materialName] then key = materialName end
    end
    if key then
      local entry = args.palette[key]
      matched += 1
      counts[key] += 1
      if entry.color then
        instance.Color = Color3.fromRGB(entry.color[1], entry.color[2], entry.color[3])
      end
      if entry.material then
        local okMaterial, parsed = pcall(function() return Enum.Material[entry.material] end)
        if okMaterial and parsed then instance.Material = parsed end
      end
      if args.clearTextures then
        pcall(function() instance.TextureID = "" end)
      end
      if #samples < 5 then samples[#samples + 1] = instance:GetFullName() end
    else
      unmatchedMeshParts += 1
    end
  end
end
return __bmJson({
  matched = matched,
  unmatchedMeshParts = unmatchedMeshParts,
  counts = counts,
  clearTextures = args.clearTextures,
  samples = samples,
})
`;

function polishArgs(args: Record<string, unknown>): Record<string, unknown> {
  const requested = typeof args.preset === "string" ? args.preset.trim() : "";
  const name = Object.prototype.hasOwnProperty.call(POLISH_PRESETS, requested)
    ? requested
    : "cozy_village";
  const preset = POLISH_PRESETS[name];
  return { name, lighting: LIGHTING_PRESETS[preset.lighting], effects: preset.effects };
}

function materialsArgs(args: Record<string, unknown>): Record<string, unknown> {
  const raw =
    args.palette && typeof args.palette === "object" && !Array.isArray(args.palette)
      ? (args.palette as Record<string, unknown>)
      : {};
  const palette: Record<string, { color?: [number, number, number]; material?: string }> = {};
  for (const [key, value] of Object.entries(raw)) {
    const cleanKey = key.trim();
    if (!cleanKey || cleanKey.length > 64) continue;
    const entry =
      value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    const colorRaw = entry.color;
    const color =
      Array.isArray(colorRaw) &&
      colorRaw.length === 3 &&
      colorRaw.every((channel) => Number.isFinite(Number(channel)))
        ? rgbTriple(colorRaw, [255, 255, 255])
        : undefined;
    const material =
      typeof entry.material === "string" && /^[A-Za-z]+$/.test(entry.material.trim())
        ? entry.material.trim()
        : undefined;
    if (color || material) {
      palette[cleanKey] = {
        ...(color ? { color } : {}),
        ...(material ? { material } : {}),
      };
    }
  }
  return {
    scope: typeof args.scope === "string" && args.scope.trim() ? args.scope.trim() : "workspace",
    palette,
    match: args.match === "name" ? "name" : "suffix",
    clearTextures: args.clear_textures === true,
  };
}

/** Cloud-save checkpoint via Studio's save_place, with a sanitised stage label. */
async function checkpoint(
  args: Record<string, unknown>,
  context: BloxMindToolContext,
  options: BloxMindToolCallOptions | undefined,
): Promise<CallToolResult> {
  const studio = await resolveStudio(args, context, options);
  const rawLabel = typeof args.label === "string" ? args.label : "";
  const label = rawLabel
    .replace(/[^A-Za-z0-9 _-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  const notes = label ? `BloxMind checkpoint: ${label}` : "BloxMind checkpoint";
  const result = await context.callTool("save_place", { studio_id: studio, notes }, options);
  const error = mcpError(result);
  if (error) return errorResult(error);
  return textResult(
    JSON.stringify(
      { saved: true, notes, studio_id: studio, upstream: mcpData(result) ?? null },
      null,
      2,
    ),
  );
}

interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail" | "skip";
  detail: string;
  hint?: string;
}

/**
 * Health-probes the whole Studio path in one call: connection, plain execute_luau
 * (including the wedged-recording failure mode), capabilities the kernel needs,
 * kernel env + persistence, geometry QA, an undo/redo round-trip, and the upstream
 * tool catalog. Every probe is isolated: one failure is reported, never thrown.
 */
async function doctor(
  args: Record<string, unknown>,
  context: BloxMindToolContext,
  options: BloxMindToolCallOptions | undefined,
): Promise<CallToolResult> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, status: DoctorCheck["status"], detail: string, hint?: string) => {
    checks.push({ name, status, detail, ...(hint ? { hint } : {}) });
  };
  const truncate = (value: string, length = 180) =>
    value.length > length ? `${value.slice(0, length - 1)}…` : value;

  let studioDetail: Record<string, unknown> = {};
  let studio = "";
  let datamodel: "Edit" | "Server" | "Client" = "Edit";
  try {
    datamodel = resolveDatamodel(args);
    studio = await resolveStudio(args, context, options);
  } catch (cause) {
    add("studio", "fail", cause instanceof Error ? cause.message : String(cause), "Open the place in Roblox Studio, then retry.");
    return textResult(JSON.stringify({ ok: false, checks }, null, 2));
  }

  try {
    const listed = await context.callTool("list_roblox_studios", {}, options);
    const data = mcpData(listed);
    const rows =
      data && typeof data === "object" && Array.isArray((data as { studios?: unknown }).studios)
        ? ((data as { studios: Record<string, unknown>[] }).studios)
        : [];
    const match = rows.find(
      (row) => String(row.id ?? row.studio_id ?? row.studioId ?? "") === studio,
    );
    studioDetail = match
      ? {
          id: studio,
          name: match.name ?? match.place_name ?? match.placeName ?? null,
          placeId: match.placeId ?? null,
          mode: match.mode ?? null,
        }
      : { id: studio };
    add("studio", "pass", `${rows.length} Studio(s) connected; targeting ${studio}`);
  } catch (cause) {
    add("studio", "warn", `list_roblox_studios failed: ${truncate(cause instanceof Error ? cause.message : String(cause))}`);
    studioDetail = { id: studio };
  }

  const plainExecute = (code: string) =>
    context.callTool(
      "execute_luau",
      { studio_id: studio, datamodel_type: datamodel, code },
      options,
    );

  let executeHealthy = false;
  try {
    const probe = await plainExecute("return 1 + 1");
    const probeError = mcpError(probe);
    if (probeError) throw new Error(probeError);
    executeHealthy = true;
    add("execute_luau", "pass", `plain execute returned ${JSON.stringify(mcpData(probe))}`);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const wedged = /recording/i.test(message);
    add(
      "execute_luau",
      "fail",
      truncate(message),
      wedged
        ? "Studio's MCP plugin recording state is wedged: save the place, then restart Studio (it restores the open place automatically). Snippet code may still run, but every call reports an error until then."
        : "Check that Studio is in Edit mode and the MCP bridge is connected.",
    );
  }

  const caps = new Map<string, string>();
  if (executeHealthy) {
    try {
      const probe = await plainExecute(`
local lines = {}
local function add(key, value) lines[#lines + 1] = key .. "=" .. tostring(value) end
add("game", game ~= nil)
add("workspace", workspace ~= nil)
add("loadstring", type(loadstring))
add("setfenv", type(setfenv))
local history = game:GetService("ChangeHistoryService")
local okRecording, recording = pcall(function() return history:IsRecordingInProgress() end)
add("recordingInProgress", okRecording and recording or ("err:" .. tostring(recording)))
local okUndo, canUndo = pcall(function() return history:GetCanUndo() end)
add("canUndo", okUndo and canUndo or ("err:" .. tostring(canUndo)))
local serverStorage = game:GetService("ServerStorage")
local testModule = Instance.new("ModuleScript")
testModule.Name = "BloxMindDoctorRequireProbe"
testModule.Source = "return 42"
testModule.Parent = serverStorage
local okRequire, requireResult = pcall(function() return require(testModule) end)
testModule:Destroy()
add("requireModuleScript", okRequire and requireResult or ("err:" .. tostring(requireResult)))
local lighting = game:GetService("Lighting")
local okClock, clockTime = pcall(function() return lighting.ClockTime end)
add("lightingRead", okClock and clockTime or ("err:" .. tostring(clockTime)))
local okWrite, writeError = pcall(function() lighting.Brightness = lighting.Brightness end)
add("lightingWrite", okWrite and "ok" or ("err:" .. tostring(writeError)))
return table.concat(lines, "\\n")
`);
      const probeError = mcpError(probe);
      if (probeError) throw new Error(probeError);
      const textData = mcpData(probe);
      if (typeof textData === "string") {
        for (const line of textData.split("\n")) {
          const separator = line.indexOf("=");
          if (separator > 0) caps.set(line.slice(0, separator), line.slice(separator + 1));
        }
      }
    } catch (cause) {
      add("capabilities", "fail", truncate(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  if (caps.size > 0) {
    if (caps.get("game") === "true" && caps.get("workspace") === "true") {
      add("host_globals", "pass", "game and workspace are present in execute_luau");
    } else {
      add("host_globals", "fail", `game=${caps.get("game") ?? "?"}, workspace=${caps.get("workspace") ?? "?"}`);
    }
    if (caps.get("loadstring") === "function" && caps.get("setfenv") === "function") {
      add("kernel_runtime", "pass", "loadstring/setfenv available");
    } else {
      add("kernel_runtime", "warn", `loadstring=${caps.get("loadstring") ?? "?"}, setfenv=${caps.get("setfenv") ?? "?"}; persistent kernel will fall back to stateless runs`);
    }
    if (caps.get("requireModuleScript") === "42") {
      add("require_module", "pass", "require(ModuleScript in ServerStorage) works");
    } else {
      add("require_module", "fail", `require probe: ${caps.get("requireModuleScript") ?? "?"}`, "The persistent kernel cannot load its module in this Studio build/session; bloxmind_luau will run stateless.");
    }
    const recording = caps.get("recordingInProgress") ?? "?";
    if (recording === "true" || recording === "false") {
      add("change_history", "pass", `recordingInProgress=${recording}, canUndo=${caps.get("canUndo") ?? "?"}`);
    } else {
      add("change_history", "warn", `ChangeHistoryService probe: ${recording}`);
    }
    if (caps.get("lightingWrite") === "ok") {
      add("lighting", "pass", `ClockTime read ok (${caps.get("lightingRead") ?? "?"}), writes allowed`);
    } else {
      add("lighting", "warn", `lightingRead=${caps.get("lightingRead") ?? "?"}, lightingWrite=${caps.get("lightingWrite") ?? "?"}; bloxmind_lighting may be blocked`);
    }
  } else if (executeHealthy) {
    add("capabilities", "fail", "capability probe returned no parseable results");
  } else {
    add("capabilities", "skip", "skipped because execute_luau is unhealthy");
  }

  if (executeHealthy) {
    try {
      const probe = await plainExecute(`
local ss = game:GetService("ServerStorage")
local folder = ss:FindFirstChild("BloxMindTools")
local kernel = folder and folder:FindFirstChild("LuauKernel")
if not kernel then return "absent" end
if not kernel:IsA("ModuleScript") then return "conflict" end
return tostring(kernel:GetAttribute("BloxMindKernelVersion"))
`);
      const probeError = mcpError(probe);
      if (probeError) throw new Error(probeError);
      const version = String(mcpData(probe) ?? "unknown");
      if (version === KERNEL_VERSION) {
        add("kernel_version", "pass", `kernel module v${KERNEL_VERSION} installed`);
      } else if (version === "absent") {
        add("kernel_version", "warn", "no kernel module yet; it is created on the first bloxmind_luau call");
      } else if (version === "conflict") {
        add("kernel_version", "fail", "ServerStorage.BloxMindTools.LuauKernel is not a ModuleScript", "Rename or delete that instance so the kernel can install.");
      } else {
        add("kernel_version", "warn", `kernel module v${version} installed, v${KERNEL_VERSION} expected; it auto-recreates on the next bloxmind_luau call`);
      }
    } catch (cause) {
      add("kernel_version", "warn", truncate(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  let kernelHealthy = false;
  const parseKernelResult = (result: CallToolResult): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(textOf(result)) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  if (executeHealthy) {
    try {
      const envResult = await executeWithKernel(
        context,
        studio,
        datamodel,
        '__bloxmindDoctorMarker = 12345\nreturn { game and game.ClassName or "nil", workspace and workspace.Name or "nil", type(pcall), type(Instance), type(Vector3) }',
        false,
        options,
        false,
      );
      const env = parseKernelResult(envResult);
      const values = Array.isArray(env?.result) ? (env.result as unknown[]) : [];
      const envOk = env?.ok === true && env?.mode === "persistent";
      if (envOk && values[0] === "DataModel" && values[1] === "Workspace" && values[2] === "function") {
        kernelHealthy = true;
        add("kernel_env", "pass", `game/workspace/pcall/Instance/Vector3 resolve (${values.map(String).join(", ")})`);
      } else {
        add(
          "kernel_env",
          "fail",
          truncate(
            typeof env?.error === "string"
              ? env.error
              : `mode=${String(env?.mode ?? "?")}, result=${JSON.stringify(env?.result ?? null)}`,
          ),
          typeof env?.note === "string" ? env.note : undefined,
        );
      }

      if (kernelHealthy) {
        const readResult = await executeWithKernel(
          context,
          studio,
          datamodel,
          "return __bloxmindDoctorMarker",
          false,
          options,
          false,
        );
        const readBack = parseKernelResult(readResult);
        if (readBack?.result === 12345) {
          add("kernel_persistence", "pass", "variable set in one call read back in the next");
        } else {
          kernelHealthy = false;
          add("kernel_persistence", "fail", `marker read back as ${JSON.stringify(readBack?.result ?? null)} instead of 12345`);
        }
      }
    } catch (cause) {
      add("kernel_env", "fail", truncate(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  try {
    const qaArgs = geometryArgs({ scope: "ServerStorage.BloxMindTools", checks: ["overlaps"], max_pairs: 1 });
    const qaScript = GEOMETRY_AUDIT.replace("__BLOXMIND_GEOMETRY_ARGS__", luauValue(qaArgs));
    const qaResult = await plainExecute(qaScript);
    const qaError = mcpError(qaResult);
    if (qaError) throw new Error(qaError);
    const qaData = mcpData(qaResult);
    const partCount =
      qaData && typeof qaData === "object" ? (qaData as { part_count?: unknown }).part_count : undefined;
    add("geometry_qa", "pass", `audit ran (probe scope part_count=${JSON.stringify(partCount ?? "?")})`);
  } catch (cause) {
    add("geometry_qa", "fail", truncate(cause instanceof Error ? cause.message : String(cause)));
  }

  const wantRoundtrip = args.roundtrip !== false;
  if (!wantRoundtrip) {
    add("undo_redo_roundtrip", "skip", "roundtrip:false passed");
  } else if (!kernelHealthy) {
    add("undo_redo_roundtrip", "skip", "skipped until the kernel is healthy");
  } else {
    const probeCalls = async (code: string) =>
      parseKernelResult(
        await executeWithKernel(context, studio, datamodel, code, false, options, false),
      );
    try {
      const existing = await probeCalls(
        'local p = game:GetService("ServerStorage"):FindFirstChild("BloxMindDoctorProbePart")\nif p then p:Destroy() end\nreturn "pre-cleaned"',
      );
      void existing;
      const created = await executeWithKernel(
        context,
        studio,
        datamodel,
        'local probe = Instance.new("Part")\nprobe.Name = "BloxMindDoctorProbePart"\nprobe.Anchored = true\nprobe.Parent = game:GetService("ServerStorage")\nreturn "created"',
        false,
        options,
        true,
      );
      const createdBody = parseKernelResult(created);
      if (createdBody?.ok !== true) throw new Error(`probe creation failed: ${String(createdBody?.error ?? "unknown")}`);

      const undoResult = await undoRedo({ ...args, steps: 1 }, context, options, "undo");
      const undoBody = (() => {
        try {
          return JSON.parse(textOf(undoResult)) as Record<string, unknown>;
        } catch {
          return null;
        }
      })();
      const afterUndo = await probeCalls(
        'return game:GetService("ServerStorage"):FindFirstChild("BloxMindDoctorProbePart") ~= nil',
      );
      if (undoBody?.ok !== true || afterUndo?.result !== false) {
        throw new Error(
          `after undo: undone=${JSON.stringify(undoBody?.undone ?? null)}, probePresent=${JSON.stringify(afterUndo?.result ?? null)}`,
        );
      }
      if (undoBody?.redo_available !== 1) {
        throw new Error(`undo did not queue a replayable redo (redo_available=${JSON.stringify(undoBody?.redo_available ?? null)})`);
      }

      const redoResult = await undoRedo({ ...args, steps: 1 }, context, options, "redo");
      const redoBody = (() => {
        try {
          return JSON.parse(textOf(redoResult)) as Record<string, unknown>;
        } catch {
          return null;
        }
      })();
      const afterRedo = await probeCalls(
        'return game:GetService("ServerStorage"):FindFirstChild("BloxMindDoctorProbePart") ~= nil',
      );
      if (redoBody?.ok !== true || afterRedo?.result !== true) {
        throw new Error(
          `after redo: ok=${JSON.stringify(redoBody?.ok ?? null)}, probePresent=${JSON.stringify(afterRedo?.result ?? null)}`,
        );
      }
      add("undo_redo_roundtrip", "pass", "created a probe part, undid it, replayed it with redo, verified both states");
    } catch (cause) {
      add("undo_redo_roundtrip", "fail", truncate(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      await probeCalls(
        'local p = game:GetService("ServerStorage"):FindFirstChild("BloxMindDoctorProbePart")\nif p then p:Destroy() end\nreturn "cleaned"',
      ).catch(() => null);
    }
  }

  try {
    const tools = await context.listTools();
    const names = new Set(tools.map((tool) => tool.name));
    const expected = ["execute_luau", "list_roblox_studios", "search_game_tree", "save_place", "multi_edit", "wait_job_finished"];
    const missing = expected.filter((name) => !names.has(name));
    if (missing.length === 0) {
      add("upstream_tools", "pass", `${tools.length} tools connected, core set present`);
    } else {
      add("upstream_tools", "warn", `${tools.length} tools connected; missing core tools: ${missing.join(", ")}`);
    }
  } catch (cause) {
    add("upstream_tools", "warn", truncate(cause instanceof Error ? cause.message : String(cause)));
  }

  const passed = checks.filter((check) => check.status === "pass").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  const failed = checks.filter((check) => check.status === "fail").length;
  const skipped = checks.filter((check) => check.status === "skip").length;
  return textResult(
    JSON.stringify(
      {
        ok: failed === 0,
        studio: studioDetail,
        datamodel_type: datamodel,
        summary: `${passed} passed, ${warnings} warnings, ${failed} failed, ${skipped} skipped`,
        checks,
      },
      null,
      2,
    ),
  );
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
    name: "bloxmind_windows",
    description:
      "Retint every glass/window part under a scope so windows stop reading as black holes: matches Glass-material parts and parts named *window*/*glass*, skips fully transparent debug parts, and sets tint, transparency and reflectance in one pass. Use after importing buildings from any generator (Blender, kit, procedural) or when glazing looks flat black.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description: 'Dot path to retint under, such as "workspace" or "workspace.City". Defaults to workspace.',
        },
        tint: {
          type: "array",
          items: { type: "number" },
          description: "Glass tint as [r, g, b] in 0-255. Defaults to pale sky blue [165, 195, 220].",
        },
        transparency: {
          type: "number",
          description: "Glass transparency 0-0.9 (default 0.22).",
        },
        reflectance: {
          type: "number",
          description: "Glass reflectance 0-1 (default 0.55); higher reflects the sky more.",
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to retint in. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_lighting",
    description:
      "Apply a named lighting mood to any map (golden_hour, midday, dawn, overcast, dusk, night): sets ClockTime, brightness, ambient, fog and Atmosphere in one pass and reads the result back. Use to fix flat or wrong-mood lighting instead of hand-setting a dozen properties. golden_hour is the tested default.",
    inputSchema: {
      type: "object",
      properties: {
        preset: {
          type: "string",
          enum: ["golden_hour", "midday", "dawn", "overcast", "dusk", "night"],
          description: 'Lighting mood to apply. Defaults to "golden_hour".',
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to relight. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_horizon",
    description:
      "Replace cardboard backdrop scenery with smooth distant hills: destroys only the explicit backdrop paths you list (scan the tree first for skyline/ridge/backdrop meshes), then builds deterministic rolling or alpine hill rings in Workspace.BloxMindHorizon around a centre point. Re-running replaces its own previous hills; it never touches scenery you did not list.",
    inputSchema: {
      type: "object",
      properties: {
        remove: {
          type: "array",
          items: { type: "string" },
          description: "Workspace dot paths of backdrop models/parts to destroy, e.g. [\"workspace.Horizon.D_RidgeNear\"]. Empty (default) removes nothing.",
        },
        center: {
          type: "array",
          items: { type: "number" },
          description: "Hill-ring centre as [x, z] in studs. Defaults to [0, 0] (the usual map centre).",
        },
        hills: {
          type: "boolean",
          description: "Build the hill rings (default true). Set false to only remove listed backdrops.",
        },
        style: {
          type: "string",
          enum: ["rolling", "alpine"],
          description: 'Hill silhouette: low rolling domes, or taller alpine peaks. Defaults to "rolling".',
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to rebuild the horizon in. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_roof",
    description:
      "Add or repair roofs on any building model. mode=add builds a gable or hip wedge roof over the model's bounding box (ridge along the long axis, sits on the current top). mode=seat drops detached roof chunks that float above the parts they overlap back onto their support — the classic broken-export floating pyramid. The model is treated as axis-aligned; scope the call to one building.",
    inputSchema: {
      type: "object",
      properties: {
        model: {
          type: "string",
          description:
            'Dot path to the building model, such as "workspace.City.Landmarks.B_TownHall". Required.',
        },
        mode: {
          type: "string",
          enum: ["add", "seat"],
          description: 'Defaults to "add". Use "seat" to drop floating roof chunks onto their support.',
        },
        style: {
          type: "string",
          enum: ["gable", "hip"],
          description: 'Roof shape for mode=add. Defaults to "gable".',
        },
        height: {
          type: "number",
          description: "Roof height in studs (default 0 = auto, about a third of the shorter footprint side).",
        },
        material: {
          type: "string",
          description: 'Roblox material name for the roof, e.g. "Slate", "WoodPlanks", "Metal". Defaults to "Slate".',
        },
        color: {
          type: "array",
          items: { type: "number" },
          description: "Roof colour as [r, g, b] in 0-255. Defaults to slate grey [77, 84, 94].",
        },
        overhang: {
          type: "number",
          description: "How far the eaves extend past the walls, in studs (default 2).",
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model the building is in. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_polish",
    description:
      "Apply a genre polish bundle to any map: a lighting mood plus post-effects (Bloom, ColorCorrection, DepthOfField, SunRays) in one pass — cozy_village, horror, scifi_neon, racing_noon, fantasy_epic, minimal_day. Effects from a previous polish that the new preset does not use are neutralised, and the applied values are read back. Use to finish a scene's look instead of hand-tuning Lighting children.",
    inputSchema: {
      type: "object",
      properties: {
        preset: {
          type: "string",
          enum: ["cozy_village", "horror", "scifi_neon", "racing_noon", "fantasy_epic", "minimal_day"],
          description: 'Genre look to apply. Defaults to "cozy_village".',
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to polish. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_materials",
    description:
      "Apply a material palette to imported MeshParts whose colours the glTF importer dropped. Each MeshPart is matched by full name, by the suffix after its last underscore (kit convention: B_House_GLASS, B_House_CREAM), or by its current material name; matching parts get the palette colour and/or Roblox material. Use after any Blender/fbx/glTF import to restore intended colours per category without hand-written token maps.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description: 'Dot path to work under, such as "workspace" or "workspace.City". Defaults to workspace.',
        },
        palette: {
          type: "object",
          description:
            'Map of match key to {color: [r,g,b] 0-255, material: "Plaster"|"Glass"|...}. Keys match part-name suffixes by default, e.g. {"GLASS": {"color": [165,195,220], "material": "Glass"}, "CREAM": {"color": [240,228,200]}}.',
        },
        match: {
          type: "string",
          enum: ["suffix", "name"],
          description:
            'How palette keys match part names: "suffix" (after last underscore, default) or exact full name. Current material name is always tried last.',
        },
        clear_textures: {
          type: "boolean",
          description: "Also clear MeshPart TextureID on matched parts so flat palette colours show instead of baked dark textures (default false).",
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to retint in. Defaults to "Edit".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_checkpoint",
    description:
      "Save the place to the cloud as a labelled checkpoint (Studio version history) before a destructive or experimental stage. Undo only survives the current Studio session; checkpoints survive restarts and give you a named restore point. Pair with bloxmind_undo: checkpoint first, build, undo if the stage fails.",
    inputSchema: {
      type: "object",
      properties: {
        label: {
          type: "string",
          description: 'Short stage label for the save note, e.g. "before town hall rebuild". ASCII letters/digits/spaces/dashes are kept (max 60 chars).',
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloxmind_doctor",
    description:
      "Health-probe the whole Studio path in one call: connection, plain execute_luau (including the wedged-recording failure), the capabilities the kernel needs (require, loadstring/setfenv, Lighting writes), kernel env and persistence, geometry QA, an undo/redo round-trip on a temporary probe part, and the upstream tool catalog. Run it when Studio calls fail mysteriously or a build stage misbehaves — it names the broken layer and the recovery instead of making you guess. The round-trip probe is net-neutral (create, undo, redo, verify, destroy); pass roundtrip=false for a read-only check.",
    inputSchema: {
      type: "object",
      properties: {
        roundtrip: {
          type: "boolean",
          description: "Run the undo/redo round-trip probe (default true). Set false for a read-only check.",
        },
        studio_id: { type: "string", description: "Target Studio. Omit when only one is open." },
        datamodel_type: {
          type: "string",
          enum: ["Edit", "Server", "Client"],
          description: 'Which data model to probe. Defaults to "Edit".',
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
    case "bloxmind_windows":
      return runSceneTool(args, context, options, WINDOWS_FIX, "__BLOXMIND_WINDOWS_ARGS__", windowsArgs(args));
    case "bloxmind_lighting":
      return runSceneTool(
        args,
        context,
        options,
        LIGHTING_FIX,
        "__BLOXMIND_LIGHTING_ARGS__",
        lightingArgs(args),
      );
    case "bloxmind_horizon":
      return runSceneTool(
        args,
        context,
        options,
        HORIZON_FIX,
        "__BLOXMIND_HORIZON_ARGS__",
        horizonArgs(args),
      );
    case "bloxmind_roof": {
      const scriptArgs = roofArgs(args);
      if (!scriptArgs) {
        return errorResult(
          'Pass model, the dot path to the building model, e.g. "workspace.City.Landmarks.B_TownHall".',
        );
      }
      return runSceneTool(args, context, options, ROOF_FIX, "__BLOXMIND_ROOF_ARGS__", scriptArgs);
    }
    case "bloxmind_polish":
      return runSceneTool(
        args,
        context,
        options,
        POLISH_FIX,
        "__BLOXMIND_POLISH_ARGS__",
        polishArgs(args),
      );
    case "bloxmind_materials":
      return runSceneTool(
        args,
        context,
        options,
        MATERIALS_FIX,
        "__BLOXMIND_MATERIALS_ARGS__",
        materialsArgs(args),
      );
    case "bloxmind_checkpoint":
      return checkpoint(args, context, options);
    case "bloxmind_doctor":
      return doctor(args, context, options);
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
