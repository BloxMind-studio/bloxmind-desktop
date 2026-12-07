import { join } from "node:path";

import {
  type StudioMcpBrokerInfo,
  type StudioMcpBrokerResource as SharedBrokerResource,
  type StudioMcpConnection as SharedStudioMcpConnection,
  type StudioMcpHelperProbe,
  type StudioMcpStartFailureReason,
  type StudioMcpStatus,
  type RetryGuardOptions,
  type StudioMcpUpstream,
  type ToolCallOptions,
  SdkStudioMcpUpstream,
  StudioMcpConnection,
  classifyStudioMcpStartFailure,
  describeConnectFailure,
  describeMissingHelper,
  ensureFolder,
  resolveStudioMcpHelper,
  startStudioMcpBroker as startSharedBroker,
  workspaceFailureReason,
} from "@bloxmind/studio-bridge";
import { Context, Data, Effect, Layer, Schedule } from "effect";

/**
 * The desktop's Effect facade over `@bloxmind/studio-bridge`.
 *
 * The broker itself, the Studio helper discovery and the workspace folder
 * helpers live in the shared package so the desktop app and the standalone
 * `bloxmind-mcp-server` cannot drift apart again. This file only adapts them to
 * the app's Effect services, which `electron/main.ts` and the IPC layer consume.
 */

// Re-exported so existing imports from this module keep working.
export {
  SdkStudioMcpUpstream,
  StudioMcpConnection,
  classifyStudioMcpStartFailure,
  describeConnectFailure,
  describeMissingHelper,
};
export type {
  StudioMcpBrokerInfo,
  StudioMcpHelperProbe,
  StudioMcpStatus,
  StudioMcpUpstream,
};

export class StudioMcpBrokerError extends Data.TaggedError("StudioMcpBrokerError")<{
  message: string;
  cause?: unknown;
}> {}

/** Studio's MCP helper isn't installed where Studio puts it. */
export class StudioMcpNotInstalledError extends Data.TaggedError("StudioMcpNotInstalledError")<{
  message: string;
}> {}

/**
 * Studio has set up MCP (its mcp.bat is there) but StudioMCP.exe isn't anywhere we know of, as
 * after an update that hasn't finished. The message names the folders searched.
 */
export class StudioMcpHelperMissingError extends Data.TaggedError("StudioMcpHelperMissingError")<{
  message: string;
}> {}

/** The helper started but the MCP connection failed. Carries its stderr and exit status. */
export class StudioMcpConnectError extends Data.TaggedError("StudioMcpConnectError")<{
  message: string;
  cause: unknown;
}> {}

export class StudioMcpStartFailure extends Data.TaggedError("StudioMcpStartFailure")<{
  reason: StudioMcpStartFailureReason;
  cause: unknown;
}> {}

/**
 * Retries for Studio's MCP helper at startup: five attempts over about 30 seconds (2, 4, 8
 * and 16 seconds apart), which rides out a helper that closes while Studio updates or launches.
 */
export const studioMcpStartSchedule = Schedule.exponential("2 seconds").pipe(
  Schedule.intersect(Schedule.recurs(4)),
);

export interface StudioMcpBrokerService {
  readonly info: StudioMcpBrokerInfo;
  readonly callTool: (
    name: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ) => Effect.Effect<import("@modelcontextprotocol/sdk/types.js").CallToolResult, StudioMcpBrokerError>;
  readonly listTools: Effect.Effect<import("@modelcontextprotocol/sdk/types.js").Tool[], StudioMcpBrokerError>;
  readonly status: Effect.Effect<StudioMcpStatus>;
}

export class StudioMcpBroker extends Context.Tag("@BloxMind/StudioMcpBroker")<
  StudioMcpBroker,
  StudioMcpBrokerService
>() {}

export interface StudioMcpStartupOptions {
  schedule?: Schedule.Schedule<unknown, StudioMcpStartFailure>;
  /** Called once if every attempt failed for a reason worth reporting. */
  onFailure?: (error: StudioMcpBrokerError) => void;
}

/**
 * Connects to Studio's MCP helper at startup, retrying closes on a bounded schedule. A missing
 * helper isn't retried, as trying again won't make it appear. It is reported only when Studio has
 * set up MCP, since otherwise that only means Studio isn't installed.
 */
