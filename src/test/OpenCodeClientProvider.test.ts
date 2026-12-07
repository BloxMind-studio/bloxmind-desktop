import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { OpencodeClient } from "@/lib/opencode";
import { qk } from "@/lib/queryKeys";
import { prefetchServerState, reconcileServerState } from "@/providers/OpenCodeClientProvider";

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
}

describe("OpenCode query lifecycle", () => {
  it("keeps successful startup snapshots when another endpoint fails", async () => {
    const client = {
      experimental: {
        session: { list: vi.fn().mockRejectedValue(new Error("sessions unavailable")) },
      },
      session: {
        status: vi.fn().mockResolvedValue({ data: { s1: { type: "idle" } } }),
      },
      provider: {
        list: vi.fn().mockResolvedValue({
          data: { all: [], connected: [], default: {} },
        }),
        auth: vi.fn().mockRejectedValue(new Error("auth unavailable")),
      },
      app: {
        agents: vi.fn().mockResolvedValue({ data: [{ name: "build", mode: "primary" }] }),
      },
    } as unknown as OpencodeClient;
    const queryClient = makeQueryClient();

    await expect(prefetchServerState(client, queryClient)).resolves.toBeUndefined();

    expect(queryClient.getQueryData(qk.sessions)).toBeUndefined();
    expect(queryClient.getQueryData(qk.statuses)).toEqual({ s1: { type: "idle" } });
    expect(queryClient.getQueryData(qk.providers)).toEqual({
      all: [],
      connected: [],
      default: {},
    });
    expect(queryClient.getQueryData(qk.agents)).toEqual([
      { id: "build", name: "build", mode: "primary" },
    ]);
  });

  it("fails startup when every server-state endpoint is unavailable", async () => {
    const unavailable = vi.fn().mockRejectedValue(new Error("unavailable"));
    const client = {
      experimental: { session: { list: unavailable } },
      session: { status: unavailable },
      provider: { list: unavailable, auth: unavailable },
      app: { agents: unavailable },
    } as unknown as OpencodeClient;

    await expect(prefetchServerState(client, makeQueryClient())).rejects.toThrow(
      "OpenCode server state is unavailable",
    );
  });

  it("keeps hidden sessions out of the prefetched session list", async () => {
    const client = {
      experimental: {
        session: {
          list: vi.fn().mockResolvedValue({
            data: [
              { id: "visible", time: { created: 2 }, metadata: {} },
              { id: "hidden", time: { created: 3 }, metadata: { BloxMindHidden: true } },
            ],
          }),
        },
      },
      session: { status: vi.fn().mockResolvedValue({ data: {} }) },
      provider: {
        list: vi.fn().mockResolvedValue({ data: { all: [], connected: [], default: {} } }),
        auth: vi.fn().mockResolvedValue({ data: {} }),
      },
      app: { agents: vi.fn().mockResolvedValue({ data: [] }) },
    } as unknown as OpencodeClient;
    const queryClient = makeQueryClient();

    await prefetchServerState(client, queryClient);

    const sessions = queryClient.getQueryData<Array<{ id: string }>>(qk.sessions);
    expect(sessions?.map((session) => session.id)).toEqual(["visible"]);
  });

  it("fast startup prefetch skips the slow provider catalog entirely", async () => {
    const providerList = vi
      .fn()
      .mockResolvedValue({ data: { all: [], connected: [], default: {} } });
    const providerAuth = vi.fn().mockResolvedValue({ data: {} });
    const client = {
      experimental: {
        session: {
          list: vi.fn().mockResolvedValue({
            data: [{ id: "visible", time: { created: 2 }, metadata: {} }],
          }),
        },
      },
      session: { status: vi.fn().mockResolvedValue({ data: {} }) },
      provider: { list: providerList, auth: providerAuth },
      app: { agents: vi.fn().mockResolvedValue({ data: [{ name: "build", mode: "primary" }] }) },
    } as unknown as OpencodeClient;
    const queryClient = makeQueryClient();

    await prefetchServerState(client, queryClient, { fastOnly: true });

    expect(providerList).not.toHaveBeenCalled();
    expect(providerAuth).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(qk.providers)).toBeUndefined();
    expect(queryClient.getQueryData<Array<{ id: string }>>(qk.sessions)?.map((s) => s.id)).toEqual([
      "visible",
    ]);
    expect(queryClient.getQueryData(qk.agents)).toEqual([
      { id: "build", name: "build", mode: "primary" },
    ]);
  });

  it("fast startup prefetch fails when every fast endpoint is unavailable", async () => {
    const unavailable = vi.fn().mockRejectedValue(new Error("unavailable"));
    const client = {
      experimental: { session: { list: unavailable } },
      session: { status: unavailable },
      provider: { list: unavailable, auth: unavailable },
      app: { agents: unavailable },
    } as unknown as OpencodeClient;

    await expect(
      prefetchServerState(client, makeQueryClient(), { fastOnly: true }),
    ).rejects.toThrow("OpenCode server state is unavailable");
  });

  it("invalidates every active-session snapshot after SSE connects", async () => {
    const queryClient = makeQueryClient();
    const activeKeys = [
      qk.sessions,
      qk.statuses,
      qk.providers,
      qk.agents,
      qk.messages("s1"),
      qk.todos("s1"),
      qk.questions("s1"),
      qk.permissions("s1"),
    ];
    for (const queryKey of activeKeys) queryClient.setQueryData(queryKey, {});
    queryClient.setQueryData(qk.messages("s2"), {});

    await reconcileServerState(queryClient, "s1");

    for (const queryKey of activeKeys) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    expect(queryClient.getQueryState(qk.messages("s2"))?.isInvalidated).toBe(false);
  });
});
