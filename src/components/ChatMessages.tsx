import { useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type ComponentProps,
  createContext,
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import Markdown, { type Components, defaultUrlTransform, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import { BloxMindLogo } from "@/components/BloxMindLogo";
import { ModelCard } from "@/components/ModelCard";
import { PermissionPrompt } from "@/components/PermissionPrompt";
import { RobloxInstanceCard } from "@/components/RobloxInstanceCard";
import type { HighlightLanguage } from "@/components/SyntaxHighlightedOutput";
import type { Part, QuestionAnswer, QuestionRequest, SessionStatus, Todo } from "@/lib/opencode";
import { useExplorerReference } from "@/providers/ExplorerReferenceProvider";

/** Module-level constant to avoid creating a new array on every render. */
const REMARK_PLUGINS = [remarkGfm];
const INSTANCE_REFERENCE_PATTERN = /<Instance reference="([^"]+)">([^<]+)<\/Instance>/g;
const SyntaxHighlightedOutput = lazy(() => import("@/components/SyntaxHighlightedOutput"));
const HIGHLIGHT_LANGUAGE_ALIASES: Record<string, HighlightLanguage> = {
  bash: "bash",
  sh: "bash",
  shell: "bash",
  diff: "diff",
  javascript: "javascript",
  js: "javascript",
  json: "json",
  lua: "lua",
  luau: "lua",
  shellsession: "shellsession",
  console: "shellsession",
  typescript: "typescript",
  ts: "typescript",
  tsx: "tsx",
  jsx: "tsx",
};

// Tools that render their own compact header (icon + path/command) and
// therefore shouldn't also get the generic title line in ToolPartView.
// Hoisted to module scope so we don't allocate a new array + call
// Array#includes on every render of every tool part.
const TOOLS_WITH_OWN_HEADER = new Set([
  "bash",
  "edit",
  "read",
  "write",
  "glob",
  "grep",
  "task",
  "webfetch",
  "todowrite",
  "execute",
]);

/** Stable key for the todo panel's item in the scroll feed. */
const TODO_PANEL_KEY = "__todo_panel__";

/**
 * Streamed text grows the feed many times per second. Scrolling for every
 * resize forces a layout each time, and anything faster than this is not
 * perceptible, so follow-scroll coalesces into one trailing scroll.
 */
const FOLLOW_SCROLL_COALESCE_MS = 100;

/**
 * How long a disclosure click keeps follow-scroll suppressed. Covers the
 * disclosure expand/collapse animation (140ms) plus a frame or two of layout.
 */
const FOLLOW_SCROLL_SUPPRESS_MS = 300;

/**
 * One item of the scroll feed: a message row, or the inline todo panel that
 * anchors after the task turn which wrote the todos.
 */
type FeedItem =
  | { key: string; messageId: string; messageIndex: number }
  | { key: string; messageId: null; messageIndex: null };

import { useAnswerQuestion, useRejectQuestion } from "@/hooks/mutations/useAnswerQuestion";
import { useRepairImageHistory } from "@/hooks/mutations/useRepairImageHistory";
import { useReplyPermission } from "@/hooks/mutations/useReplyPermission";
import { useSendMessage } from "@/hooks/mutations/useSendMessage";
import { useCheckpointHistory } from "@/hooks/useCheckpointHistory";
import { useCheckpoints } from "@/hooks/useCheckpoints";
import {
  useMessage,
  useMessageHasError,
  useMessageIds,
  useMessageRole,
  useTodoAnchorMessageId,
} from "@/hooks/useMessages";
import { useActivePermission } from "@/hooks/usePermissions";
import { useProviderList } from "@/hooks/useProviders";
import { useActiveQuestion } from "@/hooks/useQuestions";
import { useSessionAutoAllow } from "@/hooks/useSessionAutoAllow";
import { useSessionError } from "@/hooks/useSessionError";
import { isSessionWorking, useSessionStatus } from "@/hooks/useSessionStatuses";
import { useTodos } from "@/hooks/useTodos";
import { type ModelChoice, pickFreeModel } from "@/lib/modelChoice";
import {
  freeLimitEndsAt,
  isFreeUsageLimit,
  type ModelError,
  type ModelErrorPresentation,
  presentModelError,
  TRY_ANOTHER_MODEL,
} from "@/lib/modelError";
import { modelLinksIn } from "@/lib/modelLinks";
import { qk } from "@/lib/queryKeys";
import { routingMarkFor } from "@/lib/routingNotes";
import { playResponseReady } from "@/lib/soundEffects";
import type { MessagesCache } from "@/lib/sseDispatch";
import { baseToolName } from "@/lib/toolName";
import { originalUserPrompt } from "@/lib/userPromptText";
import { useActiveSession } from "@/providers/ActiveSessionProvider";
import { usePreferences } from "@/providers/PreferencesProvider";
import type { Checkpoint } from "@/types/checkpoints";

// ── Image lightbox ───────────────────────────────────────────────────────

interface LightboxState {
  urls: string[];
  index: number;
}

interface LightboxApi {
  open: (urls: string[], index: number) => void;
}

const LightboxContext = createContext<LightboxApi | null>(null);

function useLightbox(): LightboxApi {
  const ctx = useContext(LightboxContext);
  return ctx ?? { open: () => {} };
}

