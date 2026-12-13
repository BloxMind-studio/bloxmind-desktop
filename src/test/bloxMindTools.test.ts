import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BLOXMIND_TOOLS,
  type BloxMindToolContext,
  callBloxMindTool,
  LUAU_KERNEL_SOURCE,
  type StudioMcpBrokerResource,
  type StudioMcpUpstream,
  startStudioMcpBroker,
} from "@bloxmind/studio-bridge";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const text = (value: unknown): CallToolResult => ({
  content: [
    { type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) },
  ],
});
const error = (message: string): CallToolResult => ({ ...text(message), isError: true });

function textOf(result: CallToolResult | null): string {
  if (!result) throw new Error("the tool returned no result");
  const part = result.content[0];
  if (part?.type !== "text") throw new Error("the tool returned no text");
  return part.text;
}

function bodyOf(result: CallToolResult | null): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

const STUDIO = "studio-1";
const STUDIOS = text({ studios: [{ id: STUDIO, name: "Game (placeId: 123)" }] });

interface FakeCall {
  name: string;
  args: Record<string, unknown>;
}

function context(
  callTool: BloxMindToolContext["callTool"],
  tools: Tool[] = [],
): BloxMindToolContext {
  return {
    workspace: undefined,
    callTool,
    listTools: vi.fn().mockResolvedValue(tools),
  };
}

/** The luau the fake kernel sees, so a test can assert on the direct fallback. */
function isKernelStatus(code: string): boolean {
  return code.includes('return "ready"') || code.includes('return "create"');
}

function kernelUpstream(options: { status?: CallToolResult; envelope?: unknown } = {}) {
  const calls: FakeCall[] = [];
  const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === "list_roblox_studios") return STUDIOS;
    const code = String(args.code ?? "");
    if (isKernelStatus(code)) return options.status ?? text("ready");
    if (code.includes("loaded.run") || code.includes("loaded.reset")) {
      return text(options.envelope ?? { ok: true, calls: 1, logs: [], result: 42 });
    }
    return text("direct");
  });
  return { calls, callTool };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("luau kernel source", () => {
  it("binds the __index key instead of the environment table", () => {
    // Lua calls __index(table, key); a one-parameter lookup made every global miss.
    expect(LUAU_KERNEL_SOURCE).toContain("kernelLookup(_, key)");
  });

  it("fingerprints the DataModel around each snippet so redo can track changed code", () => {
    expect(LUAU_KERNEL_SOURCE).toContain('kernelLookup(nil, "game")');
    expect(LUAU_KERNEL_SOURCE).toContain("local before = Kernel.fingerprint()");
    expect(LUAU_KERNEL_SOURCE).toContain("local after = Kernel.fingerprint()");
    expect(LUAU_KERNEL_SOURCE).toContain("fingerprint_before = before");
    expect(LUAU_KERNEL_SOURCE).not.toContain("Kernel.lastFingerprint");
    // GetComponents returns 12 values; assigning them to one local yields a number,
    // and indexing that crashed every kernel run with "attempt to index number".
    expect(LUAU_KERNEL_SOURCE).toContain("local components = { instance.CFrame:GetComponents() }");
  });
});

