import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_PROJECT_INDEX_PROGRAM } from "@/lib/builtinProjectPrograms";
import { ProjectSkeletonSchema } from "@/lib/projectIndex";
import { startGeneratedProgramRuntime } from "../../electron/services/GeneratedProgramRuntime";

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
});
