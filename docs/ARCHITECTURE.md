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

| Concern | Canonical file | Derived copies |
|---|---|---|
| Studio broker | `bloxmind-desktop/electron/services/StudioMcpBroker.ts` | `bloxmind-mcp-server/src/StudioMcpBroker.ts` |
| Studio helper discovery | `bloxmind-desktop/electron/studioMcpHelper.ts` | `bloxmind-mcp-server/src/studioMcpHelper.ts` |
| Workspace folder prep | `bloxmind-desktop/electron/workspaceFolders.ts` | `bloxmind-mcp-server/src/workspaceFolders.ts` |
| OpenCode lifecycle | `bloxmind-desktop/electron/services/OpenCode*.ts` | — (Core Engine no longer contains one) |
| OpenCode config schema | `bloxmind-desktop/electron/opencodeConfig.ts` (OC2) | — |
| Checkpoints / program runtime | `bloxmind-desktop/electron/services/*` | — (Core Engine copies removed) |

Derived files carry a `Derived from …` header. When the desktop changes a
security guard, the standalone copy must change with it; the standalone package's
tests assert the guards independently (token, Host, body cap, session cap).

**Target (Phase 2):** extract `packages/studio-bridge` and `packages/engine-runtime`
into a pnpm workspace and make both the desktop and the CLI import one
implementation, eliminating derivation entirely.

## Phase 1 changes (this repository)

- No runtime change to the shipping app was made. Provider/model selection, free
  models, custom providers, chat, Studio integration and checkpoints are untouched.
- `docs/ARCHITECTURE.md` added (this file).
- The Studio MCP per-tool timeout is **not** changed: OpenCode 2.x's support for a
  per-server `timeout` key could not be verified from the installed packages, and
  an unsupported key would break config validation. It requires a verification
  spike against a real engine before any change.

## Non-goals

- Cloud-first AI, mandatory accounts, or paid services.
- Replacing OpenCode as the execution engine.
- Changing the user-facing provider/model experience.
