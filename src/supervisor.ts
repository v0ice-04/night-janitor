import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createLogger, type Logger } from "./logger.js";

export interface SupervisorOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly runHours: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly logger: Logger;
  readonly now?: () => Date;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface SupervisorResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly restarts: number;
  readonly totalDurationMs: number;
}

function formatTimestamp(date: Date): string {
  return date.toISOString().replace("T", " ").replace("Z", "");
}

export class NightJanitorSupervisor {
  private readonly options: Required<SupervisorOptions>;
  private readonly abort = new AbortController();
  private child?: ChildProcess;
  private restarts = 0;
  private startTime: Date;
  private deadline: number;

  constructor(options: SupervisorOptions) {
    this.options = {
      command: options.command,
      args: options.args,
      runHours: options.runHours,
      backoffBaseMs: options.backoffBaseMs ?? 2_000,
      backoffMaxMs: options.backoffMaxMs ?? 30_000,
      logger: options.logger,
      now: options.now ?? (() => new Date()),
      sleep: options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    };
    this.startTime = this.options.now();
    this.deadline = this.startTime.getTime() + this.options.runHours * 60 * 60_000;

    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        this.abort.abort(signal);
        if (this.child) this.child.kill(signal);
      });
    }
  }

  private computeBackoff(attempt: number): number {
    const base = this.options.backoffBaseMs;
    const max = this.options.backoffMaxMs;
    const jitter = Math.random() * base * 0.5;
    return Math.min(base * Math.pow(2, attempt) + jitter, max);
  }

  async run(): Promise<SupervisorResult> {
    this.options.logger.info("Supervisor starting night shift", {
      runHours: this.options.runHours,
      deadline: new Date(this.deadline).toISOString(),
      command: this.options.command,
      args: this.options.args,
    });

    while (!this.abort.signal.aborted && this.options.now().getTime() < this.deadline) {
      const step = this.restarts === 0 ? "initial start" : `restart #${this.restarts}`;
      const cycleStart = this.options.now();
      this.options.logger.info("Starting Night Janitor", { step, restarts: this.restarts, pid: process.pid });

      const result = await this.spawnAndWait();

      if (this.abort.signal.aborted) {
        this.options.logger.info("Supervisor aborted, saving final checkpoint", { signal: this.abort.signal.reason });
        break;
      }

      const now = this.options.now();
      const durationMs = now.getTime() - cycleStart.getTime();
      this.options.logger.warn("Night Janitor exited unexpectedly", {
        exitCode: result.exitCode,
        signal: result.signal,
        durationMs,
        restarts: this.restarts,
      });

      if (now.getTime() >= this.deadline) {
        this.options.logger.info("Deadline reached, not restarting");
        break;
      }

      this.restarts++;
      const backoff = this.computeBackoff(this.restarts - 1);
      this.options.logger.info("Waiting before restart", { backoffMs: Math.round(backoff), nextRestart: this.restarts });
      await this.options.sleep(backoff);
    }

    const totalDurationMs = this.options.now().getTime() - this.startTime.getTime();
    this.options.logger.info("Supervisor finished", {
      totalDurationMs,
      restarts: this.restarts,
      exitCode: this.child?.exitCode ?? null,
      signal: this.child?.signalCode ?? null,
    });

    return {
      exitCode: this.child?.exitCode ?? null,
      signal: this.child?.signalCode ?? null,
      restarts: this.restarts,
      totalDurationMs,
    };
  }

  private spawnAndWait(): Promise<{ exitCode: number | null; signal: string | null }> {
    return new Promise((resolve) => {
      this.child = spawn(this.options.command, this.options.args, {
        env: { ...process.env, RUN_HOURS: String(this.options.runHours) },
        stdio: ["ignore", "pipe", "pipe"],
      });

      if (this.child.stdout) {
        this.child.stdout.on("data", (chunk) => {
          process.stdout.write(chunk);
        });
      }
      if (this.child.stderr) {
        this.child.stderr.on("data", (chunk) => {
          process.stderr.write(chunk);
        });
      }

      const onExit = (exitCode: number | null, signal: string | null) => {
        this.child?.stdout?.off("data", onExit);
        this.child?.stderr?.off("data", onExit);
        this.child?.off("exit", onExit);
        this.child?.off("error", onError);
        resolve({ exitCode, signal });
      };

      const onError = (error: Error) => {
        this.child?.off("exit", onExit);
        this.child?.off("error", onError);
        resolve({ exitCode: null, signal: error.message });
      };

      this.child.once("exit", onExit);
      this.child.once("error", onError);

      if (this.abort.signal.aborted) {
        this.child.kill(this.abort.signal.reason ?? "SIGTERM");
      } else {
        this.abort.signal.addEventListener("abort", () => {
          if (this.child) this.child.kill(this.abort.signal.reason ?? "SIGTERM");
        }, { once: true });
      }
    });
  }
}

export async function runSupervised(options: SupervisorOptions): Promise<SupervisorResult> {
  const supervisor = new NightJanitorSupervisor(options);
  return supervisor.run();
}