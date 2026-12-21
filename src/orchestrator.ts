import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CheckpointStore } from "./checkpoint.js";
import type { AppConfig } from "./config.js";
import type { Logger } from "./logger.js";
import type { FixerPort, IssueSource, VerifierPort } from "./ports.js";
import { MAX_FAILED_ATTEMPTS, issueRanking, rankIssues } from "./ranking.js";
import {
  sendDiscordReport,
  writeMorningReportHtml,
  type CrashRecoveryReport,
  type CycleReport,
  type MorningReport,
  type ReportIssue,
} from "./report.js";
import type { SonarIssue } from "./sonarqube.js";

export type RunStatus = "running" | "stopped" | "completed";

export interface NightJanitorState {
  startedAt: string;
  /** Missing in checkpoints written by older versions, which are treated as "running". */
  status?: RunStatus;
  cycle: number;
  attempts: Record<string, number>;
  issues: Record<string, ReportIssue>;
  cycles: CycleReport[];
  /** One entry per real crash (the previous process died without a clean shutdown). */
  recoveries: CrashRecoveryReport[];
  heartbeats: string[];
  crashes: number;
  /** Every start after the first one, whether the earlier process crashed or was stopped cleanly. */
  restarts: number;
}

export interface OrchestratorOptions {
  readonly config: AppConfig;
  readonly sonarqube: IssueSource;
  readonly planner: FixerPort;
  readonly verifier: VerifierPort;
  readonly logger: Logger;
  readonly checkpoint?: CheckpointStore<NightJanitorState>;
  readonly reportDirectory?: string;
  readonly now?: () => Date;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly heartbeatMs?: number;
}

export interface OrchestratorRunResult {
  readonly state: NightJanitorState;
  readonly reportPath: string;
  readonly completed: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type MutableCycle = {
  number: number;
  startedAt: string;
  endedAt?: string;
  status: "running" | "completed" | "interrupted" | "failed" | "dry_run";
  issuesFound: number;
  mergedPrs: number;
  recoveredFromCrash?: boolean;
  note?: string;
};

function mutableCycle(cycle: CycleReport): MutableCycle {
  return cycle as MutableCycle;
}

export class NightJanitorOrchestrator {
  private readonly checkpoint: CheckpointStore<NightJanitorState>;
  private readonly now: () => Date;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly abort = new AbortController();
  private state?: NightJanitorState;
  private stopping = false;
  private recoveryPending = false;
  private heartbeatInterval?: NodeJS.Timeout;

