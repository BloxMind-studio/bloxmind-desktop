import { useQueryClient } from "@tanstack/react-query";
import posthog from "posthog-js/dist/module.full.no-external.js";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ContextUsageIndicator } from "@/components/ContextUsageIndicator";
import GoalPill from "@/components/GoalPill";
import ModelStatusBadge from "@/components/ModelStatusBadge";
import PromptEditor, { type PromptEditorHandle } from "@/components/PromptEditor";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Slider } from "@/components/ui/slider";
import { useAbort } from "@/hooks/mutations/useAbort";
import { useSendMessage } from "@/hooks/mutations/useSendMessage";
import { useCommands } from "@/hooks/useCommands";
import { useComposerCommands } from "@/hooks/useComposerCommands";
import { useAllModels, useConnectedProviders } from "@/hooks/useProviders";
import { useSessionGoal } from "@/hooks/useSessionGoal";
import { useIsBusy } from "@/hooks/useSessionStatuses";
import { analyticsProperties } from "@/lib/analytics";
import { OBJECT_DRAG_NAME_TYPE, OBJECT_DRAG_TYPE } from "@/lib/explorer";
import { modelAcceptsImages } from "@/lib/imageSupport";
import { findModelInfo, formatTokens, modelSpecs, reasoningLabel } from "@/lib/modelSpecs";
import { resolveVariantForModel } from "@/lib/modelVariant";
import { needsStudio } from "@/lib/promptSuggestions";
import { qk } from "@/lib/queryKeys";
import { rememberRoutingNote } from "@/lib/routingNotes";
import { playMessageSent } from "@/lib/soundEffects";
import { splitModelKey } from "@/lib/splitModelKey";
import { recordPromptSent } from "@/lib/starCallout";
import { route3DRequest } from "@/lib/toolRouting";
import { buildVerificationPrompt, VERIFICATION_OPTIONS } from "@/lib/verification";
import { useActiveSession } from "@/providers/ActiveSessionProvider";
import { useExplorerReference } from "@/providers/ExplorerReferenceProvider";
import { usePreferences } from "@/providers/PreferencesProvider";
import { useProjectIndexContext } from "@/providers/ProjectIndexProvider";
import { useStudioTargetOptional } from "@/providers/StudioTargetProvider";
import type { ModelInfo } from "@/types";
import type { BlenderToolsState } from "@/types/desktop";

// ── Image attachment helpers ────────────────────────────────────────────

interface ImageAttachment {
  id: string;
  dataUrl: string;
  mime: string;
  filename: string;
}

const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGE_SIZE = 20 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;
const DRAFT_STORAGE_PREFIX = "BloxMind:chat-draft:";

function draftKey(sessionId: string | null): string {
  return `${DRAFT_STORAGE_PREFIX}${sessionId ?? "new"}`;
}

function readDraft(sessionId: string | null): string {
  try {
    return localStorage.getItem(draftKey(sessionId)) ?? "";
  } catch {
    return "";
  }
}

function writeDraft(sessionId: string | null, text: string): void {
  try {
    const key = draftKey(sessionId);
    if (text.trim()) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage failures (private mode / quota).
  }
}

let attachmentCounter = 0;

function fileToDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

// ── Lightbox overlay ────────────────────────────────────────────────────

const LightboxOverlay = memo(function LightboxOverlay({
  urls,
  index,
  slideDir,
  animKey,
  onClose,
  onPrev,
  onNext,
}: {
  urls: string[];
  index: number;
  slideDir: "left" | "right" | null;
  animKey: number;
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  const hasMultiple = urls.length > 1;
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      if (hasMultiple && (e.key === "ArrowRight" || e.key === "ArrowDown")) onNext();
      if (hasMultiple && (e.key === "ArrowLeft" || e.key === "ArrowUp")) onPrev();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose, onPrev, onNext, hasMultiple]);

  const slideClass =
    slideDir === "left"
      ? "animate-lightbox-slide-left"
      : slideDir === "right"
        ? "animate-lightbox-slide-right"
        : "animate-lightbox-image";

  return (
    <div
      className="animate-lightbox-backdrop fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm"
      onClick={onClose}
    >
      <button
        type="button"
        onClick={onClose}
        className="absolute right-4 top-4 flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20"
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
      {hasMultiple && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onPrev();
          }}
          className="absolute left-4 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white transition-all hover:scale-110 hover:bg-white/20"
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
      )}
      <img
        key={animKey}
        src={urls[index]}
        alt={`Attachment ${index + 1} of ${urls.length}`}
        className={`max-h-[85vh] max-w-[90vw] rounded-lg object-contain shadow-2xl ${slideClass}`}
        onClick={(e) => e.stopPropagation()}
      />
      {hasMultiple && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onNext();
          }}
          className="absolute right-4 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white transition-all hover:scale-110 hover:bg-white/20"
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
      )}
      {hasMultiple && (
        <div className="animate-fade-in-up absolute bottom-6 left-1/2 -translate-x-1/2 rounded-full bg-black/50 px-3 py-1 text-xs font-medium text-white/80 backdrop-blur-sm">
          {index + 1} / {urls.length}
        </div>
      )}
    </div>
  );
});

