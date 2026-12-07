import type { StudioMcpStatus } from "./types.js";

/**
 * Errors are plain classes with object constructors so both hosts can share one
 * set. Hosts that tag their errors (the desktop uses Effect's Data.TaggedError)
 * keep working: classification matches on the tag as well as the prototype.
 */
abstract class StudioBridgeError extends Error {
  readonly _tag: string = "StudioBridgeError";

  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = new.target.name;
  }
}

export class StudioMcpBrokerError extends StudioBridgeError {
  override readonly _tag = "StudioMcpBrokerError";
}

/** Studio's MCP helper isn't installed where Studio puts it. */
export class StudioMcpNotInstalledError extends StudioBridgeError {
  override readonly _tag = "StudioMcpNotInstalledError";
}

/**
 * Studio has set up MCP (its mcp.bat is there) but StudioMCP.exe isn't anywhere we know of, as
 * after an update that hasn't finished. The message names the folders searched.
 */
export class StudioMcpHelperMissingError extends StudioBridgeError {
  override readonly _tag = "StudioMcpHelperMissingError";
}

/** The helper started but the MCP connection failed. Carries its stderr and exit status. */
export class StudioMcpConnectError extends StudioBridgeError {
  override readonly _tag = "StudioMcpConnectError";
}

export type StudioMcpStartFailureReason = "not_installed" | "helper_missing" | "closed";

export class StudioMcpStartFailure extends StudioBridgeError {
  override readonly _tag = "StudioMcpStartFailure";
  readonly reason: StudioMcpStartFailureReason;

  constructor(reason: StudioMcpStartFailureReason, cause?: unknown) {
    super(`Studio MCP start failed (${reason})`, cause);
    this.reason = reason;
  }
}

/** Accepts both this package's classes and a host's tagged equivalents. */
function tagOf(cause: unknown): string | undefined {
  if (cause !== null && typeof cause === "object" && "_tag" in cause) {
    const tag = (cause as { _tag?: unknown })._tag;
    return typeof tag === "string" ? tag : undefined;
  }
  return undefined;
}

export function classifyStudioMcpStartFailure(cause: unknown): StudioMcpStartFailureReason {
  if (
    cause instanceof StudioMcpNotInstalledError ||
    tagOf(cause) === "StudioMcpNotInstalledError"
  ) {
    return "not_installed";
  }
  if (
    cause instanceof StudioMcpHelperMissingError ||
    tagOf(cause) === "StudioMcpHelperMissingError"
  ) {
    return "helper_missing";
  }
  // A spawn ENOENT means the helper command itself doesn't exist.
  if (cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT") {
    return "not_installed";
  }
  return "closed";
}

/** Says what to do about a missing helper, and where it was looked for. */
export function describeMissingHelper(searched: readonly string[]): string {
  const where = searched.length > 0 ? ` Searched: ${searched.join("; ")}` : "";
  return `Roblox Studio's MCP helper (StudioMCP.exe) is missing. Open Roblox Studio once so it installs its MCP helper, or update Studio.${where}`;
}

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export function describeConnectFailure(
  cause: unknown,
  exit: ProcessExit | undefined,
  stderr: string,
  helperSource: string | null = null,
): string {
  const details: string[] = [];
  // Which way the Windows helper was found. Never a path, since this goes into error reports.
  if (helperSource) details.push(`helper_source: ${helperSource}`);
  if (exit?.code != null) details.push(`exit code ${exit.code}`);
  if (exit?.signal) details.push(`signal ${exit.signal}`);
  const trimmed = stderr.trim().replace(/\s+/g, " ");
  if (trimmed) details.push(`stderr: ${trimmed}`);
  const message = cause instanceof Error ? cause.message : String(cause);
  return details.length > 0 ? `${message} (${details.join(", ")})` : message;
}

/** The status a failed start leaves behind, for hosts that show it in a setup screen. */
export function stateForFailure(cause: unknown): StudioMcpStatus["state"] {
  const reason = classifyStudioMcpStartFailure(cause);
  // Keep a helper Studio set up but hasn't finished starting distinct from one that stopped, so
  // the setup screen can tell someone to open Studio rather than reinstall it.
  return reason === "closed" ? "unavailable" : reason;
}
