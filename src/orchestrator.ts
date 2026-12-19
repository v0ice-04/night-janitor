import { CheckpointStore } from "./checkpoint.js";
import type { AppConfig } from "./config.js";
import type { PlannerFixerAgent } from "./agents/planner-fixer.js";
import type { VerifierAgent } from "./agents/verifier.js";
import type { GitHubClient } from "./github.js";
import type { Logger } from "./logger.js";
import { issueRanking, rankIssues } from "./ranking.js";
import { join } from "node:path";
import {
  sendDiscordReport,
  writeMorningReportHtml,
  type CrashRecoveryReport,
  type CycleReport,
  type MorningReport,
  type ReportIssue,
} from "./report.js";
import type { SonarIssue, SonarQubeClient } from "./sonarqube.js";

export interface NightJanitorState {
  startedAt: string;
  cycle: number;
  attempts: Record<string, number>;
  issues: Record<string, ReportIssue>;
  cycles: CycleReport[];
  recoveries: CrashRecoveryReport[];
  heartbeats: string[];
  crashes: number;
  restarts: number;
}

export interface OrchestratorOptions {
  readonly config: AppConfig;
  readonly sonarqube: SonarQubeClient;
  readonly github: GitHubClient;
  readonly planner: PlannerFixerAgent;
  readonly verifier: VerifierAgent;
  readonly logger: Logger;
  readonly checkpoint?: CheckpointStore<NightJanitorState>;
  readonly reportDirectory?: string;
  readonly now?: () => Date;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface OrchestratorRunResult {
  readonly state: NightJanitorState;
  readonly reportPath: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mutableCycle(cycle: CycleReport): {
  number: number;
  startedAt: string;
  endedAt?: string;
  status: "running" | "completed" | "interrupted" | "failed" | "dry_run";
  issuesFound: number;
  mergedPrs: number;
  recoveredFromCrash?: boolean;
  note?: string;
} {
  return cycle;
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
  private lastHeartbeatAt = 0;
  private runSummaryWritten = false;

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

  private resume(): NightJanitorState {
    const checkpoint = this.checkpoint.resume();
    if (this.checkpoint.lastCorruption) {
      this.options.logger.warn("Corrupt checkpoint quarantined; starting fresh", { reason: this.checkpoint.lastCorruption.message });
    }
    if (!checkpoint) {
      return { startedAt: this.now().toISOString(), cycle: 0, attempts: {}, issues: {}, cycles: [], recoveries: [], heartbeats: [], crashes: 0, restarts: 0 };
    }

    const recoveredAt = this.now().toISOString();
    const state = checkpoint.state;
    for (const cycle of state.cycles) {
      if (cycle.status === "running") {
        const running = mutableCycle(cycle);
        running.status = "interrupted";
        running.endedAt = recoveredAt;
        running.note = "Interrupted before checkpoint recovery";
      }
    }
    state.recoveries.push({
      at: recoveredAt,
      checkpointSavedAt: checkpoint.savedAt,
      detail: `Resumed night shift at cycle ${state.cycle + 1} from the last atomic checkpoint`,
    });
    this.recoveryPending = true;
    this.options.logger.info("Checkpoint resumed", { savedAt: checkpoint.savedAt, cycle: state.cycle });
    return state;
  }

  private baseIssue(issue: SonarIssue, attempts: number): ReportIssue {
    return {
      key: issue.key,
      rule: issue.rule,
      component: issue.component,
      severity: issue.severity ?? "UNKNOWN",
      status: "observed",
      attempts,
      ...(issueRanking(issue).effortMinutes === undefined ? {} : { effortMinutes: issueRanking(issue).effortMinutes }),
    };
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
      const now = this.now().toISOString();
      this.state!.heartbeats.push(now);
      this.lastHeartbeatAt = this.now().getTime();
      this.saveCheckpoint();
    }, 60_000);
    this.heartbeatInterval.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = undefined;
    }
  }

  private async writeRunSummary(finishedAt: string): Promise<void> {
    if (this.runSummaryWritten) return;
    this.runSummaryWritten = true;
    
    const state = this.state!;
    const startedAt = new Date(state.startedAt);
    const finishedAtDate = new Date(finishedAt);
    const totalDurationMs = finishedAtDate.getTime() - startedAt.getTime();
    
    const issuesFixed = Object.values(state.issues).filter(i => i.status === "merged").length;
    const issuesSkipped = Object.values(state.issues).filter(i => i.status === "needs_attention").length;
    const issuesFailed = 0; // No 'failed' status in ReportIssueStatus; failures become 'needs_attention'
    
    const summary = {
      startedAt: state.startedAt,
      finishedAt,
      totalDurationMs,
      cycles: state.cycle,
      issuesFixed,
      issuesSkipped,
      issuesFailed,
      crashes: state.crashes,
      restarts: state.restarts,
      heartbeats: state.heartbeats.length,
    };
    
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const summaryPath = join(this.options.reportDirectory ?? "runs", `run-summary-${startedAt.toISOString().replace(/[:.]/g, "-")}.json`);
    await mkdir(dirname(summaryPath), { recursive: true });
    await writeFile(summaryPath, JSON.stringify(summary, null, 2), "utf8");
    
    this.options.logger.info("Run summary written", { summaryPath, ...summary });
  }

  async run(): Promise<OrchestratorRunResult> {
    this.state = this.resume();
    // Set startedAt on fresh start only if no checkpoint was loaded (i.e., first run)
    // The resume() method returns fresh state only when no checkpoint exists
    // If a checkpoint was loaded, startedAt is already set
    
    // Track restarts if this is a recovery
    if (this.recoveryPending) {
      this.state.restarts += 1;
      this.state.crashes += 1;
    }
    
    this.saveCheckpoint();
    this.startHeartbeat();
    
    const signalHandlers = new Map<NodeJS.Signals, () => void>();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const handler = () => {
        this.stopping = true;
        this.abort.abort(signal);
        this.saveCheckpoint();
        this.options.logger.warn("Shutdown requested; checkpoint saved", { signal });
      };
      signalHandlers.set(signal, handler);
      process.once(signal, handler);
    }

    try {
      const shiftStart = new Date(this.state.startedAt).getTime();
      const deadline = shiftStart + this.options.config.runHours * 60 * 60_000;
      // Check deadline before starting a new cycle
      if (this.now().getTime() >= deadline) {
        this.options.logger.info("Deadline already reached; no cycles will run");
      } else {
        while (!this.stopping && this.now().getTime() < deadline) {
          const cycleNumber = this.state.cycle + 1;
          this.state.cycle = cycleNumber;
          const cycle: ReturnType<typeof mutableCycle> = {
            number: cycleNumber,
            startedAt: this.now().toISOString(),
            status: "running",
            issuesFound: 0,
            mergedPrs: 0,
            recoveredFromCrash: this.recoveryPending,
          };
          this.recoveryPending = false;
          this.state.cycles.push(cycle);
          this.saveCheckpoint();

            try {
              const openIssues = await this.options.sonarqube.fetchOpenIssues();
              const ranked = rankIssues(openIssues, this.state.attempts);
              cycle.issuesFound = ranked.length;
              if (this.options.config.dryRun) {
                for (const issue of ranked) {
                  this.state.issues[issue.key] = this.baseIssue(issue, this.state.attempts[issue.key] ?? 0);
                }
              } else {
                const issue = ranked.find((candidate) => this.state!.issues[candidate.key]?.status !== "merged");
                if (issue) cycle.mergedPrs += await this.processIssue(issue) ? 1 : 0;
                else cycle.note = "No eligible unresolved issues";
              }
              cycle.status = this.stopping ? "interrupted" : this.options.config.dryRun ? "dry_run" : "completed";
            } catch (error) {
              cycle.status = "failed";
              cycle.note = errorMessage(error);
              this.options.logger.error("Cycle failed", { cycle: cycleNumber, reason: cycle.note });
            }
            cycle.endedAt = this.now().toISOString();
            this.saveCheckpoint();
            if (this.stopping || this.now().getTime() >= deadline) break;
            if (this.options.config.dryRun) break;
            await this.sleep(this.options.config.cycleMinutes * 60_000);
          }
        }
    } finally {
      this.stopHeartbeat();
      for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
      const running = this.state.cycles.find((cycle) => cycle.status === "running");
      if (running) {
        const cycle = mutableCycle(running);
        cycle.status = "interrupted";
        cycle.endedAt = this.now().toISOString();
      }
      this.saveCheckpoint();
    }

    const finishedAt = this.now().toISOString();
    await this.writeRunSummary(finishedAt);
    const report = this.report(finishedAt);
    const reportPath = await writeMorningReportHtml(report, { directory: this.options.reportDirectory });
    if (this.options.config.discordWebhookUrl) {
      await sendDiscordReport(this.options.config.discordWebhookUrl, reportPath, report);
    }
    this.options.logger.info("Morning report written", { reportPath });
    return { state: this.state, reportPath };
  }
}
