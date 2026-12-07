import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectSkeleton } from "../lib/projectIndex";
import { clearPersistedIndex, persistIndex, readPersistedIndex } from "../lib/projectIndexCache";

const skeleton = (path: string): ProjectSkeleton => ({
  modules: [
    {
      path,
      name: "Main",
      className: "Script",
      sourceLength: 42,
      fingerprint: "abc",
      dependencies: ["game.ReplicatedStorage.Util"],
      dependentsCount: 0,
      dependencyDepth: 1,
    },
  ],
  entryPoints: [path],
  circularDependencies: [],
  totalScripts: 1,
  totalModuleScripts: 0,
  unreadableScripts: 0,
  partial: false,
});

beforeEach(() => {
  localStorage.clear();
});

describe("persisted project index", () => {
  it("round-trips a skeleton for the same target only", () => {
    persistIndex("studio-1/place-9", skeleton("game.ServerScriptService.Main"));

    const read = readPersistedIndex("studio-1/place-9");
    expect(read?.modules).toEqual([
      {
        path: "game.ServerScriptService.Main",
        name: "Main",
        className: "Script",
        sourceLength: 42,
        dependencies: ["game.ReplicatedStorage.Util"],
        fingerprint: "abc",
      },
    ]);
    expect(readPersistedIndex("studio-2/place-9")).toBeNull();
    expect(readPersistedIndex(undefined)).toBeNull();
  });

  it("fails safe to null on corrupt storage", () => {
    localStorage.setItem("bloxmind:project-index:bad", "{not json");
    localStorage.setItem("bloxmind:project-index:bad2", JSON.stringify({ savedAt: "x" }));
    localStorage.setItem(
      "bloxmind:project-index:bad3",
      JSON.stringify({ savedAt: 1, previous: { modules: [{ nope: true }] } }),
    );

    expect(readPersistedIndex("bad")).toBeNull();
    expect(readPersistedIndex("bad2")).toBeNull();
    expect(readPersistedIndex("bad3")).toBeNull();
  });

  it("clears a target and prunes to the most recent targets", () => {
    for (let i = 0; i < 10; i++) {
      persistIndex(`target-${i}`, skeleton(`game.A${i}`));
    }
    expect(readPersistedIndex("target-9")).not.toBeNull();
    expect(readPersistedIndex("target-0")).toBeNull();

    clearPersistedIndex("target-9");
    expect(readPersistedIndex("target-9")).toBeNull();
  });
});
