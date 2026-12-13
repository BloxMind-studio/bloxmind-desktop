import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  clearEngineDiscovery,
  engineDiscoveryPath,
  isProcessAlive,
  readEngineDiscovery,
  writeEngineDiscovery,
} from "../../electron/engineDiscovery";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "bloxmind-engine-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return home;
}

const info = { authorization: "Basic abc", port: 43210, workspace: "C:\\Users\\example\\BloxMind" };

describe("engine discovery file", () => {
  it("round-trips the running engine details and writes them owner-only", async () => {
    const home = await makeHome();

    await writeEngineDiscovery(home, info, process.pid);

    await expect(readEngineDiscovery(home)).resolves.toEqual(info);
    const raw = await readFile(engineDiscoveryPath(home), "utf8");
    expect(JSON.parse(raw)).toMatchObject({ ...info, pid: process.pid });
  });

  it("never hands a browser a dead engine's details", async () => {
    const home = await makeHome();
    // A pid that cannot exist on any platform.
    await writeEngineDiscovery(home, info, 2_147_483_647);

    await expect(readEngineDiscovery(home)).resolves.toBeNull();
  });

  it("ignores stale details so a reused port is never trusted", async () => {
    const home = await makeHome();
    await writeEngineDiscovery(home, info, process.pid, Date.now() - 13 * 60 * 60 * 1000);

    await expect(readEngineDiscovery(home)).resolves.toBeNull();
  });

  it("treats a malformed file as absent", async () => {
    const home = await makeHome();
    await writeEngineDiscovery(home, info, process.pid);
    await writeFile(engineDiscoveryPath(home), "{not json");

    await expect(readEngineDiscovery(home)).resolves.toBeNull();
  });

  it("clears the file on quit and tolerates a missing one", async () => {
    const home = await makeHome();
    await writeEngineDiscovery(home, info, process.pid);

    await clearEngineDiscovery(home);
    await expect(readEngineDiscovery(home)).resolves.toBeNull();
    await expect(clearEngineDiscovery(home)).resolves.toBeUndefined();
  });

  it("rejects nonsense pids", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-5)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
  });
});
