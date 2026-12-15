/**
 * End-to-end integration tests.
 *
 * These render the real component tree (Chat, ChatSidebar, ChatMessages, ChatInput)
 * inside the real provider hierarchy. Only the system boundary is mocked:
 * - SDK client (createOpencodeClient)
 *
 * Each test simulates a real user journey and asserts on what appears on screen.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/components/theme-provider";
import { desktop } from "@/lib/desktop";
import type { Session } from "@/lib/opencode";
import { qk } from "@/lib/queryKeys";
import { setSessionAutoAllow } from "@/lib/sessionAutoAllow";
import { type MessagesCache, sseDispatch } from "@/lib/sseDispatch";
import { ActiveSessionProvider } from "@/providers/ActiveSessionProvider";
import { ExplorerReferenceProvider } from "@/providers/ExplorerReferenceProvider";
import { OpenCodeClientContext } from "@/providers/OpenCodeClientProvider";
import { PreferencesProvider } from "@/providers/PreferencesProvider";

// Mock react-virtual so all items render in jsdom (no viewport measurement)
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        start: i * 80,
        size: 80,
        end: (i + 1) * 80,
      })),
    getTotalSize: () => count * 80,
    measureElement: () => {},
    measure: () => {},
    scrollToIndex: () => {},
  }),
}));

// ── Helpers ────────────────────────────────────────────────────────────────

function makeSession(id: string, title: string, createdAt = Date.now()): Session {
  return {
    id,
    slug: id,
    projectID: "project",
    directory: "C:/project",
    title,
    time: { created: createdAt, updated: createdAt },
    version: "1",
    parentID: "",
  } as Session;
}

/**
 * Build a minimal but real provider tree for integration tests.
 * We skip OpenCodeClientProvider's lifecycle (desktop bridge, SSE, init)
 * and inject the client + ready state directly via the exported context.
 * Everything below that — ActiveSessionProvider, PreferencesProvider,
 * and all components — runs with real code.
 */
function TestApp({
  client,
  queryClient,
}: {
  client: ReturnType<typeof createClient>;
  queryClient: QueryClient;
}) {
  const activeSessionIdRef = useRef<string | null>(null);

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <OpenCodeClientContext.Provider
          value={{
            client: client as never,
            status: "ready",
            port: 4096,
            ready: true,
            initError: null,
          }}
        >
          <ActiveSessionProvider activeSessionIdRef={activeSessionIdRef}>
            <PreferencesProvider>
              <ExplorerReferenceProvider>
                <ChatWithSonner />
              </ExplorerReferenceProvider>
            </PreferencesProvider>
          </ActiveSessionProvider>
        </OpenCodeClientContext.Provider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

/** Lazy-import Chat to avoid top-level desktop bridge calls in module scope */
import Chat from "@/components/Chat";
import { Toaster } from "@/components/ui/sonner";

function ChatWithSonner() {
  return (
    <>
      <Chat />
      <Toaster />
    </>
  );
}

function createClient(overrides: Record<string, unknown> = {}) {
  return {
    session: {
      list: vi.fn().mockResolvedValue({ data: [] }),
      get: vi.fn().mockResolvedValue({ data: null }),
      create: vi.fn().mockResolvedValue({ data: null }),
      delete: vi.fn().mockResolvedValue({ data: true }),
      update: vi.fn().mockResolvedValue({ data: null }),
      abort: vi.fn().mockResolvedValue({ data: true }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
      status: vi.fn().mockResolvedValue({ data: {} }),
      todo: vi.fn().mockResolvedValue({ data: [] }),
      promptAsync: vi.fn().mockResolvedValue({}),
      summarize: vi.fn().mockResolvedValue({ data: true }),
      ...overrides,
    },
    provider: {
      list: vi.fn().mockResolvedValue({
        data: {
          all: [
            {
              id: "anthropic",
              name: "Anthropic",
              env: [],
              models: {
                "claude-3.5-sonnet": {
                  id: "claude-3.5-sonnet",
                  name: "Claude 3.5 Sonnet",
                },
              },
            },
          ],
          connected: ["anthropic"],
          default: { anthropic: "claude-3.5-sonnet" },
        },
      }),
      oauth: { authorize: vi.fn(), callback: vi.fn() },
      auth: vi.fn().mockResolvedValue({ data: undefined }),
    },
    auth: { set: vi.fn(), remove: vi.fn() },
    question: {
      list: vi.fn().mockResolvedValue({ data: [] }),
      reply: vi.fn().mockResolvedValue({}),
      reject: vi.fn().mockResolvedValue({}),
    },
    permission: {
      list: vi.fn().mockResolvedValue({ data: [] }),
      reply: vi.fn().mockResolvedValue({}),
    },
    event: { subscribe: vi.fn().mockResolvedValue({ stream: null }) },
    app: { agents: vi.fn().mockResolvedValue({ data: [] }) },
    command: { list: vi.fn().mockResolvedValue({ data: [] }) },
    mcp: {
      status: vi.fn().mockResolvedValue({
        data: { "roblox-studio": { status: "connected" } },
      }),
      connect: vi.fn(),
      disconnect: vi.fn(),
    },
    instance: { dispose: vi.fn() },
  };
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: Number.POSITIVE_INFINITY,
        gcTime: Number.POSITIVE_INFINITY,
        retry: false,
      },
    },
  });
}

