import { Data, Effect, Schema } from "effect";
import {
  type BloxMindProgramManifest,
  BloxMindProgramManifestSchema,
} from "@/lib/bloxmindProgramManifest";
import { migrateStoredConfig } from "@/lib/configMigration";
import {
  type ExplorerDetailsRequest,
  type ExplorerEdit,
  type ExplorerEditResult,
  ExplorerEditResultSchema,
  type ExplorerNodeDetails,
  ExplorerNodeDetailsSchema,
  type ExplorerSnapshot,
  ExplorerSnapshotSchema,
  type ExplorerSyncRequest,
  type ExplorerSyncResult,
  ExplorerSyncResultSchema,
  type ExplorerTreeUpdate,
} from "@/lib/explorer";
import {
  type ProjectIndexPrevious,
  type ProjectSkeleton,
  ProjectSkeletonSchema,
} from "@/lib/projectIndex";
import {
  type CaptureContext,
  type Checkpoint,
  type CheckpointRestoreInput,
  type CheckpointRestoreResult,
  CheckpointRestoreResultSchema,
  CheckpointSchema,
  type RestorePreview,
  RestorePreviewSchema,
  type ValidationResult,
  ValidationResultSchema,
} from "@/types/checkpoints";
import {
  type AppConfig,
  AppConfigPatchSchema,
  AppConfigSchema,
  type BlenderToolsState,
  DEFAULT_APP_CONFIG,
  type DesktopApi,
  type InstructionFile,
  InstructionFileSchema,
  type ModelFileInfo,
  type ModelUploadResult,
  type OpenCodeInfo,
  OpenCodeInfoSchema,
  type OpenCodeStartupProgress,
  type StudioMcpStatus,
  StudioMcpStatusSchema,
  type SystemNotification,
  type UpdateInfo,
  UpdateInfoSchema,
  type UploadAccess,
} from "@/types/desktop";
import {
  type GeneratedProgramArtifact,
  GeneratedProgramArtifactSchema,
} from "@/types/generatedProgram";
import {
  type StudioTargetDiscovery,
  StudioTargetDiscoverySchema,
  type StudioTargetProgramEnvelopes,
  type StudioTargetPrograms,
  StudioTargetProgramsSchema,
  type StudioTargetSelection,
  StudioTargetSelectionSchema,
} from "@/types/studioTarget";

const CONFIG_KEY = "BloxMind-config";
const INSTRUCTIONS_KEY = "BloxMind-instructions";
const DEFAULT_CONFIG: AppConfig = DEFAULT_APP_CONFIG;

export class DesktopError extends Data.TaggedError("DesktopError")<{
  message: string;
  cause?: unknown;
}> {}

