import type { OpenCodeInfo } from "../../src/types/desktop";

/**
 * Keeps the OpenCode engine available after it crashes.
 *
 * The desktop used to notice a dead engine only when the renderer asked for its
 * connection details again, and the only recovery was relaunching the app. This
 * supervisor watches the engine's process, restarts it a bounded number of
 * times with a growing delay, and reports the new port so the renderer can
 * reconnect. Conversations are not lost: they live in OpenCode's own database,
 * which the restarted engine reopens.
 *
 * A restart count is forgotten once an engine has stayed up for
 * {@link SupervisorOptions.stableAfterMs}, so a machine that crashes once a day
 * never runs out of restarts, while a crash loop stops quickly.
 */

/** The engine as the supervisor sees it: connection details, teardown, and exit notifications. */
export interface EngineRuntime {
  info(): Promise<OpenCodeInfo>;
  dispose(): Promise<void>;
  /** Calls the listener when the engine process exits on its own; returns an unsubscribe. */
  onExit(listener: () => void): () => void;
}

export interface SupervisorOptions {
  /** Consecutive restarts allowed before giving up. Default 3. */
  maxRestarts?: number;
  /** First delay between a crash and a restart. Default 1s, doubled per attempt up to maxDelayMs. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Uptime after which a runtime counts as healthy again and its restart count resets. */
  stableAfterMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called before each restart is attempted. */
  onRestart?: (event: { attempt: number; delayMs: number }) => void;
  /** Called once when the restart budget is spent or a restart itself fails. */
  onGiveUp?: (error: Error) => void;
}

export class OpenCodeRestartError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OpenCodeRestartError";
  }
}

type SupervisorState = "starting" | "running" | "restarting" | "failed" | "stopped";

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class OpenCodeSupervisor {
  private runtime: EngineRuntime | null = null;
  private starting: Promise<EngineRuntime> | null = null;
  private restarted: Promise<EngineRuntime> | null = null;
  private unsubscribe: (() => void) | null = null;
  private attempts = 0;
  private runningSince = 0;
  private failure: Error | null = null;
  private stopped = false;
  private readonly maxRestarts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly stableAfterMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  /** Visible for tests and logs; not used for control flow. */
  state: SupervisorState = "starting";

  constructor(
    private readonly create: () => Promise<EngineRuntime>,
    private readonly options: SupervisorOptions = {},
  ) {
    this.maxRestarts = options.maxRestarts ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 1_000;
    this.maxDelayMs = options.maxDelayMs ?? 8_000;
    this.stableAfterMs = options.stableAfterMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Connection details for the current engine. Starts the engine on first use and waits for a
   * restart that is already in progress, so a caller never receives a port from a dead process.
   */
  async info(): Promise<OpenCodeInfo> {
    if (this.stopped) throw new OpenCodeRestartError("The OpenCode runtime has been stopped");
    if (this.restarted) return (await this.restarted).info();
    if (this.starting) return (await this.starting).info();
    if (this.failure) throw this.failure;
    if (!this.runtime) {
      this.state = "starting";
      this.starting = this.create().then(
        (runtime) => {
          this.attach(runtime);
          this.starting = null;
          return runtime;
        },
        (cause: unknown) => {
          this.starting = null;
          this.fail(new OpenCodeRestartError("Failed to start the OpenCode engine", { cause }));
          throw this.failure;
        },
      );
      return (await this.starting).info();
    }
    return this.runtime.info();
  }

  /** Stops the current engine and cancels any restart in progress. */
  async dispose(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.state = "stopped";
    this.detach();
    // A restart in flight owns a new runtime; wait for it so nothing is left running.
    await this.restarted?.catch(() => undefined);
    const runtime = this.runtime;
    this.runtime = null;
    await runtime?.dispose().catch(() => undefined);
  }

  private attach(runtime: EngineRuntime): void {
    this.detach();
    this.runtime = runtime;
    this.runningSince = this.now();
    this.state = "running";
    this.unsubscribe = runtime.onExit(() => this.handleExit());
  }

  private detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private handleExit(): void {
    if (this.stopped) return;
    this.detach();
    // An engine that stayed up counts as healthy: a later unrelated crash gets a fresh budget.
    if (this.now() - this.runningSince >= this.stableAfterMs) this.attempts = 0;
    // Its process is gone, but the runtime still owns resources (the Studio broker's port,
    // checkpoints); releasing them before a replacement starts avoids leaks and port clashes.
    const dead = this.runtime;
    this.runtime = null;
    void dead?.dispose().catch(() => undefined);
    this.attempts += 1;
    if (this.attempts > this.maxRestarts) {
      this.fail(
        new OpenCodeRestartError(
          `OpenCode stopped unexpectedly and could not be restarted after ${this.maxRestarts} attempts`,
        ),
      );
      return;
    }
    const delayMs = Math.min(this.baseDelayMs * 2 ** (this.attempts - 1), this.maxDelayMs);
    this.state = "restarting";
    this.options.onRestart?.({ attempt: this.attempts, delayMs });
    this.restarted = this.restartAfter(delayMs);
    const settled = this.restarted;
    settled
      .then(() => {
        if (this.restarted === settled) this.restarted = null;
      })
      .catch(() => {
        if (this.restarted === settled) this.restarted = null;
      });
  }

  private async restartAfter(delayMs: number): Promise<EngineRuntime> {
    await this.sleep(delayMs);
    if (this.stopped) throw new OpenCodeRestartError("The OpenCode runtime has been stopped");
    try {
      const runtime = await this.create();
      if (this.stopped) {
        await runtime.dispose().catch(() => undefined);
        throw new OpenCodeRestartError("The OpenCode runtime has been stopped");
      }
      this.attach(runtime);
      return runtime;
    } catch (cause) {
      this.fail(
        new OpenCodeRestartError("OpenCode stopped unexpectedly and could not be restarted", {
          cause,
        }),
      );
      throw this.failure;
    }
  }

  private fail(error: Error): void {
    this.failure = error;
    this.state = "failed";
    this.detach();
    this.options.onGiveUp?.(error);
  }
}
