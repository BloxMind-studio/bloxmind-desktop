import { type StudioMcpUpstream, startStudioMcpBroker } from "@bloxmind/studio-bridge";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const tools: Tool[] = [
  {
    name: "script_read",
    description: "Read a script",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "execute_luau",
    description: "Run Luau",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false },
  },
];

const errorResult = (text: string) => ({
  isError: true,
  content: [{ type: "text" as const, text }],
});
const okResult = (text: string) => ({ content: [{ type: "text" as const, text }] });

function fakeUpstream(callTool: StudioMcpUpstream["callTool"]): StudioMcpUpstream {
  return {
    listTools: vi.fn().mockResolvedValue({ tools }),
    callTool,
    onToolsChanged: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function start(upstream: StudioMcpUpstream, now?: () => number) {
  const broker = await startStudioMcpBroker(upstream, {
    retryGuard: { maxIdenticalFailures: 3, cooldownMs: 30_000, now },
  });
  cleanups.push(() => broker.close());
  return broker;
}

describe("Studio MCP identical-failure retry guard", () => {
  it("pauses an identical failing read-only call after the limit, regardless of key order", async () => {
    const upstreamCall = vi.fn().mockResolvedValue(errorResult("datamodel_type is required"));
    const broker = await start(fakeUpstream(upstreamCall));

    for (let i = 0; i < 3; i++) {
      const result = await broker.callTool("script_read", { a: 1, b: 2 });
      expect(result.isError).toBe(true);
    }
    expect(upstreamCall).toHaveBeenCalledTimes(3);

    const paused = await broker.callTool("script_read", { b: 2, a: 1 });
    expect(upstreamCall).toHaveBeenCalledTimes(3);
    expect(paused.isError).toBe(true);
    const text = paused.content.find((part) => part.type === "text")?.text ?? "";
    expect(text).toContain("paused this identical call");
    expect(text).toContain("datamodel_type is required");
  });

  it("does not pause different arguments", async () => {
    const upstreamCall = vi.fn().mockResolvedValue(errorResult("nope"));
    const broker = await start(fakeUpstream(upstreamCall));

    for (const target of ["game.A", "game.B", "game.C", "game.D"]) {
      await broker.callTool("script_read", { target_file: target });
    }
    expect(upstreamCall).toHaveBeenCalledTimes(4);
  });

  it("resets the count after a success", async () => {
    const upstreamCall = vi
      .fn()
      .mockResolvedValueOnce(errorResult("nope"))
      .mockResolvedValueOnce(errorResult("nope"))
      .mockResolvedValueOnce(okResult("ok"))
      .mockResolvedValue(errorResult("nope"));
    const broker = await start(fakeUpstream(upstreamCall));

    for (let i = 0; i < 5; i++) await broker.callTool("script_read", { target_file: "game.A" });
    // 2 failures + 1 success (reset) + 2 failures: never reaches the limit, all reach upstream.
    expect(upstreamCall).toHaveBeenCalledTimes(5);
  });

  it("never pauses mutating tools", async () => {
    const upstreamCall = vi.fn().mockResolvedValue(errorResult("boom"));
    const broker = await start(fakeUpstream(upstreamCall));

    for (let i = 0; i < 5; i++) await broker.callTool("execute_luau", { code: "print(1)" });
    expect(upstreamCall).toHaveBeenCalledTimes(5);
  });

  it("counts thrown errors and suppresses instead of throwing once paused", async () => {
    const upstreamCall = vi.fn().mockRejectedValue(new Error("helper exploded"));
    const broker = await start(fakeUpstream(upstreamCall));

    for (let i = 0; i < 3; i++) {
      await expect(broker.callTool("script_read", { target_file: "game.A" })).rejects.toThrow(
        "helper exploded",
      );
    }
    const paused = await broker.callTool("script_read", { target_file: "game.A" });
    expect(upstreamCall).toHaveBeenCalledTimes(3);
    expect(paused.isError).toBe(true);
  });

  it("allows one probe again after the cooldown", async () => {
    let now = 1_000_000;
    const upstreamCall = vi.fn().mockResolvedValue(errorResult("still broken"));
    const broker = await start(fakeUpstream(upstreamCall), () => now);

    for (let i = 0; i < 3; i++) await broker.callTool("script_read", { target_file: "game.A" });
    await broker.callTool("script_read", { target_file: "game.A" });
    expect(upstreamCall).toHaveBeenCalledTimes(3);

    now += 31_000;
    await broker.callTool("script_read", { target_file: "game.A" });
    expect(upstreamCall).toHaveBeenCalledTimes(4);

    // The probe failed again, so identical calls are paused once more.
    await broker.callTool("script_read", { target_file: "game.A" });
    expect(upstreamCall).toHaveBeenCalledTimes(4);
  });
});