const LightboxProvider = memo(function LightboxProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [state, setState] = useState<LightboxState | null>(null);
  const [slideDir, setSlideDir] = useState<"left" | "right" | null>(null);
  const [animKey, setAnimKey] = useState(0);
  const isOpen = state !== null;

  const api = useMemo<LightboxApi>(
    () => ({ open: (urls, index) => setState({ urls, index }) }),
    [],
  );

  useEffect(() => {
    if (!isOpen) return;
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") setState(null);
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        setState((s) => {
          if (!s || s.urls.length <= 1) return s;
          setSlideDir("left");
          setAnimKey((k) => k + 1);
          return { ...s, index: (s.index + 1) % s.urls.length };
        });
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        setState((s) => {
          if (!s || s.urls.length <= 1) return s;
          setSlideDir("right");
          setAnimKey((k) => k + 1);
          return { ...s, index: (s.index - 1 + s.urls.length) % s.urls.length };
        });
      }
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [isOpen]);

  function goNext(e: React.MouseEvent) {
    e.stopPropagation();
    setSlideDir("left");
    setAnimKey((k) => k + 1);
    setState((s) => s && { ...s, index: (s.index + 1) % s.urls.length });
  }

  function goPrev(e: React.MouseEvent) {
    e.stopPropagation();
    setSlideDir("right");
    setAnimKey((k) => k + 1);
    setState((s) => s && { ...s, index: (s.index - 1 + s.urls.length) % s.urls.length });
  }

  const slideClass =
    slideDir === "left"
      ? "animate-lightbox-slide-left"
      : slideDir === "right"
        ? "animate-lightbox-slide-right"
        : "animate-lightbox-image";

  return (
    <LightboxContext.Provider value={api}>
      {children}
      {state && (
        <div
          className="animate-lightbox-backdrop fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm"
          onClick={() => setState(null)}
        >
          <button
            onClick={() => setState(null)}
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

          {state.urls.length > 1 && (
            <button
              onClick={goPrev}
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
            src={state.urls[state.index]}
            alt={`Attachment ${state.index + 1} of ${state.urls.length}`}
            className={`max-h-[85vh] max-w-[90vw] rounded-lg object-contain shadow-2xl ${slideClass}`}
            onClick={(e) => e.stopPropagation()}
          />

          {state.urls.length > 1 && (
            <button
              onClick={goNext}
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

          {state.urls.length > 1 && (
            <div className="animate-fade-in-up absolute bottom-6 left-1/2 -translate-x-1/2 rounded-full bg-black/50 px-3 py-1 text-xs font-medium text-white/80 backdrop-blur-sm">
              {state.index + 1} / {state.urls.length}
            </div>
          )}
        </div>
      )}
    </LightboxContext.Provider>
  );
});

// ── Inline BloxMind thinking indicator ────────────────────────────────────

function BloxMindFace({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`BloxMind-face-think shrink-0 ${className}`}
      aria-hidden="true"
    >
      <g transform="rotate(-15 256 256)">
        <rect
          x="64"
          y="64"
          width="384"
          height="384"
          rx="64"
          fill="currentColor"
          className="text-foreground"
        />
        <rect
          className="BloxMind-eye"
          x="148"
          y="140"
          width="56"
          height="56"
          rx="18"
          fill="var(--background)"
        />
        <rect
          className="BloxMind-eye"
          x="308"
          y="140"
          width="56"
          height="56"
          rx="18"
          fill="var(--background)"
        />
        <path
          d="M172 296C172 296 204 336 256 336C308 336 340 296 340 296"
          stroke="var(--background)"
          strokeWidth="26"
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
}

function BloxMindThinking({ label = "Thinking..." }: { label?: string }) {
  return (
    <div className="glass-panel flex min-h-[21px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] leading-relaxed text-muted-foreground">
      <BloxMindFace />
      <span>{label}</span>
      <span className="flex gap-0.5">
        <span className="BloxMind-dot h-1 w-1 rounded-full bg-foreground/20" />
        <span className="BloxMind-dot h-1 w-1 rounded-full bg-foreground/20 [animation-delay:150ms]" />
        <span className="BloxMind-dot h-1 w-1 rounded-full bg-foreground/20 [animation-delay:300ms]" />
      </span>
    </div>
  );
}

type ToolPart = Extract<Part, { type: "tool" }>;

function toolStateTitle(part: ToolPart): string | null {
  const title = (part.state as { title?: unknown }).title;
  return typeof title === "string" && title.trim() ? title.trim() : null;
}

const TOOL_ACTIONS: Record<string, string> = {
  bash: "Running command",
  edit: "Editing file",
  write: "Writing file",
  patch: "Applying patch",
  read: "Reading file",
  glob: "Searching files",
  grep: "Searching code",
  task: "Delegating a task",
  webfetch: "Reading a web page",
  todowrite: "Updating the plan",
  execute: "Running a step",
  inspect_instance: "Inspecting Studio",
};

/** A short, human description of one tool call: what it is doing, and to what. */
function activitySummary(part: ToolPart): { action: string; detail: string | null } {
  const tool = baseToolName(part.tool);
  const input = part.state.input ?? {};
  const raw =
    toolStateTitle(part) ??
    (tool === "bash"
      ? inputField(input, "description") || inputField(input, "command")
      : tool === "edit" || tool === "read" || tool === "write"
        ? inputField(input, "filePath")
        : "");
  const detail = raw ? raw.split(/[\\/]/).slice(-2).join("/") : null;
  return { action: TOOL_ACTIONS[tool] ?? (tool ? `Using ${tool}` : "Working"), detail };
}

function useElapsed(start: number | null, active: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || start === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, start]);
  return start === null ? null : Math.max(0, Math.floor((now - start) / 1000));
}

function ToolStatusIcon({ status }: { status: string }) {
  if (status === "running") {
    return (
      <span className="relative flex h-2.5 w-2.5">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-60" />
        <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-amber-400" />
      </span>
    );
  }
  if (status === "error") {
    return (
      <svg
        width="11"
        height="11"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-[#cf222e] dark:text-[#ff7b72]"
        aria-hidden="true"
      >
        <line x1="18" y1="6" x2="6" y2="18" />
        <line x1="6" y1="6" x2="18" y2="18" />
      </svg>
    );
  }
  if (status !== "completed") {
    return (
      <span className="inline-block h-2 w-2 rounded-full border-2 border-muted-foreground/30" />
    );
  }
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="text-emerald-500"
      aria-hidden="true"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

// ── Helpers ─────────────────────────────────────────────────────────────

function inputField(input: Record<string, unknown>, key: string): string {
  const val = input[key];
  if (typeof val === "string") return val;
  if (val !== undefined && val !== null) return JSON.stringify(val);
  return "";
}

// ── Shared todo row (used by both the inline tool view and the TodoPanel) ─

function TodoStatusIcon({ status }: { status: Todo["status"] }) {
  if (status === "completed") {
    return (
      <svg
        width="11"
        height="11"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-emerald-500"
      >
        <polyline points="20 6 9 17 4 12" />
      </svg>
    );
  }
  if (status === "in_progress") {
    return (
      <span className="inline-block h-2.5 w-2.5 animate-pulse rounded-full border-2 border-amber-400" />
    );
  }
  if (status === "cancelled") {
    return (
      <svg
        width="11"
        height="11"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-muted-foreground"
      >
        <line x1="18" y1="6" x2="6" y2="18" />
        <line x1="6" y1="6" x2="18" y2="18" />
      </svg>
    );
  }
  return (
    <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-muted-foreground/40" />
  );
}

function todoTextClass(status: Todo["status"]): string {
  if (status === "completed") return "text-muted-foreground line-through";
  if (status === "cancelled") return "text-muted-foreground/50 line-through";
  return "text-foreground";
}

function TodoRow({ todo, iconTopClass = "mt-px" }: { todo: Todo; iconTopClass?: string }) {
  return (
    <div className="flex items-start gap-1.5 text-[11px]">
      <span className={`shrink-0 ${iconTopClass}`}>
        <TodoStatusIcon status={todo.status} />
      </span>
      <span className={todoTextClass(todo.status)}>{todo.content}</span>
    </div>
  );
}

// ── Tool-specific renderers ─────────────────────────────────────────────

const BashToolView = memo(function BashToolView({
  input,
  output,
  status,
}: {
  input: Record<string, unknown>;
  output?: string;
  status: string;
}) {
  const command = inputField(input, "command");
  const description = inputField(input, "description");
  return (
    <div>
      {description && <div className="mb-1 text-[11px] text-muted-foreground">{description}</div>}
      {command && (
        <Suspense fallback={<span className="block truncate">$ {command}</span>}>
          <span className="sr-only">{command}</span>
          <SyntaxHighlightedOutput code={`$ ${command}`} language="shellsession" />
        </Suspense>
      )}
      {status === "completed" && output && (
        <InlineDisclosure
          text={output.slice(0, 3000)}
          tone="output"
          previewLines={3}
          language="shellsession"
        />
      )}
      {status === "running" && (
        <div className="mt-1 flex items-center gap-1.5 text-[10px] text-amber-600 dark:text-amber-400">
          <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-amber-400" />
          Running...
        </div>
      )}
    </div>
  );
});

const DiffBlock = memo(function DiffBlock({ oldStr, newStr }: { oldStr: string; newStr: string }) {
  const oldLines = oldStr ? oldStr.split("\n") : [];
  const newLines = newStr ? newStr.split("\n") : [];
  const diffText = [
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ].join("\n");
  return <InlineDisclosure text={diffText} tone="output" previewLines={3} language="diff" />;
});

/** GPT models edit through a patch that can touch several files. */
const PatchToolView = memo(function PatchToolView({
  input,
  status,
}: {
  input: Record<string, unknown>;
  status: string;
}) {
  const patch = inputField(input, "patchText");
  const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(
    (match) => match[1]?.split("/").slice(-2).join("/") ?? "",
  );
  return (
    <div>
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <span>{status === "completed" ? "Edited" : "Editing"}</span>
        {files.length > 0 ? <span className="font-mono">{files.join(", ")}</span> : null}
      </div>
      {patch ? (
        <InlineDisclosure text={patch} tone="output" previewLines={3} language="diff" />
      ) : null}
    </div>
  );
});

const EditToolView = memo(function EditToolView({
  input,
  output,
  status,
}: {
  input: Record<string, unknown>;
  output?: string;
  status: string;
}) {
  const filePath = inputField(input, "filePath");
  const oldStr = inputField(input, "oldString");
  const newStr = inputField(input, "newString");
  const shortPath = filePath.split("/").slice(-3).join("/");
  return (
    <div>
      <div className="flex items-center gap-1.5 text-[11px]">
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-muted-foreground"
        >
          <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
        </svg>
        <span className="font-mono text-muted-foreground" title={filePath}>
          {shortPath}
        </span>
      </div>
      {(oldStr || newStr) && <DiffBlock oldStr={oldStr} newStr={newStr} />}
      {status === "completed" && output && (
        <InlineDisclosure text={output} tone="output" previewLines={3} />
      )}
    </div>
  );
});

const ReadToolView = memo(function ReadToolView({
  input,
  status,
}: {
  input: Record<string, unknown>;
  status: string;
}) {
  const filePath = inputField(input, "filePath");
  const shortPath = filePath.split("/").slice(-3).join("/");
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-muted-foreground"
      >
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
      </svg>
      <span className="font-mono text-muted-foreground" title={filePath}>
        {shortPath}
      </span>
      {status === "running" && (
        <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-amber-400" />
      )}
    </div>
  );
});

const WriteToolView = memo(function WriteToolView({
  input,
  status,
}: {
  input: Record<string, unknown>;
  status: string;
}) {
  const filePath = inputField(input, "filePath");
  const shortPath = filePath.split("/").slice(-3).join("/");
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-emerald-600"
      >
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="12" y1="18" x2="12" y2="12" />
        <line x1="9" y1="15" x2="15" y2="15" />
      </svg>
      <span className="font-mono text-muted-foreground" title={filePath}>
        {shortPath}
      </span>
      {status === "running" && (
        <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-amber-400" />
      )}
    </div>
  );
});

const GlobToolView = memo(function GlobToolView({
  input,
  status,
}: {
  input: Record<string, unknown>;
  status: string;
}) {
  const pattern = inputField(input, "pattern");
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-muted-foreground"
      >
        <circle cx="11" cy="11" r="8" />
        <line x1="21" y1="21" x2="16.65" y2="16.65" />
      </svg>
      <span className="font-mono text-muted-foreground">{pattern}</span>
      {status === "running" && (
        <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-amber-400" />
      )}
    </div>
  );
});

const GrepToolView = memo(function GrepToolView({
  input,
  status,
}: {
  input: Record<string, unknown>;
  status: string;
}) {
  const pattern = inputField(input, "pattern");
  const include = inputField(input, "include");
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-muted-foreground"
      >
        <circle cx="11" cy="11" r="8" />
        <line x1="21" y1="21" x2="16.65" y2="16.65" />
      </svg>
      <span className="font-mono text-muted-foreground">
        /{pattern}/{include ? ` in ${include}` : ""}
      </span>
      {status === "running" && (
        <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-amber-400" />
      )}
    </div>
  );
});

const TaskToolView = memo(function TaskToolView({
  input,
  status,
}: {
  input: Record<string, unknown>;
  status: string;
}) {
  const description = inputField(input, "description");
  const agentType = inputField(input, "subagent_type");
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-violet-500"
      >
        <rect x="3" y="3" width="7" height="7" />
        <rect x="14" y="3" width="7" height="7" />
        <rect x="14" y="14" width="7" height="7" />
        <rect x="3" y="14" width="7" height="7" />
      </svg>
      <span className="text-muted-foreground">
        {description || "Subtask"}
        {agentType && <span className="ml-1 text-[10px] text-violet-500">({agentType})</span>}
      </span>
      {status === "running" && (
        <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-violet-400" />
      )}
    </div>
  );
});

const WebFetchToolView = memo(function WebFetchToolView({
  input,
  status,
}: {
  input: Record<string, unknown>;
  status: string;
}) {
  const url = inputField(input, "url");
  let displayUrl = url;
  try {
    const parsed = new URL(url);
    displayUrl = parsed.hostname + (parsed.pathname !== "/" ? parsed.pathname : "");
  } catch {
    /* use raw */
  }
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-muted-foreground"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="2" y1="12" x2="22" y2="12" />
        <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
      </svg>
      <span className="font-mono text-muted-foreground" title={url}>
        {displayUrl}
      </span>
      {status === "running" && (
        <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-amber-400" />
      )}
    </div>
  );
});

const TodoWriteToolView = memo(function TodoWriteToolView({
  input,
}: {
  input: Record<string, unknown>;
}) {
  const rawTodos = input.todos;
  if (!Array.isArray(rawTodos)) return null;
  const items = rawTodos as Todo[];
  return (
    <div className="space-y-0.5">
      {items.map((todo, idx) => (
        <TodoRow key={idx} todo={todo} iconTopClass="mt-px" />
      ))}
    </div>
  );
});

/** "roblox-studio_search_game_tree" reads as "Search game tree". */
function toolTitle(tool: string): string {
  const words = tool
    .replace(/^roblox-studio_/, "")
    .replace(/[_-]+/g, " ")
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What a Code Mode script did, from the tools it calls: "Inspect instance, Search game tree". */
function toolsInCode(code: string): string {
  const names = [...code.matchAll(/\btools(?:\.[\w$]+|\[["'][^"']+["']\])\.([\w$]+)\(/g)].map(
    (match) => toolTitle(match[1] ?? ""),
  );
  return [...new Set(names)].join(", ");
}

/** OpenCode's Code Mode: the script a model ran against its tools, and what it returned. */
const ExecuteToolView = memo(function ExecuteToolView({
  input,
  output,
  status,
}: {
  input: Record<string, unknown>;
  output?: string;
  status: string;
}) {
  const code = inputField(input, "code");
  const detail = toolsInCode(code);
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-muted-foreground"
        >
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </svg>
        <span className="shrink-0 text-muted-foreground">
          {status === "completed" ? "Ran code" : "Running code"}
        </span>
        {detail && <span className="min-w-0 truncate text-muted-foreground/70">{detail}</span>}
        {status === "running" && (
          <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-amber-400" />
        )}
      </div>
      {code && (
        <InlineDisclosure text={code} tone="output" previewLines={3} language="javascript" />
      )}
      {output && <InlineDisclosure text={output.slice(0, 3000)} tone="output" previewLines={3} />}
    </div>
  );
});

const DefaultToolView = memo(function DefaultToolView({
  tool,
  input,
  output,
  status,
}: {
  tool: string;
  input: Record<string, unknown>;
  output?: string;
  status: string;
}) {
  const title = "title" in input ? inputField(input, "title") : "";
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1.5 text-[13px] leading-relaxed">
        <span className="min-w-0 break-all font-medium text-muted-foreground/75 transition-colors hover:text-muted-foreground">
          {tool || "Working"}
        </span>
        {title && <span className="min-w-0 break-words text-muted-foreground">- {title}</span>}
        {status === "running" && (
          <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-amber-400" />
        )}
      </div>
      {status === "completed" && output && (
        <InlineDisclosure
          text={
            typeof output === "string"
              ? output.slice(0, 2000)
              : JSON.stringify(output, null, 2).slice(0, 2000)
          }
          tone="output"
          previewLines={3}
        />
      )}
    </div>
  );
});

