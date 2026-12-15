---
name: roblox-ai-skills
description: BloxMind adapter for the vendored SyphoDev Roblox skill pack (roblox-code, roblox-map, roblox-3d-model, roblox-ui, roblox-animation, roblox-vfx, roblox-sfx, roblox-cutscene, roblox-liveops, roblox-game-health, roblox-market-research, roblox-game-ideas, game-feasibility, create-roblox-game, roblox-build-orchestrator, roblox-texture-gen, obsidian-brain). Load it before using any of those skills so their disk, Rojo, Python, Claude Code and CLI steps are translated to BloxMind's Studio MCP, bloxmind_* tools and Blender MCP. Use for a full game build, map, model, UI, animation, VFX, SFX, code, publishing, liveops, market research or memory task.
---

# BloxMind adapter for the SyphoDev pack

The pack was written for Claude Code with Rojo, Python, Blender CLI and
`~/.claude/skills`. BloxMind runs a different toolchain. Load this adapter with
the pack skill and translate the steps below.

## What BloxMind has

- **Studio MCP** (`roblox-studio`): `list_roblox_studios`, `inspect_instance`,
  `execute_luau`, `search_game_tree`, `multi_edit`, `insert_asset`,
  `save_place`, `wait_job_finished`, `generate_texture`, `generate_material`,
  `upload_image`, `screen_capture`. Call `bloxmind_tools` once to get the exact
  names and signatures for this Studio.
- **`bloxmind_luau`**: a persistent Luau kernel. Variables and functions survive
  between calls; use it for multi-stage builds. `execute_luau` starts fresh.
- **`bloxmind_*` tools**: `bloxmind_luau`, `bloxmind_geometry_qa`,
  `bloxmind_windows`, `bloxmind_lighting`, `bloxmind_polish`,
  `bloxmind_horizon`, `bloxmind_roof`, `bloxmind_materials`,
  `bloxmind_undo`, `bloxmind_redo`, `bloxmind_checkpoint`,
  `bloxmind_run_tests`, `bloxmind_release_checklist`, `bloxmind_audio`,
  `bloxmind_ui`, `bloxmind_performance_check`, `bloxmind_doctor`,
  `bloxmind_tools`. Call `bloxmind_tools` for signatures.
- **Blender MCP**: BloxMind starts its own Blender. Use its tools for bpy, mesh
  edits and renders.
- **Workspace files**: keep builders in `scripts/` and run them with
  `bloxmind_luau path=...`. Use `file://` URLs when linking a file.

## What BloxMind does not have

- No Rojo, Wally, Lune, Selene, StyLua, luau-lsp, Aftman/Rokit,
  `default.project.json` or filesystem-to-Studio sync.
- No `~/.claude/skills` or `~/.claude/agents` layout. The pack lives in the
  app's skills folder and is already registered.
- No Claude Code `ToolSearch` or `mcp__Roblox_Studio__*` names. OpenCode exposes
  the Studio tools directly under the `roblox-studio` server.
- No guarantee of a shell, Python, ffmpeg or a GPU. If the app exposes a
  terminal, use it only for a step the skill genuinely needs. If a tool is
  missing, say so and stop.

## Translation rules

| Pack says | In BloxMind |
|---|---|
| `ToolSearch` / `mcp__Roblox_Studio__x` | Call the Studio tool directly; get exact names from `bloxmind_tools`. |
| `rojo build` / `rojo serve` | Build scripts and instances directly with `bloxmind_luau` and Studio tools. No disk sync. |
| `lune run test`, `selene`, `stylua`, `luau-lsp` | Use `bloxmind_run_tests` for Luau tests. For static checks, inspect the source in Studio. If a check has no BloxMind equivalent, say so. |
| `python scripts/...` | If a terminal is available and the script's dependencies exist, run it. Otherwise use the skill's design guidance and do the Studio step with MCP tools. Never claim a script ran when it did not. |
| `~/.claude/skills/<name>` | The skill is already loaded; do not read or copy from `~/.claude`. |
| `LOCAL.md` / `roblox-skills-setup` | Not used. The app installs the pack; use the BloxMind workspace and the tools above. |
| Claude Code subagents / `~/.claude/agents` | Use OpenCode subagents if the app exposes them; otherwise run the stages in this session. Never copy worker files into `~/.claude/agents`. |
| `upload_asset.py` / Open Cloud | Use BloxMind's model upload pipeline. Never upload directly. |
| `publish` | Use `bloxmind_release_checklist`; publishing needs the user's approval and Creator Hub/Open Cloud. |

## Which skills fit BloxMind best

- **Direct Studio fit:** `roblox-texture-gen`, `roblox-sfx`, `roblox-ui`,
  `roblox-map`, `roblox-vfx`, `roblox-animation`, `roblox-3d-model`,
  `roblox-code`.
- **Planning and research:** `game-feasibility`, `roblox-market-research`,
  `roblox-game-ideas`, `create-roblox-game`, `roblox-build-orchestrator`,
  `roblox-liveops`, `roblox-game-health`.
- **Memory:** `obsidian-brain` works with the app's file tools if a vault folder
  is set; otherwise skip it.

## Hard rules

- Inspect before editing. Pass `studio_id` on every Studio call.
- Run geometry QA after each build stage and before calling a scene done.
- Keep scene fixes general: do not hard-code the current city, map or genre.
- If a tool is missing, say exactly what is missing and stop. No silent
  fallbacks.
