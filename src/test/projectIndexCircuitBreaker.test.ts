import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_PROJECT_INDEX_PROGRAM } from "@/lib/builtinProjectPrograms";
import { ProjectSkeletonSchema } from "@/lib/projectIndex";
import { startGeneratedProgramRuntime } from "../../electron/services/GeneratedProgramRuntime";

const textResultOf = (text: string) => ({ content: [{ type: "text" as const, text }] });

/** A fake Studio whose tree and sources the test can mutate between index runs. */
function fakeStudio() {
  const state = {
    tree: [
      {
        name: "Main",
        className: "Script",
        fullPath: "ServerScriptService.Main",
        properties: { v: 1 },
      },
      {
        name: "Util",
        className: "ModuleScript",
        fullPath: "ReplicatedStorage.Util",
        properties: { v: 1 },
      },
      {
        name: "Client",
        className: "LocalScript",
        fullPath: "ReplicatedStorage.Client",
        properties: { v: 1 },
      },
    ] as Array<Record<string, unknown>>,
    sources: new Map<string, string>([
      ["game.ServerScriptService.Main", "1→local U = require(game.ReplicatedStorage.Util)"],
      ["game.ReplicatedStorage.Util", "1→local M = 1\n2→return M"],
      ["game.ReplicatedStorage.Client", '1→print("client")'],
    ]),
    reads: [] as string[],
  };
  const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === "search_game_tree") return textResultOf(JSON.stringify(state.tree));
    if (name === "script_read") {
      const target = String(args.target_file);
      state.reads.push(target);
      const source = state.sources.get(target);
      return source === undefined
        ? { isError: true, content: [{ type: "text" as const, text: "Script is not readable" }] }
        : textResultOf(source);
    }
    throw new Error(`Unexpected tool ${name}`);
  });
  return { state, callTool };
}

