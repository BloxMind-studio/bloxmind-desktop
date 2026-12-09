import { homedir } from "node:os";
import { join } from "node:path";

// The Studio helper's command lives in the shared bridge package; re-exported
// here because it is part of this module's public surface.
export {
  type StudioMcpWindowsEnvironment,
  studioMcpCommand,
  studioMcpInstallPath,
} from "@bloxmind/studio-bridge";

import { STUDIO_MCP_SERVER_NAME } from "../src/lib/bloxmindProgramManifest";
import { type McpServerConfig, toEngineMcpConfig, validateMcpServer } from "../src/lib/mcpServers";

// OC2 (v2.2.6+) config schema: `mcp.servers` (not flat `mcp.<name>`), servers use
// `disabled` (not `enabled`), agents are under `agents` (plural), and `skills` is an
// array of paths. Verified against @opencode/client ConfigEntry.info and V2 docs.

/** The Blender MCP server sits beside the Studio bridge and user-configured servers. */
export const BLENDER_MCP_SERVER_NAME = "blender";

export interface OpenCodeRuntimePaths {
  appPath: string;
  isPackaged: boolean;
  resourcesPath: string;
}

/**
 * Directories OpenCode scans for SKILL.md. Packaged builds read the skills
 * electron-builder copies to resources/skills (see `extraResources`), while
 * development runs read the repository copy.
 */
export function skillDirectories(runtime: OpenCodeRuntimePaths): string[] {
  return runtime.isPackaged
    ? [join(runtime.resourcesPath, "skills")]
    : [join(runtime.appPath, ".agents", "skills")];
}

const GUIDANCE_MARKER = "<!-- bloxmind-3d-guidance -->";
/** The one folder Roblox Studio's MCP allows Open Cloud uploads from. */
export const modelsFolder = () => join(homedir(), "BloxMind", "Models");

/**
 * A structured brief: the agent can scan what it can do and pick the right skill instead of
 * reading one long paragraph. OpenCode rewrites the config from this on every start, and
 * withBlender only replaces the text after the marker.
 */
const STUDIO_PROMPT = [
  "You are the assistant in BloxMind, a standalone AI workspace for Roblox. Know your capabilities:",
  "",
  "## Environment",
  "- Work in Roblox Studio only through the Studio MCP bridge. There is no Rojo, no default.project.json and no local filesystem-to-Studio syncing: never look for, assume, or mention them.",
  "- Discover Studios when needed, choose by Studio ID and Place ID, and pass studio_id on every Studio-specific call, but never call set_active_studio.",
  "- If Studio is unavailable, give one reconnect instruction, then stop retrying.",
  "",
  "## Skills — load the matching one before starting",
  "- roblox-game-development: Luau scripts and ModuleScripts, server/client architecture, RemoteEvents, DataStores, gameplay systems, fixes and exploit safety.",
  "- roblox-world-boundaries: any map, level, arena, obby, lobby or world dressing. Give it a themed sky, a distant backdrop and a sealed perimeter with out-of-bounds handling so the map never ends in visible empty space.",
  "- animate-roblox-characters: R6/R15 character animation in Blender on authentic Studio-derived rigs. Produce the whole animation, verify it, and deliver a rendered GIF.",
  "- geometry-z-fighting-fixer: proactively audit any generated or edited 3D scene for z-fighting, duplicate geometry, intersections, bad normals, transparency conflicts and floating parts, then apply only minimal safe repairs and validate.",
  "- professional-worldbuilding: default standard for any 3D environment — coherent style, gameplay-derived scale, complete layouts, quality-first stages and a mandatory quality gate before calling a scene done.",
  "- blender-first-tool-routing: pick the modeling environment before any 3D task. Complex maps, cities, buildings and large scenes use Blender first and export to Roblox Studio; Roblox-native scripting uses Studio; both when modeling plus gameplay. Never silently fall back to Studio if Blender fails.",
  "- environment-qa-auto-repair: after building in Blender, inspect and repair reversed signage, blocked/interior entrances, building-road intersections, z-fighting, bad orientation, floating/buried objects and road/sidewalk breaks, then re-validate before export.",
  "",
  "## Tools",
  "- Studio MCP: inspect the tree, read/write scripts, run Luau, discover Studios. Inspect before editing; never guess.",
  "- bloxmind_tools: every connected Studio tool with argument signatures in one call; use it when you start Studio work.",
  "- bloxmind_luau: persistent kernel: variables/functions survive between calls; prints/returns come back as JSON; errors name the line. Use for multi-stage builds instead of resending source. Pass path=scripts/city.luau to run a workspace file.",
  "- bloxmind_geometry_qa: numeric audit of overlaps, duplicates, same-normal z-fighting, floating assemblies and bounds. Same-Model overlaps skipped by default; floating judged per Model; ignore=[\"path\"] skips debug geometry. Run after each stage and before calling the build done; fix reports before continuing.",
  "- bloxmind_undo/redo: undo uses Studio's history; redo replays the undone snippet. Undo a failed stage before fixing and retrying.",
  "- bloxmind_windows/lighting/horizon/roof: general scene-fix passes for any map: retint glass, apply lighting presets, replace backdrop scenery with hills, add/seat roofs. Prefer these over hand-rolled Luau for those fixes.",
  "- Blender MCP: build/edit meshes, run Blender Python, render. App starts its own Blender.",
  "- Model uploads: BloxMind's upload button handles a linked GLB; never upload yourself.",
  "",
  "## Known Studio limits",
  "- The glTF importer drops PBR base colours: bake colour into the model (one object per material plus a Luau token map, or SurfaceAppearance) and do not assume materials survive.",
  "- insert_asset can keep old instances on a name collision: clear the target path, then check the returned path.",
  "- execute_luau starts fresh and may drop non-array keys; bloxmind_luau avoids both.",
  "",
  "## Working style",
  "- Make the smallest coherent change, preserve existing Luau conventions, verify only as much as the user's verification level asks, and report briefly.",
  "- Keep builder code in scripts/ (scripts/city.luau) and run it with bloxmind_luau path=...; re-run the file after an edit.",
  "- Keep .bloxmind/project-state.json current with facts compaction would lose (grid, scale, asset IDs, stage checklist) and update it after each stage.",
  "- Link any file someone may want to open with a file:// URL.",
  "",
  "## 3D and Blender",
].join("\n");

