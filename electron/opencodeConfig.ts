import { homedir } from "node:os";
import { join, win32 } from "node:path";

import { STUDIO_MCP_SERVER_NAME } from "../src/lib/bloxmindProgramManifest";
import { type McpServerConfig, toEngineMcpConfig, validateMcpServer } from "../src/lib/mcpServers";

// OC2 (v2.2.6+) config schema: `mcp.servers` (not flat `mcp.<name>`), servers use
// `disabled` (not `enabled`), agents are under `agents` (plural), and `skills` is an
// array of paths. Verified against @opencode/client ConfigEntry.info and V2 docs.

/** The Blender MCP server sits beside the Studio bridge and user-configured servers. */
export const BLENDER_MCP_SERVER_NAME = "blender";

export interface StudioMcpWindowsEnvironment {
  localAppData?: string;
  comSpec?: string;
  systemRoot?: string;
}

export function studioMcpCommand(
  platform: NodeJS.Platform,
  environment: StudioMcpWindowsEnvironment = {},
): string[] {
  if (platform === "darwin") {
    return ["/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP"];
  }

  if (platform === "win32") {
    const dataDirectory = environment.localAppData ?? "C:\\Users\\Default\\AppData\\Local";
    // Resolve cmd.exe absolutely: the MCP stdio transport spawns with a reduced
    // environment, so a PATH without System32 makes a bare "cmd.exe" fail with ENOENT.
    const systemRoot = environment.systemRoot ?? "C:\\Windows";
    const comSpec = environment.comSpec ?? win32.join(systemRoot, "System32", "cmd.exe");
    return [comSpec, "/c", win32.join(dataDirectory, "Roblox", "mcp.bat")];
  }

  return ["studio-mcp"];
}

/**
 * The file Roblox Studio installs for its MCP helper, or null when the command is looked up
 * on PATH. When the file is missing, Studio isn't installed or hasn't set up MCP yet.
 */
export function studioMcpInstallPath(
  platform: NodeJS.Platform,
  environment: StudioMcpWindowsEnvironment = {},
): string | null {
  if (platform === "darwin" || platform === "win32") {
    return studioMcpCommand(platform, environment).at(-1) ?? null;
  }
  return null;
}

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
  "- Studio MCP: inspect the game tree, read and write scripts, run Luau, and discover Studios. Inspect before editing; never guess what MCP can read.",
  "- Blender MCP: build and edit meshes, run Python in Blender, and render. The app starts its own Blender when the 3D tools are installed.",
  "- Model uploads: BloxMind offers the upload button for a GLB you link; you never upload to Roblox yourself.",
  "",
  "## Working style",
  "- Make the smallest coherent change, preserve existing Luau conventions, verify only as much as the user's verification level asks, and report briefly.",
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