// ── Part renderers ─────────────────────────────────────────────────────

/**
 * True while the enclosing assistant message is still receiving tokens. Code
 * fences read it so Shiki does not re-tokenize a block on every delta.
 */
const StreamingMessageContext = createContext(false);

const INLINE_CODE = "rounded bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground";

/** Inline code that names an object in the place opens it in the Explorer. */
function InlineCode({ children }: { children?: ReactNode }) {
  const { objectIndex, focusObject } = useExplorerReference();
  const object = typeof children === "string" ? objectIndex.get(children.trim()) : null;
  if (!object) return <code className={INLINE_CODE}>{children}</code>;
  return (
    <button
      type="button"
      title={`Show ${object.path} in the Explorer`}
      onClick={() => focusObject(object.path)}
      className="cursor-pointer"
    >
      <code
        className={`${INLINE_CODE} underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground`}
      >
        {children}
      </code>
    </button>
  );
}

/**
 * Markdown code renderer. A standalone component (rather than a shorthand
 * method on `markdownComponents`) so its streaming-context read is a legal
 * hook call.
 */
function MarkdownCode({ className, children }: ComponentProps<"code">) {
  const streaming = useContext(StreamingMessageContext);
  const isBlock = className?.includes("language-");
  if (isBlock) {
    const lang = className?.replace("language-", "") ?? "";
    const language = HIGHLIGHT_LANGUAGE_ALIASES[lang.toLowerCase()];
    const code = String(children).replace(/\n$/, "");
    return (
      <div className="mb-2 min-w-0 overflow-hidden pl-3 last:mb-0">
        {lang && (
          <div className="mb-1 text-[11px] font-medium text-muted-foreground/60">{lang}</div>
        )}
        {language ? (
          <Suspense
            fallback={
              <pre className="app-scrollbar overflow-x-auto font-mono text-[13px] leading-relaxed text-muted-foreground/80">
                {code}
              </pre>
            }
          >
            <SyntaxHighlightedOutput code={code} language={language} streaming={streaming} />
          </Suspense>
        ) : (
          <pre className="app-scrollbar overflow-x-auto font-mono text-[13px] leading-relaxed text-muted-foreground/80">
            {code}
          </pre>
        )}
      </div>
    );
  }
  return <InlineCode>{children}</InlineCode>;
}

/** So a reply can point at a file it made. Only links, since a picture would load it. */
const keepFileLinks: UrlTransform = (url, key) =>
  key === "href" && url.startsWith("file:") ? url : defaultUrlTransform(url);

const markdownComponents: Components = {
  p({ children }) {
    return <p className="mb-2 last:mb-0">{children}</p>;
  },
  h1({ children }) {
    return <h1 className="mb-2 mt-4 first:mt-0 text-lg font-semibold">{children}</h1>;
  },
  h2({ children }) {
    return <h2 className="mb-2 mt-3 first:mt-0 text-base font-semibold">{children}</h2>;
  },
  h3({ children }) {
    return <h3 className="mb-1.5 mt-2.5 first:mt-0 text-sm font-semibold">{children}</h3>;
  },
  h4({ children }) {
    return <h4 className="mb-1 mt-2 first:mt-0 text-[13px] font-semibold">{children}</h4>;
  },
  ul({ children }) {
    return <ul className="mb-2 ml-4 list-disc space-y-0.5 last:mb-0">{children}</ul>;
  },
  ol({ children }) {
    return <ol className="mb-2 ml-4 list-decimal space-y-0.5 last:mb-0">{children}</ol>;
  },
  li({ children }) {
    return <li className="pl-0.5">{children}</li>;
  },
  a({ href, children }) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-blue-600 underline decoration-blue-300 underline-offset-2 hover:text-blue-800 hover:decoration-blue-500"
      >
        {children}
      </a>
    );
  },
  strong({ children }) {
    return <strong className="font-semibold">{children}</strong>;
  },
  em({ children }) {
    return <em>{children}</em>;
  },
  blockquote({ children }) {
    return (
      <blockquote className="mb-2 border-l-2 border-border pl-3 text-muted-foreground last:mb-0">
        {children}
      </blockquote>
    );
  },
  hr() {
    return <hr className="my-3 border-border" />;
  },
  code: MarkdownCode,
  pre({ children }) {
    return <>{children}</>;
  },
  table({ children }) {
    return (
      <div className="app-scrollbar mb-2 overflow-x-auto last:mb-0">
        <table className="min-w-full border-collapse text-[12px]">{children}</table>
      </div>
    );
  },
  thead({ children }) {
    return <thead className="border-b border-border bg-muted">{children}</thead>;
  },
  th({ children }) {
    return <th className="px-2 py-1 text-left font-semibold text-foreground">{children}</th>;
  },
  td({ children }) {
    return <td className="border-t border-border px-2 py-1 text-foreground">{children}</td>;
  },
};

function decodeReference(value: string) {
  return value.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/**
 * Parsing markdown is the expensive part of rendering a streamed answer, so
 * this is memoized on the text it parses. `TextPartView` feeds it a deferred
 * value, which lets React skip parsing for most intermediate tokens.
 */
const MessageText = memo(function MessageText({ text }: { text: string }) {
  const parts: Array<{ type: "text" | "instance"; value: string; label?: string }> = [];
  let cursor = 0;
  for (const match of text.matchAll(INSTANCE_REFERENCE_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor) parts.push({ type: "text", value: text.slice(cursor, index) });
    parts.push({ type: "instance", value: decodeReference(match[1]), label: match[2] });
    cursor = index + match[0].length;
  }
  if (cursor < text.length) parts.push({ type: "text", value: text.slice(cursor) });

  return parts.map((part, index) =>
    part.type === "instance" ? (
      <span
        key={`${part.value}:${index}`}
        className="mx-0.5 inline-flex items-center rounded-md border border-blue-500/25 bg-blue-500/10 px-1.5 py-0.5 align-baseline text-[11px] font-medium text-blue-700 dark:text-blue-300"
        title={part.value}
      >
        {part.label}
      </span>
    ) : (
      <Markdown
        key={index}
        remarkPlugins={REMARK_PLUGINS}
        components={markdownComponents}
        urlTransform={keepFileLinks}
      >
        {part.value}
      </Markdown>
    ),
  );
});

const TextPartView = memo(
  function TextPartView({ part }: { part: Extract<Part, { type: "text" }> }) {
    // Streaming rewrites this string on every token. Deferring it keeps the
    // urgent render cheap (it re-renders against the previous text, which the
    // memo above skips) and collapses intermediate parses into one per commit.
    const text = useDeferredValue(part.text);
    // Streamed messages can hold empty or whitespace-only text parts. They must
    // not leave an empty card behind.
    if (text.trim().length === 0) return null;
    return (
      <div className="select-text text-[13px] leading-relaxed">
        <MessageText text={text} />
      </div>
    );
  },
  (prev, next) => prev.part.text === next.part.text,
);

function InlineDisclosure({
  text,
  tone = "reasoning",
  previewLines = 1,
  language,
}: {
  text: string;
  tone?: "reasoning" | "error" | "output";
  previewLines?: number;
  language?: HighlightLanguage;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const formatted = useMemo(() => {
    if (tone !== "output") return { text, structured: false };
    const trimmed = text.trim();
    if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) {
      return { text, structured: false };
    }
    try {
      const value: unknown = JSON.parse(trimmed);
      if (value === null || typeof value !== "object") return { text, structured: false };
      return { text: JSON.stringify(value, null, 2), structured: true };
    } catch {
      return { text, structured: false };
    }
  }, [text, tone]);
  const toneClass =
    tone === "error"
      ? "text-[#d73a49]/60 hover:text-[#d73a49]/85 dark:text-[#ff7b72]/55 dark:hover:text-[#ff7b72]/80"
      : tone === "output"
        ? "text-muted-foreground/70 opacity-70 hover:text-muted-foreground hover:opacity-100"
        : "text-muted-foreground/55 hover:text-muted-foreground";
  return (
    <div data-preserve-scroll className={`min-w-0 ${tone === "output" ? "pl-3" : ""}`}>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((open) => !open)}
        className={`block w-full min-w-0 text-left text-[13px] leading-relaxed transition-colors ${toneClass}`}
      >
        {formatted.structured || language ? (
          <Suspense fallback={<span className="line-clamp-3">{formatted.text}</span>}>
            <span
              className={`block ${isOpen ? "animate-disclosure-expand" : "animate-disclosure-collapse"}`}
            >
              <SyntaxHighlightedOutput
                code={formatted.text}
                collapsed={!isOpen}
                language={language ?? "json"}
              />
            </span>
          </Suspense>
        ) : (
          <span
            className={
              isOpen
                ? "animate-disclosure-expand block whitespace-pre-wrap break-all"
                : previewLines === 1
                  ? "animate-disclosure-collapse block truncate"
                  : "animate-disclosure-collapse line-clamp-3 whitespace-pre-wrap"
            }
          >
            {formatted.text}
          </span>
        )}
      </button>
    </div>
  );
}

const ReasoningPartView = memo(function ReasoningPartView({
  part,
}: {
  part: Extract<Part, { type: "reasoning" }>;
}) {
  if (!part.text.trim()) return null;
  return <InlineDisclosure text={part.text} />;
});