export function runStudioMcpStartup(
  connection: SharedStudioMcpConnection,
  options: StudioMcpStartupOptions = {},
): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () => connection.attempt(),
    catch: (cause) =>
      new StudioMcpStartFailure({ reason: classifyStudioMcpStartFailure(cause), cause }),
  }).pipe(
    Effect.tapError((failure) =>
      Effect.logWarning(`[studio-mcp] start attempt failed reason=${failure.reason}`),
    ),
    Effect.retry({
      schedule: options.schedule ?? studioMcpStartSchedule,
      while: (failure) => failure.reason === "closed",
    }),
    Effect.matchEffect({
      onSuccess: () => Effect.sync(() => connection.finishStartup(null)),
      onFailure: (failure) =>
        Effect.sync(() => {
          connection.finishStartup(failure);
          if (failure.reason === "not_installed") return;
          options.onFailure?.(
            new StudioMcpBrokerError({
              message: "Failed to connect to Studio MCP at startup",
              cause: failure.cause,
            }),
          );
        }),
    }),
  );
}

interface BrokerResource extends StudioMcpBrokerService {
  close(): Promise<void>;
}

/** Starts the shared broker and adapts its Promise API to the app's Effect services. */
export async function startStudioMcpBroker(
  upstream: StudioMcpUpstream,
  options: {
    token?: string;
    workspace?: string;
    openBlender?: () => Promise<void>;
    retryGuard?: RetryGuardOptions;
  } = {},
): Promise<BrokerResource> {
  const resource: SharedBrokerResource = await startSharedBroker(upstream, options);
  return {
    info: resource.info,
    callTool: (name, args, options) =>
      Effect.tryPromise({
        try: () =>
          options ? resource.callTool(name, args, options) : resource.callTool(name, args),
        catch: (cause) => new StudioMcpBrokerError({ message: "Studio MCP call failed", cause }),
      }),
    listTools: Effect.tryPromise({
      try: () => resource.listTools(),
      catch: (cause) =>
        new StudioMcpBrokerError({ message: "Studio MCP tool list failed", cause }),
    }),
    status: Effect.sync(() => resource.status()),
    close: () => resource.close(),
  };
}

export interface StudioMcpBrokerOptions {
  workspace: string;
  platform?: NodeJS.Platform;
  localAppData?: string;
  comSpec?: string;
  systemRoot?: string;
  /** Opens the Blender installed by the app; exposed to the agent as a tool. */
  openBlender?: () => Promise<void>;
  /** Called once when the startup attempts fail for a reason worth reporting. */
  onStartFailure?: (error: StudioMcpBrokerError) => void;
  startSchedule?: Schedule.Schedule<unknown, StudioMcpStartFailure>;
  /** Replaces the file system and registry reads used to find the helper, for tests. */
  helperProbe?: StudioMcpHelperProbe;
}

export function makeStudioMcpBrokerLayer(options: StudioMcpBrokerOptions) {
  const platform = options.platform ?? process.platform;
  const environment = {
    localAppData: options.localAppData,
    comSpec: options.comSpec,
    systemRoot: options.systemRoot,
  };
  return Layer.scoped(
    StudioMcpBroker,
    Effect.gen(function* () {
      const movedAside = yield* Effect.tryPromise({
        try: () => ensureFolder(options.workspace, options.workspace),
        catch: (cause) => {
          const reason = workspaceFailureReason(cause);
          return new StudioMcpBrokerError({
            message: `Failed to create the BloxMind workspace${reason ? ` (reason: ${reason})` : ""}`,
            cause,
          });
        },
      });
      if (movedAside) {
        yield* Effect.logWarning(`[workspace] Moved a file in the way to ${movedAside}`);
      }
      // Keep scripts/ ready for file-based Luau; a failure here is not worth blocking startup.
      yield* Effect.tryPromise(() =>
        ensureFolder(options.workspace, join(options.workspace, "scripts")),
      ).pipe(
        Effect.tap((scriptsMoved) =>
          scriptsMoved
            ? Effect.logWarning(`[workspace] Moved a file in the way to ${scriptsMoved}`)
            : Effect.void,
        ),
        Effect.catchAll(() => Effect.void),
      );
      // Found again on every attempt, so a Studio update between attempts is picked up.
      const connection = new StudioMcpConnection(async () =>
        SdkStudioMcpUpstream.connect(
          await resolveStudioMcpHelper(platform, environment, options.helperProbe),
          options.workspace,
        ),
      );
      // The broker starts without Studio so the rest of the app works while Studio is set up.
      const broker = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            startStudioMcpBroker(connection, {
              openBlender: options.openBlender,
              workspace: options.workspace,
            }),
          catch: (cause) =>
            new StudioMcpBrokerError({ message: "Failed to start Studio MCP broker", cause }),
        }),
        (resource) => Effect.promise(() => resource.close()),
      );
      yield* runStudioMcpStartup(connection, {
        schedule: options.startSchedule,
        onFailure: options.onStartFailure,
      }).pipe(Effect.forkScoped);
      return broker;
    }),
  );
}