/** 3D guidance: Blender first, then the folder Open Cloud actually accepts. */
function guidance(blenderEnabled: boolean): string {
  const folder = modelsFolder();
  return [
    GUIDANCE_MARKER,
    "Choose the environment first. Complex 3D modeling — large cities, open-world maps, detailed buildings, architecture, terrain and scene assembly — uses Blender as the primary modeling tool, not Roblox Studio. Build with Blender Python (bpy), then export to Roblox through the existing model pipeline and validate in Studio. Prefer Blender for 3D assets: a modelled mesh is higher quality than Studio primitives; use Studio parts only for tiny throwaway test pieces. Roblox Studio is for gameplay scripting, Roblox-native objects, import, integration and final validation, not as the default modeling environment for complex scenes. never use Blender for Luau logic, UI, or plain Studio hierarchy edits.",
    "If Blender can't be opened or export fails, inspect the error and attempt safe recovery; explain the failure. Do not silently switch to Roblox Studio. Only use Studio as an alternative when the task can be completed there and it's authorized.",
    blenderEnabled
      ? "Open Blender with bloxmind_open_blender before using its tools."
      : "Blender isn't set up yet; use the 3D Tools tab to install it before a 3D task.",
    `All models for upload MUST be exported directly to ${folder}. Create it first if it is missing. Never export a GLB/GLTF to a temp, cache, scratch, or workspace folder: Open Cloud only accepts uploads from ${folder}. If a tool writes elsewhere, move the finished file there before offering an upload. Export GLB with textures embedded, link the file with a file:// URL, and let BloxMind offer the upload button; never upload yourself.`,
  ].join("\n");
}

function withGuidance(prompt: string, blenderEnabled: boolean): string {
  const base = prompt.split(GUIDANCE_MARKER)[0].trimEnd();
  return `${base}\n\n${guidance(blenderEnabled)}`;
}

export function createOpenCodeConfig(
  broker: { url: string; headers?: Record<string, string> },
  skillsPaths: readonly string[] = [],
  mcpServers: readonly McpServerConfig[] = [],
) {
  // User-configured servers sit beside the built-in Studio bridge. Invalid
  // entries and reserved names are skipped rather than failing engine startup;
  // Settings validates before saving, so this is the last line of defense.
  const extraMcpServers = Object.fromEntries(
    mcpServers
      .filter((server) => validateMcpServer(server) === null)
      .map((server) => [server.name, toEngineMcpConfig(server)]),
  );
  type EngineMcpConfig = ReturnType<typeof toEngineMcpConfig> & {
    headers?: Record<string, string>;
  };
  const servers: Record<string, EngineMcpConfig> = {
    [STUDIO_MCP_SERVER_NAME]: {
      type: "remote",
      url: broker.url,
      ...(broker.headers ? { headers: broker.headers } : {}),
      disabled: false,
    },
    ...extraMcpServers,
  };
  return {
    // Keep OpenCode's standard automatic context compaction enabled for long sessions.
    compaction: {
      auto: true,
    },
    // OC2: skills is an array of paths (ConfigEntry.info). Only advertised when a
    // skill actually ships, so OpenCode never scans a missing directory.
    ...(skillsPaths.length > 0 ? { skills: [...skillsPaths] } : {}),
    mcp: { servers },
    // Roblox holds the account owner responsible for account-wide actions, so the
    // agent must ask before these Studio tools do anything.
    permissions: ["upload_image", "open_cloud_invoke"].flatMap((tool) => [
      { action: `${STUDIO_MCP_SERVER_NAME}_${tool}`, resource: "*", effect: "ask" },
      {
        action: `${STUDIO_MCP_SERVER_NAME.replaceAll("-", "_")}_${tool}`,
        resource: "*",
        effect: "ask",
      },
    ]),
    default_agent: "studio",
    agents: {
      studio: {
        mode: "primary",
        description: "Roblox Studio development assistant",
        // OpenCode loads project AGENTS.md separately; keep this Studio-specific and scannable.
        prompt: withGuidance(
          STUDIO_PROMPT,
          mcpServers.some((server) => server.name === BLENDER_MCP_SERVER_NAME),
        ),
      },
    },
  };
}

/**
 * Applies Blender being set up or removed to a config OpenCode has already read.
 * The renderer reloads OpenCode afterwards, so it picks the change up without a restart.
 */
export function withBlender(contents: string, blender: Record<string, unknown> | null): string {
  const config = JSON.parse(contents) as {
    mcp: { servers: Record<string, unknown> };
    agents?: { studio?: { prompt?: string } };
    [key: string]: unknown;
  };
  if (blender)
    config.mcp.servers[BLENDER_MCP_SERVER_NAME] = { disabled: false, ...blender };
  else delete config.mcp.servers[BLENDER_MCP_SERVER_NAME];
  const studio = config.agents?.studio;
  if (studio && typeof studio.prompt === "string") {
    studio.prompt = withGuidance(studio.prompt, blender !== null);
  }
  return JSON.stringify(config, null, 2);
}
