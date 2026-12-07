import { describe, expect, it } from "vitest";
import {
  buildSupportBundle,
  type DiagnosticsSnapshot,
  diagnosticRows,
  overallHealth,
} from "../lib/diagnostics";

const healthy: DiagnosticsSnapshot = {
  appVersion: "0.16.1",
  engine: { status: "ready", ready: true, port: 4096 },
  studio: { connection: "connected", brokerState: "connected" },
  studioTarget: { label: "My Place", placeId: "123" },
  projectIndex: {
    waiting: false,
    totalScripts: 40,
    totalModules: 12,
    unreadable: 0,
    partial: false,
  },
  blender: { state: "ready", running: true },
  generatedAt: 0,
};

const row = (rows: ReturnType<typeof diagnosticRows>, label: string) =>
  rows.find((entry) => entry.label === label);

describe("diagnostic rows", () => {
  it("reports a healthy system as ready across the board", () => {
    const rows = diagnosticRows(healthy);
    expect(row(rows, "AI engine")).toMatchObject({ status: "Ready", tone: "ok" });
    expect(row(rows, "Roblox Studio")).toMatchObject({ status: "Connected", tone: "ok" });
    expect(row(rows, "Studio target")?.status).toBe("My Place");
    expect(row(rows, "Project index")).toMatchObject({ tone: "ok" });
    expect(row(rows, "Project index")?.detail).toContain("52 scripts");
    expect(row(rows, "Blender")).toMatchObject({ status: "Open", tone: "ok" });
    expect(overallHealth(rows).tone).toBe("ok");
  });

  it("surfaces engine failure and Studio problems as bad", () => {
    const rows = diagnosticRows({
      ...healthy,
      engine: { status: "error", ready: false, port: 0, initError: "blocked_by_security" },
      studio: { connection: "waiting", brokerState: "waiting", problem: "helper_missing" },
    });
    expect(row(rows, "AI engine")).toMatchObject({ tone: "bad", detail: "blocked_by_security" });
    expect(row(rows, "Roblox Studio")?.tone).toBe("bad");
    expect(row(rows, "Roblox Studio")?.status).toContain("StudioMCP.exe");
    expect(overallHealth(rows).tone).toBe("bad");
  });

  it("marks an incomplete index as a warning, not a failure", () => {
    const rows = diagnosticRows({
      ...healthy,
      projectIndex: {
        waiting: false,
        totalScripts: 10,
        totalModules: 2,
        unreadable: 3,
        partial: true,
      },
    });
    expect(row(rows, "Project index")).toMatchObject({ tone: "warn" });
    expect(row(rows, "Project index")?.detail).toContain("3 unreadable");
    expect(overallHealth(rows).tone).toBe("warn");
  });

  it("treats a waiting index and missing Blender as neutral", () => {
    const rows = diagnosticRows({
      ...healthy,
      projectIndex: { waiting: true },
      blender: { state: "not_installed" },
    });
    expect(row(rows, "Project index")?.tone).toBe("neutral");
    expect(row(rows, "Blender")).toMatchObject({ status: "Not installed", tone: "neutral" });
  });
});

describe("support bundle", () => {
  it("contains the health picture and no credential-shaped fields", () => {
    const bundle = buildSupportBundle({
      ...healthy,
      // Even if a caller stuffs secrets into the object, only known fields are serialized.
      engine: { ...healthy.engine, authorization: "Basic c2VjcmV0" } as never,
    });
    expect(bundle).toContain("BloxMind diagnostics");
    expect(bundle).toContain("App version: 0.16.1");
    expect(bundle).toContain("AI engine: Ready");
    expect(bundle).toContain("Project index: Ready");
    expect(bundle).not.toContain("c2VjcmV0");
    expect(bundle.toLowerCase()).not.toContain("authorization");
    expect(bundle.toLowerCase()).not.toContain("bearer");
  });
});