describe("project index read circuit-breaker", () => {
  it("stops reading after repeated failures instead of trying every script", async () => {
    const tree = Array.from({ length: 100 }, (_, index) => ({
      name: `Script${index}`,
      className: "Script",
      fullPath: `ServerScriptService.Script${index}`,
    }));
    const textResult = (text: string) => ({ content: [{ type: "text" as const, text }] });
    let scriptReads = 0;
    const callTool = vi.fn(async (name: string) => {
      if (name === "search_game_tree") return textResult(JSON.stringify(tree));
      if (name === "script_read") {
        scriptReads += 1;
        return {
          isError: true,
          content: [{ type: "text" as const, text: "datamodel_type is required" }],
        };
      }
      throw new Error(`Unexpected tool ${name}`);
    });
    const runtime = startGeneratedProgramRuntime(callTool);
    const artifact = await Effect.runPromise(runtime.compile(BUILTIN_PROJECT_INDEX_PROGRAM));

    const result = await Effect.runPromise(
      runtime.invoke({ artifact, input: { studioId: "studio-1" } }),
    );
    const skeleton = await Effect.runPromise(
      Schema.decodeUnknown(ProjectSkeletonSchema)(result.value),
    );

    // Bounded: a handful of failures trip the breaker; the rest of the place is not hammered.
    expect(scriptReads).toBeGreaterThan(0);
    expect(scriptReads).toBeLessThan(30);
    expect(skeleton.totalScripts).toBe(100);
    expect(skeleton.unreadableScripts).toBe(100);
    expect(skeleton.partial).toBe(true);
  });

  it("passes the data model that worked for the tree search to script_read", async () => {
    const tree = [{ name: "Main", className: "Script", fullPath: "ServerScriptService.Main" }];
    const textResult = (text: string) => ({ content: [{ type: "text" as const, text }] });
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "search_game_tree") {
        // Edit is rejected (as during a playtest); Server works.
        return args.datamodel_type === "Edit"
          ? {
              isError: true,
              content: [{ type: "text" as const, text: "not available in Edit mode" }],
            }
          : textResult(JSON.stringify(tree));
      }
      if (name === "script_read") {
        return args.datamodel_type === "Server"
          ? textResult("1→print('hi')")
          : { isError: true, content: [{ type: "text" as const, text: "wrong data model" }] };
      }
      throw new Error(`Unexpected tool ${name}`);
    });
    const runtime = startGeneratedProgramRuntime(callTool);
    const artifact = await Effect.runPromise(runtime.compile(BUILTIN_PROJECT_INDEX_PROGRAM));

    const result = await Effect.runPromise(
      runtime.invoke({ artifact, input: { studioId: "studio-1" } }),
    );
    const skeleton = await Effect.runPromise(
      Schema.decodeUnknown(ProjectSkeletonSchema)(result.value),
    );

    expect(skeleton.unreadableScripts).toBe(0);
    expect(skeleton.modules[0]?.sourceLength).toBeGreaterThan(0);
    expect(callTool).toHaveBeenCalledWith(
      "script_read",
      expect.objectContaining({ datamodel_type: "Server" }),
    );
  });

  it("reuses the previous skeleton and skips reads when nothing changed", async () => {
    const { state, callTool } = fakeStudio();
    const runtime = startGeneratedProgramRuntime(callTool);
    const artifact = await Effect.runPromise(runtime.compile(BUILTIN_PROJECT_INDEX_PROGRAM));
    const run = async (previous: unknown) => {
      const result = await Effect.runPromise(
        runtime.invoke({ artifact, input: { studioId: "studio-1", previous } }),
      );
      return Effect.runPromise(Schema.decodeUnknown(ProjectSkeletonSchema)(result.value));
    };

    const first = await run(null);
    expect(state.reads).toHaveLength(3);
    expect(first.unreadableScripts).toBe(0);

    state.reads = [];
    const second = await run({ modules: first.modules });
    expect(state.reads).toEqual([]);
    expect(second.unreadableScripts).toBe(0);
    expect(second.partial).toBe(false);
    expect(
      second.modules.find((mod) => mod.path === "game.ServerScriptService.Main")?.dependencies,
    ).toEqual(
      first.modules.find((mod) => mod.path === "game.ServerScriptService.Main")?.dependencies,
    );
  });

  it("re-reads only new and changed scripts on an incremental run", async () => {
    const { state, callTool } = fakeStudio();
    const runtime = startGeneratedProgramRuntime(callTool);
    const artifact = await Effect.runPromise(runtime.compile(BUILTIN_PROJECT_INDEX_PROGRAM));
    const run = async (previous: unknown) => {
      const result = await Effect.runPromise(
        runtime.invoke({ artifact, input: { studioId: "studio-1", previous } }),
      );
      return Effect.runPromise(Schema.decodeUnknown(ProjectSkeletonSchema)(result.value));
    };

    const first = await run(null);
    state.reads = [];

    // Util's tree row changed (its source now requires Client); New was added.
    state.tree = state.tree.map((row) =>
      row.fullPath === "ReplicatedStorage.Util" ? { ...row, properties: { v: 2 } } : row,
    );
    state.tree.push({
      name: "New",
      className: "Script",
      fullPath: "ServerScriptService.New",
      properties: { v: 1 },
    });
    state.sources.set(
      "game.ReplicatedStorage.Util",
      "1→return require(game.ReplicatedStorage.Client)",
    );
    state.sources.set("game.ServerScriptService.New", '1→print("new")');

    const second = await run({ modules: first.modules });
    expect(second.totalScripts).toBe(3);
    expect(second.totalModuleScripts).toBe(1);
    expect([...state.reads].sort()).toEqual([
      "game.ReplicatedStorage.Util",
      "game.ServerScriptService.New",
    ]);
    expect(
      second.modules.find((mod) => mod.path === "game.ReplicatedStorage.Util")?.dependencies,
    ).toContain("game.ReplicatedStorage.Client");
    expect(
      second.modules.find((mod) => mod.path === "game.ServerScriptService.Main")?.dependencies,
    ).toContain("game.ReplicatedStorage.Util");
  });
});