describe("bloxmind_luau", () => {
  it("runs through the persistent kernel and preserves the returned object", async () => {
    const upstream = kernelUpstream({
      envelope: {
        ok: true,
        calls: 3,
        logs: ["built 12 parts"],
        result: { grid: { x: 4, z: 3 }, sample: "kept", [1]: "array" },
      },
    });

    const result = await callBloxMindTool(
      "bloxmind_luau",
      { code: "city = build()", studio_id: "s1" },
      context(upstream.callTool),
    );

    expect(result?.isError).toBeUndefined();
    expect(bodyOf(result)).toMatchObject({
      ok: true,
      mode: "persistent",
      calls: 3,
      logs: ["built 12 parts"],
      result: { grid: { x: 4, z: 3 }, sample: "kept" },
    });
    const run = upstream.calls.at(-1);
    expect(run?.args.code).toContain('loaded.run("city = build()")');
  });

  it("reports the snippet line for a kernel error", async () => {
    const upstream = kernelUpstream({
      envelope: {
        ok: false,
        phase: "runtime",
        error: "BloxMind:7: attempt to index nil with 'Part'",
        logs: ["start"],
      },
    });

    const result = await callBloxMindTool(
      "bloxmind_luau",
      { code: "build()", studio_id: "s2" },
      context(upstream.callTool),
    );

    const body = bodyOf(result);
    expect(body.ok).toBe(false);
    expect(body.line).toBe(7);
    expect(body.logs).toEqual(["start"]);
  });

  it("falls back to a fresh environment when the kernel cannot require a module", async () => {
    const calls: FakeCall[] = [];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "list_roblox_studios") return STUDIOS;
      const code = String(args.code ?? "");
      if (isKernelStatus(code)) {
        return error(
          "The current thread cannot require 'ModuleScript' (capability LoadUnownedAsset)",
        );
      }
      return text("2");
    });

    const result = await callBloxMindTool(
      "bloxmind_luau",
      { code: "print(1 + 1)", studio_id: "s3" },
      context(callTool),
    );

    const body = bodyOf(result);
    expect(body).toMatchObject({ ok: true, mode: "stateless", result: 2 });
    expect(String(body.note)).toContain("Persistent state is unavailable");
    // The snippet itself was run exactly once, by the direct fallback.
    expect(calls.filter((call) => String(call.args.code).includes("print(1 + 1)"))).toHaveLength(1);
  });

  it("reads a workspace script and reports its path", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "bloxmind-scripts-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    await mkdir(join(workspace, "scripts"));
    await writeFile(join(workspace, "scripts", "city.luau"), "print('city')\n");

    const upstream = kernelUpstream({ envelope: { ok: true, logs: ["city"], result: null } });
    const runner = context(upstream.callTool);
    const result = await callBloxMindTool(
      "bloxmind_luau",
      { path: "city.luau", studio_id: "s4" },
      { ...runner, workspace },
    );

    const body = bodyOf(result);
    expect(body.path).toBe(join(workspace, "scripts", "city.luau"));
    expect(body.logs).toEqual(["city"]);
    const run = upstream.calls.at(-1);
    expect(run?.args.code).toContain("city");
  });

  it("embeds snippets with quotes and newlines as one valid Luau string", async () => {
    const upstream = kernelUpstream({ envelope: { ok: true } });
    await callBloxMindTool(
      "bloxmind_luau",
      { code: 'print("hi")\n\tlocal x = 1', studio_id: "s11" },
      context(upstream.callTool),
    );

    const code = String(upstream.calls.at(-1)?.args.code);
    expect(code).toContain('loaded.run("print(\\"hi\\")\\n\\tlocal x = 1")');
  });

  it("resets the kernel when asked", async () => {
    const upstream = kernelUpstream({ envelope: { ok: true } });
    const result = await callBloxMindTool(
      "bloxmind_luau",
      { code: "x = 1", reset: true, studio_id: "s5" },
      context(upstream.callTool),
    );

    expect(bodyOf(result).ok).toBe(true);
    expect(upstream.calls.at(-1)?.args.code).toContain("loaded.reset()");
  });

  it("passes the host DataModel globals into the kernel", async () => {
    const upstream = kernelUpstream({ envelope: { ok: true } });
    await callBloxMindTool(
      "bloxmind_luau",
      { code: "return workspace.Name", studio_id: "s12" },
      context(upstream.callTool),
    );

    const code = String(upstream.calls.at(-1)?.args.code);
    expect(code).toContain("loaded.setHost(host)");
    expect(code).toContain("game = game");
    expect(code).toContain("workspace = workspace");
  });

  it("refuses a path outside the workspace", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "bloxmind-scripts-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    await expect(
      callBloxMindTool(
        "bloxmind_luau",
        { path: "../outside.luau", studio_id: "s6" },
        { ...context(vi.fn()), workspace },
      ),
    ).rejects.toThrow(/inside the BloxMind workspace/);
  });
});

