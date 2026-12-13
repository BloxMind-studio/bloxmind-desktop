import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("browser desktop fallback", () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    delete window.BloxMind;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("connects through the dev server when a browser tab has no desktop bridge", async () => {
    const info = {
      authorization: "Basic abc",
      port: 43_210,
      workspace: "C:\\Users\\example\\BloxMind",
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(info), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { desktop } = await import("@/lib/desktop");

    await expect(desktop.getOpenCodeInfo()).resolves.toEqual(info);
    expect(fetchMock).toHaveBeenCalledWith("/__bloxmind/engine", {
      headers: { accept: "application/json" },
    });
  });

  it("surfaces a useful error instead of waiting forever", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "not running" }), { status: 503 })),
    );
    const { desktop } = await import("@/lib/desktop");

    await expect(desktop.getOpenCodeInfo()).rejects.toThrow(
      "BloxMind isn't running in this browser tab.",
    );
  });

  it("persists preferences while running as a web preview", async () => {
    const { desktop } = await import("@/lib/desktop");

    await desktop.patchConfig({ lastModel: "openai/gpt-5" });

    await expect(desktop.loadConfig()).resolves.toEqual({
      configVersion: 1,
      lastModel: "openai/gpt-5",
      hiddenModels: [],
      unavailableModels: [],
      theme: "system",
      detailedAnalytics: "unset",
      analyticsNoticeVersion: 0,
      defaultVariant: null,
      studioTargetPrograms: null,
      studioTargetsBySession: {},
      studioSetupSkipped: false,
      chatsWithoutStudio: [],
      chatsWithChosenPlace: [],
      routedTargetsBySession: {},
      accentColor: "blue",
      layoutDensity: "comfortable",
      fontSize: 1,
      soundEffects: true,
      temperature: 0.7,
      maxTokens: 0,
      autoCompaction: true,
      systemPrompt: "",
      customApiEndpoint: null,
      verificationLevel: "quick",
      autoScroll: true,
      enterToSend: true,
      notificationsEnabled: true,
      notificationKinds: null,
      notificationSound: true,
      notificationsOffered: false,
      promptsSent: 0,
      starCalloutShown: false,
      sseReconnectDelay: 3000,
      sseHeartbeatTimeout: 30000,
    });
  });

  it("rejects malformed persisted values through the config schema", async () => {
    window.localStorage.setItem(
      "BloxMind-config",
      JSON.stringify({ lastModel: 42, hiddenModels: "not-an-array" }),
    );
    const { desktop } = await import("@/lib/desktop");

    await expect(desktop.loadConfig()).resolves.toEqual({
      configVersion: 1,
      lastModel: null,
      hiddenModels: [],
      unavailableModels: [],
      theme: "system",
      detailedAnalytics: "unset",
      analyticsNoticeVersion: 0,
      defaultVariant: null,
      studioTargetPrograms: null,
      studioTargetsBySession: {},
      studioSetupSkipped: false,
      chatsWithoutStudio: [],
      chatsWithChosenPlace: [],
      routedTargetsBySession: {},
      accentColor: "blue",
      layoutDensity: "comfortable",
      fontSize: 1,
      soundEffects: true,
      temperature: 0.7,
      maxTokens: 0,
      autoCompaction: true,
      systemPrompt: "",
      customApiEndpoint: null,
      verificationLevel: "quick",
      autoScroll: true,
      enterToSend: true,
      notificationsEnabled: true,
      notificationKinds: null,
      notificationSound: true,
      notificationsOffered: false,
      promptsSent: 0,
      starCalloutShown: false,
      sseReconnectDelay: 3000,
      sseHeartbeatTimeout: 30000,
    });
  });

  it("persists the appearance theme preference", async () => {
    const { desktop } = await import("@/lib/desktop");

    await desktop.patchConfig({ theme: "dark" });

    await expect(desktop.loadConfig()).resolves.toEqual({
      configVersion: 1,
      lastModel: null,
      hiddenModels: [],
      unavailableModels: [],
      theme: "dark",
      detailedAnalytics: "unset",
      analyticsNoticeVersion: 0,
      defaultVariant: null,
      studioTargetPrograms: null,
      studioTargetsBySession: {},
      studioSetupSkipped: false,
      chatsWithoutStudio: [],
      chatsWithChosenPlace: [],
      routedTargetsBySession: {},
      accentColor: "blue",
      layoutDensity: "comfortable",
      fontSize: 1,
      soundEffects: true,
      temperature: 0.7,
      maxTokens: 0,
      autoCompaction: true,
      systemPrompt: "",
      customApiEndpoint: null,
      verificationLevel: "quick",
      autoScroll: true,
      enterToSend: true,
      notificationsEnabled: true,
      notificationKinds: null,
      notificationSound: true,
      notificationsOffered: false,
      promptsSent: 0,
      starCalloutShown: false,
      sseReconnectDelay: 3000,
      sseHeartbeatTimeout: 30000,
    });
  });

  it("persists detailed analytics consent separately from basic analytics", async () => {
    const { desktop } = await import("@/lib/desktop");

    await desktop.patchConfig({ detailedAnalytics: "enabled" });

    await expect(desktop.loadConfig()).resolves.toMatchObject({ detailedAnalytics: "enabled" });
  });
});
