/**
 * `@bloxmind/studio-bridge` — the one Roblox Studio MCP bridge implementation.
 *
 * Consumed by:
 * - `bloxmind-desktop`, through a thin Effect adapter (`electron/services/StudioMcpBroker.ts`)
 *   that keeps the app's existing IPC and test surface unchanged.
 * - `bloxmind-mcp-server`, which re-exports this package as its broker.
 */

export * from "./bloxmindTools.js";
export * from "./broker.js";
export * from "./commands.js";
export * from "./errors.js";
export * from "./redact.js";
export * from "./studioMcpHelper.js";
export * from "./types.js";
export * from "./workspaceFolders.js";