describe("bloxmind_geometry_qa", () => {
  it("embeds the normalized scope and returns the audit report", async () => {
    const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => {
      return text({ part_count: 12, overlaps: { count: 2, pairs: [] } });
    });

    const result = await callBloxMindTool(
      "bloxmind_geometry_qa",
      { scope: "workspace.City", checks: ["overlaps"], max_pairs: 8, studio_id: "s7" },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({ part_count: 12, overlaps: { count: 2 } });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["scope"] = "workspace.City"');
    expect(call[1].code).toContain('["checks"] = {"overlaps"}');
    expect(call[1].code).toContain('["maxPairs"] = 8');
    expect(call[1].code).toContain('["ignoreSameModel"] = true');
    expect(call[1].code).toContain('["ignore"] = {}');
  });

  it("passes ignore paths and can report same-model overlaps", async () => {
    const callTool = vi.fn(async () => text({ overlaps: { count: 0 } }));

    await callBloxMindTool(
      "bloxmind_geometry_qa",
      {
        checks: ["overlaps"],
        ignore: ["workspace.City.Boundary"],
        ignore_same_model: false,
        studio_id: "s9",
      },
      context(callTool),
    );

    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["ignore"] = {"workspace.City.Boundary"}');
    expect(call[1].code).toContain('["ignoreSameModel"] = false');
  });

  it("passes world bounds through to the audit", async () => {
    const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => {
      return text({ out_of_bounds: { count: 0 } });
    });

    await callBloxMindTool(
      "bloxmind_geometry_qa",
      {
        checks: ["outOfBounds"],
        bounds: { min: [-100, 0, -100], max: [100, 50, 100] },
        studio_id: "s8",
      },
      context(callTool),
    );

    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain(
      '["bounds"] = {["min"] = {-100, 0, -100}, ["max"] = {100, 50, 100}}',
    );
  });
});

