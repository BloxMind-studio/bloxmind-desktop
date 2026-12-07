/**
 * Studio MCP helper discovery now lives in `@bloxmind/studio-bridge`, shared with
 * `bloxmind-mcp-server`. This module stays as the desktop's import path so the
 * app and its tests keep their existing surface.
 */
export {
  type StudioMcpHelper,
  type StudioMcpHelperProbe,
  type StudioMcpHelperSource,
  nodeStudioMcpHelperProbe,
  parseContentFolder,
  parseStudioMcpBatPath,
  resolveStudioMcpHelper,
} from "@bloxmind/studio-bridge";