interface DesktopEffects {
  readonly compileExplorerProgram: DesktopApi["compileExplorerProgram"] extends (
    input: infer Input,
  ) => Promise<infer Output>
    ? (input: Input) => Effect.Effect<Output, DesktopError>
    : never;
  readonly syncExplorerTree: (
    studioId: string,
    request: ExplorerSyncRequest,
  ) => Effect.Effect<ExplorerSyncResult, DesktopError>;
  readonly getExplorerNodeDetails: (
    studioId: string,
    request: ExplorerDetailsRequest,
  ) => Effect.Effect<ExplorerNodeDetails | null, DesktopError>;
  readonly editExplorerObject: (
    studioId: string,
    edit: ExplorerEdit,
  ) => Effect.Effect<ExplorerEditResult, DesktopError>;
  readonly invokeExplorerProgram: (
    artifact: GeneratedProgramArtifact,
    studioId: string,
  ) => Effect.Effect<ExplorerSnapshot, DesktopError>;
  readonly listExplorerProgramTools: Effect.Effect<readonly string[], DesktopError>;
  readonly compileProjectIndexProgram: DesktopApi["compileProjectIndexProgram"] extends (
    input: infer Input,
  ) => Promise<infer Output>
    ? (input: Input) => Effect.Effect<Output, DesktopError>
    : never;
  readonly invokeProjectIndexProgram: (
    artifact: GeneratedProgramArtifact,
    studioId: string,
    previous?: ProjectIndexPrevious | null,
  ) => Effect.Effect<ProjectSkeleton, DesktopError>;
  readonly getOpenCodeInfo: Effect.Effect<OpenCodeInfo, DesktopError>;
  readonly getOpenCodeInstallFolder: Effect.Effect<string | null, DesktopError>;
  readonly getStudioMcpStatus: Effect.Effect<StudioMcpStatus, DesktopError>;
  readonly getVersion: Effect.Effect<string, DesktopError>;
  readonly getInstructionFiles: Effect.Effect<readonly InstructionFile[], DesktopError>;
  readonly getInstructions: Effect.Effect<string, DesktopError>;
  readonly saveInstructions: (content: string) => Effect.Effect<void, DesktopError>;
  readonly openUrl: (url: string) => Effect.Effect<void, DesktopError>;
  readonly loadConfig: Effect.Effect<AppConfig, DesktopError>;
  readonly patchConfig: (patch: Partial<AppConfig>) => Effect.Effect<void, DesktopError>;
  readonly checkForUpdate: Effect.Effect<UpdateInfo | null, DesktopError>;
  readonly installUpdate: Effect.Effect<void, DesktopError>;
  readonly relaunch: Effect.Effect<void, DesktopError>;
  readonly notifyResponseReady: Effect.Effect<void, DesktopError>;
  readonly showSystemNotification: (
    notification: SystemNotification,
  ) => Effect.Effect<boolean, DesktopError>;
  readonly openNotificationSettings: Effect.Effect<void, DesktopError>;
  readonly installStudioTargetPrograms: (
    envelopes: StudioTargetProgramEnvelopes,
  ) => Effect.Effect<StudioTargetPrograms, DesktopError>;
  readonly discoverStudioTargets: (
    programs: StudioTargetPrograms,
  ) => Effect.Effect<StudioTargetDiscovery, DesktopError>;
  readonly selectStudioTarget: (
    programs: StudioTargetPrograms,
    targetKey: string,
  ) => Effect.Effect<StudioTargetSelection, DesktopError>;
  readonly getBloxMindPrograms: Effect.Effect<BloxMindProgramManifest | null, DesktopError>;
  readonly checkpointCapture: (context: CaptureContext) => Effect.Effect<Checkpoint, DesktopError>;
  readonly checkpointRestore: (
    input: CheckpointRestoreInput,
  ) => Effect.Effect<CheckpointRestoreResult, DesktopError>;
  readonly checkpointPreview: (
    checkpointId: string,
    sessionId: string,
  ) => Effect.Effect<RestorePreview, DesktopError>;
  readonly checkpointChanged: (
    checkpointId: string,
    sessionId: string,
  ) => Effect.Effect<boolean, DesktopError>;
  readonly checkpointList: (
    sessionId: string,
  ) => Effect.Effect<readonly Checkpoint[], DesktopError>;
  readonly checkpointValidate: () => Effect.Effect<ValidationResult, DesktopError>;
  readonly getBlenderToolsState: Effect.Effect<BlenderToolsState, DesktopError>;
  readonly installBlenderTools: Effect.Effect<void, DesktopError>;
  readonly cancelBlenderTools: Effect.Effect<void, DesktopError>;
  readonly openBlender: Effect.Effect<void, DesktopError>;
  readonly removeBlenderTools: Effect.Effect<void, DesktopError>;
  readonly getUploadAccess: (
    studioKey: string | null,
    modelUrl: string | null,
  ) => Effect.Effect<UploadAccess, DesktopError>;
  readonly readModelFile: (url: string) => Effect.Effect<ModelFileInfo | null, DesktopError>;
  readonly uploadModelToPlace: (
    url: string,
    studioKey: string,
    hash: string,
    addOnly?: boolean,
  ) => Effect.Effect<ModelUploadResult, DesktopError>;
}

type StartupProgressListener = (progress: OpenCodeStartupProgress) => void;