describe("general scene-fix tools", () => {
  it("bloxmind_windows embeds the day-glass defaults and returns the counts", async () => {
    const callTool = vi.fn(async () => text({ matched: 418, updated: 418, skippedTransparent: 0 }));

    const result = await callBloxMindTool(
      "bloxmind_windows",
      { scope: "workspace.City", studio_id: "s7" },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({ matched: 418, updated: 418 });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["scope"] = "workspace.City"');
    expect(call[1].code).toContain('["tint"] = {165, 195, 220}');
    expect(call[1].code).toContain('["transparency"] = 0.22');
    expect(call[1].code).toContain('["reflectance"] = 0.55');
  });

  it("bloxmind_windows clamps a custom tint and transparency", async () => {
    const callTool = vi.fn(async () => text({ matched: 3, updated: 3 }));

    await callBloxMindTool(
      "bloxmind_windows",
      { tint: [300, -5, 128.6], transparency: 4, studio_id: "s7" },
      context(callTool),
    );

    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["tint"] = {255, 0, 129}');
    expect(call[1].code).toContain('["transparency"] = 0.9');
  });

  it("bloxmind_lighting embeds the golden_hour preset by default", async () => {
    const callTool = vi.fn(async () =>
      text({ preset: "golden_hour", readback: { clockTime: 17.4 } }),
    );

    const result = await callBloxMindTool(
      "bloxmind_lighting",
      { studio_id: "s7" },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({ preset: "golden_hour" });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["name"] = "golden_hour"');
    expect(call[1].code).toContain('["clockTime"] = 17.4');
    expect(call[1].code).toContain('["brightness"] = 2.6');
    expect(call[1].code).toContain('["fogEnd"] = 1700');
  });

  it("bloxmind_lighting falls back to golden_hour for an unknown preset", async () => {
    const callTool = vi.fn(async () => text({ preset: "golden_hour" }));

    await callBloxMindTool(
      "bloxmind_lighting",
      { preset: "banana", studio_id: "s7" },
      context(callTool),
    );

    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["name"] = "golden_hour"');
  });

  it("bloxmind_horizon embeds removals, centre and style", async () => {
    const callTool = vi.fn(async () =>
      text({ removed: ["Workspace.Horizon.D_RidgeNear"], hillsCreated: 24 }),
    );

    const result = await callBloxMindTool(
      "bloxmind_horizon",
      {
        remove: ["workspace.Horizon.D_RidgeNear"],
        center: [120, -40],
        style: "alpine",
        studio_id: "s7",
      },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({ hillsCreated: 24 });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["remove"] = {"workspace.Horizon.D_RidgeNear"}');
    expect(call[1].code).toContain('["center"] = {120, -40}');
    expect(call[1].code).toContain('["style"] = "alpine"');
    expect(call[1].code).toContain('["hills"] = true');
  });

  it("bloxmind_roof embeds add-mode defaults and the building path", async () => {
    const callTool = vi.fn(async () =>
      text({ mode: "add", style: "gable", created: ["BloxMindRoofSouth"] }),
    );

    const result = await callBloxMindTool(
      "bloxmind_roof",
      { model: "workspace.City.B_TownHall", studio_id: "s7" },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({ mode: "add", style: "gable" });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["model"] = "workspace.City.B_TownHall"');
    expect(call[1].code).toContain('["mode"] = "add"');
    expect(call[1].code).toContain('["style"] = "gable"');
    expect(call[1].code).toContain('["material"] = "Slate"');
    expect(call[1].code).toContain('["color"] = {77, 84, 94}');
    // Cleanup of previously-created wedges must match the full 12-char prefix,
    // or re-running roof=add stacks duplicates instead of replacing them.
    expect(call[1].code).toContain('string.sub(child.Name, 1, 12) == "BloxMindRoof"');
  });

  it("bloxmind_roof seat mode and missing-model error", async () => {
    const callTool = vi.fn(async () =>
      text({ mode: "seat", seated: ["COPPER dropped 2.34"], count: 1 }),
    );

    const seated = await callBloxMindTool(
      "bloxmind_roof",
      { model: "workspace.B_ClockTower", mode: "seat", studio_id: "s7" },
      context(callTool),
    );
    expect(bodyOf(seated)).toMatchObject({ mode: "seat", count: 1 });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["mode"] = "seat"');

    const missing = await callBloxMindTool("bloxmind_roof", { studio_id: "s7" }, context(callTool));
    expect(missing?.isError).toBe(true);
    expect(textOf(missing)).toContain("Pass model");
    expect(callTool).toHaveBeenCalledTimes(1);
  });
});

describe("bloxmind_polish, materials and checkpoint", () => {
  it("bloxmind_polish embeds the cozy_village bundle (golden lighting + postfx)", async () => {
    const callTool = vi.fn(async () =>
      text({ preset: "cozy_village", readback: { clockTime: 17.4, bloomIntensity: 0.35 } }),
    );

    const result = await callBloxMindTool(
      "bloxmind_polish",
      { studio_id: "s7" },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({ preset: "cozy_village" });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["name"] = "cozy_village"');
    expect(call[1].code).toContain('["clockTime"] = 17.4');
    expect(call[1].code).toContain('["intensity"] = 0.35');
    expect(call[1].code).toContain('["tint"] = {255, 242, 220}');
    // Preset keys are lower-case, so the Luau side maps them to real property names.
    expect(call[1].code).toContain('intensity = "Intensity"');
    expect(call[1].code).toContain('nearIntensity = "NearIntensity"');
  });

  it("bloxmind_polish falls back to cozy_village for an unknown preset", async () => {
    const callTool = vi.fn(async () => text({ preset: "cozy_village" }));

    await callBloxMindTool(
      "bloxmind_polish",
      { preset: "banana", studio_id: "s7" },
      context(callTool),
    );

    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain('["name"] = "cozy_village"');
  });

  it("bloxmind_materials embeds only sanitised palette entries", async () => {
    const callTool = vi.fn(async () => text({ matched: 418, counts: { GLASS: 418 } }));

    const result = await callBloxMindTool(
      "bloxmind_materials",
      {
        scope: "workspace.City",
        palette: {
          GLASS: { color: [165, 195, 220], material: "Glass" },
          BAD: { color: "nope", material: "Not A Material!" },
        },
        studio_id: "s7",
      },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({ matched: 418 });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain(
      '["GLASS"] = {["color"] = {165, 195, 220}, ["material"] = "Glass"}',
    );
    expect(call[1].code).not.toContain('["BAD"]');
    expect(call[1].code).toContain('["match"] = "suffix"');
  });

  it("bloxmind_checkpoint saves with a sanitised label note", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return text("Saved: Saved to Roblox.");
    });

    const result = await callBloxMindTool(
      "bloxmind_checkpoint",
      { label: "before <rebuild>!! town-hall", studio_id: "s7" },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({
      saved: true,
      notes: "BloxMind checkpoint: before rebuild town-hall",
    });
    expect(calls).toEqual([
      {
        name: "save_place",
        args: { studio_id: "s7", notes: "BloxMind checkpoint: before rebuild town-hall" },
      },
    ]);
  });

  it("snippet history persists to the workspace and reloads after a restart", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "bloxmind-history-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    let probePresent = false;
    let makeProbeRuns = 0;
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "list_roblox_studios") return STUDIOS;
      const code = String(args.code ?? "");
      if (isKernelStatus(code)) return text("ready");
      if (code.includes("loaded.run")) {
        if (code.includes("makeProbe()")) {
          probePresent = true;
          makeProbeRuns += 1;
          return text({
            ok: true,
            calls: 1,
            logs: [],
            result: "created",
            changed: true,
            fingerprint: "F1",
            fingerprint_before: "F0",
          });
        }
        if (code.includes("return nil")) {
          return text({
            ok: true,
            calls: 2,
            logs: [],
            result: null,
            changed: false,
            fingerprint: probePresent ? "F1" : "F0",
            fingerprint_before: "F1",
          });
        }
        return text({
          ok: true,
          calls: 3,
          logs: [],
          result: null,
          changed: false,
          fingerprint: "F0",
          fingerprint_before: "F0",
        });
      }
      if (code.includes("history:Undo()")) {
        probePresent = false;
        return text({ ok: true, undone: 1 });
      }
      return text("direct");
    });
    const ctx = { ...context(callTool), workspace };

    const created = await callBloxMindTool(
      "bloxmind_luau",
      { code: "makeProbe()", studio_id: "persist-studio" },
      ctx,
    );
    expect(bodyOf(created).ok).toBe(true);

    const file = join(workspace, ".bloxmind", "snippet-history.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, { undo: unknown[] }>;
    expect(saved["persist-studio|Edit"]?.undo).toHaveLength(1);

    // Simulate an app restart: a fresh module instance with empty memory.
    vi.resetModules();
    const fresh = await import("@bloxmind/studio-bridge");
    const undone = await fresh.callBloxMindTool(
      "bloxmind_undo",
      { steps: 1, studio_id: "persist-studio" },
      ctx,
    );
    expect(bodyOf(undone)).toMatchObject({ ok: true, undone: 1, redo_available: 1 });

    const redone = await fresh.callBloxMindTool(
      "bloxmind_redo",
      { steps: 1, studio_id: "persist-studio" },
      ctx,
    );
    expect(bodyOf(redone)).toMatchObject({ ok: true, redone: 1, mode: "replay" });
    expect(makeProbeRuns).toBe(2);
    expect(probePresent).toBe(true);
  });
});

describe("bloxmind_doctor", () => {
  function doctorUpstream(
    options: { executeError?: string; kernelBlocked?: boolean; studioId?: string } = {},
  ) {
    let probePresent = false;
    let markerSet = false;
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "list_roblox_studios") {
        return text({
          studios: [
            { id: options.studioId ?? "doc-studio", placeId: 42, name: "Game (placeId: 42)" },
          ],
        });
      }
      const code = String(args.code ?? "");
      if (code.includes('["scope"] = "ServerStorage.BloxMindTools"')) {
        return options.executeError
          ? error(options.executeError)
          : text({ part_count: 1, overlaps: { count: 0 } });
      }
      if (isKernelStatus(code)) {
        return options.kernelBlocked
          ? error("The current thread cannot require 'ModuleScript' (capability LoadUnownedAsset)")
          : text("ready");
      }
      if (code.includes("BloxMindDoctorRequireProbe")) {
        return options.executeError
          ? error(options.executeError)
          : text(
              [
                "game=true",
                "workspace=true",
                "loadstring=function",
                "setfenv=function",
                "recordingInProgress=false",
                "canUndo=true",
                "requireModuleScript=42",
                "lightingRead=17.4",
                "lightingWrite=ok",
              ].join("\n"),
            );
      }
      if (code.includes("BloxMindKernelVersion")) {
        return options.executeError ? error(options.executeError) : text("3");
      }
      if (code.trim() === "return 1 + 1") {
        return options.executeError ? error(options.executeError) : text("2");
      }
      if (code.includes("loaded.run")) {
        if (code.includes("__bloxmindDoctorMarker = 12345")) {
          markerSet = true;
          return text({
            ok: true,
            calls: 1,
            logs: [],
            result: ["DataModel", "Workspace", "function", "userdata", "userdata"],
            changed: false,
            fingerprint: "F0",
            fingerprint_before: "F0",
          });
        }
        if (code.includes("return __bloxmindDoctorMarker")) {
          return text({
            ok: true,
            calls: 2,
            logs: [],
            result: markerSet ? 12345 : null,
            changed: false,
            fingerprint: "F0",
            fingerprint_before: "F0",
          });
        }
        if (code.includes("BloxMindDoctorProbePart")) {
          if (code.includes("Instance.new")) {
            probePresent = true;
            return text({
              ok: true,
              calls: 3,
              logs: [],
              result: "created",
              changed: true,
              fingerprint: "F1",
              fingerprint_before: "F0",
            });
          }
          if (code.includes("Destroy")) {
            probePresent = false;
            return text({
              ok: true,
              calls: 4,
              logs: [],
              result: "cleaned",
              changed: true,
              fingerprint: "F0",
              fingerprint_before: "F1",
            });
          }
          return text({
            ok: true,
            calls: 5,
            logs: [],
            result: probePresent,
            changed: false,
            fingerprint: probePresent ? "F1" : "F0",
            fingerprint_before: probePresent ? "F1" : "F0",
          });
        }
        if (code.includes("return nil")) {
          return text({
            ok: true,
            calls: 6,
            logs: [],
            result: null,
            changed: false,
            fingerprint: probePresent ? "F1" : "F0",
            fingerprint_before: "F1",
          });
        }
        return text({
          ok: true,
          calls: 7,
          logs: [],
          result: null,
          changed: false,
          fingerprint: "F0",
          fingerprint_before: "F0",
        });
      }
      if (code.includes("history:Undo()")) {
        probePresent = false;
        return text({ ok: true, undone: 1 });
      }
      if (code.includes("history:Redo()")) {
        return text({ ok: false, error: "Nothing to redo.", canRedo: false });
      }
      return text("direct");
    });
    return { callTool, probePresent: () => probePresent };
  }

  const doctorTools = [
    "execute_luau",
    "list_roblox_studios",
    "search_game_tree",
    "save_place",
    "multi_edit",
    "wait_job_finished",
  ].map((name) => ({ name, description: "", inputSchema: { type: "object" as const } })) as Tool[];

  const checkByName = (body: Record<string, unknown>, name: string) =>
    (body.checks as Array<Record<string, unknown>>).find((check) => check.name === name);

  it("reports all-green on a healthy Studio, including the undo/redo round-trip", async () => {
    const upstream = doctorUpstream({ studioId: "doc-healthy" });

    const result = await callBloxMindTool(
      "bloxmind_doctor",
      { studio_id: "doc-healthy" },
      context(upstream.callTool, doctorTools),
    );

    const body = bodyOf(result);
    expect(body.ok).toBe(true);
    expect(body.summary).toContain("0 failed");
    expect(checkByName(body, "undo_redo_roundtrip")).toMatchObject({ status: "pass" });
    expect(checkByName(body, "kernel_persistence")).toMatchObject({ status: "pass" });
    expect(checkByName(body, "geometry_qa")).toMatchObject({ status: "pass" });
    // Round-trip is net-neutral: the probe part was destroyed again.
    expect(upstream.probePresent()).toBe(false);
  });

  it("diagnoses the wedged-recording failure with a recovery hint", async () => {
    const upstream = doctorUpstream({
      executeError: "No recording in progress.",
      studioId: "doc-wedged",
    });

    const result = await callBloxMindTool(
      "bloxmind_doctor",
      { studio_id: "doc-wedged" },
      context(upstream.callTool, doctorTools),
    );

    const body = bodyOf(result);
    expect(body.ok).toBe(false);
    const execute = checkByName(body, "execute_luau");
    expect(execute).toMatchObject({ status: "fail" });
    expect(String(execute?.hint)).toContain("restart Studio");
    expect(checkByName(body, "undo_redo_roundtrip")).toMatchObject({ status: "skip" });
  });

  it("flags a stateless kernel when require is blocked", async () => {
    const upstream = doctorUpstream({ kernelBlocked: true, studioId: "doc-blocked" });

    const result = await callBloxMindTool(
      "bloxmind_doctor",
      { studio_id: "doc-blocked" },
      context(upstream.callTool, doctorTools),
    );

    const body = bodyOf(result);
    expect(body.ok).toBe(false);
    expect(checkByName(body, "kernel_env")).toMatchObject({ status: "fail" });
    expect(checkByName(body, "undo_redo_roundtrip")).toMatchObject({ status: "skip" });
  });

  it("skips the round-trip when roundtrip=false", async () => {
    const upstream = doctorUpstream({ studioId: "doc-readonly" });

    const result = await callBloxMindTool(
      "bloxmind_doctor",
      { studio_id: "doc-readonly", roundtrip: false },
      context(upstream.callTool, doctorTools),
    );

    const body = bodyOf(result);
    expect(body.ok).toBe(true);
    expect(checkByName(body, "undo_redo_roundtrip")).toMatchObject({ status: "skip" });
    expect(upstream.probePresent()).toBe(false);
  });
});

