import { describe, expect, it, vi } from "vitest";

import {
  type EngineRuntime,
  OpenCodeRestartError,
  OpenCodeSupervisor,
} from "../../electron/services/openCodeSupervisor";

const info = (port: number) => ({ authorization: `Basic ${port}`, port, workspace: "/work" });

/** A runtime that can be crashed from the test, like the real engine's process exiting. */
function fakeRuntime(port: number) {
  const listeners = new Set<() => void>();
  const runtime: EngineRuntime & { crash: () => void; disposed: boolean } = {
    disposed: false,
    info: async () => info(port),
    dispose: async () => {
      runtime.disposed = true;
    },
    onExit: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    crash: () => {
      for (const listener of [...listeners]) listener();
    },
  };
  return runtime;
}

/** Lets a supervisor's asynchronous restart settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("OpenCode supervisor", () => {
  it("returns the engine's connection details", async () => {
    const runtime = fakeRuntime(4100);
    const supervisor = new OpenCodeSupervisor(async () => runtime);

    await expect(supervisor.info()).resolves.toEqual(info(4100));
    expect(supervisor.state).toBe("running");
  });

  it("restarts a crashed engine once and serves the new port", async () => {
    const first = fakeRuntime(4100);
    const second = fakeRuntime(4200);
    const create = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const onRestart = vi.fn();
    const supervisor = new OpenCodeSupervisor(create, {
      sleep: async () => {},
      onRestart,
    });

    await supervisor.info();
    first.crash();
    await flush();

    expect(create).toHaveBeenCalledTimes(2);
    // The dead runtime's resources are released before its replacement starts.
    expect(first.disposed).toBe(true);
    expect(onRestart).toHaveBeenCalledWith({ attempt: 1, delayMs: 1_000 });
    await expect(supervisor.info()).resolves.toEqual(info(4200));
    expect(supervisor.state).toBe("running");
  });

  it("backs off between attempts", async () => {
    const runtimes = [fakeRuntime(1), fakeRuntime(2), fakeRuntime(3), fakeRuntime(4)];
    const create = vi.fn(async () => runtimes.shift() ?? fakeRuntime(9));
    const sleeps: number[] = [];
    const supervisor = new OpenCodeSupervisor(create, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await supervisor.info();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      (supervisor as unknown as { runtime: ReturnType<typeof fakeRuntime> }).runtime.crash();
      await flush();
    }

    expect(sleeps).toEqual([1_000, 2_000, 4_000]);
  });

  it("gives up after the restart budget and reports why", async () => {
    const runtimes = [fakeRuntime(1), fakeRuntime(2), fakeRuntime(3), fakeRuntime(4)];
    const create = vi.fn(async () => runtimes.shift() ?? fakeRuntime(9));
    const onGiveUp = vi.fn();
    const supervisor = new OpenCodeSupervisor(create, {
      maxRestarts: 3,
      sleep: async () => {},
      onGiveUp,
    });

    await supervisor.info();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      (
        supervisor as unknown as { runtime: ReturnType<typeof fakeRuntime> | null }
      ).runtime?.crash();
      await flush();
    }

    expect(create).toHaveBeenCalledTimes(4);
    expect(supervisor.state).toBe("failed");
    expect(onGiveUp).toHaveBeenCalledOnce();
    expect(onGiveUp.mock.calls[0]?.[0]).toBeInstanceOf(OpenCodeRestartError);
    await expect(supervisor.info()).rejects.toThrow(/could not be restarted after 3 attempts/);
  });

  it("forgets old crashes once an engine has stayed up long enough", async () => {
    let now = 0;
    const runtimes = [fakeRuntime(1), fakeRuntime(2), fakeRuntime(3)];
    const create = vi.fn(async () => runtimes.shift() ?? fakeRuntime(9));
    const supervisor = new OpenCodeSupervisor(create, {
      maxRestarts: 1,
      sleep: async () => {},
      now: () => now,
    });

    await supervisor.info();
    now = 120_000;
    (supervisor as unknown as { runtime: ReturnType<typeof fakeRuntime> }).runtime.crash();
    await flush();
    expect(create).toHaveBeenCalledTimes(2);

    // The replacement engine also runs for a healthy stretch before it crashes.
    now += 120_000;
    (supervisor as unknown as { runtime: ReturnType<typeof fakeRuntime> }).runtime.crash();
    await flush();
    expect(create).toHaveBeenCalledTimes(3);
    expect(supervisor.state).toBe("running");
  });

  it("waits for a restart in progress instead of returning a dead port", async () => {
    const first = fakeRuntime(4100);
    const second = fakeRuntime(4200);
    let resolveRestart: (runtime: EngineRuntime) => void = () => {};
    const create = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(
        () =>
          new Promise<EngineRuntime>((resolve) => {
            resolveRestart = resolve;
          }),
      );
    const supervisor = new OpenCodeSupervisor(create, { sleep: async () => {} });

    await supervisor.info();
    first.crash();
    await flush();
    const pending = supervisor.info();
    resolveRestart(second);

    await expect(pending).resolves.toEqual(info(4200));
  });

  it("surfaces a restart that fails to start", async () => {
    const first = fakeRuntime(4100);
    const create = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("binary vanished"));
    const onGiveUp = vi.fn();
    const supervisor = new OpenCodeSupervisor(create, {
      sleep: async () => {},
      onGiveUp,
    });

    await supervisor.info();
    first.crash();
    await flush();

    expect(supervisor.state).toBe("failed");
    expect(onGiveUp).toHaveBeenCalledOnce();
    await expect(supervisor.info()).rejects.toThrow(/could not be restarted/);
  });

  it("stops watching and disposes the engine once shut down", async () => {
    const runtime = fakeRuntime(4100);
    const create = vi.fn(async () => runtime);
    const supervisor = new OpenCodeSupervisor(create, {
      sleep: async () => {},
    });

    await supervisor.info();
    await supervisor.dispose();

    expect(runtime.disposed).toBe(true);
    runtime.crash();
    await flush();

    expect(create).toHaveBeenCalledOnce();
    expect(supervisor.state).toBe("stopped");
    await expect(supervisor.info()).rejects.toThrow(/has been stopped/);
  });

  it("does not start after it has been disposed", async () => {
    const create = vi.fn(async () => fakeRuntime(4100));
    const supervisor = new OpenCodeSupervisor(create);

    await supervisor.dispose();

    await expect(supervisor.info()).rejects.toThrow(/has been stopped/);
    expect(create).not.toHaveBeenCalled();
  });
});
