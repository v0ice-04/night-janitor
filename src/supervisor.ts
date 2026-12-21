import { spawn, type ChildProcess } from "node:child_process";
import type { Logger } from "./logger.js";

export interface SupervisorOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly runHours: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  /** Give up when the child crashes more than this many times inside crashWindowMs. */
  readonly maxCrashesInWindow?: number;
  readonly crashWindowMs?: number;
  readonly logger: Logger;
  readonly now?: () => Date;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface SupervisorResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** Number of times the child was started again after crashing. */
  readonly restarts: number;
  readonly totalDurationMs: number;
  /** True when the child finished cleanly (exit code 0), which ends supervision. */
  readonly completed: boolean;
  /** True when supervision stopped because the child kept crashing. */
  readonly gaveUp: boolean;
}

interface ChildExit {
  readonly exitCode: number | null;
  readonly signal: string | null;
}

/**
 * Keeps the night shift alive. It restarts the child after a crash (non-zero exit or killed by a signal)
 * and stops for good when the child exits cleanly, when the run window ends, or when it crash-loops.
 */
export class NightJanitorSupervisor {
  private readonly options: Required<SupervisorOptions>;
  private readonly abort = new AbortController();
  private child?: ChildProcess;
  private restarts = 0;
  private startTime: Date;
  private deadline: number;
  private lastExit: ChildExit = { exitCode: null, signal: null };
  private readonly crashTimes: number[] = [];

  constructor(options: SupervisorOptions) {
    this.options = {
      command: options.command,
      args: options.args,
      runHours: options.runHours,
      backoffBaseMs: options.backoffBaseMs ?? 2_000,
      backoffMaxMs: options.backoffMaxMs ?? 30_000,
      maxCrashesInWindow: options.maxCrashesInWindow ?? 5,
      crashWindowMs: options.crashWindowMs ?? 10 * 60_000,
      logger: options.logger,
      now: options.now ?? (() => new Date()),
      sleep: options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    };
    this.startTime = this.options.now();
    this.deadline = this.startTime.getTime() + this.options.runHours * 60 * 60_000;
  }

  private computeBackoff(attempt: number): number {
    const base = this.options.backoffBaseMs;
    const max = this.options.backoffMaxMs;
    const jitter = Math.random() * base * 0.5;
    return Math.min(base * Math.pow(2, attempt) + jitter, max);
  }

  /** Record a crash and report whether the child is crash-looping. */
  private recordCrash(at: number): boolean {
    this.crashTimes.push(at);
    const windowStart = at - this.options.crashWindowMs;
    while (this.crashTimes.length > 0 && (this.crashTimes[0] ?? 0) < windowStart) this.crashTimes.shift();
    return this.crashTimes.length > this.options.maxCrashesInWindow;
  }

  async run(): Promise<SupervisorResult> {
    const { logger } = this.options;
    logger.info("Supervisor starting night shift", {
      runHours: this.options.runHours,
      deadline: new Date(this.deadline).toISOString(),
      command: this.options.command,
      args: this.options.args,
    });

    let completed = false;
    let gaveUp = false;

    // Forward Ctrl+C and SIGTERM to the child so it saves its checkpoint, and stop restarting.
    const signalHandlers = new Map<NodeJS.Signals, () => void>();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const handler = () => {
        this.abort.abort(signal);
        if (this.child) this.child.kill(signal);
      };
      signalHandlers.set(signal, handler);
      process.once(signal, handler);
    }

    try {
      await this.superviseLoop(() => { completed = true; }, () => { gaveUp = true; });
    } finally {
      for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    }

    const totalDurationMs = this.options.now().getTime() - this.startTime.getTime();
    logger.info("Supervisor finished", { totalDurationMs, restarts: this.restarts, completed, gaveUp, ...this.lastExit });
    return { ...this.lastExit, restarts: this.restarts, totalDurationMs, completed, gaveUp };
  }

  private async superviseLoop(markCompleted: () => void, markGaveUp: () => void): Promise<void> {
    const { logger } = this.options;
    while (!this.abort.signal.aborted && this.options.now().getTime() < this.deadline) {
      const step = this.restarts === 0 ? "initial start" : `restart #${this.restarts}`;
      const startedAt = this.options.now();
      logger.info("Starting Night Janitor", { step, restarts: this.restarts, pid: process.pid });

      this.lastExit = await this.spawnAndWait();

      if (this.abort.signal.aborted) {
        logger.info("Supervisor stopped by signal; the child saved its checkpoint on shutdown", { signal: this.abort.signal.reason });
        break;
      }

      const now = this.options.now();
      const durationMs = now.getTime() - startedAt.getTime();
      if (this.lastExit.exitCode === 0) {
        logger.info("Night Janitor finished cleanly; supervision complete", { durationMs, restarts: this.restarts });
        markCompleted();
        break;
      }

      logger.warn("Night Janitor crashed", { ...this.lastExit, durationMs, restarts: this.restarts });
      if (now.getTime() >= this.deadline) {
        logger.info("Deadline reached, not restarting");
        break;
      }
      if (this.recordCrash(now.getTime())) {
        logger.error("Crash loop detected; giving up instead of restarting forever", {
          crashes: this.crashTimes.length,
          windowMs: this.options.crashWindowMs,
        });
        markGaveUp();
        break;
      }

      this.restarts++;
      const backoff = this.computeBackoff(this.restarts - 1);
      logger.info("Waiting before restart", { backoffMs: Math.round(backoff), nextRestart: this.restarts });
      await this.options.sleep(backoff);
    }
  }

  private spawnAndWait(): Promise<ChildExit> {
    return new Promise((resolve) => {
      const child = spawn(this.options.command, this.options.args, {
        env: { ...process.env, RUN_HOURS: String(this.options.runHours) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.child = child;
      child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk));
      child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));

      let settled = false;
      const settle = (exit: ChildExit) => {
        if (settled) return;
        settled = true;
        this.abort.signal.removeEventListener("abort", onAbort);
        resolve(exit);
      };
      const onAbort = () => child.kill((this.abort.signal.reason as NodeJS.Signals | undefined) ?? "SIGTERM");

      child.once("exit", (exitCode, signal) => settle({ exitCode, signal }));
      child.once("error", (error) => settle({ exitCode: null, signal: error.message }));

      if (this.abort.signal.aborted) onAbort();
      else this.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export async function runSupervised(options: SupervisorOptions): Promise<SupervisorResult> {
  return new NightJanitorSupervisor(options).run();
}