describe("bloxmind_tools", () => {
  it("returns compact signatures for every connected tool", async () => {
    const tools: Tool[] = [
      {
        name: "execute_luau",
        description: "Runs Luau code in Studio.\nMore detail.",
        inputSchema: {
          type: "object",
          required: ["code", "datamodel_type"],
          properties: {
            code: { type: "string" },
            datamodel_type: { type: "string" },
            studio_id: { type: "string" },
          },
        },
        annotations: { readOnlyHint: false },
      },
      {
        name: "script_read",
        description: "Reads a script.",
        inputSchema: {
          type: "object",
          required: ["file_path"],
          properties: { file_path: { type: "string" } },
        },
        annotations: { readOnlyHint: true },
      },
    ];

    const result = await callBloxMindTool("bloxmind_tools", {}, context(vi.fn(), tools));

    const body = textOf(result);
    expect(body).toContain("Studio tools (2)");
    expect(body).toContain(
      "execute_luau(code: string, datamodel_type: string, studio_id?: string)",
    );
    expect(body).toContain("script_read(file_path: string) [read-only]");
  });

  it("filters by name", async () => {
    const tools: Tool[] = [
      { name: "execute_luau", description: "Run", inputSchema: { type: "object" } },
      { name: "script_read", description: "Read", inputSchema: { type: "object" } },
    ];
    const result = await callBloxMindTool(
      "bloxmind_tools",
      { filter: "script" },
      context(vi.fn(), tools),
    );
    const body = textOf(result);
    expect(body).toContain("script_read");
    expect(body).not.toContain("execute_luau");
  });
});