/** Seed the query cache with the minimum state the app needs to be "ready" */
function seedReadyState(
  queryClient: QueryClient,
  opts: {
    sessions?: Session[];
    detailedAnalytics?: "unset" | "enabled" | "disabled";
    analyticsNoticeVersion?: number;
    layoutDensity?: "comfortable" | "compact";
    autoCompaction?: boolean;
  } = {},
) {
  const sessions = opts.sessions ?? [];

  queryClient.setQueryData(qk.sessions, sessions);
  queryClient.setQueryData(qk.statuses, {});
  queryClient.setQueryData(qk.agents, []);
  queryClient.setQueryData(qk.providers, {
    all: [
      {
        id: "anthropic",
        name: "Anthropic",
        env: [],
        models: {
          "claude-3.5-sonnet": { id: "claude-3.5-sonnet", name: "Claude 3.5 Sonnet" },
        },
      },
    ],
    connected: ["anthropic"],
    default: { anthropic: "claude-3.5-sonnet" },
  });
  queryClient.setQueryData(qk.config, {
    lastModel: "anthropic/claude-3.5-sonnet",
    hiddenModels: [],
    theme: "system",
    detailedAnalytics: opts.detailedAnalytics ?? "disabled",
    analyticsNoticeVersion: opts.analyticsNoticeVersion ?? 2,
    accentColor: "blue",
    layoutDensity: opts.layoutDensity ?? "comfortable",
    fontSize: 1,
    soundEffects: true,
    temperature: 0.7,
    maxTokens: 0,
    autoCompaction: opts.autoCompaction ?? true,
    systemPrompt: "",
    customApiEndpoint: null,
    verificationLevel: "quick",
    autoScroll: true,
    enterToSend: true,
    notificationsEnabled: true,
    sseReconnectDelay: 3_000,
    sseHeartbeatTimeout: 30_000,
  });
}

// ── Setup ──────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  toast.dismiss();
});

afterEach(() => {
  setSessionAutoAllow("session-auto-allow", false);
  vi.restoreAllMocks();
});

// ── Tests ──────────────────────────────────────────────────────────────────