const ToolPartView = memo(function ToolPartView({
  part,
}: {
  part: Extract<Part, { type: "tool" }>;
}) {
  const status = part.state.status;
  const input = part.state.input ?? {};
  const output = status === "completed" && "output" in part.state ? part.state.output : undefined;
  const errorMsg =
    status === "error" && "error" in part.state ? String(part.state.error) : undefined;
  const title =
    (status === "running" || status === "completed") && "title" in part.state
      ? part.state.title
      : undefined;
  const tool = baseToolName(part.tool);

  if (errorMsg) {
    return <InlineDisclosure text={errorMsg} tone="error" />;
  }

  function renderToolContent() {
    switch (tool) {
      case "bash":
        return <BashToolView input={input} output={output} status={status} />;
      case "edit":
        return <EditToolView input={input} output={output} status={status} />;
      case "patch":
        return <PatchToolView input={input} status={status} />;
      case "read":
        return <ReadToolView input={input} status={status} />;
      case "write":
        return <WriteToolView input={input} status={status} />;
      case "glob":
        return <GlobToolView input={input} status={status} />;
      case "grep":
        return <GrepToolView input={input} status={status} />;
      case "task":
        return <TaskToolView input={input} status={status} />;
      case "webfetch":
        return <WebFetchToolView input={input} status={status} />;
      case "execute":
        return <ExecuteToolView input={input} output={output} status={status} />;
      case "todowrite":
        return <TodoWriteToolView input={input} />;
      case "inspect_instance":
        return (
          <RobloxInstanceCard
            output={typeof output === "string" ? output : JSON.stringify(output, null, 2)}
          />
        );
      default:
        return <DefaultToolView tool={tool} input={input} output={output} status={status} />;
    }
  }

  return (
    <div className="min-w-0 max-w-full overflow-hidden">
      {title && !TOOLS_WITH_OWN_HEADER.has(tool) && (
        <div className="mb-1 break-words text-[11px] font-medium text-foreground">{title}</div>
      )}
      {renderToolContent()}
    </div>
  );
});

const RetryPartView = memo(function RetryPartView({
  part,
}: {
  part: Extract<Part, { type: "retry" }>;
}) {
  return (
    <div className="my-1 flex items-center gap-1.5 text-[13px] leading-relaxed text-[#9a6700]/75 dark:text-[#d29922]/75">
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
        <polyline points="23 4 23 10 17 10" />
        <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
      </svg>
      Retrying (attempt {part.attempt})
      {"error" in part && part.error?.data && "message" in part.error.data && (
        <span className="min-w-0 truncate opacity-80"> - {String(part.error.data.message)}</span>
      )}
    </div>
  );
});

const CompactionPartView = memo(function CompactionPartView() {
  return (
    <div className="my-1 flex items-center gap-1.5 text-[10px] text-muted-foreground">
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
        <polyline points="4 14 10 14 10 20" />
        <polyline points="20 10 14 10 14 4" />
        <line x1="14" y1="10" x2="21" y2="3" />
        <line x1="3" y1="21" x2="10" y2="14" />
      </svg>
      Context compacted
    </div>
  );
});

const ImageRecoveryActions = memo(function ImageRecoveryActions() {
  const repair = useRepairImageHistory();
  const sendMessage = useSendMessage();
  const [phase, setPhase] = useState<"idle" | "removing" | "retrying">("idle");

  const handleRepair = async () => {
    setPhase("removing");
    try {
      const removed = await repair.mutateAsync();
      if (removed === 0) {
        toast.error("No images left to remove", {
          description: "Switch to a vision-capable model, or start a new session.",
        });
        return;
      }
      toast.success(`Removed ${removed} image${removed === 1 ? "" : "s"} from this conversation`);
      // Continue after the payload is gone, so the same turn can finish.
      setPhase("retrying");
      await sendMessage.mutateAsync({ text: "Continue." }).catch(() => undefined);
    } catch (error) {
      toast.error("Couldn't remove the images", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPhase("idle");
    }
  };

  const busy = phase !== "idle";

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => void handleRepair()}
        disabled={busy}
        className="rounded-md border border-border px-3 py-1 text-[11px] text-foreground transition-colors hover:bg-accent disabled:opacity-50"
      >
        {phase === "removing"
          ? "Removing images…"
          : phase === "retrying"
            ? "Retrying…"
            : "Remove images & retry"}
      </button>
      <span className="text-[11px] opacity-60">or switch to a vision-capable model</span>
    </div>
  );
});

/**
 * For a model that can't answer here, region-locked or retired: another free
 * model to move the chat to, through the same preference the model picker sets.
 */
function ModelSwitchCard({
  presentation,
  model,
  isLatest,
}: {
  presentation: ModelErrorPresentation;
  /** The model that failed, as "provider/model". */
  model?: string;
  isLatest: boolean;
}) {
  const providerList = useProviderList();
  const { selectedModel, hiddenModels, unavailableModels, setSelectedModel, markModelUnavailable } =
    usePreferences();
  const [switchedTo, setSwitchedTo] = useState<ModelChoice | null>(null);
  const isRegion = presentation.kind === "region";

  useEffect(() => {
    if (isRegion && model) markModelUnavailable(model);
  }, [isRegion, model, markModelUnavailable]);

  if (!isLatest) {
    return <p className="my-1 text-xs text-muted-foreground">{presentation.title}.</p>;
  }
  const target =
    providerList &&
    pickFreeModel(providerList, {
      avoid: [model, selectedModel],
      unavailable: unavailableModels,
      hidden: hiddenModels,
    });

  return (
    <div role="alert" className="my-1 rounded-xl border bg-card px-3.5 py-3">
      <div className="text-sm font-medium">{presentation.title}</div>
      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
        {switchedTo
          ? `Now using ${switchedTo.name}. Send your message again to keep going.`
          : presentation.description}
      </p>
      {target && !switchedTo ? (
        <button
          type="button"
          onClick={() => {
            setSelectedModel(target.key);
            setSwitchedTo(target);
          }}
          className="mt-2.5 inline-flex h-7 items-center rounded-md bg-foreground px-2.5 text-xs font-medium text-background transition-opacity hover:opacity-90"
        >
          Switch to another free model
        </button>
      ) : null}
    </div>
  );
}

const ModelErrorCard = memo(function ModelErrorCard({
  error,
  hitAt,
  model,
  isLatest = true,
}: {
  error: ModelError;
  /** When the error happened, so a free limit that has since lifted goes quiet. */
  hitAt?: number;
  /** The model that failed, as "provider/model", when the error came on its reply. */
  model?: string;
  isLatest?: boolean;
}) {
  const isLimit = isFreeUsageLimit(error);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!isLimit) return;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [isLimit]);
  const presentation = presentModelError(error, hitAt, now);

  if (presentation.kind === "usage") {
    const limitOver = hitAt !== undefined && now >= freeLimitEndsAt(error, hitAt);
    if (limitOver) {
      return <p className="my-1 text-xs text-muted-foreground">You reached the free limit here.</p>;
    }
    if (!isLatest) {
      return (
        <p className="my-1 text-xs text-muted-foreground">
          You reached the free limit here. {TRY_ANOTHER_MODEL}
        </p>
      );
    }
  }

  if (presentation.kind === "region" || presentation.kind === "unavailable") {
    return <ModelSwitchCard presentation={presentation} model={model} isLatest={isLatest} />;
  }

  return (
    <div role="alert" className="my-1 text-[#cf222e]/75 dark:text-[#ff7b72]/70">
      <div className="flex min-w-0 items-start gap-2">
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="mt-0.5 shrink-0"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
        <div className="min-w-0">
          <div className="text-[13px] font-medium leading-relaxed">{presentation.title}</div>
          <div className="text-[13px] leading-relaxed opacity-80">{presentation.description}</div>
          {presentation.kind === "image" && <ImageRecoveryActions />}
          {presentation.detail && presentation.detail !== presentation.description && (
            <details className="mt-1">
              <summary className="cursor-pointer text-[13px] opacity-55 transition-opacity hover:opacity-100">
                Provider details
              </summary>
              <div className="mt-1 break-words pl-3 font-mono text-[13px] leading-relaxed opacity-70">
                {presentation.detail.slice(0, 1000)}
              </div>
            </details>
          )}
        </div>
      </div>
    </div>
  );
});

// ── Collapsible thinking block ──────────────────────────────────────────