describe("bloxmind_undo", () => {
  it("undoes the requested number of waypoints", async () => {
    const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => {
      return text({ ok: true, undone: 2 });
    });

    const result = await callBloxMindTool(
      "bloxmind_undo",
      { steps: 2, studio_id: "s9" },
      context(callTool),
    );

    expect(bodyOf(result)).toMatchObject({ ok: true, undone: 2 });
    const call = callTool.mock.calls[0] as unknown as [string, { code: string }];
    expect(call[1].code).toContain("for _ = 1, 2 do");
    expect(call[1].code).toContain("history:Undo()");
  });
});

describe("bloxmind_redo replay", () => {
  /** Fake Studio: makePart() changes F0 -> F1; "return nil" reports the post-undo hash. */
  function redoUpstream(afterUndoFingerprint: string) {
    const calls: FakeCall[] = [];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "list_roblox_studios") return STUDIOS;
      const code = String(args.code ?? "");
      if (isKernelStatus(code)) return text("ready");
      if (code.includes("loaded.run")) {
        if (code.includes("makePart()")) {
          return text({
            ok: true,
            calls: 1,
            logs: [],
            result: null,
            changed: true,
            fingerprint: "F1",
            fingerprint_before: "F0",
          });
        }
        if (code.includes("return nil")) {
          return text({
            ok: true,
            calls: 9,
            logs: [],
            result: null,
            changed: false,
            fingerprint: afterUndoFingerprint,
            fingerprint_before: "F1",
          });
        }
        return text({
          ok: true,
          calls: 2,
          logs: [],
          result: 1,
          changed: false,
          fingerprint: "F1",
          fingerprint_before: "F1",
        });
      }
      if (code.includes("history:Undo()")) return text({ ok: true, undone: 1 });
      if (code.includes("history:Redo()")) {
        return text({ ok: false, error: "Nothing to redo.", canRedo: false });
      }
      return text("direct");
    });
    const replayCount = () =>
      calls.filter(
        (call) =>
          String(call.args.code).includes("loaded.run") &&
          String(call.args.code).includes("makePart()"),
      ).length;
    return { calls, callTool, replayCount };
  }

  it("replays the undone snippet because Studio's redo stack does not survive the call", async () => {
    const upstream = redoUpstream("F0");
    const ctx = context(upstream.callTool);
    const studio = "redo-replay-1";

    await callBloxMindTool("bloxmind_luau", { code: "makePart()", studio_id: studio }, ctx);
    // A read-only snippet must not enter the snippet history.
    await callBloxMindTool("bloxmind_luau", { code: "return 1", studio_id: studio }, ctx);

    const undone = await callBloxMindTool("bloxmind_undo", { steps: 1, studio_id: studio }, ctx);
    expect(bodyOf(undone)).toMatchObject({ ok: true, undone: 1, redo_available: 1 });

    const redone = await callBloxMindTool("bloxmind_redo", { steps: 1, studio_id: studio }, ctx);
    expect(bodyOf(redone)).toMatchObject({ ok: true, redone: 1, mode: "replay" });
    // Once for the original build, once for the replay; no Studio Redo() call.
    expect(upstream.replayCount()).toBe(2);
    expect(upstream.calls.some((call) => String(call.args.code).includes("history:Redo()"))).toBe(
      false,
    );
  });

  it("does not replay when the undo reverted a foreign edit", async () => {
    const upstream = redoUpstream("FX");
    const ctx = context(upstream.callTool);
    const studio = "redo-foreign-1";

    await callBloxMindTool("bloxmind_luau", { code: "makePart()", studio_id: studio }, ctx);

    const undone = await callBloxMindTool("bloxmind_undo", { steps: 1, studio_id: studio }, ctx);
    expect(bodyOf(undone)).toMatchObject({ ok: true, undone: 1 });
    expect(bodyOf(undone).redo_available).toBeUndefined();

    const redone = await callBloxMindTool("bloxmind_redo", { steps: 1, studio_id: studio }, ctx);
    expect(bodyOf(redone)).toMatchObject({ ok: false, error: "Nothing to redo." });
    expect(upstream.replayCount()).toBe(1);
    expect(upstream.calls.some((call) => String(call.args.code).includes("history:Redo()"))).toBe(
      true,
    );
  });
});