describe("User journeys", () => {
  it("keeps AI usage data off by default and only shares after opt-in", async () => {
    const client = createClient();
    const queryClient = createQueryClient();
    // Users who had it on under the old opt-out policy are asked again and
    // start from off until they accept.
    seedReadyState(queryClient, {
      detailedAnalytics: "enabled",
      analyticsNoticeVersion: 2,
      layoutDensity: "compact",
    });

    render(<TestApp client={client} queryClient={queryClient} />);

    const noticeTitle = await screen.findByText("Share AI usage data?");
    expect(noticeTitle).toBeVisible();
    expect(noticeTitle.closest("[data-sonner-toast]")).toHaveClass("analytics-consent-toast");
    // Settings saved before the notice appeared still apply while it is shown;
    // the effect used to return early and leave them at their defaults.
    expect(document.documentElement.classList.contains("layout-compact")).toBe(true);
    await expect(desktop.loadConfig()).resolves.toMatchObject({
      detailedAnalytics: "disabled",
      analyticsNoticeVersion: 3,
    });

    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    await expect(desktop.loadConfig()).resolves.toMatchObject({ detailedAnalytics: "enabled" });

    fireEvent.click(await screen.findByText("Settings"));
    fireEvent.click(await screen.findByRole("button", { name: "Privacy" }));
    const analyticsSwitch = screen.getByRole("switch", {
      name: "Share AI usage data",
    });
    expect(analyticsSwitch).toHaveAttribute("aria-checked", "true");

    fireEvent.click(analyticsSwitch);

    expect(analyticsSwitch).toHaveAttribute("aria-checked", "false");
    await expect(desktop.loadConfig()).resolves.toMatchObject({ detailedAnalytics: "disabled" });
  });

  it("keeps an earlier opt-out without asking again", async () => {
    const client = createClient();
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { detailedAnalytics: "disabled", analyticsNoticeVersion: 1 });

    render(<TestApp client={client} queryClient={queryClient} />);

    await waitFor(() =>
      expect(desktop.loadConfig()).resolves.toMatchObject({ analyticsNoticeVersion: 3 }),
    );
    expect(screen.queryByText("Share AI usage data?")).not.toBeInTheDocument();
    await expect(desktop.loadConfig()).resolves.toMatchObject({
      detailedAnalytics: "disabled",
      analyticsNoticeVersion: 3,
    });
  });

  it("respects a recorded opt-in without notifying again", async () => {
    const client = createClient();
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { detailedAnalytics: "enabled", analyticsNoticeVersion: 3 });

    render(<TestApp client={client} queryClient={queryClient} />);

    fireEvent.click(await screen.findByText("Settings"));
    fireEvent.click(await screen.findByRole("button", { name: "Privacy" }));
    expect(screen.queryByText("Share AI usage data?")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
      "href",
      "https://bloxmindai.netlify.app/",
    );
    expect(screen.getByRole("link", { name: "Terms of Service" })).toHaveAttribute(
      "href",
      "https://bloxmindai.netlify.app/",
    );
    expect(screen.getByRole("switch", { name: "Share AI usage data" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("shows live diagnostics for the engine, Studio, index and Blender", async () => {
    const client = createClient();
    const queryClient = createQueryClient();
    seedReadyState(queryClient, {});

    render(<TestApp client={client} queryClient={queryClient} />);

    fireEvent.click(await screen.findByText("Settings"));
    fireEvent.click(await screen.findByRole("button", { name: "Diagnostics" }));

    expect(await screen.findByText("AI engine")).toBeVisible();
    expect(screen.getByText("Roblox Studio")).toBeVisible();
    expect(screen.getByText("Project index")).toBeVisible();
    expect(screen.getByText("Blender")).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy support bundle" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
  });

  it("reopens Settings on the tab that was open last time", async () => {
    localStorage.setItem("bloxmind:ui:settings-tab", "diagnostics");
    const client = createClient();
    const queryClient = createQueryClient();
    seedReadyState(queryClient, {});

    render(<TestApp client={client} queryClient={queryClient} />);

    fireEvent.click(await screen.findByText("Settings"));
    // No tab click: Diagnostics was persisted from the previous run.
    expect(await screen.findByText("Copy support bundle")).toBeVisible();
  });

  it("shows the routing mark set by the AI's Blender tool use", async () => {
    const session = makeSession("s1", "Routing Session");
    const time = { created: Date.now(), updated: Date.now() };
    const textPart = (id: string, messageID: string, text: string) => ({
      id,
      messageID,
      sessionID: "s1",
      type: "text",
      text,
      time,
    });
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: { id: "msg_u", sessionID: "s1", role: "user", time },
            parts: [textPart("part_u", "msg_u", "Build a detailed open-world city")],
          },
          {
            info: { id: "msg_a", sessionID: "s1", role: "assistant", time },
            parts: [
              {
                id: "part_tool",
                messageID: "msg_a",
                sessionID: "s1",
                type: "tool",
                tool: "blender_execute_blender_code",
                callID: "call_1",
                state: {
                  status: "completed",
                  input: {},
                  output: "",
                  title: "Blender",
                  time,
                },
                time,
              },
              textPart("part_a", "msg_a", "The city is ready."),
            ],
          },
        ],
      }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Routing Session"));
    });

    expect(await screen.findByText("Blender modeling")).toBeVisible();
  });

  it("reopens the session that was open before the app restarted", async () => {
    localStorage.setItem("bloxmind:ui:active-session", "s1");
    const session = makeSession("s1", "Restored Session");
    const time = { created: Date.now(), updated: Date.now() };
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: { id: "msg_u", sessionID: "s1", role: "user", time },
            parts: [
              {
                id: "part_u",
                messageID: "msg_u",
                sessionID: "s1",
                type: "text",
                text: "Welcome back message",
                time,
              },
            ],
          },
        ],
      }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);

    // No click needed: the stored session is restored once the list loads.
    expect(await screen.findByText("Welcome back message")).toBeVisible();
    expect(screen.queryByText("What would you like to build?")).not.toBeInTheDocument();
  });

  it("forgets a stored session that no longer exists", async () => {
    localStorage.setItem("bloxmind:ui:active-session", "ses_gone");
    const client = createClient();
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [] });

    render(<TestApp client={client} queryClient={queryClient} />);

    expect(await screen.findByText("What would you like to build?")).toBeVisible();
    await waitFor(() => expect(localStorage.getItem("bloxmind:ui:active-session")).toBeNull());
  });

  it("guides the user until Roblox Studio connects", async () => {
    const client = createClient();
    const studioStatus = vi
      .fn()
      .mockResolvedValue({ data: { "roblox-studio": { status: "failed" } } });
    client.mcp.status = studioStatus;
    client.mcp.connect = vi.fn().mockResolvedValue({});
    const queryClient = createQueryClient();
    seedReadyState(queryClient);

    render(<TestApp client={client} queryClient={queryClient} />);

    expect(await screen.findByRole("heading", { name: "Let's connect Studio" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    studioStatus.mockResolvedValue({
      data: { "roblox-studio": { status: "connected" } },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));

    expect(await screen.findByRole("heading", { name: "Open a place in Studio" })).toBeVisible();
  });

  it("creates a session and shows the chat interface", async () => {
    const newSession = makeSession("s1", "New Session");
    const client = createClient({
      create: vi.fn().mockResolvedValue({ data: newSession }),
      get: vi.fn().mockResolvedValue({ data: newSession }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient);

    render(<TestApp client={client} queryClient={queryClient} />);

    // We should see "What would you like to build?" and a "New Session" button
    const newSessionBtn = await screen.findByText("New Session");
    await act(async () => {
      fireEvent.click(newSessionBtn);
    });

    // After session creation, the SDK should have been called
    expect(client.session.create).toHaveBeenCalled();

    // The chat area for the session should now be visible (textarea)
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Message" })).toBeInTheDocument();
    });

    expect(
      screen.queryByRole("button", { name: "Coordinate multiple Studio places" }),
    ).not.toBeInTheDocument();
  });

  it("switches to the latest session immediately without waiting for older requests", async () => {
    const first = makeSession("s1", "First Session");
    const second = makeSession("s2", "Second Session");
    const never = new Promise<never>(() => {});
    const client = createClient({
      get: vi.fn().mockReturnValue(never),
      messages: vi.fn().mockReturnValue(never),
      todo: vi.fn().mockReturnValue(never),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [first, second] });

    render(<TestApp client={client} queryClient={queryClient} />);

    const firstTitle = await screen.findByText("First Session");
    await act(async () => {
      fireEvent.click(firstTitle);
      fireEvent.click(screen.getByText("Second Session"));
    });

    expect(await screen.findByRole("heading", { name: "Second Session" })).toBeVisible();
    expect(client.session.get).not.toHaveBeenCalled();
  });

  it("sends a message and shows the assistant response via SSE", async () => {
    const session = makeSession("s1", "My Session");
    const client = createClient({
      create: vi.fn().mockResolvedValue({ data: session }),
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
      promptAsync: vi.fn().mockResolvedValue({}),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    // Pre-populate the active session state
    queryClient.setQueryData<MessagesCache>(qk.messages("s1"), {
      messageIds: [],
      messagesById: {},
    });
    queryClient.setQueryData(qk.todos("s1"), []);
    queryClient.setQueryData(qk.questions("s1"), []);
    queryClient.setQueryData(qk.permissions("s1"), []);

    render(<TestApp client={client} queryClient={queryClient} />);

    // Click the session in the sidebar to select it
    const sessionTitle = await screen.findByText("My Session");
    await act(async () => {
      fireEvent.click(sessionTitle);
    });

    // Wait for the chat input to appear
    const textarea = await screen.findByRole("textbox", { name: "Message" });

    // Type and send a message
    await act(async () => {
      fireEvent.input(textarea, { target: { textContent: "Build me a Roblox game" } });
    });
    const sendBtn = screen.getByTitle("Send");
    await act(async () => {
      fireEvent.click(sendBtn);
    });

    expect(client.session.promptAsync).toHaveBeenCalled();
    const callArgs = client.session.promptAsync.mock.calls[0][0];
    expect(callArgs.parts[0].text).toBe("Build me a Roblox game");
    expect(callArgs.system).toContain("## Verification level: Quick check");

    // Simulate SSE: assistant message comes in
    const activeRef = { current: "s1" };
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.updated",
          properties: {
            info: {
              id: "msg_1",
              sessionID: "s1",
              role: "assistant",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });

    // Simulate SSE: text part streams in
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part_1",
              messageID: "msg_1",
              sessionID: "s1",
              type: "text",
              text: "I'll create a Roblox obby for you!",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });

    // The assistant's response should appear on screen
    await waitFor(() => {
      expect(screen.getByText(/I'll create a Roblox obby for you!/)).toBeInTheDocument();
    });
  });

  it("compacts the active conversation from the chat header", async () => {
    const session = makeSession("s1", "Compact Session");
    const client = createClient({ get: vi.fn().mockResolvedValue({ data: session }) });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session], autoCompaction: false });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Compact Session"));
    });

    const compactButton = await screen.findByRole("button", { name: "Compact conversation" });
    await waitFor(() => expect(compactButton).toBeEnabled());
    await act(async () => {
      fireEvent.click(compactButton);
    });

    await waitFor(() => {
      expect(client.session.summarize).toHaveBeenCalledWith(
        {
          sessionID: "s1",
          providerID: "anthropic",
          modelID: "claude-3.5-sonnet",
        },
        { throwOnError: true },
      );
    });
    expect(await screen.findByText("Conversation compacted")).toBeVisible();
  });

  it("hides the manual Compact button while automatic compaction is on", async () => {
    const session = makeSession("s1", "Compact Session");
    const client = createClient({ get: vi.fn().mockResolvedValue({ data: session }) });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Compact Session"));
    });

    await screen.findByRole("heading", { level: 3 });
    expect(screen.queryByRole("button", { name: "Compact conversation" })).toBeNull();
  });

  it("shows an in-chat status while compaction runs", async () => {
    const session = makeSession("s1", "Compact Session");
    let finishSummarize: (value: { data: boolean }) => void = () => {};
    const summarize = vi.fn().mockReturnValue(
      new Promise<{ data: boolean }>((resolve) => {
        finishSummarize = resolve;
      }),
    );
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      summarize,
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session], autoCompaction: false });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Compact Session"));
    });

    const compactButton = await screen.findByRole("button", { name: "Compact conversation" });
    await waitFor(() => expect(compactButton).toBeEnabled());
    await act(async () => {
      fireEvent.click(compactButton);
    });

    expect(await screen.findByText("Compacting conversation...")).toBeVisible();
    expect(screen.getByText("Summarizing older messages")).toBeVisible();

    await act(async () => {
      finishSummarize({ data: true });
    });

    await waitFor(() => {
      expect(screen.queryByText("Compacting conversation...")).toBeNull();
    });
  });

  it("shows the status when the engine compacts automatically", async () => {
    const session = makeSession("s1", "Compact Session");
    const client = createClient({ get: vi.fn().mockResolvedValue({ data: session }) });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });
    const activeRef = { current: "s1" };

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Compact Session"));
    });

    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.next.compaction.started",
          properties: {
            timestamp: Date.now(),
            sessionID: "s1",
            messageID: "msg_1",
            reason: "auto",
          },
        } as never,
        activeRef,
      );
    });

    expect(await screen.findByText("Compacting conversation...")).toBeVisible();
    expect(screen.getByText("Context window is nearly full")).toBeVisible();

    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.next.compaction.ended",
          properties: {
            timestamp: Date.now(),
            sessionID: "s1",
            messageID: "msg_1",
            reason: "auto",
            text: "summary",
            recent: "",
          },
        } as never,
        activeRef,
      );
    });

    await waitFor(() => {
      expect(screen.queryByText("Compacting conversation...")).toBeNull();
    });
  });

  it("keeps the engine's compaction transcript out of the feed", async () => {
    const session = makeSession("s1", "Quiet Compaction");
    const time = { created: Date.now(), updated: Date.now() };
    const textPart = (id: string, messageID: string, text: string, extra?: object) => ({
      id,
      messageID,
      sessionID: "s1",
      type: "text",
      text,
      time,
      ...extra,
    });
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: { id: "msg_u1", sessionID: "s1", role: "user", time },
            parts: [textPart("part_u1", "msg_u1", "Build a market stall")],
          },
          {
            // The summary message the engine stores while compacting.
            info: { id: "msg_a1", sessionID: "s1", role: "assistant", time, summary: true },
            parts: [textPart("part_s1", "msg_a1", "Objective: ship the market stall")],
          },
          {
            // The synthetic prompt the engine sends to resume the turn.
            info: { id: "msg_u2", sessionID: "s1", role: "user", time },
            parts: [
              textPart("part_c1", "msg_u2", "Continue if you have next steps...", {
                synthetic: true,
              }),
            ],
          },
          {
            info: { id: "msg_a2", sessionID: "s1", role: "assistant", time },
            parts: [textPart("part_v1", "msg_a2", "Market stall finished")],
          },
        ],
      }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Quiet Compaction"));
    });

    // The real conversation shows; the engine's internal plumbing does not.
    expect(await screen.findByText("Market stall finished")).toBeVisible();
    expect(screen.queryByText(/Objective: ship the market stall/)).toBeNull();
    expect(screen.queryByText("Continue if you have next steps...")).toBeNull();
    expect(screen.getByText("Build a market stall")).toBeVisible();
  });

  it("keeps the todo panel inline with its task turn when a new message arrives", async () => {
    const session = makeSession("s1", "Todo Session");
    const time = { created: Date.now(), updated: Date.now() };
    const textPart = (id: string, messageID: string, text: string) => ({
      id,
      messageID,
      sessionID: "s1",
      type: "text",
      text,
      time,
    });
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: { id: "msg_u1", sessionID: "s1", role: "user", time },
            parts: [textPart("part_u1", "msg_u1", "Build a market stall")],
          },
          {
            info: { id: "msg_a1", sessionID: "s1", role: "assistant", time },
            parts: [
              {
                id: "part_todo",
                messageID: "msg_a1",
                sessionID: "s1",
                type: "tool",
                tool: "todowrite",
                callID: "call_1",
                state: {
                  status: "completed",
                  input: {
                    todos: [{ content: "Build shelves", status: "completed", priority: "high" }],
                  },
                  output: "",
                  title: "todowrite",
                  time,
                },
                time,
              },
              textPart("part_a1", "msg_a1", "All done"),
            ],
          },
          {
            info: { id: "msg_u2", sessionID: "s1", role: "user", time },
            parts: [textPart("part_u2", "msg_u2", "Now add a bakery")],
          },
        ],
      }),
      todo: vi.fn().mockResolvedValue({
        data: [{ id: "t1", content: "Build shelves", status: "completed", priority: "high" }],
      }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Todo Session"));
    });

    const panel = await screen.findByText("Tasks");
    const firstTask = await screen.findByText("Build a market stall");
    const followUp = screen.getByText("Now add a bakery");

    // The panel stays with the turn that wrote it: after the first turn's
    // messages, but before the follow-up message added later.
    expect(
      firstTask.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(panel.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("settles the task panel above the final reply once the turn finishes", async () => {
    const session = makeSession("s1", "Settled Todo Session");
    const base = Date.now();
    const time = (offset: number) => ({ created: base + offset, updated: base + offset });
    const textPart = (id: string, messageID: string, text: string, offset: number) => ({
      id,
      messageID,
      sessionID: "s1",
      type: "text",
      text,
      time: time(offset),
    });
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: { id: "msg_u1", sessionID: "s1", role: "user", time: time(1) },
            parts: [textPart("part_u1", "msg_u1", "Build a market stall", 1)],
          },
          {
            info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: time(2) },
            parts: [
              {
                id: "part_todo",
                messageID: "msg_a1",
                sessionID: "s1",
                type: "tool",
                tool: "todowrite",
                callID: "call_1",
                state: {
                  status: "completed",
                  input: {
                    todos: [{ content: "Build shelves", status: "completed", priority: "high" }],
                  },
                  output: "",
                  title: "todowrite",
                  time: time(2),
                },
                time: time(2),
              },
            ],
          },
          {
            info: { id: "msg_a2", sessionID: "s1", role: "assistant", time: time(3) },
            parts: [textPart("part_a2", "msg_a2", "Checking the shelves", 3)],
          },
          {
            info: { id: "msg_a3", sessionID: "s1", role: "assistant", time: time(4) },
            parts: [textPart("part_a3", "msg_a3", "The stall is finished", 4)],
          },
        ],
      }),
      todo: vi.fn().mockResolvedValue({
        data: [{ content: "Build shelves", status: "completed", priority: "high" }],
      }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Settled Todo Session"));
    });

    const panel = await screen.findByText("Tasks");
    const intermediate = await screen.findByText("Checking the shelves");
    const finalReply = await screen.findByText("The stall is finished");
    // Once the turn is idle, the panel sits directly above the final reply,
    // after the intermediate assistant messages of the same turn.
    expect(
      intermediate.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      panel.compareDocumentPosition(finalReply) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows permission prompt and user can approve it", async () => {
    const session = makeSession("s1", "My Session");
    const permRequest = {
      id: "perm_1",
      sessionID: "s1",
      permission: "bash",
      patterns: ["rm -rf /tmp/test"],
    };
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: {
              id: "msg_1",
              sessionID: "s1",
              role: "assistant",
              time: { created: Date.now(), updated: Date.now() },
            },
            parts: [],
          },
        ],
      }),
    });
    // Make permission.list return our permission so selectSession picks it up
    client.permission.list = vi.fn().mockResolvedValue({ data: [permRequest] });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);

    // Select the session — this triggers selectSession which fetches permissions from SDK
    const sessionTitle = await screen.findByText("My Session");
    await act(async () => {
      fireEvent.click(sessionTitle);
    });

    // The permission prompt should appear (populated by selectSession from SDK response)
    await waitFor(() => {
      expect(screen.getByText("Run this command?")).toBeInTheDocument();
      expect(screen.getByText("rm -rf /tmp/test")).toBeInTheDocument();
    });

    // Click "Allow once"
    const allowBtn = screen.getByText("Allow once");
    await act(async () => {
      fireEvent.click(allowBtn);
    });

    expect(client.permission.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        requestID: "perm_1",
        reply: "once",
        decision: "once",
        sessionID: "s1",
      }),
      { throwOnError: true },
    );
  });

  it("renders a user prompt with its headings, lists and paragraphs intact", async () => {
    const session = makeSession("s1", "Markdown Session");
    const time = { created: Date.now(), updated: Date.now() };
    const text = "# Project\n\nIntro paragraph.\n\n## Districts\n\n- Downtown\n- Beach\n";
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: { id: "msg_u", sessionID: "s1", role: "user", time },
            parts: [
              { id: "part_u", messageID: "msg_u", sessionID: "s1", type: "text", text, time },
            ],
          },
        ],
      }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Markdown Session"));
    });

    expect(await screen.findByRole("heading", { name: "Project", level: 1 })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Districts", level: 2 })).toBeVisible();
    expect(screen.getByText("Downtown")).toBeVisible();
    expect(screen.getByText("Intro paragraph.")).toBeVisible();
  });

  it("trusts a chat for the session without saving engine approvals", async () => {
    const session = makeSession("session-auto-allow", "Trusted Session");
    const permRequest = {
      id: "perm_allow_1",
      sessionID: "session-auto-allow",
      permission: "bash",
      patterns: ["echo hello"],
    };
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: {
              id: "msg_trust",
              sessionID: "session-auto-allow",
              role: "assistant",
              time: { created: Date.now(), updated: Date.now() },
            },
            parts: [],
          },
        ],
      }),
    });
    client.permission.list = vi.fn().mockResolvedValue({ data: [permRequest] });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Trusted Session"));
    });
    await waitFor(() => expect(screen.getByText("Run this command?")).toBeInTheDocument());

    await act(async () => {
      fireEvent.click(screen.getByText("Always allow (this session)"));
    });
    expect(client.permission.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        requestID: "perm_allow_1",
        reply: "once",
        decision: "once",
        sessionID: "session-auto-allow",
      }),
      { throwOnError: true },
    );

    // Later requests never reach the prompt, including Roblox account changes.
    const activeRef = { current: "session-auto-allow" };
    for (const [id, permission] of [
      ["perm_allow_2", "edit"],
      ["perm_allow_3", "roblox_studio_open_cloud_invoke"],
    ]) {
      await act(async () => {
        sseDispatch(
          queryClient,
          {
            type: "permission.asked",
            properties: {
              id,
              sessionID: "session-auto-allow",
              permission,
              patterns: [],
            },
          } as never,
          activeRef,
        );
      });
    }
    await waitFor(() =>
      expect(client.permission.reply).toHaveBeenCalledWith(
        expect.objectContaining({ requestID: "perm_allow_3", reply: "once" }),
        { throwOnError: true },
      ),
    );
  });

  it("snoozes a session and moves it out of the active list", async () => {
    const s1 = makeSession("s1", "Session One");
    const s2 = makeSession("s2", "Session Two");
    const snoozed = { ...s1, time: { ...s1.time, archived: Date.now() } };
    const client = createClient({
      update: vi.fn().mockResolvedValue({ data: snoozed }),
      get: vi.fn().mockResolvedValue({ data: s1 }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [s1, s2] });
    queryClient.setQueryData(qk.todos("s1"), []);
    queryClient.setQueryData(qk.questions("s1"), []);
    queryClient.setQueryData(qk.permissions("s1"), []);

    render(<TestApp client={client} queryClient={queryClient} />);

    // Both sessions should be visible in sidebar
    expect(await screen.findByText("Session One")).toBeInTheDocument();
    expect(screen.getByText("Session Two")).toBeInTheDocument();

    const snoozeButtons = screen.getAllByTitle("Snooze");
    await act(async () => {
      fireEvent.click(snoozeButtons[0]);
    });

    await waitFor(() =>
      expect(client.session.update).toHaveBeenCalledWith(
        { sessionID: "s1", archived: true },
        { throwOnError: true },
      ),
    );
    expect(client.session.delete).not.toHaveBeenCalled();

    // Session One leaves the active list and the folded snoozed section appears.
    await waitFor(() => {
      expect(screen.queryByText("Session One")).not.toBeInTheDocument();
      expect(screen.getByText("Snoozed")).toBeInTheDocument();
    });
    // Session Two should still be there
    expect(screen.getByText("Session Two")).toBeInTheDocument();
  });

  it("shows question prompt and user can answer it", async () => {
    const session = makeSession("s1", "My Session");
    const questionReq = {
      id: "q1",
      sessionID: "s1",
      questions: [
        {
          header: "File Conflict",
          question: "The file already exists. What should I do?",
          options: [
            { label: "Overwrite", description: "Replace the file" },
            { label: "Skip", description: "Leave it" },
          ],
          multiple: false,
          custom: true,
        },
      ],
    };
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({
        data: [
          {
            info: {
              id: "msg_1",
              sessionID: "s1",
              role: "assistant",
              time: { created: Date.now(), updated: Date.now() },
            },
            parts: [],
          },
        ],
      }),
    });
    // Make question.list return our question so selectSession picks it up
    client.question.list = vi.fn().mockResolvedValue({ data: [questionReq] });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);

    // Select session — selectSession fetches questions from SDK
    await act(async () => {
      fireEvent.click(await screen.findByText("My Session"));
    });

    // Question prompt should appear (populated by selectSession from SDK response)
    await waitFor(() => {
      expect(screen.getByText("File Conflict")).toBeInTheDocument();
      expect(screen.getByText("The file already exists. What should I do?")).toBeInTheDocument();
    });

    // Click "Overwrite" option
    await act(async () => {
      fireEvent.click(screen.getByText("Overwrite"));
    });

    // Submit the answer
    await act(async () => {
      fireEvent.click(screen.getByText("Submit"));
    });

    expect(client.question.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        requestID: "q1",
        answers: [["Overwrite"]],
        sessionID: "s1",
      }),
      { throwOnError: true },
    );
  });

  it("streams tool use (bash command) and shows it in the UI", async () => {
    const session = makeSession("s1", "My Session");
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    queryClient.setQueryData<MessagesCache>(qk.messages("s1"), {
      messageIds: [],
      messagesById: {},
    });
    queryClient.setQueryData(qk.todos("s1"), []);
    queryClient.setQueryData(qk.questions("s1"), []);
    queryClient.setQueryData(qk.permissions("s1"), []);

    render(<TestApp client={client} queryClient={queryClient} />);

    // Select session
    await act(async () => {
      fireEvent.click(await screen.findByText("My Session"));
    });
    await screen.findByRole("textbox", { name: "Message" });

    const activeRef = { current: "s1" };

    // SSE: assistant message
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.updated",
          properties: {
            info: {
              id: "msg_a",
              sessionID: "s1",
              role: "assistant",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });

    // SSE: tool part — bash command running
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: "tool_1",
              messageID: "msg_a",
              sessionID: "s1",
              type: "tool",
              tool: "bash",
              state: {
                status: "running",
                input: { command: "ls -la src/", description: "List source files" },
              },
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });

    // The bash command should be visible after expanding the thinking block
    await waitFor(() => {
      expect(screen.getByText("Thought process")).toBeInTheDocument();
    });
    await fireEvent.click(screen.getByText("Thought process"));
    await waitFor(() => {
      expect(screen.getByText("List source files")).toBeInTheDocument();
      expect(screen.getByText("ls -la src/")).toBeInTheDocument();
      expect(screen.getByText("Running...")).toBeInTheDocument();
    });

    // SSE: tool completes with output
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: "tool_1",
              messageID: "msg_a",
              sessionID: "s1",
              type: "tool",
              tool: "bash",
              state: {
                status: "completed",
                input: { command: "ls -la src/", description: "List source files" },
                output: "total 48\ndrwxr-xr-x  12 user  staff  384 Mar 21 10:00 .",
              },
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });

    // Running indicator should be gone, output should be available
    await waitFor(() => {
      expect(screen.queryByText("Running...")).not.toBeInTheDocument();
    });
  });

  it("does not show a free-tier popup while waiting to retry", async () => {
    const session = makeSession("s1", "Quota Session");
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Quota Session"));
    });
    await screen.findByRole("textbox", { name: "Message" });

    const activeRef = { current: "s1" };
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.status",
          properties: { sessionID: "s1", status: { type: "busy" } },
        },
        activeRef,
      );
    });
    expect(await screen.findByText("Working")).toBeInTheDocument();

    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.status",
          properties: {
            sessionID: "s1",
            status: {
              type: "retry",
              attempt: 1,
              message: "Free usage exceeded, subscribe to Go",
              next: Date.now() + 60_000,
              action: {
                provider: "opencode",
                reason: "free_tier_limit",
                title: "Free limit reached",
                message:
                  "Subscribe to OpenCode Go for reliable access to the best open-source models.",
                label: "Subscribe",
                link: "https://opencode.ai/go",
              },
            },
          },
        },
        activeRef,
      );
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("Free limit reached")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Don't show again" })).not.toBeInTheDocument();
  });

  it("hides the thinking indicator when a stopped session goes idle", async () => {
    const session = makeSession("s1", "Stop Session");
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Stop Session"));
    });
    await screen.findByRole("textbox", { name: "Message" });

    const activeRef = { current: "s1" };
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.updated",
          properties: {
            info: {
              id: "msg_a",
              sessionID: "s1",
              role: "assistant",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.status",
          properties: { sessionID: "s1", status: { type: "busy" } },
        },
        activeRef,
      );
    });
    expect(await screen.findByText("Thinking...")).toBeInTheDocument();

    // The user hits Stop: the session goes idle while the assistant message
    // never received any parts. Nothing may stay on screen.
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.status",
          properties: { sessionID: "s1", status: { type: "idle" } },
        },
        activeRef,
      );
    });
    await waitFor(() => {
      expect(screen.queryByText("Thinking...")).not.toBeInTheDocument();
    });
  });

  it("removes leftover thinking parts from an aborted turn that produced no text", async () => {
    const session = makeSession("s1", "Aborted Session");
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Aborted Session"));
    });
    await screen.findByRole("textbox", { name: "Message" });

    const activeRef = { current: "s1" };
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.updated",
          properties: {
            info: {
              id: "msg_a",
              sessionID: "s1",
              role: "assistant",
              error: { name: "MessageAbortedError", data: { message: "aborted" } },
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: "reasoning_1",
              messageID: "msg_a",
              sessionID: "s1",
              type: "reasoning",
              text: "The user probably wants a lava level.",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });

    // The stopped turn produced nothing durable: no indicator, no lone
    // "Reasoning"/"Thought process" row frozen on screen.
    await waitFor(() => {
      expect(screen.queryByText("Reasoning")).not.toBeInTheDocument();
    });
    expect(screen.queryByText("Thinking...")).not.toBeInTheDocument();
  });

  it("keeps thinking history for completed turns", async () => {
    const session = makeSession("s1", "Completed Session");
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Completed Session"));
    });
    await screen.findByRole("textbox", { name: "Message" });

    const activeRef = { current: "s1" };
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.updated",
          properties: {
            info: {
              id: "msg_a",
              sessionID: "s1",
              role: "assistant",
              time: { created: Date.now(), completed: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: "reasoning_1",
              messageID: "msg_a",
              sessionID: "s1",
              type: "reasoning",
              text: "I inspected the map layout.",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });

    expect(await screen.findByText("Reasoning")).toBeInTheDocument();
  });

  it("hides message controls while the session is retrying", async () => {
    const session = makeSession("s1", "Retry Session");
    const client = createClient({
      get: vi.fn().mockResolvedValue({ data: session }),
      messages: vi.fn().mockResolvedValue({ data: [] }),
    });
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [session] });

    render(<TestApp client={client} queryClient={queryClient} />);
    await act(async () => {
      fireEvent.click(await screen.findByText("Retry Session"));
    });
    await screen.findByRole("textbox", { name: "Message" });

    const activeRef = { current: "s1" };
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.updated",
          properties: {
            info: {
              id: "msg_a",
              sessionID: "s1",
              role: "assistant",
              time: { created: Date.now(), completed: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: "txt_1",
              messageID: "msg_a",
              sessionID: "s1",
              type: "text",
              text: "All done.",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as never,
        activeRef,
      );
    });
    expect(await screen.findByText("Copy")).toBeInTheDocument();

    // Retrying counts as working: the controls row (and with it any
    // checkpoint badge/restore action) must not be visible mid-turn.
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.status",
          properties: {
            sessionID: "s1",
            status: {
              type: "retry",
              attempt: 1,
              message: "Retrying request",
              next: Date.now() + 60_000,
            },
          },
        },
        activeRef,
      );
    });
    await waitFor(() => {
      expect(screen.queryByText("Copy")).not.toBeInTheDocument();
    });

    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.status",
          properties: { sessionID: "s1", status: { type: "idle" } },
        },
        activeRef,
      );
    });
    expect(await screen.findByText("Copy")).toBeInTheDocument();
  });

  it("SSE session.created adds a new session to the sidebar", async () => {
    const s1 = makeSession("s1", "Existing Session");
    const client = createClient();
    const queryClient = createQueryClient();
    seedReadyState(queryClient, { sessions: [s1] });

    render(<TestApp client={client} queryClient={queryClient} />);
    expect(await screen.findByText("Existing Session")).toBeInTheDocument();

    // Simulate a session being created elsewhere (e.g. from OpenCode CLI)
    const activeRef = { current: null };
    act(() => {
      sseDispatch(
        queryClient,
        {
          type: "session.created",
          properties: {
            info: makeSession("s2", "New From CLI"),
          },
        } as never,
        activeRef,
      );
    });

    // The new session should appear in the sidebar (no filter — all sessions shown)
    await waitFor(() => {
      expect(screen.getByText("New From CLI")).toBeInTheDocument();
    });
  });
});
