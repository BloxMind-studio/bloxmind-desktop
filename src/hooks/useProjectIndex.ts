import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Schema } from "effect";
import { useCallback, useMemo, useRef } from "react";

import { BUILTIN_PROJECT_INDEX_PROGRAM } from "@/lib/builtinProjectPrograms";
import { desktop } from "@/lib/desktop";
import {
  type ProjectSkeleton,
  ProjectSkeletonSchema,
  toProjectIndexPrevious,
} from "@/lib/projectIndex";
import { persistIndex, readPersistedIndex } from "@/lib/projectIndexCache";
import { qk } from "@/lib/queryKeys";
import { useOpenCodeClient } from "@/providers/OpenCodeClientProvider";
import { useStudioTargetOptional } from "@/providers/StudioTargetProvider";

/** Studio refusing a read because of its own state is a wait, not an index failure. */
function isStudioWaiting(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /Place is not open/i.test(message) ||
    /studio_id\W*is not connected/i.test(message) ||
    /not available in \w+ mode/i.test(message)
  );
}

/**
 * Compile and invoke the project index program to build a dependency graph
 * of all scripts in the current Roblox Studio place.
 *
 * Uses the built-in program ({@link BUILTIN_PROJECT_INDEX_PROGRAM}) via the
 * `GeneratedProgramRuntime` desktop bridge. The result is validated against
 * {@link ProjectSkeletonSchema} before being returned.
 *
 * Automatic refreshes are incremental: the previous skeleton is handed to the program, which
 * re-reads only scripts whose tree row changed. The manual refresh forces a full re-read.
 * Returns `null` when Studio isn't connected or the index hasn't been built yet.
 *
 * @returns The project skeleton, loading state, error message, and a refresh callback.
 */
export function useProjectIndex(): {
  skeleton: ProjectSkeleton | null;
  isLoading: boolean;
  isFetching: boolean;
  error: string | null;
  /** Studio is connected but its place isn't open yet; not a failure. */
  waiting: boolean;
  refresh: () => void;
} {
  const { client, ready } = useOpenCodeClient();
  const studioTarget = useStudioTargetOptional();
  const queryClient = useQueryClient();
  const hasStudioTarget = Boolean(studioTarget?.selected) && studioTarget?.status === "ready";

  // Per-target query key so switching Studio targets re-indexes.
  const targetKey = studioTarget?.selected?.key;
  const projectIndexKey = useMemo(
    () => (targetKey ? [...qk.projectIndex, targetKey] : qk.projectIndex),
    [targetKey],
  );
  // The manual Index button forces a full re-read; automatic refreshes reuse the last skeleton
  // and only re-read scripts whose tree row changed.
  const forceFullRef = useRef(false);

  const { data, isLoading, isFetching, error } = useQuery<ProjectSkeleton | null>({
    queryKey: projectIndexKey,
    queryFn: async () => {
      if (!client || !hasStudioTarget || !targetKey) return null;

      // Step 1: Compile the built-in program via the GeneratedProgramRuntime.
      const program = await desktop.compileProjectIndexProgram(BUILTIN_PROJECT_INDEX_PROGRAM);
      if (!program) return null;

      // Step 2: Invoke the compiled program with the selected Studio target.
      // Studio's tools need the real studio_id; without it they fail.
      // Hand over the last skeleton so unchanged scripts are not re-read on automatic refreshes.
      // On a cold start the persisted skeleton for this target plays the same role; the program
      // verifies fingerprints against the live tree, so a stale hint can only cost a re-read.
      const cached = queryClient.getQueryData<ProjectSkeleton>(projectIndexKey);
      const previous = forceFullRef.current
        ? null
        : cached
          ? toProjectIndexPrevious(cached)
          : readPersistedIndex(targetKey);
      forceFullRef.current = false;
      const skeleton = await desktop.invokeProjectIndexProgram(program, targetKey, previous);
      if (!skeleton) return null;

      // Validate the result against our schema via the runtime Effect system.
      const decoded = Schema.decodeUnknownSync(ProjectSkeletonSchema)(skeleton);
      persistIndex(targetKey, decoded);
      return decoded;
    },
    enabled: ready && !!client && hasStudioTarget,
    // Keep the index around, but refresh it while the place is open so the
    // header marker and the prompt context stay in step with Studio edits.
    staleTime: 30_000,
    // While indexing keeps failing, back off instead of re-reading every script every 30s.
    refetchInterval: (query) =>
      !ready || !hasStudioTarget ? false : query.state.error ? 120_000 : 30_000,
    refetchOnWindowFocus: true,
    retry: (count, failure) => (isStudioWaiting(failure) ? false : count < 2),
    retryDelay: 1_000,
  });

  const waiting = error ? isStudioWaiting(error) : false;

  const refresh = useCallback(() => {
    forceFullRef.current = true;
    void queryClient.invalidateQueries({ queryKey: projectIndexKey });
  }, [queryClient, projectIndexKey]);

  return {
    skeleton: data ?? null,
    isLoading,
    isFetching,
    error: waiting ? null : error ? (error instanceof Error ? error.message : String(error)) : null,
    waiting,
    refresh,
  };
}