describe("broker registration", () => {
  function fakeUpstream(): StudioMcpUpstream {
    return {
      callTool: async (name, args) => {
        if (name === "execute_luau" && String(args.code).includes('return "ready"')) {
          return text("ready");
        }
        return text({ ok: true, result: "ok" });
      },
      close: async () => {},
      listTools: async () => ({
        tools: [
          {
            name: "execute_luau",
            description: "Run Luau",
            inputSchema: { type: "object", properties: { code: { type: "string" } } },
          },
        ],
      }),
      onToolsChanged: () => {},
      ready: async () => {},
      status: () => ({ state: "connected" }),
    };
  }

  it("lists BloxMind's tools over MCP and runs them through the broker", async () => {
    const broker: StudioMcpBrokerResource = await startStudioMcpBroker(fakeUpstream(), {
      workspace: undefined,
    });
    cleanups.push(() => broker.close());

    const client = new Client({ name: "bloxmind-tools-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(broker.info.url), {
      requestInit: { headers: broker.info.headers },
    });
    await client.connect(transport);
    cleanups.push(() => client.close());

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    for (const tool of BLOXMIND_TOOLS) expect(names).toContain(tool.name);

    const catalog = (await client.callTool({
      name: "bloxmind_tools",
      arguments: {},
    })) as CallToolResult;
    const catalogText = catalog.content.find((part) => part.type === "text")?.text ?? "";
    expect(catalogText).toContain("execute_luau");
    expect(catalogText).toContain("bloxmind_luau");

    const ran = (await client.callTool({
      name: "bloxmind_luau",
      arguments: { code: "x = 1", studio_id: "s10" },
    })) as CallToolResult;
    const body = JSON.parse(ran.content.find((part) => part.type === "text")?.text ?? "{}");
    expect(body).toMatchObject({ ok: true, mode: "persistent" });
  });
});
