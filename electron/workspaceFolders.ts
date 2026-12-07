/**
 * Folder creation now lives in `@bloxmind/studio-bridge`, shared with
 * `bloxmind-mcp-server`. This module stays as the desktop's import path.
 */
export {
  type FolderFileSystem,
  ensureFolder,
  workspaceFailureReason,
} from "@bloxmind/studio-bridge";
