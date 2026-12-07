import { contextBridge, ipcRenderer } from "electron";

import type {
  AppConfig,
  BlenderSetupProgress,
  DesktopApi,
  ExplorerTreeUpdate,
  MainErrorReport,
  ModelUploadStep,
  OpenCodeStartupProgress,
} from "../src/types/desktop";
import { channels } from "./channels";

const api: DesktopApi = {
  compileExplorerProgram: (program) =>
    ipcRenderer.invoke(channels.compileExplorerProgram, program),
  syncExplorerTree: (studioId, request) =>
    ipcRenderer.invoke(channels.syncExplorerTree, studioId, request),
  onExplorerTreeUpdate: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, update: ExplorerTreeUpdate) =>
      listener(update);
    ipcRenderer.on(channels.explorerTreeUpdate, handler);
    return () => ipcRenderer.removeListener(channels.explorerTreeUpdate, handler);
  },
  getExplorerNodeDetails: (studioId, request) =>
    ipcRenderer.invoke(channels.getExplorerNodeDetails, studioId, request),
  editExplorerObject: (studioId, edit) =>
    ipcRenderer.invoke(channels.editExplorerObject, studioId, edit),
  compileProjectIndexProgram: (program) =>
    ipcRenderer.invoke(channels.compileProjectIndexProgram, program),
  getOpenCodeInfo: () => ipcRenderer.invoke(channels.getOpenCodeInfo),
  getOpenCodeInstallFolder: () => ipcRenderer.invoke(channels.getOpenCodeInstallFolder),
  getStudioMcpStatus: () => ipcRenderer.invoke(channels.getStudioMcpStatus),
  onOpenCodeStartupProgress: (listener) => {
    const handleProgress = (_event: Electron.IpcRendererEvent, progress: OpenCodeStartupProgress) =>
      listener(progress);
    ipcRenderer.on(channels.openCodeStartupProgress, handleProgress);
    return () => ipcRenderer.removeListener(channels.openCodeStartupProgress, handleProgress);
  },
  getVersion: () => ipcRenderer.invoke(channels.getVersion),
  getInstructionFiles: () => ipcRenderer.invoke(channels.getInstructionFiles),
  getInstructions: () => ipcRenderer.invoke(channels.getInstructions),
  saveInstructions: (content: string) => ipcRenderer.invoke(channels.saveInstructions, content),
  openUrl: (url) => ipcRenderer.invoke(channels.openUrl, url),
  loadConfig: () => ipcRenderer.invoke(channels.loadConfig),
  patchConfig: (patch: Partial<AppConfig>) => ipcRenderer.invoke(channels.patchConfig, patch),
  checkForUpdate: () => ipcRenderer.invoke(channels.checkForUpdate),
  installUpdate: () => ipcRenderer.invoke(channels.installUpdate),
  invokeExplorerProgram: (artifact, studioId) =>
    ipcRenderer.invoke(channels.invokeExplorerProgram, artifact, studioId),
  listExplorerProgramTools: () => ipcRenderer.invoke(channels.listExplorerProgramTools),
  invokeProjectIndexProgram: (artifact, studioId, previous) =>
    ipcRenderer.invoke(channels.invokeProjectIndexProgram, artifact, studioId, previous ?? null),
  relaunch: () => ipcRenderer.invoke(channels.relaunch),
  getBlenderToolsState: () => ipcRenderer.invoke(channels.getBlenderToolsState),
  installBlenderTools: () => ipcRenderer.invoke(channels.installBlenderTools),
  cancelBlenderTools: () => ipcRenderer.invoke(channels.cancelBlenderTools),
  openBlender: () => ipcRenderer.invoke(channels.openBlender),
  removeBlenderTools: () => ipcRenderer.invoke(channels.removeBlenderTools),
  onBlenderSetupProgress: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: BlenderSetupProgress) =>
      listener(progress);
    ipcRenderer.on(channels.blenderSetupProgress, handler);
    return () => ipcRenderer.removeListener(channels.blenderSetupProgress, handler);
  },
  getUploadAccess: (studioKey, modelUrl) =>
    ipcRenderer.invoke(channels.getUploadAccess, studioKey, modelUrl),
  readModelFile: (url) => ipcRenderer.invoke(channels.readModelFile, url),
  uploadModelToPlace: (url, studioKey, hash, addOnly) =>
    ipcRenderer.invoke(channels.uploadModelToPlace, url, studioKey, hash, addOnly),
  onModelUploadStep: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      url: string,
      step: ModelUploadStep,
    ) => listener(url, step);
    ipcRenderer.on(channels.modelUploadStep, handler);
    return () => ipcRenderer.removeListener(channels.modelUploadStep, handler);
  },
  notifyResponseReady: () => ipcRenderer.invoke(channels.notifyResponseReady),
  showSystemNotification: (notification) =>
    ipcRenderer.invoke(channels.showSystemNotification, notification),
  openNotificationSettings: () => ipcRenderer.invoke(channels.openNotificationSettings),
  onSystemNotificationClick: (listener) => {
    const handleClick = (_event: Electron.IpcRendererEvent, id: string) => listener(id);
    ipcRenderer.on(channels.systemNotificationClicked, handleClick);
    return () => ipcRenderer.removeListener(channels.systemNotificationClicked, handleClick);
  },
  installStudioTargetPrograms: (envelopes) =>
    ipcRenderer.invoke(channels.installStudioTargetPrograms, envelopes),
  discoverStudioTargets: (programs) =>
    ipcRenderer.invoke(channels.discoverStudioTargets, programs),
  selectStudioTarget: (programs, targetKey) =>
    ipcRenderer.invoke(channels.selectStudioTarget, programs, targetKey),
  getBloxMindPrograms: () => ipcRenderer.invoke(channels.getBloxMindPrograms),
  onBloxMindProgramsUpdated: (listener) => {
    const handleUpdate = () => listener();
    ipcRenderer.on(channels.bloxmindProgramsUpdated, handleUpdate);
    return () => ipcRenderer.removeListener(channels.bloxmindProgramsUpdated, handleUpdate);
  },
  onMainError: (listener) => {
    const handleError = (_event: Electron.IpcRendererEvent, report: MainErrorReport) =>
      listener(report);
    ipcRenderer.on(channels.mainError, handleError);
    // Errors from before the window was listening are buffered in main until this arrives.
    ipcRenderer.send(channels.mainErrorReady);
    return () => ipcRenderer.removeListener(channels.mainError, handleError);
  },
  // ── Checkpoint system ──────────────────────────────────────────────
  checkpointCapture: (context) => ipcRenderer.invoke(channels.checkpointCapture, context),
  checkpointRestore: (input) => ipcRenderer.invoke(channels.checkpointRestore, input),
  checkpointPreview: (checkpointId, sessionId) =>
    ipcRenderer.invoke(channels.checkpointPreview, checkpointId, sessionId),
  checkpointChanged: (checkpointId, sessionId) =>
    ipcRenderer.invoke(channels.checkpointChanged, checkpointId, sessionId),
  checkpointList: (sessionId) => ipcRenderer.invoke(channels.checkpointList, sessionId),
  checkpointValidate: () => ipcRenderer.invoke(channels.checkpointValidate),
};

contextBridge.exposeInMainWorld("BloxMind", api);
