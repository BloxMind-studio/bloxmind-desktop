/**
 * The environment the engine process gets, built from a whitelist.
 *
 * The engine runs as the user, so passing the shell environment verbatim would
 * leak user-global OpenCode settings and secrets into engine sessions. Only
 * the variables a Node/native process genuinely needs are kept; every other
 * `OPENCODE_*` the user exports is dropped. The engine config location is
 * redirected with the XDG paths the caller sets, and OpenCode's automatic
 * discovery of user-global content is disabled separately.
 */

/** Case-insensitive keys worth keeping on every platform. */
const ALWAYS_KEEP: readonly string[] = [
  // Windows essentials the native binary and system DLLs need.
  "systemroot",
  "windir",
  "comspec",
  "systemdrive",
  "programfiles",
  "programfiles(x86)",
  "programw6432",
  "programdata",
  "numprocessors",
  "processor_architecture",
  "processor_level",
  // Temp locations; the engine writes scratch data.
  "temp",
  "tmp",
  "tmpdir",
  // Path; may be overridden by the caller with the shell-derived PATH.
  "path",
  // Home; some native libs look it up directly.
  "home",
  "userprofile",
  "appdata",
  "localappdata",
  // Locale/UTF-8 so engine output is decodable.
  "lang",
  "lc_all",
  "lc_ctype",
] as const;

/**
 * Common Windows install locations for Node and its global shims. GUI-launched
 * apps inherit a PATH that can predate a Node install, and the agent shell then
 * reports `node` as missing even though it is installed. Adding these is
 * harmless when they don't exist; duplicates are skipped case-insensitively.
 */
export function nodePathDirectories(processEnv: NodeJS.ProcessEnv): string[] {
  const programFiles = processEnv.ProgramFiles ?? "C:\\Program Files";
  const programFilesX86 = processEnv["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const appData = processEnv.APPDATA;
  const localAppData = processEnv.LOCALAPPDATA;
  return [
    `${programFiles}\\nodejs`,
    `${programFilesX86}\\nodejs`,
    ...(appData ? [`${appData}\\npm`, `${appData}\\nvm`] : []),
    ...(localAppData ? [`${localAppData}\\Volta\\bin`, `${localAppData}\\fnm`] : []),
  ];
}

function withNodeOnPath(env: NodeJS.ProcessEnv, processEnv: NodeJS.ProcessEnv): void {
  if (process.platform !== "win32") return;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
  const current = env[pathKey] ?? "";
  const parts = current.split(";").filter(Boolean);
  const known = new Set(parts.map((part) => part.replace(/[\\/]+$/, "").toLowerCase()));
  const missing = nodePathDirectories(processEnv).filter(
    (directory) => !known.has(directory.replace(/[\\/]+$/, "").toLowerCase()),
  );
  if (missing.length > 0) env[pathKey] = [...parts, ...missing].join(";");
}

export interface EngineEnvOverrides {
  /** XDG dirs pinned at the engine's config directory. */
  readonly xdgCache: string;
  readonly xdgConfig: string;
  readonly xdgData: string;
  readonly xdgState: string;
  /** Engine credentials; set by us, never taken from the user. */
  readonly serverPassword: string;
  readonly serverUsername: string;
  // PATH from the user's shell, when resolved; wins over the inherited one.
  readonly shellPath?: string | null;
}

export function buildEngineEnv(
  processEnv: NodeJS.ProcessEnv,
  overrides: EngineEnvOverrides,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(processEnv)) {
    if (typeof value !== "string") continue;
    if (!ALWAYS_KEEP.includes(key.toLowerCase())) continue;
    env[key] = value;
  }

  // XDG pins are what actually stop user-global config discovery; they must
  // always be the engine's, never inherited.
  env.XDG_CACHE_HOME = overrides.xdgCache;
  env.XDG_CONFIG_HOME = overrides.xdgConfig;
  env.XDG_DATA_HOME = overrides.xdgData;
  env.XDG_STATE_HOME = overrides.xdgState;

  env.OPENCODE_SERVER_PASSWORD = overrides.serverPassword;
  env.OPENCODE_SERVER_USERNAME = overrides.serverUsername;
  // BloxMind's engine runs as the user, so the user's own OpenCode setup would
  // otherwise leak into engine sessions: their instructions, config, commands and
  // agents. Engine-global AGENTS.md (the one at the engine's config dir) still
  // loads, and that's the file Settings → AI Engine edits.
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  // Verified (anomalyco/opencode docs/CHANGELOG): disables Claude-compat
  // support (`.claude` instructions/skills/commands) so `~/.claude` / project
  // `.claude` content does not leak into engine sessions (0.14 isolation gap).
  env.OPENCODE_DISABLE_CLAUDE_CODE = "1";
  // NOTE: `~/.agents` global skill discovery isolation has no verified dedicated
  // OC2 v2.2.6 disable env var found; do not guess. BloxMind runs with isolated
  // XDG dirs and OPENCODE_DISABLE_PROJECT_CONFIG to limit project/global leakage.

  // The user's shell PATH, when resolved, wins over the inherited one. Write it to
  // whichever casing the inherited env used: `Path` and `PATH` are separate keys
  // on a plain object, and which one Windows picks is not defined.
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
  if (overrides.shellPath) env[pathKey] = overrides.shellPath;

  withNodeOnPath(env, processEnv);

  return env;
}
