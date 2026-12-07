import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const attention = vi.hoisted(() => vi.fn());

vi.mock("@/lib/notifications", () => ({
  notify: { attention },
  isWindowFocused: () => false,
}));
vi.mock("@/lib/starCallout", () => ({
  maybeShowStarCallout: vi.fn().mockResolvedValue(undefined),
}));

import type { Session } from "@/lib/opencode/types";
import { qk } from "@/lib/queryKeys";
import { setSessionAutoAllow } from "@/lib/sessionAutoAllow";
import { SessionNotifier } from "@/lib/sessionNotifications";

function setup(now: () => number) {
  const queryClient = new QueryClient();
  queryClient.setQueryData<Session[]>(qk.sessions, [
    {
      id: "s1",
      slug: "s1",
      projectID: "project",
      directory: "C:/project",
      title: "Build Session",
      time: { created: 1, updated: 1 },
      version: "1",
      parentID: "",
    } as Session,
    {
      id: "s2",
      slug: "s2",
      projectID: "project",
      directory: "C:/project",
      title: "Other Session",
      time: { created: 1, updated: 1 },
      version: "1",
      parentID: "",
    } as Session,
  ]);
  const notifier = new SessionNotifier({ now });
  const active = { current: null as string | null };
  const asked = (id: string, sessionID = "s1") =>
    notifier.handleEvent(
      queryClient,
      {
        type: "permission.asked",
        properties: { id, sessionID, permission: "bash", patterns: [] },
      },
      active,
    );
  return { notifier, queryClient, active, asked };
}

beforeEach(() => {
  attention.mockClear();
  setSessionAutoAllow("s1", false);
  setSessionAutoAllow("s2", false);
});

afterEach(() => {
  setSessionAutoAllow("s1", false);
  setSessionAutoAllow("s2", false);
});

describe("approval notifications", () => {
  it("announces a new permission request once", () => {
    const { asked } = setup(() => 0);
    asked("p1");
    expect(attention).toHaveBeenCalledTimes(1);
    expect(attention).toHaveBeenCalledWith(
      "BloxMind needs your approval",
      expect.objectContaining({ name: "chat_permission" }),
    );
  });

  it("does not re-announce the same request when the event is replayed", () => {
    let now = 0;
    const { asked } = setup(() => now);
    asked("p1");
    now = 5_000;
    asked("p1");
    now = 30_000;
    asked("p1");
    expect(attention).toHaveBeenCalledTimes(1);
  });

  it("stays quiet for sessions with auto-allow on", () => {
    const { asked } = setup(() => 0);
    setSessionAutoAllow("s1", true);
    asked("p1");
    asked("p2");
    expect(attention).not.toHaveBeenCalled();
  });

  it("cools down between distinct requests in the same session", () => {
    let now = 0;
    const { asked } = setup(() => now);
    asked("p1");
    now = 5_000;
    asked("p2");
    expect(attention).toHaveBeenCalledTimes(1);

    now = 20_000;
    asked("p3");
    expect(attention).toHaveBeenCalledTimes(2);
  });

  it("does not cool down other sessions", () => {
    const { asked } = setup(() => 0);
    asked("p1", "s1");
    asked("p2", "s2");
    expect(attention).toHaveBeenCalledTimes(2);
  });

  it("announces again after a reply clears the request and the cooldown passes", () => {
    let now = 0;
    const { notifier, queryClient, active, asked } = setup(() => now);
    asked("p1");
    notifier.handleEvent(
      queryClient,
      { type: "permission.replied", properties: { sessionID: "s1", requestID: "p1" } },
      active,
    );
    now = 20_000;
    asked("p1");
    expect(attention).toHaveBeenCalledTimes(2);
  });
});