// ── Send/Abort button ───────────────────────────────────────────────────

const SendButton = memo(function SendButton({
  text,
  hasAttachments,
  isBusy,
  onSend,
}: {
  text: string;
  hasAttachments: boolean;
  isBusy: boolean;
  onSend: () => void;
}) {
  const abort = useAbort();
  const canSend = !isBusy;

  return (
    <>
      {isBusy ? (
        <button
          type="button"
          onClick={() =>
            abort.mutate(undefined, {
              onError: (error) => {
                toast.error("Couldn't stop the session", {
                  description: error.message,
                });
              },
            })
          }
          disabled={abort.isPending}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title="Stop"
        >
          <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
            <rect x="4" y="4" width="16" height="16" rx="2" />
          </svg>
        </button>
      ) : (
        <button
          type="button"
          onClick={onSend}
          disabled={(!text.trim() && !hasAttachments) || !canSend}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-foreground text-background transition-opacity disabled:opacity-30"
          title="Send"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="12" y1="19" x2="12" y2="5" />
            <polyline points="5 12 12 5 19 12" />
          </svg>
        </button>
      )}
    </>
  );
});

function ChatInput({
  onOpenSettings,
}: {
  /** Lets the model picker send someone to Providers when their models aren't there. */
  onOpenSettings?: () => void;
}) {
  const { pendingReference, consumeReference, referenceObject, objects, objectIndex } =
    useExplorerReference();
  // PromptEditor rebuilds its object search index whenever the array identity
  // changes; spreading inline on every render defeated that memoization.
  const editorObjects = useMemo(() => [...objects], [objects]);
  const allModels = useAllModels();
  const connectedProviders = useConnectedProviders();
  const commands = useCommands();
  const { activeSessionId, activeSessionIdRef } = useActiveSession();
  const isBusy = useIsBusy(activeSessionId);
  const {
    selectedModel,
    selectedVariant,
    hiddenModels,
    unavailableModels,
    enterToSend,
    systemPrompt: customSystemPrompt,
    verificationLevel,
    setSelectedModel,
    setSelectedVariant,
    setVerificationLevel,
  } = usePreferences();
  const queryClient = useQueryClient();
  const studioTarget = useStudioTargetOptional();
  const studioTargetReference = studioTarget?.promptReference ?? null;
  const sendBlock = studioTarget?.sendBlock ?? null;
  const { contextPrompt: projectIndexContext } = useProjectIndexContext();
  const goal = useSessionGoal();

  const systemPrompt = useMemo(() => {
    const parts = [
      customSystemPrompt.trim() || null,
      studioTargetReference,
      projectIndexContext,
    ].filter(Boolean);
    return parts.length ? parts.join("\n\n") : null;
  }, [customSystemPrompt, studioTargetReference, projectIndexContext]);

  // Available variants for the currently selected model
  const availableVariants = useMemo(() => {
    if (!selectedModel) return [];
    const [, modelId] = splitModelKey(selectedModel);
    const model = allModels.find((m) => m.id === modelId);
    return model?.variants ? Object.keys(model.variants) : [];
  }, [selectedModel, allModels]);

  // Pick a reasoning effort when the selected model changes. A variant the
  // user already chose — or the persisted default restored by
  // PreferencesProvider — is kept when the new model offers it; otherwise fall
  // back to "medium" once. Resetting to "medium" on every model change used to
  // overwrite explicit choices and the saved default.
  const previousModelRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedModel) return;
    // Only run when the model actually changes
    if (previousModelRef.current === selectedModel) return;
    previousModelRef.current = selectedModel;
    const [, modelId] = splitModelKey(selectedModel);
    const model = allModels.find((m) => m.id === modelId);
    const variants = model?.variants ? Object.keys(model.variants) : [];
    // Only write when it actually changes: the setter persists to config, and a
    // model switch that keeps the same effort should not cause a config write.
    const next = resolveVariantForModel(selectedVariant, variants);
    if (next !== selectedVariant) setSelectedVariant(next);
  }, [selectedModel, selectedVariant, allModels, setSelectedVariant]);

  const handleVariantChange = useCallback(
    (index: number) => {
      setSelectedVariant(index === 0 ? null : availableVariants[index - 1]);
    },
    [availableVariants, setSelectedVariant],
  );

  const [verificationOpen, setVerificationOpen] = useState(false);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isDraggingObject, setIsDraggingObject] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [lbSlideDir, setLbSlideDir] = useState<"left" | "right" | null>(null);
  const [lbAnimKey, setLbAnimKey] = useState(0);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [hoveredModel, setHoveredModel] = useState<ModelInfo | null>(null);
  const [rejectShake, setRejectShake] = useState(false);
  const promptEditorRef = useRef<PromptEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelSearchRef = useRef<HTMLInputElement>(null);
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const dragCounterRef = useRef(0);
  const rejectTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previousSessionRef = useRef(activeSessionId);
  const restoredDraftRef = useRef<string | null>(null);
  const failedSendRef = useRef<{
    sessionId: string | null;
    text: string;
    attachments: ImageAttachment[];
  } | null>(null);
  const sendMessage = useSendMessage({
    onError: (error) => {
      const failed = failedSendRef.current;
      failedSendRef.current = null;
      if (!failed || activeSessionIdRef.current !== failed.sessionId) return;
      toast.error("Message not sent", { description: error.message });
      if (failed.text) promptEditorRef.current?.insertText(failed.text);
      setAttachments((current) => {
        const currentIds = new Set(current.map((attachment) => attachment.id));
        const restored = failed.attachments.filter((attachment) => !currentIds.has(attachment.id));
        return [...restored, ...current];
      });
    },
  });
  const verificationLabel =
    VERIFICATION_OPTIONS.find((option) => option.value === verificationLevel)?.label ??
    VERIFICATION_OPTIONS[2].label;

  /** One-click game check: a bounded playtest turn, without touching the draft in the editor. */
  const handleVerifyGame = useCallback(() => {
    if (isBusy || sendMessage.isPending) return;
    if (sendBlock) {
      if (studioTarget?.status === "loading") toast.message(sendBlock);
      else toast.error(sendBlock);
      return;
    }
    studioTarget?.noteRouted?.();
    sendMessage.mutate(
      {
        text: buildVerificationPrompt(),
        studioTargetReference,
        systemPrompt,
      },
      {
        onError: (error) => toast.error("Verification not started", { description: error.message }),
      },
    );
  }, [isBusy, sendBlock, sendMessage, studioTarget, studioTargetReference, systemPrompt]);

  const { run: runCommand } = useComposerCommands({
    restoreDraft: (draft, sessionID) => {
      if (activeSessionIdRef.current !== sessionID) return;
      promptEditorRef.current?.setText(draft);
      writeDraft(sessionID, draft);
      requestAnimationFrame(() => promptEditorRef.current?.focus());
    },
  });

  useEffect(() => {
    if (previousSessionRef.current === activeSessionId) return;
    // Persist the outgoing session's draft before switching away.
    writeDraft(previousSessionRef.current, promptEditorRef.current?.getText() ?? "");
    previousSessionRef.current = activeSessionId;
    setText("");
    setAttachments([]);
    promptEditorRef.current?.clear();
    const draft = readDraft(activeSessionId);
    if (draft.trim()) {
      promptEditorRef.current?.setText(draft);
      setText(draft);
    }
    restoredDraftRef.current = activeSessionId;
  }, [activeSessionId]);

  // Restore draft on first mount (session-change effect skips when ref already matches).
  useEffect(() => {
    if (restoredDraftRef.current === activeSessionId) return;
    restoredDraftRef.current = activeSessionId;
    const draft = readDraft(activeSessionId);
    if (draft.trim() && !(promptEditorRef.current?.getText() ?? "").trim()) {
      promptEditorRef.current?.setText(draft);
      setText(draft);
    }
  }, [activeSessionId]);

  // Persist draft on page hide so it survives restarts/crashes.
  useEffect(() => {
    const save = () => writeDraft(activeSessionId, promptEditorRef.current?.getText() ?? "");
    const onVisibility = () => {
      if (document.visibilityState === "hidden") save();
    };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [activeSessionId]);

  // Settings, Studio setup and Reconnect replace the composer instead of
  // hiding it. This cleanup only runs on unmount, so switching chats can't
  // write the outgoing text under the incoming chat's key.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the unmount matters; a ref is used to avoid a stale session id
  useEffect(
    () => () => writeDraft(activeSessionIdRef.current, promptEditorRef.current?.getText() ?? ""),
    [],
  );

  useEffect(() => {
    if (!pendingReference) return;
    promptEditorRef.current?.insertObject(pendingReference);
    consumeReference();
    requestAnimationFrame(() => promptEditorRef.current?.focus());
  }, [pendingReference, consumeReference]);

  const triggerRejectShake = useCallback(() => {
    setRejectShake(true);
    clearTimeout(rejectTimerRef.current);
    rejectTimerRef.current = setTimeout(() => setRejectShake(false), 600);
  }, []);

  useEffect(() => {
    return () => {
      clearTimeout(rejectTimerRef.current);
    };
  }, []);

  const selectedModelInfo = useMemo(
    () => findModelInfo(selectedModel ?? undefined, allModels),
    [selectedModel, allModels],
  );
  const acceptsImages = modelAcceptsImages(selectedModelInfo);

  const addImageFiles = useCallback(
    async (files: FileList | File[]) => {
      if (acceptsImages === false) {
        toast.error("This model can't read images", {
          description: "Switch to a vision-capable model to attach screenshots.",
        });
        triggerRejectShake();
        return;
      }
      const toAdd: File[] = [];
      for (const file of Array.from(files)) {
        if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
          toast.error("That file isn't an image. Try a PNG, JPEG, GIF, or WebP instead.");
          triggerRejectShake();
          continue;
        }
        if (file.size > MAX_IMAGE_SIZE) {
          toast.error("That image is too large. Please use one under 20 MB.");
          triggerRejectShake();
          continue;
        }
        toAdd.push(file);
      }
      if (toAdd.length === 0) return;
      const results = await Promise.allSettled(
        toAdd.map(async (file) => {
          const dataUrl = await fileToDataURL(file);
          return { dataUrl, mime: file.type, filename: file.name };
        }),
      );
      const succeeded: { dataUrl: string; mime: string; filename: string }[] = [];
      for (const r of results) {
        if (r.status === "fulfilled") {
          succeeded.push(r.value);
        } else {
          toast.error("Failed to read an image file");
          triggerRejectShake();
        }
      }
      if (succeeded.length === 0) return;
      setAttachments((prev) => {
        const remaining = MAX_ATTACHMENTS - prev.length;
        if (remaining <= 0) {
          toast.error(`Maximum ${MAX_ATTACHMENTS} images allowed`);
          triggerRejectShake();
          return prev;
        }
        const allowed = succeeded.slice(0, remaining);
        if (succeeded.length > remaining) {
          toast.error(`Only ${remaining} more image(s) allowed`);
          triggerRejectShake();
        }
        return [
          ...prev,
          ...allowed.map((s) => ({
            id: `img-${++attachmentCounter}`,
            dataUrl: s.dataUrl,
            mime: s.mime,
            filename: s.filename,
          })),
        ];
      });
    },
    [acceptsImages, triggerRejectShake],
  );

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);
  const lightboxUrls = useMemo(() => attachments.map((a) => a.dataUrl), [attachments]);
  const closeLightbox = useCallback(() => setLightboxIndex(null), []);
  const lightboxPrev = useCallback(() => {
    setLbSlideDir("right");
    setLbAnimKey((k) => k + 1);
    setLightboxIndex((i) =>
      i !== null ? (i - 1 + attachments.length) % attachments.length : null,
    );
  }, [attachments.length]);
  const lightboxNext = useCallback(() => {
    setLbSlideDir("left");
    setLbAnimKey((k) => k + 1);
    setLightboxIndex((i) => (i !== null ? (i + 1) % attachments.length : null));
  }, [attachments.length]);

  const onDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current++;
    if (dragCounterRef.current === 1) {
      setIsDragging(true);
      setIsDraggingObject(e.dataTransfer.types.includes(OBJECT_DRAG_TYPE));
    }
  }, []);
  const onDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  }, []);
  const onDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) setIsDragging(false);
  }, []);
  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounterRef.current = 0;
      setIsDragging(false);
      setIsDraggingObject(false);
      const path = e.dataTransfer.getData(OBJECT_DRAG_TYPE);
      // The panel can be ahead of this list while a big place loads, and the path is what counts.
      if (path)
        referenceObject(
          objectIndex.get(path) ?? {
            name: e.dataTransfer.getData(OBJECT_DRAG_NAME_TYPE),
            path,
          },
        );
      else if (e.dataTransfer.files.length > 0) addImageFiles(e.dataTransfer.files);
    },
    [addImageFiles, objectIndex, referenceObject],
  );

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (modelPickerRef.current && !modelPickerRef.current.contains(e.target as Node)) {
        setShowModelPicker(false);
        setModelSearch("");
      }
    }
    if (showModelPicker) {
      document.addEventListener("mousedown", handleClick);
      return () => document.removeEventListener("mousedown", handleClick);
    }
  }, [showModelPicker]);

  // /model asks the composer to open its picker, like OpenCode's desktop app.
  useEffect(() => {
    const openModelPicker = () => {
      setShowModelPicker(true);
      requestAnimationFrame(() => modelSearchRef.current?.focus());
    };
    window.addEventListener("bloxmind:choose-model", openModelPicker);
    return () => window.removeEventListener("bloxmind:choose-model", openModelPicker);
  }, []);

  const modelsByProvider = useMemo(() => {
    const POPULAR = [
      "opencode",
      "anthropic",
      "github-copilot",
      "openai",
      "google",
      "openrouter",
      "vercel",
    ];
    const query = modelSearch.toLowerCase().trim();
    const groups: Record<string, { providerName: string; models: ModelInfo[] }> = {};
    for (const model of allModels) {
      if (!connectedProviders.includes(model.providerId)) continue;
      const modelKey = `${model.providerId}/${model.id}`;
      if (hiddenModels.has(modelKey)) continue;
      if (query) {
        const haystack = `${model.name} ${model.id} ${model.providerName}`.toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      if (!groups[model.providerId])
        groups[model.providerId] = { providerName: model.providerName, models: [] };
      groups[model.providerId].models.push(model);
    }
    for (const group of Object.values(groups))
      group.models.sort((a, b) => a.name.localeCompare(b.name));
    // Sort provider groups: popular first, then alphabetical
    const entries = Object.entries(groups);
    entries.sort(([aId], [bId]) => {
      const aIdx = POPULAR.indexOf(aId);
      const bIdx = POPULAR.indexOf(bId);
      if (aIdx >= 0 && bIdx >= 0) return aIdx - bIdx;
      if (aIdx >= 0) return -1;
      if (bIdx >= 0) return 1;
      return groups[aId].providerName.localeCompare(groups[bId].providerName);
    });
    return entries;
  }, [allModels, connectedProviders, hiddenModels, modelSearch]);

  // The model under the pointer in the picker, falling back to the selected
  // one, so the spec HUD always has something to show.
  const hudModel = hoveredModel ?? findModelInfo(selectedModel ?? undefined, allModels) ?? null;
  const hudSpecs = modelSpecs(hudModel);
  const hudContext = formatTokens(hudSpecs?.contextWindow);

  function handleSubmit() {
    const editorText = promptEditorRef.current?.getText() ?? text;
    const trimmed = editorText.trim();
    if (!trimmed && attachments.length === 0) return;
    if (sendBlock && needsStudio(trimmed)) {
      if (studioTarget?.status === "loading") toast.message(sendBlock);
      else toast.error(sendBlock);
      return;
    }
    if (attachments.length > 0 && acceptsImages === false) {
      toast.error("This model can't read images", {
        description: "Remove the attachments or switch to a vision-capable model.",
      });
      triggerRejectShake();
      return;
    }
    const images =
      attachments.length > 0
        ? attachments.map((a) => ({ mime: a.mime, url: a.dataUrl, filename: a.filename }))
        : undefined;

    const submittedText = editorText;
    const submittedAttachments = attachments;

    // Slash commands run even while a reply streams, and some need no Studio.
    const ranCommand = runCommand(trimmed, {
      images,
      system: systemPrompt,
      onFailed: (error) => {
        toast.error("Command not run", { description: error.message });
        if (activeSessionIdRef.current !== activeSessionId) return;
        promptEditorRef.current?.insertText(submittedText);
        setAttachments(submittedAttachments);
      },
    });
    if (ranCommand) {
      setText("");
      setAttachments([]);
      promptEditorRef.current?.clear();
      writeDraft(activeSessionId, "");
      return;
    }

    if (isBusy) return;
    failedSendRef.current = {
      sessionId: activeSessionId,
      text: submittedText,
      attachments: submittedAttachments,
    };
    setText("");
    setAttachments([]);
    promptEditorRef.current?.clear();
    writeDraft(activeSessionId, "");
    // Record the routing decision for Blender-first tasks so the chat can show it on the bubble.
    const blenderState = queryClient.getQueryData<BlenderToolsState>(qk.blenderTools);
    rememberRoutingNote(
      activeSessionId ?? "",
      trimmed,
      route3DRequest(trimmed, {
        blenderAvailable: blenderState ? blenderState.state === "ready" : true,
      }),
    );
    if (needsStudio(trimmed)) studioTarget?.noteRouted?.();
    playMessageSent();
    void recordPromptSent(
      sendMessage.mutateAsync({
        text: trimmed || " ",
        images,
        studioTargetReference,
        systemPrompt,
      }),
    );
  }

  function handleModelClick(model: ModelInfo) {
    const fullId = `${model.providerId}/${model.id}`;
    if (unavailableModels.has(fullId)) return;
    setSelectedModel(fullId);
    setShowModelPicker(false);
    setModelSearch("");
    setHoveredModel(null);
  }

  const modelDisplay = selectedModel
    ? (selectedModel.split("/").pop() ?? selectedModel)
    : "Select model";
  const selectedVariantIndex = selectedVariant
    ? Math.max(0, availableVariants.indexOf(selectedVariant) + 1)
    : 0;
  const variantDisplay = selectedVariant ?? "Default";

  function renderProviderGroup(
    providerId: string,
    group: { providerName: string; models: ModelInfo[] },
  ) {
    return (
      <div key={providerId}>
        <div className="flex items-center gap-1.5 px-2 py-1">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {group.providerName}
          </span>
        </div>
        {group.models.map((model) => {
          const fullId = `${model.providerId}/${model.id}`;
          const isSelected = selectedModel === fullId;
          const refused = unavailableModels.has(fullId);
          return (
            <button
              key={fullId}
              onClick={() => handleModelClick(model)}
              onMouseEnter={() => setHoveredModel(model)}
              onFocus={() => setHoveredModel(model)}
              disabled={refused}
              title={refused ? "Not offered in your region" : undefined}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${isSelected ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
            >
              <span className="truncate">{model.name}</span>
              <ModelStatusBadge status={model.status} />
              {refused && (
                <span className="ml-auto shrink-0 text-[9px] text-muted-foreground/70">
                  Not in your region
                </span>
              )}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div className="shrink-0 border-t bg-card px-4 py-3">
      <div className="relative mb-2 flex items-center gap-1">
        {goal ? (
          <GoalPill
            goal={goal}
            onCommand={(command) => {
              if (sendBlock && needsStudio(`/goal ${command}`)) {
                toast.error(sendBlock);
                return;
              }
              runCommand(`/goal ${command}`, {
                system: systemPrompt,
                onFailed: (error) => toast.error("Command failed", { description: error.message }),
              });
            }}
          />
        ) : null}
        <div className="relative" ref={modelPickerRef}>
          <button
            onClick={() => {
              setShowModelPicker(!showModelPicker);
              if (showModelPicker) {
                setModelSearch("");
                setHoveredModel(null);
              }
            }}
            className="flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M12 1v4M12 19v4M4.22 4.22l2.83 2.83M16.95 16.95l2.83 2.83M1 12h4M19 12h4M4.22 19.78l2.83-2.83M16.95 7.05l2.83-2.83" />
            </svg>
            {modelDisplay}
          </button>
          {showModelPicker && (
            <div
              className="absolute bottom-full left-0 z-50 mb-1 flex max-h-80 w-80 flex-col rounded-lg border bg-popover shadow-lg"
              onMouseLeave={() => setHoveredModel(null)}
            >
              <div className="shrink-0 border-b px-2 py-1.5">
                <div className="flex items-center gap-1.5 rounded-md border bg-background px-2">
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="shrink-0 text-muted-foreground/50"
                  >
                    <circle cx="11" cy="11" r="8" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                  </svg>
                  <input
                    ref={modelSearchRef}
                    type="text"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder="Search models..."
                    className="h-7 flex-1 bg-transparent text-xs placeholder:text-muted-foreground/40 focus:outline-none"
                    autoFocus
                  />
                  {modelSearch && (
                    <button
                      onClick={() => {
                        setModelSearch("");
                        modelSearchRef.current?.focus();
                      }}
                      className="flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
                    >
                      <svg
                        width="8"
                        height="8"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  )}
                </div>
              </div>
              {/* min-h-0 lets the list shrink inside max-h-80 (so the footer is never pushed
                  out); scrollbar-gutter reserves the gutter so rows don't shift when the
                  scrollbar appears. Hover clears on the popover root, not here: leaving the
                  list for the spec footer below must not collapse it. */}
              <div className="app-scrollbar min-h-0 flex-1 overflow-y-auto p-1 [scrollbar-gutter:stable]">
                {modelsByProvider.map(([id, group]) => renderProviderGroup(id, group))}
                {modelsByProvider.length === 0 && (
                  <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                    No models matching "{modelSearch}"
                  </div>
                )}
              </div>
              {/* Spec HUD: the hovered model's metadata, or the selected one's. Fixed height:
                  swapping between the placeholder and a full spec must not resize the popover
                  (that made the list jump and clip on every hover change). */}
              <div className="h-[96px] shrink-0 overflow-hidden border-t px-2 py-1.5">
                {hudSpecs ? (
                  <>
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[11px] font-medium text-foreground">
                        {hudSpecs.model}
                      </span>
                      <ModelStatusBadge status={hudModel?.status} />
                    </div>
                    <div className="truncate text-[10px] text-muted-foreground">
                      {hudSpecs.provider}
                    </div>
                    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[10px]">
                      <dt className="text-muted-foreground/70">Inputs</dt>
                      <dd className="truncate capitalize text-muted-foreground">
                        {hudSpecs.inputs.join(", ")}
                      </dd>
                      <dt className="text-muted-foreground/70">Reasoning</dt>
                      <dd className="text-muted-foreground">
                        {reasoningLabel(hudSpecs.reasoning)}
                      </dd>
                      <dt className="text-muted-foreground/70">Context</dt>
                      <dd className="text-muted-foreground">
                        {hudContext ? `${hudContext} tokens` : "Unknown"}
                      </dd>
                    </dl>
                  </>
                ) : (
                  <div className="text-[10px] text-muted-foreground">
                    Select a model to see its specs.
                  </div>
                )}
              </div>
              {onOpenSettings ? (
                <button
                  type="button"
                  onClick={() => {
                    posthog.capture("model_picker_add_models_clicked", analyticsProperties("chat"));
                    setShowModelPicker(false);
                    setModelSearch("");
                    onOpenSettings();
                  }}
                  className="flex w-full shrink-0 items-center gap-1.5 border-t px-2 py-2 text-left text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  >
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                  Add providers and models
                </button>
              ) : null}
            </div>
          )}
        </div>

        {availableVariants.length > 0 && (
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] capitalize text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                title={`Effort: ${variantDisplay}`}
              >
                {variantDisplay}
                <svg
                  width="9"
                  height="9"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" className="w-64 p-3">
              <div className="mb-3 flex items-center justify-between gap-3">
                <span className="text-xs font-medium">Reasoning effort</span>
                <span className="text-[11px] capitalize text-muted-foreground">
                  {variantDisplay}
                </span>
              </div>
              <Slider
                min={0}
                max={availableVariants.length}
                step={1}
                value={[selectedVariantIndex]}
                onValueChange={([index]) => handleVariantChange(index)}
                aria-label="Reasoning effort"
              />
              <div className="mt-2 flex justify-between gap-2 text-[9px] capitalize text-muted-foreground/70">
                <span>Default</span>
                {availableVariants.map((variant) => (
                  <span key={variant}>{variant}</span>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        )}

        <Popover open={verificationOpen} onOpenChange={setVerificationOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              title={`Verification: ${verificationLabel}`}
            >
              <svg
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z" />
                <path d="m9 11.5 2 2 4-4.5" />
              </svg>
              {verificationLabel}
              <svg
                width="9"
                height="9"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" className="w-72 p-2">
            <div className="px-1 pb-1.5 text-xs font-medium">Verification</div>
            <div className="space-y-1">
              {VERIFICATION_OPTIONS.map((option) => {
                const selected = verificationLevel === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setVerificationLevel(option.value);
                      setVerificationOpen(false);
                    }}
                    className={`w-full rounded-md border p-2.5 text-left transition-colors ${
                      selected
                        ? "border-foreground bg-accent text-foreground"
                        : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                  >
                    <span className={`block text-xs ${selected ? "font-medium" : ""}`}>
                      {option.label}
                    </span>
                    <span className="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground">
                      {option.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>

        <button
          type="button"
          onClick={handleVerifyGame}
          disabled={isBusy || sendMessage.isPending}
          className="flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
          title="Verify game: short playtest, capture errors and a screenshot, then report"
        >
          <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <polygon points="6 3 20 12 6 21 6 3" />
          </svg>
          Verify game
        </button>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) addImageFiles(e.target.files);
          e.target.value = "";
        }}
      />

      <div
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={`rounded-xl border bg-background transition-shadow focus-within:ring-2 ring-ring/20 ${isDragging ? "ring-2 ring-blue-400 border-blue-300 bg-blue-50/30" : ""}`}
      >
        {attachments.length > 0 && (
          <div className="app-scrollbar flex gap-2 overflow-x-auto px-3 pt-2 pb-1">
            {attachments.map((a, idx) => (
              <div key={a.id} className="group relative shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setLightboxIndex(idx);
                    setLbSlideDir(null);
                    setLbAnimKey((k) => k + 1);
                  }}
                  className="block cursor-zoom-in overflow-hidden rounded-lg border transition-opacity hover:opacity-80"
                >
                  <img src={a.dataUrl} alt={a.filename} className="h-16 w-16 object-cover" />
                </button>
                <button
                  onClick={() => removeAttachment(a.id)}
                  className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-foreground text-background opacity-0 transition-opacity group-hover:opacity-100"
                  title="Remove"
                >
                  <svg
                    width="8"
                    height="8"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
                <div className="mt-0.5 max-w-[64px] truncate text-center text-[9px] text-muted-foreground">
                  {a.filename}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="flex min-h-14 items-start gap-1.5 px-2 pb-2 pt-1.5">
          <PromptEditor
            ref={promptEditorRef}
            commands={commands}
            objects={editorObjects}
            onChange={setText}
            onSubmit={handleSubmit}
            onPaste={(e) => {
              const items = e.clipboardData.items;
              const imageFiles: File[] = [];
              for (const item of Array.from(items)) {
                if (item.kind === "file" && ACCEPTED_IMAGE_TYPES.includes(item.type)) {
                  const file = item.getAsFile();
                  if (file) imageFiles.push(file);
                }
              }
              if (imageFiles.length > 0) {
                e.preventDefault();
                addImageFiles(imageFiles);
              }
            }}
            placeholder={
              isDragging
                ? isDraggingObject
                  ? "Drop to reference this object..."
                  : "Drop images here..."
                : "Describe what you want to build..."
            }
            enterToSend={enterToSend}
          />
          <div className="flex shrink-0 flex-col items-end gap-1 pt-0.5">
            <div className="flex items-center gap-1">
              <ContextUsageIndicator />
              <button
                onClick={() => fileInputRef.current?.click()}
                title={acceptsImages === false ? "This model can't read images" : "Attach images"}
                className={`flex h-7 w-7 items-center justify-center rounded-lg border border-border bg-background transition-colors hover:bg-accent hover:text-foreground ${rejectShake ? "animate-reject-shake text-red-500" : acceptsImages === false ? "text-muted-foreground/35" : "text-muted-foreground/60"}`}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
              </button>
              <SendButton
                text={text}
                hasAttachments={attachments.length > 0}
                isBusy={isBusy}
                onSend={handleSubmit}
              />
            </div>
          </div>
        </div>
      </div>

      {lightboxIndex !== null && attachments[lightboxIndex] && (
        <LightboxOverlay
          urls={lightboxUrls}
          index={lightboxIndex}
          slideDir={lbSlideDir}
          animKey={lbAnimKey}
          onClose={closeLightbox}
          onPrev={lightboxPrev}
          onNext={lightboxNext}
        />
      )}
    </div>
  );
}

export default ChatInput;