  constructor(private readonly options: OrchestratorOptions) {
    this.checkpoint = options.checkpoint ?? new CheckpointStore<NightJanitorState>();
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((milliseconds) => new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        this.abort.signal.removeEventListener("abort", finish);
        resolve();
      };
      const timeout = setTimeout(finish, milliseconds);
      this.abort.signal.addEventListener("abort", finish, { once: true });
      if (this.abort.signal.aborted) finish();
    }));
  }

  private saveCheckpoint(): void {
    if (!this.state) return;
    const checkpoint = this.checkpoint.save(this.state);
    this.options.logger.debug("Checkpoint saved", { cycle: this.state.cycle, savedAt: checkpoint.savedAt });
  }

  private freshState(): NightJanitorState {
    return {
      startedAt: this.now().toISOString(),
      status: "running",
      cycle: 0,
      attempts: {},
      issues: {},
      cycles: [],
      recoveries: [],
      heartbeats: [],
      crashes: 0,
      restarts: 0,
    };
  }

  private deadlineOf(state: NightJanitorState): number {
    return new Date(state.startedAt).getTime() + this.options.config.runHours * 60 * 60_000;
  }

  /**
   * Start fresh when there is no checkpoint, or when the saved run already finished or ran past its window.
   * Otherwise resume it, and count a crash only if the previous process never reached a clean shutdown.
   */
  private resume(): NightJanitorState {
    const { logger } = this.options;
    const checkpoint = this.checkpoint.resume();
    if (this.checkpoint.lastCorruption) {
      logger.warn("Corrupt checkpoint quarantined; starting fresh", { reason: this.checkpoint.lastCorruption.message });
    }
    if (!checkpoint) return this.freshState();

    const state = checkpoint.state;
    if (state.status === "completed" || this.now().getTime() >= this.deadlineOf(state)) {
      const archived = this.checkpoint.archive(`stale-${state.startedAt}`);
      logger.warn("Saved run is already finished or past its window; starting a fresh run", { archived, previousStartedAt: state.startedAt });
      return this.freshState();
    }

    const recoveredAt = this.now().toISOString();
    for (const cycle of state.cycles) {
      if (cycle.status === "running") {
        const running = mutableCycle(cycle);
        running.status = "interrupted";
        running.endedAt = recoveredAt;
        running.note = "Interrupted before checkpoint recovery";
      }
    }

    const crashed = (state.status ?? "running") === "running";
    state.restarts += 1;
    if (crashed) {
      state.crashes += 1;
      state.recoveries.push({
        at: recoveredAt,
        checkpointSavedAt: checkpoint.savedAt,
        detail: `Resumed night shift at cycle ${state.cycle + 1} from the last atomic checkpoint`,
      });
      this.recoveryPending = true;
    }
    logger.info(crashed ? "Checkpoint resumed after a crash" : "Checkpoint resumed after a clean stop", {
      savedAt: checkpoint.savedAt,
      cycle: state.cycle,
      crashed,
    });
    return state;
  }

  private baseIssue(issue: SonarIssue, attempts: number): ReportIssue {
    const effortMinutes = issueRanking(issue).effortMinutes;
    return {
      key: issue.key,
      rule: issue.rule,
      component: issue.component,
      severity: issue.severity ?? "UNKNOWN",
      status: "observed",
      attempts,
      ...(effortMinutes === undefined ? {} : { effortMinutes }),
    };
  }

  /** Prefer issues that were tried least, so one stubborn issue cannot starve the others. */
  private pickIssue(ranked: readonly SonarIssue[]): SonarIssue | undefined {
    const state = this.state!;
    const candidates = ranked.filter((candidate) => state.issues[candidate.key]?.status !== "merged");
    return candidates
      .map((issue, index) => ({ issue, index, attempts: state.attempts[issue.key] ?? 0 }))
      .sort((left, right) => left.attempts - right.attempts || left.index - right.index)[0]?.issue;
  }

  private async processIssue(issue: SonarIssue): Promise<boolean> {
    const state = this.state!;
    const { config } = this.options;
    const attempt = (state.attempts[issue.key] ?? 0) + 1;
    state.attempts[issue.key] = attempt;
    state.issues[issue.key] = { ...this.baseIssue(issue, attempt) };
    this.saveCheckpoint();

    try {
      const fixed = await this.options.planner.fixIssue({ issue, attempt, signal: this.abort.signal });
      if (fixed.status === "retryable" || fixed.status === "failed") {
        state.issues[issue.key] = {
          ...this.baseIssue(issue, attempt),
          status: "needs_attention",
          failureReason: fixed.reason ?? `Tirion ${fixed.status}`,
        };
        this.saveCheckpoint();
        return false;
      }
      if (!fixed.pullRequest) throw new Error(`Tirion returned ${fixed.status} without a pull request`);

      const pullRequest = fixed.pullRequest;
      state.issues[issue.key] = {
        ...this.baseIssue(issue, attempt),
        status: "fixed",
        prNumber: pullRequest.number,
        prUrl: pullRequest.html_url,
      };
      this.saveCheckpoint();

      const verified = await this.options.verifier.verify({
        pullRequest,
        maxMergesPerDay: config.maxMergesPerDay,
        signal: this.abort.signal,
      });
      const merged = verified.status === "merged" || verified.status === "already_merged";
      const needsAttention = verified.status === "quality_gate_failed" || verified.status === "merge_limit_reached";
      state.issues[issue.key] = {
        ...this.baseIssue(issue, attempt),
        status: merged ? "merged" : needsAttention ? "needs_attention" : "fixed",
        prNumber: pullRequest.number,
        prUrl: pullRequest.html_url,
        ...(verified.reason ? { failureReason: verified.reason } : {}),
        ...(verified.qualityGate && verified.qualityGate.status !== "OK" ? { qualityGateReason: verified.reason ?? `Quality Gate ${verified.qualityGate.status}` } : {}),
      };
      this.saveCheckpoint();
      return merged;
    } catch (error) {
      const reason = errorMessage(error);
      this.options.logger.error("Issue processing failed", { issueKey: issue.key, attempt, reason });
      state.issues[issue.key] = { ...this.baseIssue(issue, attempt), status: "needs_attention", failureReason: reason };
      this.saveCheckpoint();
      return false;
    }
  }

  private report(finishedAt: string): MorningReport {
    const state = this.state!;
    return {
      startedAt: state.startedAt,
      finishedAt,
      dryRun: this.options.config.dryRun,
      cycles: state.cycles,
      issues: Object.values(state.issues),
      recoveries: state.recoveries,
    };
  }

  private startHeartbeat(): void {
    if (this.heartbeatInterval) return;
    this.heartbeatInterval = setInterval(() => {
      const state = this.state!;
      state.heartbeats.push(this.now().toISOString());
      this.options.logger.debug("Heartbeat", { heartbeat: state.heartbeats.length, cycle: state.cycle });
      this.saveCheckpoint();
    }, this.options.heartbeatMs ?? 60_000);
    this.heartbeatInterval.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = undefined;
    }
  }

  /** Every number comes from the saved state, which is built from the same events the log records. */
  private async writeRunSummary(finishedAt: string, completed: boolean): Promise<string> {
    const state = this.state!;
    const issues = Object.values(state.issues);
    const unresolved = issues.filter((issue) => issue.status === "needs_attention");
    const issuesSkipped = unresolved.filter((issue) => issue.attempts >= MAX_FAILED_ATTEMPTS).length;
    const summary = {
      startedAt: state.startedAt,
      finishedAt,
      totalDurationMs: new Date(finishedAt).getTime() - new Date(state.startedAt).getTime(),
      completed,
      dryRun: this.options.config.dryRun,
      cycles: state.cycle,
      issuesFixed: issues.filter((issue) => issue.status === "merged").length,
      issuesSkipped,
      issuesFailed: unresolved.length - issuesSkipped,
      crashes: state.crashes,
      restarts: state.restarts,
      heartbeats: state.heartbeats.length,
    };
    const directory = this.options.reportDirectory ?? "runs";
    const summaryPath = join(directory, `run-summary-${state.startedAt.replace(/[:.]/g, "-")}.json`);
    await mkdir(directory, { recursive: true });
    await writeFile(summaryPath, JSON.stringify(summary, null, 2), "utf8");
    this.options.logger.info("Run summary written", { summaryPath, ...summary });
    return summaryPath;
  }

  async run(): Promise<OrchestratorRunResult> {
    this.state = this.resume();
    const state = this.state;
    state.status = "running";
    this.saveCheckpoint();
    this.startHeartbeat();

    const signalHandlers = new Map<NodeJS.Signals, () => void>();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const handler = () => {
        this.stopping = true;
        state.status = "stopped";
        this.abort.abort(signal);
        this.saveCheckpoint();
        this.options.logger.warn("Shutdown requested; checkpoint saved", { signal });
      };
      signalHandlers.set(signal, handler);
      process.once(signal, handler);
    }

    let reachedEnd = false;
    try {
      const { config } = this.options;
      const deadline = this.deadlineOf(state);
      while (!this.stopping && this.now().getTime() < deadline) {
        const cycleNumber = state.cycle + 1;
        state.cycle = cycleNumber;
        const cycle: MutableCycle = {
          number: cycleNumber,
          startedAt: this.now().toISOString(),
          status: "running",
          issuesFound: 0,
          mergedPrs: 0,
          recoveredFromCrash: this.recoveryPending,
        };
        this.recoveryPending = false;
        state.cycles.push(cycle);
        this.saveCheckpoint();

        let idle = false;
        try {
          const openIssues = await this.options.sonarqube.fetchOpenIssues();
          const ranked = rankIssues(openIssues, state.attempts);
          cycle.issuesFound = ranked.length;
          if (config.dryRun) {
            for (const issue of ranked) state.issues[issue.key] = this.baseIssue(issue, state.attempts[issue.key] ?? 0);
          } else {
            const issue = this.pickIssue(ranked);
            if (issue) {
              cycle.mergedPrs += await this.processIssue(issue) ? 1 : 0;
            } else {
              cycle.note = "No eligible unresolved issues";
              idle = true;
            }
          }
          cycle.status = this.stopping ? "interrupted" : config.dryRun ? "dry_run" : "completed";
        } catch (error) {
          cycle.status = "failed";
          cycle.note = errorMessage(error);
          this.options.logger.error("Cycle failed", { cycle: cycleNumber, reason: cycle.note });
        }
        cycle.endedAt = this.now().toISOString();
        this.saveCheckpoint();
        if (this.stopping || this.now().getTime() >= deadline) break;
        if (config.dryRun) break;
        if (idle && config.exitWhenIdle) break;
        await this.sleep(config.cycleMinutes * 60_000);
      }
      reachedEnd = !this.stopping;
    } finally {
      this.stopHeartbeat();
      for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
      const running = state.cycles.find((cycle) => cycle.status === "running");
      if (running) {
        const cycle = mutableCycle(running);
        cycle.status = "interrupted";
        cycle.endedAt = this.now().toISOString();
      }
      state.status = reachedEnd ? "completed" : "stopped";
      this.saveCheckpoint();
    }

    const finishedAt = this.now().toISOString();
    await this.writeRunSummary(finishedAt, reachedEnd);
    const report = this.report(finishedAt);
    const reportPath = await writeMorningReportHtml(report, { directory: this.options.reportDirectory });
    if (this.options.config.discordWebhookUrl) {
      try {
        await sendDiscordReport(this.options.config.discordWebhookUrl, reportPath, report);
      } catch (error) {
        this.options.logger.warn("Discord report could not be sent", { reason: errorMessage(error) });
      }
    }
    this.options.logger.info("Morning report written", { reportPath });
    // A finished run is archived, so the next start is a fresh run and never replays this one.
    if (reachedEnd) {
      const archived = this.checkpoint.archive(`completed-${state.startedAt}`);
      this.options.logger.info("Run complete; checkpoint archived", { archived });
    }
    return { state, reportPath, completed: reachedEnd };
  }
}
