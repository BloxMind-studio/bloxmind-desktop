/**
 * Diagnostics snapshot: one honest health picture for the engine, Studio, the project index
 * and Blender, plus a copyable support bundle. The snapshot deliberately has no credential
 * fields — port numbers and workspace paths are fine to share, bearer tokens never are.
 */

export type DiagnosticTone = "ok" | "warn" | "bad" | "neutral";

export interface DiagnosticRow {
  readonly label: string;
  readonly status: string;
  readonly tone: DiagnosticTone;
  readonly detail?: string;
}

export interface DiagnosticsSnapshot {
  readonly appVersion?: string | null;
  readonly engine: {
    readonly status: string;
    readonly ready: boolean;
    readonly port: number;
    readonly initError?: string | null;
  };
  readonly studio: {
    readonly connection: string;
    readonly brokerState?: string | null;
    readonly problem?: string | null;
  };
  readonly studioTarget?: {
    readonly label: string;
    readonly detail?: string | null;
    readonly placeId?: string | null;
  } | null;
  readonly projectIndex?: {
    readonly waiting: boolean;
    readonly error?: string | null;
    readonly totalScripts?: number;
    readonly totalModules?: number;
    readonly unreadable?: number;
    readonly partial?: boolean;
  } | null;
  readonly blender?: {
    readonly state: string;
    readonly running?: boolean;
  } | null;
  readonly generatedAt: number;
}

const STUDIO_PROBLEM_LABELS: Record<string, string> = {
  not_installed: "Roblox Studio isn't installed",
  helper_missing:
    "Studio's MCP helper (StudioMCP.exe) is missing — open Studio once so it installs",
  unavailable: "Studio MCP is unavailable right now",
};

export function diagnosticRows(snapshot: DiagnosticsSnapshot): DiagnosticRow[] {
  const rows: DiagnosticRow[] = [];

  if (snapshot.engine.ready) {
    rows.push({
      label: "AI engine",
      status: "Ready",
      tone: "ok",
      detail: `Local port ${snapshot.engine.port}`,
    });
  } else if (snapshot.engine.status === "error") {
    rows.push({
      label: "AI engine",
      status: "Failed to start",
      tone: "bad",
      detail: snapshot.engine.initError ?? undefined,
    });
  } else {
    rows.push({ label: "AI engine", status: "Starting…", tone: "neutral" });
  }

  const broker = snapshot.studio.brokerState;
  if (broker === "connected" || snapshot.studio.connection === "connected") {
    rows.push({ label: "Roblox Studio", status: "Connected", tone: "ok" });
  } else if (snapshot.studio.problem) {
    rows.push({
      label: "Roblox Studio",
      status: STUDIO_PROBLEM_LABELS[snapshot.studio.problem] ?? snapshot.studio.problem,
      tone: "bad",
    });
  } else if (broker && broker !== "waiting") {
    rows.push({ label: "Roblox Studio", status: broker, tone: "warn" });
  } else {
    rows.push({ label: "Roblox Studio", status: "Waiting for Studio", tone: "neutral" });
  }

  const target = snapshot.studioTarget;
  rows.push(
    target
      ? {
          label: "Studio target",
          status: target.label,
          tone: "ok",
          detail: target.placeId ? `Place ${target.placeId}` : (target.detail ?? undefined),
        }
      : { label: "Studio target", status: "None selected", tone: "neutral" },
  );

  const index = snapshot.projectIndex;
  if (!index) {
    rows.push({ label: "Project index", status: "Not indexed yet", tone: "neutral" });
  } else if (index.waiting) {
    rows.push({
      label: "Project index",
      status: "Waiting for a place to open",
      tone: "neutral",
    });
  } else if (index.error) {
    rows.push({ label: "Project index", status: "Failed", tone: "bad", detail: index.error });
  } else {
    const total = (index.totalScripts ?? 0) + (index.totalModules ?? 0);
    const degraded = (index.unreadable ?? 0) > 0 || index.partial === true;
    rows.push({
      label: "Project index",
      status: degraded ? "Ready (incomplete)" : "Ready",
      tone: degraded ? "warn" : "ok",
      detail: [
        `${total} scripts`,
        (index.unreadable ?? 0) > 0 ? `${index.unreadable} unreadable` : null,
        index.partial ? "partial read" : null,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }

  const blender = snapshot.blender;
  if (!blender) {
    rows.push({ label: "Blender", status: "Unknown", tone: "neutral" });
  } else if (blender.state === "ready") {
    rows.push({
      label: "Blender",
      status: blender.running ? "Open" : "Ready",
      tone: "ok",
    });
  } else if (blender.state === "installing") {
    rows.push({ label: "Blender", status: "Installing", tone: "warn" });
  } else if (blender.state === "unsupported") {
    rows.push({ label: "Blender", status: "Not available here", tone: "neutral" });
  } else {
    rows.push({ label: "Blender", status: "Not installed", tone: "neutral" });
  }

  return rows;
}

export function overallHealth(rows: readonly DiagnosticRow[]): {
  tone: DiagnosticTone;
  summary: string;
} {
  if (rows.some((row) => row.tone === "bad")) {
    return { tone: "bad", summary: "Something needs attention" };
  }
  if (rows.some((row) => row.tone === "warn")) {
    return { tone: "warn", summary: "Working, with warnings" };
  }
  if (rows.length > 0 && rows.every((row) => row.tone === "ok" || row.label === "Blender")) {
    return { tone: "ok", summary: "All core systems ready" };
  }
  return { tone: "neutral", summary: "Still starting up" };
}

/** Plain-text support bundle. Contains only fields from DiagnosticsSnapshot — never credentials. */
export function buildSupportBundle(snapshot: DiagnosticsSnapshot): string {
  const rows = diagnosticRows(snapshot);
  const lines = [
    "BloxMind diagnostics",
    `Generated: ${new Date(snapshot.generatedAt).toISOString()}`,
    `App version: ${snapshot.appVersion ?? "unknown"}`,
    `Engine port: ${snapshot.engine.port}`,
    "",
    ...rows.map(
      (row) =>
        `${row.label}: ${row.status}${row.detail ? ` — ${row.detail}` : ""} [${row.tone.toUpperCase()}]`,
    ),
  ];
  return lines.join("\n");
}
