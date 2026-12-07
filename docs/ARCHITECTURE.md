# BloxMind architecture and repository roles

This document is the canonical statement of which repository owns what. It exists
because the four repositories previously described an integration that was never
implemented, and carried divergent copies of the same security-sensitive services.

## Roles

| Repository | Role | Runtime |
|---|---|---|
| `bloxmind-desktop` | **The product.** Electron shell, React UI, OpenCode lifecycle, Studio MCP broker, checkpoints, generated-program runtime. **Single source of truth** for shipped runtime code. | Local desktop, local OpenCode 2.x, local Roblox Studio |
| `bloxmind-mcp-server` | Standalone distribution of the Studio MCP broker, for CLI/CI/other hosts. Derived from the desktop's implementation. | Loopback HTTP + stdio to `StudioMCP.exe` |
| `bloxmind-core-engine` | Optional, stateless relay: bearer-token auth + reverse proxy to a private OpenCode 2.x instance. | Hosted container, unused by the desktop |
| `website` | Static marketing site. | Static export |

**Default deployment is local-only.** No cloud AI, no paid service, and no
network hop is required for the product to work. The Core Engine is opt-in and is
not called by the desktop.

## Request lifecycle (the only path the product uses)

```
Chat input
  → useSendMessage → POST /session/:id/prompt-async
  → 127.0.0.1:<port>  (per-launch Basic credentials)
  → OpenCode 2.x binary (SHA-256 verified, env-whitelisted, XDG-isolated)
       config: ~/BloxMind/.opencode/config/opencode/opencode.json   (OC2 schema)
       agent: "studio"
  → MCP remote server "roblox-studio" → 127.0.0.1:<port>/mcp  (per-launch Bearer)
  → StudioMCP.exe (stdio) → Roblox Studio
  ← SSE GET /event → sseDispatch → React Query cache
```

## Canonical map and derivation

| Concern | Canonical file | Imported by |
|---|---|---|
| Studio broker, helper discovery, workspace folders | `bloxmind-desktop/packages/studio-bridge/src/*` | desktop (via its Effect adapter) and `bloxmind-mcp-server` (via re-exports) |
| Desktop Effect adapter (IPC-facing services) | `bloxmind-desktop/electron/services/StudioMcpBroker.ts` | `electron/main.ts`, `OpenCode.ts`, `GeneratedProgramRuntime.ts` |
| OpenCode lifecycle | `bloxmind-desktop/electron/services/OpenCode*.ts` | — |
| OpenCode config schema | `bloxmind-desktop/electron/opencodeConfig.ts` (OC2) | — |
| Checkpoints / program runtime | `bloxmind-desktop/electron/services/*` | — |

### The shared package

`packages/studio-bridge` is a pnpm workspace package (`@bloxmind/studio-bridge`)
with one framework-free implementation of the broker and the Studio helper
lookup. It owns every security guard: per-launch bearer token, loopback bind,
DNS-rebinding `Host` check, 4 MB body cap, 32-session cap, and refusing sessions
until Studio's helper is reachable.

- **Desktop** depends on it with `workspace:*` and keeps
  `electron/services/StudioMcpBroker.ts` as a thin **Effect** adapter: the
  `StudioMcpBroker` tag, the startup retry `Schedule`, the tagged errors and the
  IPC/status surface the renderer and its tests already use. Behaviour and the
  public imports are unchanged; the adapter contains no broker logic.
- **MCP server** depends on it with `file:../bloxmind-desktop/packages/studio-bridge`
  and re-exports it from `src/StudioMcpBroker.ts`, `src/studioMcpHelper.ts`,
  `src/workspaceFolders.ts` and `src/types/studio.ts`, so its tests and CLI keep
their import paths.
- Both build the package first (`pnpm build:bridge`, also wired into
  `dev`, `build`, `test` and `typecheck`), so the exported `dist/` is always
  current.

Cross-repository note: the MCP server needs the desktop checkout beside it. Its
CI checks both repositories out side by side.

## Phase 1 changes (this repository)

- No runtime change to the shipping app was made. Provider/model selection, free
  models, custom providers, chat, Studio integration and checkpoints are untouched.
- `docs/ARCHITECTURE.md` added (this file).
- The Studio MCP per-tool timeout is **not** changed: OpenCode 2.x's support for a
  per-server `timeout` key could not be verified from the installed packages, and
  an unsupported key would break config validation. It requires a verification
  spike against a real engine before any change.

## Phase 2 changes (this repository)

- Added the `packages/studio-bridge` workspace package and moved the broker,
  Studio helper discovery, workspace folder creation and helper command out of
  `electron/` into it. The desktop now imports one implementation instead of
  carrying a copy that could drift from the standalone server.
- `electron/services/StudioMcpBroker.ts` is now an Effect adapter over the
  package. Its exports, behaviour, IPC surface and startup schedule are
  unchanged, and the app's existing tests were not modified.
- `electron/studioMcpHelper.ts`, `electron/workspaceFolders.ts` and the Studio
  command helpers in `electron/opencodeConfig.ts` are re-exports, so every
  existing import path still resolves.

## Non-goals

- Cloud-first AI, mandatory accounts, or paid services.
- Replacing OpenCode as the execution engine.
- Changing the user-facing provider/model experience.