const loadBrowserConfig = Effect.gen(function* () {
  const stored = yield* Effect.try({
    try: () => {
      const contents = window.localStorage.getItem(CONFIG_KEY);
      return contents ? (JSON.parse(contents) as unknown) : DEFAULT_CONFIG;
    },
    catch: (cause) => new DesktopError({ message: "Failed to load browser configuration", cause }),
  });
  // Browser storage needs no separate write: a later `patchConfig` persists the
  // migrated values along with the version marker.
  const candidate = { ...DEFAULT_CONFIG, ...migrateStoredConfig(stored).config };
  return yield* Schema.decodeUnknown(AppConfigSchema)(candidate).pipe(
    Effect.mapError(
      (cause) => new DesktopError({ message: "Browser configuration is invalid", cause }),
    ),
  );
}).pipe(Effect.catchAll(() => Effect.succeed(DEFAULT_CONFIG)));

const browserEffects: DesktopEffects = {
  compileExplorerProgram: () =>
    Effect.fail(new DesktopError({ message: "Explorer requires the desktop app." })),
  editExplorerObject: () =>
    Effect.fail(
      new DesktopError({ message: "Editing Explorer objects requires the desktop app." }),
    ),
  compileProjectIndexProgram: () =>
    Effect.fail(new DesktopError({ message: "Project index requires the desktop app." })),
  getOpenCodeInfo: Effect.tryPromise({
    try: async () => {
      // No preload bridge (URL opened in a browser): the dev server mirrors the
      // running engine's details. Anything else is a genuinely broken setup.
      const response = await fetch("/__bloxmind/engine", {
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        throw new DesktopError({
          message:
            "BloxMind isn't running in this browser tab. Open the BloxMind app window to use it, or start the app with pnpm dev and reload.",
        });
      }
      const payload = (await response.json()) as unknown;
      return Schema.decodeUnknownSync(OpenCodeInfoSchema)(payload);
    },
    catch: (cause) =>
      cause instanceof DesktopError
        ? cause
        : new DesktopError({
            message:
              "BloxMind couldn't reach its engine. Make sure the BloxMind app window is open, then reload this page.",
            cause,
          }),
  }),
  getOpenCodeInstallFolder: Effect.succeed(null),
  getStudioMcpStatus: Effect.succeed({ state: "starting" }),
  getVersion: Effect.succeed("0.5.2"),
  getInstructionFiles: Effect.succeed([]),
  getInstructions: Effect.succeed(window.localStorage.getItem(INSTRUCTIONS_KEY) ?? ""),
  saveInstructions: (content) =>
    Effect.try({
      try: () => window.localStorage.setItem(INSTRUCTIONS_KEY, content),
      catch: (cause) => new DesktopError({ message: "Failed to save browser instructions", cause }),
    }),
  openUrl: (url) =>
    Effect.sync(() => window.open(url, "_blank", "noopener,noreferrer")).pipe(Effect.asVoid),
  loadConfig: loadBrowserConfig,
  patchConfig: (input) =>
    Effect.gen(function* () {
      const patch = yield* Schema.decodeUnknown(AppConfigPatchSchema)(input).pipe(
        Effect.mapError(
          (cause) => new DesktopError({ message: "Browser configuration patch is invalid", cause }),
        ),
      );
      const current = yield* loadBrowserConfig;
      yield* Effect.try({
        try: () =>
          window.localStorage.setItem(CONFIG_KEY, JSON.stringify({ ...current, ...patch })),
        catch: (cause) =>
          new DesktopError({ message: "Failed to save browser configuration", cause }),
      });
    }),
  checkForUpdate: Effect.succeed(null),
  installUpdate: Effect.fail(
    new DesktopError({ message: "Updates are only available in the desktop app." }),
  ),
  invokeExplorerProgram: () =>
    Effect.fail(new DesktopError({ message: "Explorer requires the desktop app." })),
  syncExplorerTree: () =>
    Effect.fail(new DesktopError({ message: "Explorer requires the desktop app." })),
  getExplorerNodeDetails: () =>
    Effect.fail(new DesktopError({ message: "Explorer requires the desktop app." })),
  listExplorerProgramTools: Effect.fail(
    new DesktopError({ message: "Explorer requires the desktop app." }),
  ),
  invokeProjectIndexProgram: () =>
    Effect.fail(new DesktopError({ message: "Project index requires the desktop app." })),
  relaunch: Effect.sync(() => window.location.reload()),
  notifyResponseReady: Effect.void,
  showSystemNotification: () => Effect.succeed(false),
  openNotificationSettings: Effect.void,
  installStudioTargetPrograms: () =>
    Effect.fail(
      new DesktopError({ message: "Studio targets are only available in the desktop app." }),
    ),
  discoverStudioTargets: () =>
    Effect.fail(
      new DesktopError({ message: "Studio targets are only available in the desktop app." }),
    ),
  selectStudioTarget: () =>
    Effect.fail(
      new DesktopError({ message: "Studio targets are only available in the desktop app." }),
    ),
  getBloxMindPrograms: Effect.succeed(null),
  checkpointCapture: () =>
    Effect.fail(new DesktopError({ message: "Checkpointing requires the desktop app." })),
  checkpointRestore: () =>
    Effect.fail(new DesktopError({ message: "Checkpointing requires the desktop app." })),
  checkpointPreview: () =>
    Effect.fail(new DesktopError({ message: "Checkpointing requires the desktop app." })),
  checkpointChanged: () =>
    Effect.fail(new DesktopError({ message: "Checkpointing requires the desktop app." })),
  checkpointList: () =>
    Effect.fail(new DesktopError({ message: "Checkpointing requires the desktop app." })),
  checkpointValidate: () =>
    Effect.fail(new DesktopError({ message: "Checkpointing requires the desktop app." })),
  getBlenderToolsState: Effect.succeed({ state: "unsupported" }),
  installBlenderTools: Effect.fail(
    new DesktopError({ message: "Blender setup requires the desktop app." }),
  ),
  cancelBlenderTools: Effect.void,
  openBlender: Effect.fail(new DesktopError({ message: "Blender requires the desktop app." })),
  removeBlenderTools: Effect.void,
  getUploadAccess: () =>
    Effect.succeed({
      state: "no_studio" as const,
      readOn: false,
      writeOn: false,
      folder: "",
      folderUrl: "",
    }),
  readModelFile: () => Effect.succeed(null),
  uploadModelToPlace: () =>
    Effect.succeed({ status: "failed", reason: "studio_error" } satisfies ModelUploadResult),
};

const invoke = <A>(message: string, operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) =>
      new DesktopError({
        message: cause instanceof Error ? `${message}: ${cause.message}` : message,
        cause,
      }),
  });

