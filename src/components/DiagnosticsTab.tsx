import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useStudioConnection } from "@/hooks/useStudioConnection";
import { desktop } from "@/lib/desktop";
import {
  buildSupportBundle,
  type DiagnosticsSnapshot,
  type DiagnosticTone,
  diagnosticRows,
  overallHealth,
} from "@/lib/diagnostics";
import { qk } from "@/lib/queryKeys";
import { useOpenCodeClient } from "@/providers/OpenCodeClientProvider";
import { useProjectIndexContext } from "@/providers/ProjectIndexProvider";
import { useStudioTargetOptional } from "@/providers/StudioTargetProvider";

const TONE_DOT: Record<DiagnosticTone, string> = {
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  bad: "bg-red-500",
  neutral: "bg-muted-foreground/40",
};

export function DiagnosticsTab() {
  const { status: engineStatus, port, ready, initError } = useOpenCodeClient();
  const studio = useStudioConnection();
  const studioTarget = useStudioTargetOptional();
  const projectIndex = useProjectIndexContext();
  const queryClient = useQueryClient();
  const [copied, setCopied] = useState(false);

  const brokerStatus = useQuery({
    queryKey: qk.studioMcpStatus,
    queryFn: () => desktop.getStudioMcpStatus(),
    refetchInterval: 10_000,
  });
  const blender = useQuery({
    queryKey: qk.blenderTools,
    queryFn: () => desktop.getBlenderToolsState(),
    refetchInterval: 10_000,
  });
  const version = useQuery({
    queryKey: ["app-version"],
    queryFn: () => desktop.getVersion(),
  });

  const snapshot: DiagnosticsSnapshot = useMemo(
    () => ({
      appVersion: version.data ?? null,
      engine: { status: engineStatus, ready, port, initError },
      studio: {
        connection: studio.state,
        brokerState: brokerStatus.data?.state ?? null,
        problem: studio.problem,
      },
      studioTarget: studioTarget?.selected ?? null,
      projectIndex: {
        waiting: projectIndex.waiting,
        error: projectIndex.error,
        totalScripts: projectIndex.skeleton?.totalScripts,
        totalModules: projectIndex.skeleton?.totalModuleScripts,
        unreadable: projectIndex.skeleton?.unreadableScripts,
        partial: projectIndex.skeleton?.partial,
      },
      blender: blender.data
        ? {
            state: blender.data.state,
            running: blender.data.state === "ready" ? blender.data.running : undefined,
          }
        : null,
      generatedAt: Date.now(),
    }),
    [
      version.data,
      engineStatus,
      ready,
      port,
      initError,
      studio.state,
      studio.problem,
      brokerStatus.data,
      studioTarget?.selected,
      projectIndex.waiting,
      projectIndex.error,
      projectIndex.skeleton,
      blender.data,
    ],
  );

  const rows = diagnosticRows(snapshot);
  const health = overallHealth(rows);

  async function copyBundle() {
    try {
      const text = buildSupportBundle({ ...snapshot, generatedAt: Date.now() });
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
      toast.success("Diagnostics copied", {
        description: "Paste it into a bug report. It contains no tokens or passwords.",
      });
    } catch {
      toast.error("Couldn't copy diagnostics", {
        description: "Your clipboard may be unavailable in this window.",
      });
    }
  }

  function refreshAll() {
    void brokerStatus.refetch();
    void blender.refetch();
    void version.refetch();
    studio.checkAgain();
    projectIndex.refresh();
    void queryClient.invalidateQueries({ queryKey: qk.studioConnection });
  }

  return (
    <div className="mx-auto w-full max-w-lg px-6 py-8">
      <h4 className="font-serif text-lg italic text-foreground">Diagnostics</h4>
      <p className="mt-1 text-xs text-muted-foreground">
        Live health for the engine, Studio, the project index and Blender — the first place to look
        when a build misbehaves.
      </p>

      <div className="mt-6 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span
            className={`h-2.5 w-2.5 rounded-full ${TONE_DOT[health.tone]}`}
            aria-hidden="true"
          />
          <span className="text-sm font-medium">{health.summary}</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={refreshAll}
            className="rounded-md border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={() => void copyBundle()}
            className="rounded-md bg-foreground px-3 py-1.5 text-xs font-medium text-background transition-opacity hover:opacity-90"
          >
            {copied ? "Copied" : "Copy support bundle"}
          </button>
        </div>
      </div>

      <div className="mt-4 divide-y rounded-lg border bg-card">
        {rows.map((row) => (
          <div key={row.label} className="flex items-start gap-3 px-4 py-3">
            <span
              className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${TONE_DOT[row.tone]}`}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-sm font-medium">{row.label}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{row.status}</span>
              </div>
              {row.detail ? (
                <p className="mt-0.5 break-words text-[11px] leading-relaxed text-muted-foreground">
                  {row.detail}
                </p>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
        The support bundle contains versions, ports and status only — never sign-in tokens or
        passwords. If the project index looks wrong here, use Refresh (or the Index button in the
        chat header) to force a full re-read.
      </p>
    </div>
  );
}