const ThinkingBlock = memo(function ThinkingBlock({ parts }: { parts: Part[] }) {
  const streaming = useContext(StreamingMessageContext);
  // Open the step list by itself while the agent works, and remember a manual choice.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const isOpen = userOpen ?? streaming;

  const toolParts = parts.filter((p): p is ToolPart => p.type === "tool");
  const running = [...toolParts].reverse().find((p) => p.state.status === "running");
  const summary = running ? activitySummary(running) : null;
  const active = Boolean(running) || streaming;

  const hasTools = toolParts.length > 0;
  const hasReasoning = parts.some((p) => p.type === "reasoning" && p.text.trim().length > 0);

  // Step markers alone have nothing to show; an empty panel would look broken.
  if (!hasTools && !hasReasoning) return null;

  return (
    <div className="mb-2">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setUserOpen(!isOpen)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60"
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`shrink-0 text-muted-foreground/60 transition-transform ${isOpen ? "rotate-90" : ""}`}
        >
          <polyline points="9 18 15 12 9 6" />
        </svg>
        <span className="shrink-0 font-medium text-foreground/80">
          {hasTools ? "Thought process" : "Reasoning"}
        </span>
        {summary && (
          <span className="min-w-0 truncate text-muted-foreground/70">
            · {summary.action}
            {summary.detail ? `: ${summary.detail}` : ""}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 tabular-nums text-muted-foreground/55">
          {!active && (
            <span className="text-[10px] font-medium text-emerald-600/80 dark:text-emerald-400/80">
              Done
            </span>
          )}
          {hasTools && (
            <span>
              {toolParts.length} {toolParts.length === 1 ? "step" : "steps"}
            </span>
          )}
        </span>
      </button>
      {isOpen && (
        <div className="mt-1.5 space-y-2 border-l border-border/70 pl-3">
          {parts.map((part) => {
            switch (part.type) {
              case "reasoning": {
                if (!part.text.trim()) return null;
                const end = (part as { time?: { end?: unknown } }).time?.end;
                const reasoningStatus = active && typeof end !== "number" ? "running" : "completed";
                return (
                  <div key={part.id} className="flex min-w-0 items-start gap-2">
                    <span className="mt-1 shrink-0">
                      <ToolStatusIcon status={reasoningStatus} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <ReasoningPartView part={part as Extract<Part, { type: "reasoning" }>} />
                    </div>
                  </div>
                );
              }
              case "tool":
                return (
                  <div key={part.id} className="flex min-w-0 items-start gap-2">
                    <span className="mt-1 shrink-0">
                      <ToolStatusIcon status={part.state.status} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <ToolPartView part={part as Extract<Part, { type: "tool" }>} />
                    </div>
                  </div>
                );
              case "step-start":
                // The timeline already spaces its rows; an extra spacer would leave a gap.
                return null;
              case "step-finish":
                // Token and cost badges were removed; the step needs no visible row.
                return null;
              case "retry":
                return (
                  <RetryPartView key={part.id} part={part as Extract<Part, { type: "retry" }>} />
                );
              case "compaction":
                return <CompactionPartView key={part.id} />;
              default:
                return null;
            }
          })}
        </div>
      )}
    </div>
  );
});

// ── Smart part renderer: groups thinking parts, renders text outside ────

const SmartPartsRenderer = memo(function SmartPartsRenderer({
  parts,
  hideThinking = false,
}: {
  parts: Part[];
  hideThinking?: boolean;
}) {
  const thinkingParts: Part[] = [];
  const textParts: Part[] = [];

  for (const part of parts) {
    if (part.type === "text") {
      textParts.push(part);
    } else if (
      part.type === "reasoning" ||
      part.type === "tool" ||
      part.type === "step-start" ||
      part.type === "step-finish" ||
      part.type === "retry" ||
      part.type === "compaction"
    ) {
      // When a stopped turn produced no text there is nothing durable to
      // frame the thinking parts, so they are skipped entirely and the raw
      // in-flight clues (reasoning, half-finished tool spinners) disappear
      // instead of freezing on screen.
      if (hideThinking) continue;
      thinkingParts.push(part);
    }
  }

  return (
    <>
      {thinkingParts.length > 0 && <ThinkingBlock parts={thinkingParts} />}
      {textParts.map((part) => (
        <TextPartView key={part.id} part={part as Extract<Part, { type: "text" }>} />
      ))}
    </>
  );
});

// ── Inline todo panel ───────────────────────────────────────────────────

const TodoPanel = memo(function TodoPanel({ todos }: { todos: Todo[] }) {
  if (todos.length === 0) return null;
  const completed = todos.filter((t) => t.status === "completed").length;
  const total = todos.length;
  return (
    <div className="animate-fade-in my-2 rounded-lg border bg-card px-3 py-2.5">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[11px] font-semibold text-foreground">Tasks</span>
        <span className="text-[10px] text-muted-foreground">
          {completed}/{total}
        </span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-emerald-500 transition-all duration-300"
          style={{ width: `${total > 0 ? (completed / total) * 100 : 0}%` }}
        />
      </div>
      <div className="mt-2 space-y-1">
        {todos.map((todo, idx) => (
          <TodoRow key={idx} todo={todo} iconTopClass="mt-0.5" />
        ))}
      </div>
    </div>
  );
});

// ── Question prompt ─────────────────────────────────────────────────────

const QuestionPrompt = memo(function QuestionPrompt({
  question,
  onAnswer,
  onReject,
}: {
  question: QuestionRequest;
  onAnswer: (requestID: string, answers: QuestionAnswer[]) => void;
  onReject: (requestID: string) => void;
}) {
  const [customInputs, setCustomInputs] = useState<Record<number, string>>({});
  const [selected, setSelected] = useState<Record<number, Set<string>>>({});

  function toggleOption(qIdx: number, label: string, multiple?: boolean) {
    setSelected((prev) => {
      const current = prev[qIdx] ?? new Set<string>();
      const next = new Set(current);
      if (next.has(label)) {
        next.delete(label);
      } else {
        if (!multiple) next.clear();
        next.add(label);
      }
      return { ...prev, [qIdx]: next };
    });
  }

  function submit() {
    const answers: QuestionAnswer[] = question.questions.map((_q, idx) => {
      const sel = selected[idx] ?? new Set<string>();
      const arr = [...sel];
      const custom = customInputs[idx]?.trim();
      if (custom) arr.push(custom);
      return arr;
    });
    onAnswer(question.id, answers);
  }

  return (
    <div className="animate-fade-in-up my-2 rounded-lg border border-blue-200 bg-blue-50/30 px-3 py-3">
      {question.questions.map((q, qIdx) => (
        <div key={qIdx} className={qIdx > 0 ? "mt-3 border-t border-blue-100 pt-3" : ""}>
          <div className="text-[11px] font-semibold text-foreground">{q.header}</div>
          <div className="mt-0.5 text-[12px] text-foreground">{q.question}</div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {q.options.map((opt) => {
              const isSelected = selected[qIdx]?.has(opt.label);
              return (
                <button
                  key={opt.label}
                  onClick={() => toggleOption(qIdx, opt.label, q.multiple)}
                  className={`rounded-md border px-2.5 py-1 text-[11px] transition-colors ${isSelected ? "border-blue-400 bg-blue-100 text-blue-800 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-300" : "border-border bg-card text-foreground hover:border-blue-300 hover:bg-blue-50 dark:hover:border-blue-700 dark:hover:bg-blue-950/30"}`}
                  title={opt.description}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          {q.custom !== false && (
            <input
              type="text"
              placeholder="Type your own answer..."
              value={customInputs[qIdx] ?? ""}
              onChange={(e) => setCustomInputs((prev) => ({ ...prev, [qIdx]: e.target.value }))}
              className="mt-2 w-full rounded border border-border bg-background px-2 py-1 text-[11px] placeholder:text-muted-foreground/40 focus:outline-none focus:ring-1 focus:ring-blue-300"
            />
          )}
        </div>
      ))}
      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          onClick={submit}
          className="rounded-md bg-foreground px-3 py-1 text-[11px] font-medium text-background transition-opacity hover:opacity-90"
        >
          Submit
        </button>
        <button
          type="button"
          onClick={() => onReject(question.id)}
          className="rounded-md px-3 py-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
});

// ── User message parts ──────────────────────────────────────────────────

/** A user's prompt is authored text, not a flat string: keep its headings, lists and paragraphs. */
const UserMessageText = memo(function UserMessageText({
  sessionID,
  messageID,
  text,
}: {
  sessionID: string | null | undefined;
  messageID?: string;
  text: string;
}) {
  return (
    <Markdown
      remarkPlugins={REMARK_PLUGINS}
      components={markdownComponents}
      urlTransform={keepFileLinks}
    >
      {originalUserPrompt(sessionID, text, messageID)}
    </Markdown>
  );
});

const UserPartsView = memo(
  function UserPartsView({
    parts,
    sessionID,
    messageID,
  }: {
    parts: Part[];
    sessionID: string | null | undefined;
    messageID?: string;
  }) {
    const { open } = useLightbox();
    const fileParts: Extract<Part, { type: "file" }>[] = [];
    const textParts: Extract<Part, { type: "text" }>[] = [];
    for (const p of parts) {
      if (p.type === "file") fileParts.push(p as Extract<Part, { type: "file" }>);
      else if (p.type === "text") textParts.push(p as Extract<Part, { type: "text" }>);
    }
    const fileUrls = fileParts.map((p) => p.url);
    // The thumb row is capped at two columns so the fit-content bubble isn't
    // sized for a single unwrapped line of every image at once — that made the
    // card far wider than its content and left a large empty area under the
    // last row of wrapped thumbnails.
    return (
      <div className="select-text text-[13px] leading-relaxed">
        {fileParts.length > 0 && (
          <div className="mb-1.5 flex max-w-[354px] flex-wrap gap-1.5">
            {fileParts.map((p, i) => (
              <button
                key={p.id}
                type="button"
                onClick={() => open(fileUrls, i)}
                className="block h-28 w-[172px] cursor-zoom-in overflow-hidden rounded-lg border border-white/20 transition-opacity hover:opacity-80"
              >
                <img
                  src={p.url}
                  alt={p.filename ?? "attachment"}
                  className="h-full w-full object-cover"
                />
              </button>
            ))}
          </div>
        )}
        {textParts.map((p) => (
          <div key={p.id}>
            <UserMessageText sessionID={sessionID} messageID={messageID} text={p.text} />
          </div>
        ))}
        {parts.length === 0 && <span className="italic opacity-50">...</span>}
      </div>
    );
  },
  (prev, next) =>
    prev.parts === next.parts &&
    prev.sessionID === next.sessionID &&
    prev.messageID === next.messageID,
);

// ── Restore checkpoint button ─────────────────────────────────────────────

function RestoreCheckpointButton({
  isBusy,
  restored,
  onRestore,
}: {
  isBusy: boolean;
  restored: boolean;
  onRestore: () => void;
}) {
  // Only the specific message/task that was restored shows "Restored".
  // All other tasks show "Restore files" regardless of restore state.
  const syncTitle = restored
    ? "This checkpoint has been restored"
    : "Restore files to this checkpoint";

  return (
    <button
      type="button"
      onClick={onRestore}
      disabled={isBusy || restored}
      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition-all duration-200 disabled:opacity-60 ${
        restored
          ? "text-emerald-600/70 cursor-default"
          : "text-muted-foreground/40 hover:scale-105 hover:text-muted-foreground hover:bg-accent/50 active:scale-95"
      }`}
      title={syncTitle}
    >
      {restored ? (
        <svg
          width="11"
          height="11"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg
          width="11"
          height="11"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="1 4 1 10 7 10" />
          <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
        </svg>
      )}
      <span>{restored ? "Restored" : "Restore files"}</span>
    </button>
  );
}

// ── Read-only checkpoint status badge ────────────────────────────────────
// Serves purely as a visual marker that an automatic checkpoint was captured
// for this turn. Clicking it only reveals metadata (timestamp + affected
// files); it never triggers a save or restore action.

function CheckpointStatusBadge({ captured }: { captured: Checkpoint }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-emerald-600/70 transition-all duration-200 hover:scale-105 hover:text-emerald-600 hover:bg-emerald-500/5 active:scale-95 dark:text-emerald-400/70 dark:hover:text-emerald-400"
        title="Automatic checkpoint captured for this turn — click for details"
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="20 6 9 17 4 12" />
        </svg>
        <span>Checkpoint</span>
      </button>
      {open && (
        <div className="absolute bottom-full right-0 z-10 mb-1 w-64 rounded-lg border bg-popover p-2.5 text-[10px] shadow-lg">
          <div className="mb-1 flex items-center gap-1.5 font-medium text-foreground">
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="text-emerald-500"
            >
              <polyline points="20 6 9 17 4 12" />
            </svg>
            Checkpoint saved
          </div>
          <div className="text-muted-foreground">
            Captured {new Date(captured.timestamp).toLocaleTimeString()}
            {captured.paths.length > 0
              ? ` · ${captured.paths.length} file(s) tracked`
              : " · full workspace snapshot"}
          </div>
          {captured.paths.length > 0 && (
            <div className="mt-1 space-y-0.5 border-t border-border/50 pt-1">
              {captured.paths.slice(0, 4).map((change) => (
                <div
                  key={change.path}
                  className="truncate font-mono text-[9px] text-muted-foreground/60"
                >
                  {change.operation === "create" ? "+" : "~"} {change.path}
                </div>
              ))}
              {captured.paths.length > 4 && (
                <div className="text-[9px] text-muted-foreground/50">
                  +{captured.paths.length - 4} more
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Message bubble ─────────────────────────────────────────────────────

function ContextMenuItem({ onSelect, children }: { onSelect: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onSelect}
      className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
    >
      {children}
    </button>
  );
}

const MessageBubble = memo(function MessageBubble({
  messageId,
  turnMessageId,
  showControls = false,
  checkpoint,
  showRestore = true,
  isLastIndex = false,
}: {
  messageId: string;
  /** The user message that started this turn; checkpoints are keyed by it. */
  turnMessageId: string;
  showControls?: boolean;
  checkpoint: ReturnType<typeof useCheckpointHistory>;
  showRestore?: boolean;
  isLastIndex?: boolean;
}) {
  const msg = useMessage(messageId);
  const [copied, setCopied] = useState(false);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    selection: string;
  } | null>(null);
  const { activeSessionId } = useActiveSession();
  const sessionStatus = useSessionStatus(activeSessionId);
  const isBusy = isSessionWorking(sessionStatus);
  // A checkpoint belongs to the turn that started it. It only earns UI once the
  // main process has confirmed the turn actually changed the workspace — a turn
  // that only talked or inspected has nothing to restore.
  const turn = checkpoint.checkpointForTurn(turnMessageId);
  const turnRestored = checkpoint.restoredMessageId === turnMessageId;
  const showCheckpointBadge = turn?.changed === true;
  const showRestoreButton = showRestore && turn !== null && (turn.changed || turnRestored);

  // The menu follows the pointer, and an open menu closes on any outside click,
  // Escape, scroll, or window blur.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  const handleCopy = useCallback(() => {
    if (!msg) return;
    const textParts = msg.parts.filter((p) => p.type === "text");
    const lastText = textParts[textParts.length - 1];
    if (!lastText) return;
    const text = (lastText as Extract<Part, { type: "text" }>).text.trim();
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [msg]);

  if (!msg) return null;

  const messageText = msg.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
  const codeMatches = [...messageText.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
  const lastCode = codeMatches.length > 0 ? codeMatches[codeMatches.length - 1][1].trim() : "";

  async function copyText(text: string) {
    if (!text) return;
    setMenu(null);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      toast.error("Couldn't copy");
    }
  }

  const isUser = msg.info.role === "user";
  // The mark reflects what the AI actually did: its Blender and Studio tool calls.
  const routingMark = routingMarkFor(
    msg.parts.flatMap((part) => (part.type === "tool" ? [part.tool] : [])),
  );
  // Empty text, reasoning and step-only assistant messages must not leave an empty card.
  const hasVisibleContent =
    isUser ||
    msg.parts.some(
      (part) =>
        (part.type === "text" && part.text.trim().length > 0) ||
        (part.type === "reasoning" && part.text.trim().length > 0) ||
        part.type === "tool" ||
        part.type === "file",
    ) ||
    ("error" in msg.info && Boolean(msg.info.error));
  if (!hasVisibleContent && !(isLastIndex && isBusy)) return null;
  const hasTextContent = msg.parts.some((p) => p.type === "text");
  const hasFinalText = msg.parts.some((p) => p.type === "text" && p.text.trim().length > 0);
  const hasCompleted = Boolean((msg.info as { time?: { completed?: unknown } }).time?.completed);
  const hasToolActivity = msg.parts.some((p) => p.type === "tool");
  const aborted = "error" in msg.info && msg.info.error?.name === "MessageAbortedError";
  // A stopped turn that never produced text must leave nothing frozen behind:
  // hide its leftover thinking parts (reasoning, half-finished tool spinners)
  // once the session is no longer working. Completed turns keep their thinking
  // history, and turns paused on a question keep them because the question
  // rides on a tool part.
  const hideThinking =
    !isUser &&
    !hasFinalText &&
    !hasCompleted &&
    !isSessionWorking(sessionStatus) &&
    (aborted || !hasToolActivity);
  // Only the newest assistant turn can still be receiving tokens.
  const isStreaming = !isUser && isLastIndex && isBusy;
  const hasOnlyThinkingParts = msg.parts.every(
    (p) =>
      p.type === "reasoning" ||
      p.type === "tool" ||
      p.type === "step-start" ||
      p.type === "step-finish" ||
      p.type === "retry" ||
      p.type === "compaction",
  );

  const shouldShowCopyButton = hasTextContent && !hasOnlyThinkingParts && !isUser;

  return (
    <div
      ref={bubbleRef}
      onContextMenu={(event) => {
        if (!messageText) return;
        event.preventDefault();
        const selection = window.getSelection();
        const selectedText =
          selection && !selection.isCollapsed && bubbleRef.current?.contains(selection.anchorNode)
            ? selection.toString().trim()
            : "";
        setMenu({
          x: Math.max(8, Math.min(event.clientX, window.innerWidth - 200)),
          y: Math.max(8, Math.min(event.clientY, window.innerHeight - 160)),
          selection: selectedText,
        });
      }}
      className={`animate-fade-in-up flex ${isUser ? "justify-end" : "justify-start"}`}
    >
      <div
        className={
          isUser
            ? "max-w-[85%] rounded-2xl rounded-br-md bg-foreground px-4 py-2.5 text-background shadow-sm"
            : "w-full rounded-2xl border border-border/50 bg-card px-4 py-3"
        }
      >
        {isUser ? (
          <UserPartsView parts={msg.parts} sessionID={msg.info.sessionID} messageID={msg.info.id} />
        ) : (
          <div className="space-y-2">
            {routingMark && (
              <div
                className="flex items-center gap-1.5 text-[10px] font-medium text-muted-foreground"
                title={routingMark.title}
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
                  <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
                </svg>
                {routingMark.label}
              </div>
            )}
            {isLastIndex &&
              !aborted &&
              isSessionWorking(sessionStatus) &&
              msg.parts.length === 0 && <BloxMindThinking />}
            <StreamingMessageContext.Provider value={isStreaming}>
              <SmartPartsRenderer parts={msg.parts} hideThinking={hideThinking} />
            </StreamingMessageContext.Provider>
            {msg.info.role === "assistant" && msg.info.time.completed
              ? [
                  ...new Set(
                    msg.parts.flatMap((part) =>
                      part.type === "text" ? modelLinksIn(part.text) : [],
                    ),
                  ),
                ].map((url) => <ModelCard key={url} url={url} />)
              : null}
            {"error" in msg.info && msg.info.error && !aborted && (
              <ModelErrorCard
                error={msg.info.error}
                hitAt={msg.info.time.completed ?? msg.info.time.created}
                model={
                  msg.info.providerID && msg.info.modelID
                    ? `${msg.info.providerID}/${msg.info.modelID}`
                    : undefined
                }
                isLatest={isLastIndex}
              />
            )}
            {!isBusy && showControls && (
              <div className="flex select-none items-center justify-end gap-1 pt-1">
                {/* Checkpoint badge: only for turns that changed the workspace */}
                {showCheckpointBadge && turn && (
                  <CheckpointStatusBadge captured={turn.checkpoint} />
                )}
                {/* Restore button: only when this turn has something to undo */}
                {showRestoreButton && turn && (
                  <RestoreCheckpointButton
                    isBusy={isBusy}
                    restored={turnRestored}
                    onRestore={() => void checkpoint.restoreLatestFileCheckpoint(turnMessageId)}
                  />
                )}
                {/* Copy button: always visible on finished messages with text */}
                {shouldShowCopyButton && (
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground/40 transition-all duration-200 hover:scale-105 hover:text-muted-foreground hover:bg-accent/50 active:scale-95"
                    title="Copy message"
                  >
                    {copied ? (
                      <>
                        <svg
                          width="11"
                          height="11"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          className="text-emerald-500"
                        >
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                        <span className="text-emerald-500">Copied</span>
                      </>
                    ) : (
                      <>
                        <svg
                          width="11"
                          height="11"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      {menu &&
        createPortal(
          <div
            role="menu"
            className="animate-picker-in fixed z-[200] w-48 rounded-lg border bg-popover p-1 text-popover-foreground shadow-xl"
            style={{ left: menu.x, top: menu.y }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            {menu.selection && (
              <ContextMenuItem onSelect={() => void copyText(menu.selection)}>
                Copy selection
              </ContextMenuItem>
            )}
            <ContextMenuItem onSelect={() => void copyText(messageText)}>
              Copy message
            </ContextMenuItem>
            {lastCode && (
              <ContextMenuItem onSelect={() => void copyText(lastCode)}>Copy code</ContextMenuItem>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
});

// ── Main component ─────────────────────────────────────────────────────

const AgentActivityBar = memo(function AgentActivityBar({
  status,
  lastMessageRole,
  lastMessageId,
  turnStartMessageId,
}: {
  status: SessionStatus | undefined;
  lastMessageRole: "user" | "assistant" | null;
  lastMessageId: string | null;
  /** The user message that began the turn, which fixes the timer's start. */
  turnStartMessageId: string | null;
}) {
  const working = isSessionWorking(status);
  const msg = useMessage(lastMessageId ?? "");
  const turnStart = useMessage(turnStartMessageId ?? "");
  const toolParts = (msg?.parts ?? []).filter((p): p is ToolPart => p.type === "tool");
  const running = [...toolParts].reverse().find((p) => p.state.status === "running");
  // Count the whole task from the user's prompt, not from one tool step or the
  // assistant message that appeared later.
  const startedAt = turnStart?.info.time.created ?? msg?.info.time.created ?? null;
  const elapsed = useElapsed(working ? startedAt : null, working);

  if (!working) return null;

  const summary = running ? activitySummary(running) : null;
  const hasText = msg?.parts.some((p) => p.type === "text" && p.text.trim().length > 0) ?? false;
  // The last message's text is the user's prompt before the reply starts, so only the
  // assistant's own text means it is writing.
  const label = summary
    ? summary.action
    : lastMessageRole !== "assistant"
      ? "Thinking..."
      : hasText
        ? "Writing the reply..."
        : "Thinking about the next step...";

  return (
    <div className="glass-panel animate-fade-in flex items-center gap-2.5 rounded-xl px-3 py-2">
      <BloxMindFace />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-1.5 text-[12px]">
          <span className="shrink-0 font-medium text-foreground">{label}</span>
          {summary?.detail && (
            <span className="min-w-0 truncate text-muted-foreground">· {summary.detail}</span>
          )}
          {elapsed !== null && (
            <span className="ml-auto shrink-0 tabular-nums text-[10px] text-muted-foreground/60">
              {elapsed}s
            </span>
          )}
        </div>
        <div className="mt-1.5 h-0.5 w-full overflow-hidden rounded-full bg-foreground/10">
          <div className="h-full w-1/3 animate-activity-slide rounded-full bg-foreground/35" />
        </div>
      </div>
    </div>
  );
});

function ChatMessages() {
  const messageIds = useMessageIds();
  // Select primitives, not the message object: the container must not re-render
  // for every token appended to the streaming message.
  const lastMessageRole = useMessageRole(messageIds[messageIds.length - 1] ?? null);
  const lastMessageHasError = useMessageHasError(messageIds[messageIds.length - 1] ?? null);
  const sessionError = useSessionError();
  const { activeSessionId } = useActiveSession();
  const queryClient = useQueryClient();
  const { autoScroll } = usePreferences();
  const sessionStatus = useSessionStatus(activeSessionId);
  const isBusy = isSessionWorking(sessionStatus);
  const todos = useTodos();
  const todoAnchorMessageId = useTodoAnchorMessageId();
  const activeQuestion = useActiveQuestion();
  const activePermission = useActivePermission();
  const answerQuestion = useAnswerQuestion();
  const rejectQuestion = useRejectQuestion();
  const replyPermission = useReplyPermission();
  const { enabled: autoAllow, setEnabled: setAutoAllow } = useSessionAutoAllow(activeSessionId);
  const autoRepliedRef = useRef(new Set<string>());
  // Session status drives both the checkpoint capture trigger (busy
  // transitions) and the working-vs-idle gating for message controls.
  const sessionStatusType = sessionStatus?.type;
  const checkpoint = useCheckpointHistory(activeSessionId ?? undefined);
  const {
    capture: captureCheckpoint,
    changed: checkpointChanged,
    validate: validateWorkspace,
    restore: restoreCheckpoint,
  } = useCheckpoints();

  // Pre-Execution Checkpoint: when the agent transitions to "busy"
  // (it's about to modify files for the latest message), capture a full
  // pre-task snapshot so auto-rollback always has a restore point.
  const previousStatusRef = useRef<SessionStatus | undefined>(undefined);
  // Session the cached previous status belongs to, so a session switch never
  // reads as a busy→idle transition of the newly active session.
  const previousStatusSessionRef = useRef<string | null>(null);
  const capturedForMessageRef = useRef<string | null>(null);
  // The turn whose checkpoint still needs a "did anything change?" verdict.
  // State (not a ref) so a capture that resolves after the turn already went
  // idle still triggers the check it needs.
  const [pendingChange, setPendingChange] = useState<{
    sessionId: string;
    checkpointId: string;
  } | null>(null);
  const changeCheckGenerationRef = useRef(0);
  // Session whose most recent busy→idle transition still needs validation.
  // Set when a task goes busy, consumed by the auto-rollback effect. Without
  // this, validation ran on every idle render — including app start and
  // session switches — and could silently roll back unrelated work.
  const armedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeSessionId) {
      previousStatusRef.current = undefined;
      previousStatusSessionRef.current = null;
      capturedForMessageRef.current = null;
      return;
    }
    const prev = previousStatusRef.current;
    previousStatusRef.current = sessionStatus;
    const sameSession = previousStatusSessionRef.current === activeSessionId;
    previousStatusSessionRef.current = activeSessionId;
    // Response finished (busy→idle of this session): play the completion cue
    // and, when the window is in the background, raise a system notification.
    if (sameSession && prev?.type === "busy" && sessionStatusType === "idle") {
      playResponseReady();
    }
    // Capture whenever the agent transitions into "busy" (from idle, error,
    // or the very first message of a session), once per message. Empty paths
    // → the service snapshots the whole workspace on the session's first turn,
    // then journals only the files git reports as changed.
    if (prev?.type !== "busy" && sessionStatusType === "busy") {
      // A new turn invalidates a change check that may still be comparing the
      // workspace against the previous turn's pre-state.
      changeCheckGenerationRef.current += 1;
      setPendingChange(null);
      const lastMessageId = messageIds[messageIds.length - 1];
      // Key the capture to the user message that started the turn, so the
      // badge/restore UI can find the checkpoint for the assistant reply that
      // follows it.
      const cache = queryClient.getQueryData<MessagesCache>(qk.messages(activeSessionId));
      const lastId =
        [...messageIds].reverse().find((id) => cache?.messagesById[id]?.info.role === "user") ??
        lastMessageId;
      if (!lastId || capturedForMessageRef.current === lastId) return;
      capturedForMessageRef.current = lastId;
      // A turn is actually running in this session: arm auto-validation for
      // the upcoming idle transition.
      armedSessionRef.current = activeSessionId;
      const captureGeneration = changeCheckGenerationRef.current;
      void captureCheckpoint({
        sessionId: activeSessionId,
        messageId: lastId,
        tool: "session.promptAsync",
        paths: [],
      })
        .then((captured) => {
          // Record the checkpoint in RAM so the badge/restore UI only ever
          // reflects checkpoints captured during this app run.
          checkpoint.recordCapturedCheckpoint(captured);
          // A later turn started while this capture ran; its pre-state is the
          // one that describes the workspace now.
          if (changeCheckGenerationRef.current !== captureGeneration) return;
          // The badge waits for a verdict: a turn that only talked or inspected
          // changed nothing, so it must not claim there is something to undo.
          setPendingChange(
            captured.messageId
              ? { sessionId: captured.sessionId, checkpointId: captured.id }
              : null,
          );
        })
        .catch((err: unknown) => {
          console.error("Pre-execution checkpoint capture failed:", err);
        });
    }
  }, [
    sessionStatusType,
    activeSessionId,
    messageIds,
    queryClient,
    captureCheckpoint,
    sessionStatus,
    checkpoint.recordCapturedCheckpoint,
  ]);

  // Did the turn actually change the workspace? Runs once the turn finishes, so
  // a chat-only or inspect-only turn never claims there is something to undo.
  useEffect(() => {
    if (sessionStatusType !== "idle" || !activeSessionId) return;
    if (!pendingChange || pendingChange.sessionId !== activeSessionId) return;
    const { checkpointId } = pendingChange;
    setPendingChange(null);
    changeCheckGenerationRef.current += 1;
    const generation = changeCheckGenerationRef.current;
    void checkpointChanged(checkpointId, activeSessionId)
      .then((changed) => {
        // A newer turn started editing while this check ran; its answer no
        // longer describes this turn.
        if (changeCheckGenerationRef.current !== generation) return;
        checkpoint.recordTurnChange(checkpointId, changed);
      })
      .catch((err: unknown) => {
        console.warn("Checkpoint change check failed:", err);
      });
  }, [
    sessionStatusType,
    activeSessionId,
    pendingChange,
    checkpointChanged,
    checkpoint.recordTurnChange,
  ]);

  // Automatic Rollback (Validation Failure): when the agent finishes a task,
  // run the validation pipeline. If it fails, restore the pre-execution file
  // checkpoint so broken code never stays in the workspace.
  useEffect(() => {
    if (sessionStatus?.type !== "idle" || !activeSessionId) return;
    // Validate only after a task actually ran in THIS session (armed on the
    // busy transition above). Idle at app start or after switching sessions
    // never validates, so a stale workspace can't be silently rolled back.
    if (armedSessionRef.current !== activeSessionId) return;
    if (messageIds.length === 0) return;
    let cancelled = false;

    const timer = setTimeout(() => {
      void (async () => {
        // Consume the arm once the debounce elapses so the same finished
        // turn isn't validated again on subsequent idle renders.
        if (armedSessionRef.current !== activeSessionId) return;
        armedSessionRef.current = null;
        try {
          const validation = await validateWorkspace();
          if (cancelled) return;
          if (validation.ok) return;

          // Validation failed → restore the latest checkpoint captured this
          // run. Checkpoints from previous runs are intentionally ignored:
          // the workspace may have changed since, and rolling back to an
          // unknown older state is worse than surfacing the build failure.
          const fsList = checkpoint.liveCheckpoints;
          if (fsList.length === 0) {
            toast.error(validation.logs.slice(0, 200), {
              description: "Build failed, but no checkpoint exists to restore.",
            });
            return;
          }
          const latest = fsList[fsList.length - 1];
          // Full-workspace pre-task snapshots can't safely preserve user
          // edits — this is an explicit auto-rollback, so bypass preservation
          // to avoid triggering the service's refusal guard (and a noisy IPC
          // error log).
          await restoreCheckpoint({
            checkpointId: latest.id,
            sessionId: activeSessionId,
            dryRun: false,
            preserveUserEdits: !latest.fullSnapshot,
          });
          if (cancelled) return;
          // The files are back at the checkpoint, so this turn no longer has
          // anything to restore.
          checkpoint.recordTurnChange(latest.id, false);
          toast.error("Revalidating workspace…", {
            description:
              validation.logs.length > 0
                ? `Validation failed and files were restored to the last checkpoint. ${validation.logs.slice(0, 160)}`
                : "Validation failed and files were restored to the last checkpoint.",
          });
          void queryClient.invalidateQueries({ queryKey: qk.messages(activeSessionId) });
          void queryClient.invalidateQueries({ queryKey: qk.todos(activeSessionId) });
        } catch (err) {
          if (!cancelled) {
            console.error("Auto-validation failed to run:", err);
          }
        }
      })();
    }, 1500);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    sessionStatus?.type,
    activeSessionId,
    messageIds.length,
    queryClient,
    checkpoint.liveCheckpoints,
    checkpoint.recordTurnChange,
    restoreCheckpoint,
    validateWorkspace,
  ]);

  // Determine the role of every message so we know where each task ends.
  const rolesByIndex = useMemo(() => {
    if (!activeSessionId) return new Map<number, string>();
    const cache = queryClient.getQueryData<MessagesCache>(qk.messages(activeSessionId));
    const roles = new Map<number, string>();
    messageIds.forEach((id, index) => {
      roles.set(index, cache?.messagesById[id]?.info.role ?? "");
    });
    return roles;
  }, [activeSessionId, messageIds, queryClient]);

  // The user message that started each message's turn. Checkpoints are keyed by
  // that message, so an assistant reply can find the turn it belongs to.
  const turnStartByIndex = useMemo(() => {
    const starts: string[] = [];
    let current = "";
    messageIds.forEach((id, index) => {
      if (rolesByIndex.get(index) === "user") current = id;
      starts[index] = current || id;
    });
    return starts;
  }, [messageIds, rolesByIndex]);

  // The user message that began the current turn stays the timer's anchor,
  // so it does not jump when the assistant message appears.
  const lastMessageIndex = messageIds.length - 1;
  const turnStartMessageId =
    lastMessageIndex >= 0 ? (turnStartByIndex[lastMessageIndex] ?? null) : null;

  // The scroll feed is the message list with the todo panel inserted after
  // the anchored task turn — the newest turn that wrote the todos. Anchoring
  // it in the feed (instead of pinning it below the list) keeps it with its
  // turn when the user sends the next message. While the anchor is unknown
  // (todos but no todo write in the loaded history) the panel sits at the
  // end of the stream, which matches the age of the chat.
  const feed = useMemo(() => {
    const items: FeedItem[] = messageIds.map((messageId, messageIndex) => ({
      key: messageId,
      messageId,
      messageIndex,
    }));
    if (todos.length === 0 || messageIds.length === 0) return items;
    const anchorIndex = todoAnchorMessageId
      ? messageIds.indexOf(todoAnchorMessageId)
      : messageIds.length - 1;
    items.splice(anchorIndex === -1 ? messageIds.length : anchorIndex + 1, 0, {
      key: TODO_PANEL_KEY,
      messageId: null,
      messageIndex: null,
    });
    return items;
  }, [messageIds, todos, todoAnchorMessageId]);

  const bottomRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const shouldAutoScroll = useRef(true);
  const lastScrollTop = useRef(0);
  // Whether the scroll feed is mounted at all. The empty state below renders
  // without the refs, and the follow-scroll effect must re-run when the first
  // message turns that empty state into a feed.
  const hasFeed = !(messageIds.length === 0 && !isBusy && !sessionError);

  const virtualizer = useVirtualizer({
    count: feed.length,
    getScrollElement: () => containerRef.current,
    estimateSize: () => 80,
    overscan: 5,
    // Rows are keyed by message id and the todo panel is spliced into the
    // middle, so index-keyed measurements would shift under the list and cause
    // scroll jumps when the panel appears or a turn ends.
    getItemKey: (index) => feed[index]?.key ?? index,
  });

  // A different session is a different list: drop the previous session's row
  // measurements and start pinned to the newest message.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure only when the session changes
  useEffect(() => {
    shouldAutoScroll.current = true;
    lastScrollTop.current = 0;
    virtualizer.measure();
    const frame = requestAnimationFrame(() => {
      bottomRef.current?.scrollIntoView({ behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeSessionId, virtualizer]);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const currentScrollTop = el.scrollTop;
    const distanceFromBottom = el.scrollHeight - currentScrollTop - el.clientHeight;

    const isScrollingDown = currentScrollTop > lastScrollTop.current;
    // The user is actively scrolling up → block auto-scroll immediately so
    // we don't yank the view back down (the "bounce" bug).
    if (!isScrollingDown && currentScrollTop > 0) {
      shouldAutoScroll.current = false;
    } else if (isScrollingDown && distanceFromBottom < 80) {
      shouldAutoScroll.current = true;
    }
    lastScrollTop.current = currentScrollTop;
  }, []);

  // Follow the newest content by observing the size of the feed, not its text
  // nodes: streamed tokens, late-loading syntax highlighting, virtualizer
  // measurements and newly mounted rows all change the content box height, and
  // that is the only signal follow-scroll actually needs.
  useEffect(() => {
    const el = containerRef.current;
    const content = contentRef.current;
    const anchor = bottomRef.current;
    if (!hasFeed || !el || !content || !anchor) return;
    let scrollTimer: number | undefined;
    let suppressUntil = 0;
    const scheduleFollowScroll = () => {
      if (scrollTimer !== undefined) return;
      scrollTimer = window.setTimeout(() => {
        scrollTimer = undefined;
        if (!autoScroll || !shouldAutoScroll.current) return;
        anchor.scrollIntoView({ behavior: "instant" });
      }, FOLLOW_SCROLL_COALESCE_MS);
    };
    // Expanding a disclosure is the user adjusting what they can see; yanking
    // the view back to the bottom would undo that. The toggle changes the feed
    // height like any other content, so remember the click and skip the resize
    // events that follow it.
    const handleClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-preserve-scroll]")) {
        suppressUntil = performance.now() + FOLLOW_SCROLL_SUPPRESS_MS;
      }
    };
    const observer = new ResizeObserver(() => {
      if (performance.now() < suppressUntil) return;
      scheduleFollowScroll();
    });
    observer.observe(content);
    el.addEventListener("click", handleClick, true);
    return () => {
      observer.disconnect();
      el.removeEventListener("click", handleClick, true);
      if (scrollTimer !== undefined) window.clearTimeout(scrollTimer);
    };
  }, [autoScroll, hasFeed]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scroll triggers
  useEffect(() => {
    if (autoScroll && shouldAutoScroll.current) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [autoScroll, isBusy, todos, activeQuestion, activePermission]);

  const handleAnswer = useCallback(
    (requestID: string, answers: QuestionAnswer[]) => answerQuestion.mutate({ requestID, answers }),
    [answerQuestion],
  );
  const handleReject = useCallback(
    (requestID: string) => rejectQuestion.mutate(requestID),
    [rejectQuestion],
  );
  // Trusted chats answer their own requests, so the agent isn't stopped by a prompt every step.
  // "once" saves no approval in the engine, and the trust ends with this chat or the app.
  useEffect(() => {
    if (!autoAllow || !activePermission || !activeSessionId) return;
    if (autoRepliedRef.current.has(activePermission.id)) return;
    autoRepliedRef.current.add(activePermission.id);
    replyPermission.mutate({ requestID: activePermission.id, reply: "once" });
  }, [autoAllow, activePermission, activeSessionId, replyPermission.mutate]);

  const handleReplyPermission = useCallback(
    (requestID: string, reply: "once" | "always" | "reject") =>
      replyPermission.mutate({ requestID, reply }),
    [replyPermission],
  );
  const handleAlwaysThisSession = useCallback(
    (requestID: string) => {
      setAutoAllow(true);
      autoRepliedRef.current.add(requestID);
      replyPermission.mutate({ requestID, reply: "once" });
    },
    [setAutoAllow, replyPermission.mutate],
  );

  if (messageIds.length === 0 && !isBusy && !sessionError) {
    return (
      <LightboxProvider>
        <div className="chat-canvas flex flex-1 flex-col items-center justify-center px-6">
          <div className="animate-fade-in-up text-center">
            <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-border/70 bg-card shadow-sm">
              <BloxMindLogo size={30} />
            </div>
            <h2 className="font-serif text-3xl italic text-foreground">
              What would you like to build?
            </h2>
            <p className="mt-2 max-w-sm text-[13px] leading-relaxed text-muted-foreground">
              Ask me to create scripts, design game mechanics, or modify your Roblox Studio project.
            </p>
          </div>
        </div>
      </LightboxProvider>
    );
  }

  const virtualItems = virtualizer.getVirtualItems();

  return (
    <LightboxProvider>
      <div
        ref={containerRef}
        data-chat-scroll
        onScroll={handleScroll}
        className="app-scrollbar chat-canvas flex-1 overflow-y-auto [overflow-anchor:none]"
      >
        <div ref={contentRef} className="mx-auto max-w-2xl px-4 py-4">
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              position: "relative",
              width: "100%",
            }}
          >
            {virtualItems.map((virtualItem) => {
              const item = feed[virtualItem.index];
              if (!item) return null;
              const positionedStyle = {
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${virtualItem.start}px)`,
              } as const;
              if (item.messageId === null) {
                return (
                  <div
                    key={item.key}
                    data-index={virtualItem.index}
                    ref={virtualizer.measureElement}
                    style={positionedStyle}
                  >
                    <div className="pb-4">
                      <TodoPanel todos={todos} />
                    </div>
                  </div>
                );
              }
              const msgId = item.messageId;
              const messageIndex = item.messageIndex;
              const isLastIndex = messageIndex === messageIds.length - 1;
              // Filter out injected system notifications (e.g. restore context
              // patches) from the visual feed. They remain in the session for
              // the agent's context, but are never rendered as a message bubble.
              const cacheMsg = activeSessionId
                ? queryClient.getQueryData<MessagesCache>(qk.messages(activeSessionId))
                    ?.messagesById[msgId]
                : undefined;
              const isSystemNotification = cacheMsg?.parts?.some(
                (p) => p.type === "text" && p.text.startsWith("[SYSTEM_NOTIFICATION"),
              );
              // Compaction rewrites the transcript silently: the engine injects
              // a synthetic user prompt to resume the turn and an assistant
              // message holding only the summary. Both stay in the session for
              // the agent's context, but the slim CompactionStatus marker at
              // the top of the feed is the visible signal — the bubbles would
              // only add noise.
              const info = cacheMsg?.info;
              const isSyntheticPrompt =
                info?.role === "user" &&
                (cacheMsg?.parts.some((p) => p.type === "text" && p.synthetic === true) ?? false);
              const isSummaryMessage = info?.role === "assistant" && info.summary === true;
              if (isSystemNotification || isSyntheticPrompt || isSummaryMessage) {
                return (
                  <div
                    key={msgId}
                    ref={virtualizer.measureElement}
                    data-index={virtualItem.index}
                    style={positionedStyle}
                  />
                );
              }
              // This message is the end of a task if it's the last message,
              // OR the very next message belongs to the user.
              const nextRole = rolesByIndex.get(messageIndex + 1);
              // Treat any non-assistant next role (including empty string when
              // the cache hasn't caught up to a new user message yet) as the
              // end of a task. This prevents the button from disappearing
              // when the user types and the role cache is briefly stale.
              const isLastOfTask = isLastIndex || nextRole !== "assistant";
              // Treat a missing status as idle so buttons persist during brief
              // status refetches/polls, but any non-idle status (busy, retry)
              // counts as working so checkpoint actions never appear mid-turn.
              const isTaskIdle = !isSessionWorking(sessionStatus);

              // The `!isLastIndex` guard is intentionally omitted: the
              // completed agent turn is always the last message, so excluding
              // it would hide the restore button right after every task
              // finishes. `isTaskIdle` already prevents the button from
              // appearing while the agent is still streaming.
              const showRestore = isLastOfTask && isTaskIdle;

              return (
                <div
                  key={msgId}
                  data-index={virtualItem.index}
                  ref={virtualizer.measureElement}
                  style={positionedStyle}
                >
                  <div className="pb-4">
                    <MessageBubble
                      messageId={msgId}
                      turnMessageId={turnStartByIndex[messageIndex] ?? msgId}
                      showControls={isLastOfTask && isTaskIdle}
                      checkpoint={checkpoint}
                      showRestore={showRestore}
                      isLastIndex={isLastIndex}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <div className="space-y-4">
            {activeQuestion && (
              <QuestionPrompt
                question={activeQuestion}
                onAnswer={handleAnswer}
                onReject={handleReject}
              />
            )}
            {activePermission && (
              <PermissionPrompt
                permission={activePermission}
                onReply={handleReplyPermission}
                onAlwaysThisSession={handleAlwaysThisSession}
              />
            )}
            <AgentActivityBar
              status={sessionStatus}
              lastMessageRole={lastMessageRole}
              lastMessageId={messageIds[messageIds.length - 1] ?? null}
              turnStartMessageId={turnStartMessageId}
            />
            {sessionError && !lastMessageHasError && <ModelErrorCard error={sessionError} />}
          </div>
          <div ref={bottomRef} />
        </div>
      </div>
    </LightboxProvider>
  );
}

export default ChatMessages;
