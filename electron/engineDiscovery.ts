import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Connection details for the engine the desktop app is running.
 *
 * The renderer normally learns these over Electron IPC. A plain browser tab on
 * the dev server (http://localhost:1420) has no preload bridge, so the Vite dev
 * server serves them from this file instead. That keeps the dev URL usable
 * for the chat UI; desktop-only features still require the app window.
 */
export interface EngineDiscovery {
  authorization: string;
  port: number;
  workspace: string;
  pid: number;
  updatedAt: number;
}

export interface EngineInfo {
  authorization: string;
  port: number;
  workspace: string;
}

export function engineDiscoveryPath(home: string): string {
  return join(home, "BloxMind", ".opencode", "engine.json");
}

/** True when the pid exists. EPERM means it exists but belongs to someone else. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function writeEngineDiscovery(
  home: string,
  info: EngineInfo,
  pid: number,
  now: number = Date.now(),
): Promise<void> {
  const path = engineDiscoveryPath(home);
  await mkdir(dirname(path), { recursive: true });
  const payload: EngineDiscovery = {
    authorization: info.authorization,
    port: info.port,
    workspace: info.workspace,
    pid,
    updatedAt: now,
  };
  await writeFile(path, JSON.stringify(payload), { mode: 0o600 });
  await chmod(path, 0o600).catch(() => {});
}

/**
 * Reads the discovery file, ignoring anything malformed, stale, or left behind by
 * a dead app: a browser tab must never point at an endpoint nobody serves.
 */
export async function readEngineDiscovery(
  home: string,
  now: number = Date.now(),
): Promise<EngineInfo | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(engineDiscoveryPath(home), "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const row = parsed as Partial<EngineDiscovery>;
  if (typeof row.authorization !== "string" || !row.authorization) return null;
  if (typeof row.workspace !== "string" || !row.workspace) return null;
  if (typeof row.port !== "number" || !Number.isInteger(row.port)) return null;
  if (row.port < 1 || row.port > 65_535) return null;
  if (typeof row.pid !== "number" || !isProcessAlive(row.pid)) return null;
  // The engine never lives longer than a day, and a stale file must not point at
  // whatever process reused the port since.
  if (typeof row.updatedAt !== "number" || now - row.updatedAt > 12 * 60 * 60 * 1000) return null;
  return { authorization: row.authorization, port: row.port, workspace: row.workspace };
}

export async function clearEngineDiscovery(home: string): Promise<void> {
  await rm(engineDiscoveryPath(home), { force: true }).catch(() => {});
}