const decodeBridgeValue =
  <A, I>(message: string, schema: Schema.Schema<A, I>) =>
  <E>(effect: Effect.Effect<unknown, E>) =>
    effect.pipe(
      Effect.flatMap(Schema.decodeUnknown(schema)),
      Effect.mapError((cause) =>
        cause instanceof DesktopError ? cause : new DesktopError({ message, cause }),
      ),
    );

function makeBridgeEffects(api: DesktopApi): DesktopEffects {
  return {
    compileExplorerProgram: (program) =>
      invoke("Failed to compile Explorer program", () => api.compileExplorerProgram(program)).pipe(
        decodeBridgeValue("Explorer program artifact is invalid", GeneratedProgramArtifactSchema),
      ),
    editExplorerObject: (studioId, edit) =>
      invoke("Failed to change the object", () => api.editExplorerObject(studioId, edit)).pipe(
        decodeBridgeValue("Studio's answer is invalid", ExplorerEditResultSchema),
      ),
    syncExplorerTree: (studioId, request) =>
      invoke("Failed to read the Studio tree", () => api.syncExplorerTree(studioId, request)).pipe(
        decodeBridgeValue("Explorer sync answer is invalid", ExplorerSyncResultSchema),
      ),
    getExplorerNodeDetails: (studioId, request) =>
      invoke("Failed to read object details", () =>
        api.getExplorerNodeDetails(studioId, request),
      ).pipe(
        decodeBridgeValue("Object details are invalid", Schema.NullOr(ExplorerNodeDetailsSchema)),
      ),
    compileProjectIndexProgram: (program) =>
      invoke("Failed to compile project index program", () =>
        api.compileProjectIndexProgram(program),
      ).pipe(
        decodeBridgeValue(
          "Project index program artifact is invalid",
          GeneratedProgramArtifactSchema,
        ),
      ),
    getOpenCodeInfo: invoke("Failed to get OpenCode connection details", () =>
      api.getOpenCodeInfo(),
    ).pipe(decodeBridgeValue("OpenCode connection details are invalid", OpenCodeInfoSchema)),
    getOpenCodeInstallFolder: invoke("Failed to get the OpenCode folder", () =>
      api.getOpenCodeInstallFolder(),
    ).pipe(decodeBridgeValue("OpenCode folder is invalid", Schema.NullOr(Schema.String))),
    getStudioMcpStatus: invoke("Failed to get the Studio MCP status", () =>
      api.getStudioMcpStatus(),
    ).pipe(decodeBridgeValue("Studio MCP status is invalid", StudioMcpStatusSchema)),
    getVersion: invoke("Failed to get the app version", () => api.getVersion()).pipe(
      decodeBridgeValue("Desktop app version is invalid", Schema.String),
    ),
    getInstructionFiles: invoke("Failed to read instruction files", () =>
      api.getInstructionFiles(),
    ).pipe(decodeBridgeValue("Instruction files are invalid", Schema.Array(InstructionFileSchema))),
    getInstructions: invoke("Failed to read global instructions", () => api.getInstructions()).pipe(
      decodeBridgeValue("Global instructions are invalid", Schema.String),
    ),
    saveInstructions: (content) =>
      invoke("Failed to save global instructions", () => api.saveInstructions(content)),
    openUrl: (url) => invoke("Failed to open the URL", () => api.openUrl(url)),
    loadConfig: invoke("Failed to load configuration", () => api.loadConfig()).pipe(
      decodeBridgeValue("Desktop configuration is invalid", AppConfigSchema),
    ),
    patchConfig: (patch) => invoke("Failed to save configuration", () => api.patchConfig(patch)),
    checkForUpdate: invoke("Failed to check for updates", () => api.checkForUpdate()).pipe(
      decodeBridgeValue("Update information is invalid", Schema.NullOr(UpdateInfoSchema)),
    ),
    installUpdate: invoke("Failed to install the update", () => api.installUpdate()),
    invokeExplorerProgram: (artifact, studioId) =>
      invoke("Failed to invoke Explorer program", () =>
        api.invokeExplorerProgram(artifact, studioId),
      ).pipe(decodeBridgeValue("Explorer snapshot is invalid", ExplorerSnapshotSchema)),
    listExplorerProgramTools: invoke("Failed to list Explorer program tools", () =>
      api.listExplorerProgramTools(),
    ).pipe(decodeBridgeValue("Explorer program tools are invalid", Schema.Array(Schema.String))),
    invokeProjectIndexProgram: (artifact, studioId, previous) =>
      invoke("Failed to invoke project index program", () =>
        api.invokeProjectIndexProgram(artifact, studioId, previous ?? null),
      ).pipe(decodeBridgeValue("Project index skeleton is invalid", ProjectSkeletonSchema)),
    relaunch: invoke("Failed to relaunch the app", () => api.relaunch()),
    notifyResponseReady: invoke("Failed to show notification", () => api.notifyResponseReady()),
    showSystemNotification: (notification) =>
      invoke("Failed to show notification", () => api.showSystemNotification(notification)).pipe(
        decodeBridgeValue("System notification reply is invalid", Schema.Boolean),
      ),
    openNotificationSettings: invoke("Failed to open notification settings", () =>
      api.openNotificationSettings(),
    ),
    installStudioTargetPrograms: (envelopes) =>
      invoke("Failed to install Studio target programs", () =>
        api.installStudioTargetPrograms(envelopes),
      ).pipe(decodeBridgeValue("Studio target programs are invalid", StudioTargetProgramsSchema)),
    discoverStudioTargets: (programs) =>
      invoke("Failed to discover Studio targets", () => api.discoverStudioTargets(programs)).pipe(
        decodeBridgeValue("Studio target discovery is invalid", StudioTargetDiscoverySchema),
      ),
    selectStudioTarget: (programs, targetKey) =>
      invoke("Failed to select the Studio target", () =>
        api.selectStudioTarget(programs, targetKey),
      ).pipe(decodeBridgeValue("Studio target selection is invalid", StudioTargetSelectionSchema)),
    getBloxMindPrograms: invoke("Failed to read published BloxMind programs", () =>
      api.getBloxMindPrograms(),
    ).pipe(
      decodeBridgeValue(
        "Published BloxMind programs are invalid",
        Schema.NullOr(BloxMindProgramManifestSchema),
      ),
    ),
    checkpointCapture: (context) =>
      invoke("Failed to capture checkpoint", () => api.checkpointCapture(context)).pipe(
        decodeBridgeValue("Checkpoint output is invalid", CheckpointSchema),
      ),
    checkpointRestore: (input) =>
      invoke("Failed to restore checkpoint", () => api.checkpointRestore(input)).pipe(
        decodeBridgeValue("Checkpoint restore result is invalid", CheckpointRestoreResultSchema),
      ),
    checkpointPreview: (checkpointId, sessionId) =>
      invoke("Failed to preview checkpoint", () =>
        api.checkpointPreview(checkpointId, sessionId),
      ).pipe(decodeBridgeValue("Checkpoint preview is invalid", RestorePreviewSchema)),
    checkpointChanged: (checkpointId, sessionId) =>
      invoke("Failed to compare checkpoint", () =>
        api.checkpointChanged(checkpointId, sessionId),
      ).pipe(decodeBridgeValue("Checkpoint comparison is invalid", Schema.Boolean)),
    checkpointList: (sessionId) =>
      invoke("Failed to list checkpoints", () => api.checkpointList(sessionId)).pipe(
        decodeBridgeValue("Checkpoint list is invalid", Schema.Array(CheckpointSchema)),
      ),
    checkpointValidate: () =>
      invoke("Failed to validate workspace", () => api.checkpointValidate()).pipe(
        decodeBridgeValue("Validation result is invalid", ValidationResultSchema),
      ),
    getBlenderToolsState: invoke("Failed to check Blender", () => api.getBlenderToolsState()),
    installBlenderTools: invoke("Failed to set up Blender", () => api.installBlenderTools()),
    cancelBlenderTools: invoke("Failed to stop Blender setup", () => api.cancelBlenderTools()),
    openBlender: invoke("Failed to open Blender", () => api.openBlender()),
    removeBlenderTools: invoke("Failed to remove Blender", () => api.removeBlenderTools()),
    getUploadAccess: (studioKey, modelUrl) =>
      invoke("Failed to check upload access", () => api.getUploadAccess(studioKey, modelUrl)),
    readModelFile: (url) => invoke("Failed to read the model file", () => api.readModelFile(url)),
    uploadModelToPlace: (url, studioKey, hash, addOnly) =>
      invoke("Failed to add the model to the place", () =>
        api.uploadModelToPlace(url, studioKey, hash, addOnly),
      ),
  };
}

export const desktopEffects: DesktopEffects = window.BloxMind
  ? makeBridgeEffects(window.BloxMind)
  : browserEffects;

const runPromise = <A>(effect: Effect.Effect<A, DesktopError>): Promise<A> =>
  Effect.runPromise(effect);

/** Promise-only adapter consumed by React and exposed by the Electron bridge contract. */
export const desktop: DesktopApi = {
  compileExplorerProgram: (program) => runPromise(desktopEffects.compileExplorerProgram(program)),
  syncExplorerTree: (studioId, request) =>
    runPromise(desktopEffects.syncExplorerTree(studioId, request)),
  onExplorerTreeUpdate: (listener: (update: ExplorerTreeUpdate) => void) =>
    window.BloxMind?.onExplorerTreeUpdate(listener) ?? (() => {}),
  getExplorerNodeDetails: (studioId, request) =>
    runPromise(desktopEffects.getExplorerNodeDetails(studioId, request)),
  editExplorerObject: (studioId, edit) =>
    runPromise(desktopEffects.editExplorerObject(studioId, edit)),
  compileProjectIndexProgram: (program) =>
    runPromise(desktopEffects.compileProjectIndexProgram(program)),
  getOpenCodeInfo: () => runPromise(desktopEffects.getOpenCodeInfo),
  getOpenCodeInstallFolder: () => runPromise(desktopEffects.getOpenCodeInstallFolder),
  getStudioMcpStatus: () => runPromise(desktopEffects.getStudioMcpStatus),
  onOpenCodeStartupProgress: (listener: StartupProgressListener) =>
    window.BloxMind?.onOpenCodeStartupProgress(listener) ?? (() => {}),
  getVersion: () => runPromise(desktopEffects.getVersion),
  getInstructionFiles: () => runPromise(desktopEffects.getInstructionFiles),
  getInstructions: () => runPromise(desktopEffects.getInstructions),
  saveInstructions: (content) => runPromise(desktopEffects.saveInstructions(content)),
  openUrl: (url) => runPromise(desktopEffects.openUrl(url)),
  loadConfig: () => runPromise(desktopEffects.loadConfig),
  patchConfig: (patch) => runPromise(desktopEffects.patchConfig(patch)),
  checkForUpdate: () => runPromise(desktopEffects.checkForUpdate),
  installUpdate: () => runPromise(desktopEffects.installUpdate),
  invokeExplorerProgram: (artifact, studioId) =>
    runPromise(desktopEffects.invokeExplorerProgram(artifact, studioId)),
  listExplorerProgramTools: () => runPromise(desktopEffects.listExplorerProgramTools),
  invokeProjectIndexProgram: (artifact, studioId, previous) =>
    runPromise(desktopEffects.invokeProjectIndexProgram(artifact, studioId, previous)),
  relaunch: () => runPromise(desktopEffects.relaunch),
  notifyResponseReady: () => runPromise(desktopEffects.notifyResponseReady),
  showSystemNotification: (notification) =>
    runPromise(desktopEffects.showSystemNotification(notification)),
  openNotificationSettings: () => runPromise(desktopEffects.openNotificationSettings),
  onSystemNotificationClick: (listener: (id: string) => void) =>
    window.BloxMind?.onSystemNotificationClick(listener) ?? (() => {}),
  installStudioTargetPrograms: (envelopes) =>
    runPromise(desktopEffects.installStudioTargetPrograms(envelopes)),
  discoverStudioTargets: (programs) => runPromise(desktopEffects.discoverStudioTargets(programs)),
  selectStudioTarget: (programs, targetKey) =>
    runPromise(desktopEffects.selectStudioTarget(programs, targetKey)),
  getBloxMindPrograms: () => runPromise(desktopEffects.getBloxMindPrograms),
  onBloxMindProgramsUpdated: (listener) =>
    window.BloxMind?.onBloxMindProgramsUpdated(listener) ?? (() => {}),
  onMainError: (listener) => window.BloxMind?.onMainError(listener) ?? (() => {}),
  getBlenderToolsState: () => runPromise(desktopEffects.getBlenderToolsState),
  installBlenderTools: () => runPromise(desktopEffects.installBlenderTools),
  cancelBlenderTools: () => runPromise(desktopEffects.cancelBlenderTools),
  openBlender: () => runPromise(desktopEffects.openBlender),
  removeBlenderTools: () => runPromise(desktopEffects.removeBlenderTools),
  onBlenderSetupProgress: (listener) =>
    window.BloxMind?.onBlenderSetupProgress(listener) ?? (() => {}),
  getUploadAccess: (studioKey, modelUrl) =>
    runPromise(desktopEffects.getUploadAccess(studioKey, modelUrl)),
  readModelFile: (url) => runPromise(desktopEffects.readModelFile(url)),
  uploadModelToPlace: (url, studioKey, hash, addOnly) =>
    runPromise(desktopEffects.uploadModelToPlace(url, studioKey, hash, addOnly)),
  onModelUploadStep: (listener) => window.BloxMind?.onModelUploadStep(listener) ?? (() => {}),
  checkpointCapture: (context) => runPromise(desktopEffects.checkpointCapture(context)),
  checkpointRestore: (input) => runPromise(desktopEffects.checkpointRestore(input)),
  checkpointPreview: (checkpointId, sessionId) =>
    runPromise(desktopEffects.checkpointPreview(checkpointId, sessionId)),
  checkpointChanged: (checkpointId, sessionId) =>
    runPromise(desktopEffects.checkpointChanged(checkpointId, sessionId)),
  checkpointList: async (sessionId) => [
    ...(await runPromise(desktopEffects.checkpointList(sessionId))),
  ],
  checkpointValidate: () => runPromise(desktopEffects.checkpointValidate()),
};
