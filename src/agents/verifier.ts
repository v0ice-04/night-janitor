import type { GitHubClient, PullRequest } from "../github.js";
import type { Logger } from "../logger.js";
import type { QualityGateStatus, SonarQubeClient } from "../sonarqube.js";

export type VerifierGitHubPort = Pick<GitHubClient, "countMergedSince" | "mergePullRequest" | "closeWithComment">;
export type VerifierSonarPort = Pick<SonarQubeClient, "getPullRequestQualityGate">;

export interface VerifierOptions {
  readonly github: VerifierGitHubPort;
  readonly sonarqube: VerifierSonarPort;
  readonly logger: Logger;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface VerifyInput {
  readonly pullRequest: PullRequest;
  readonly maxMergesPerDay: number;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

export interface VerificationResult {
  readonly status: "merged" | "already_merged" | "quality_gate_failed" | "merge_limit_reached" | "dry_run";
  readonly qualityGate?: QualityGateStatus;
  readonly reason?: string;
}

const defaultSleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

function qualityGateReason(gate: QualityGateStatus): string {
  const failed = gate.conditions
    .filter((condition) => condition.status !== "OK")
    .map((condition) => `${condition.metricKey}: ${condition.actualValue ?? "unknown"} ${condition.comparator ?? ""} ${condition.errorThreshold ?? ""}`.trim());
  return `Quality Gate ${gate.status}${failed.length > 0 ? ` — ${failed.join("; ")}` : ""}`;
}

export class VerifierAgent {
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(private readonly options: VerifierOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? 15 * 60_000;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? defaultSleep;
  }

  private async fail(pullRequest: PullRequest, gate: QualityGateStatus | undefined, reason: string, dryRun?: boolean): Promise<VerificationResult> {
    this.options.logger.warn("Pull request needs attention", { pullRequest: pullRequest.number, reason });
    if (!dryRun) await this.options.github.closeWithComment(pullRequest.number, `Night Janitor could not verify this change. ${reason}`);
    return { status: "quality_gate_failed", ...(gate ? { qualityGate: gate } : {}), reason };
  }

  async verify(input: VerifyInput): Promise<VerificationResult> {
    const { pullRequest } = input;
    let lastGate: QualityGateStatus | undefined;
    let lastError: string | undefined;

    for (let elapsed = 0; elapsed <= this.timeoutMs; elapsed += this.pollIntervalMs) {
      if (input.signal?.aborted) return this.fail(pullRequest, lastGate, "Verification interrupted by shutdown", input.dryRun);
      try {
        const gate = await this.options.sonarqube.getPullRequestQualityGate(pullRequest.number);
        lastGate = gate;
        if (gate.status === "OK") {
          if (input.dryRun) return { status: "dry_run", qualityGate: gate };
          const now = this.now();
          const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
          const mergedToday = await this.options.github.countMergedSince(startOfDay);
          if (mergedToday >= input.maxMergesPerDay) {
            const reason = `Daily merge limit reached (${mergedToday}/${input.maxMergesPerDay}); pull request closed`;
            this.options.logger.info(reason, { pullRequest: pullRequest.number });
            if (!input.dryRun) await this.options.github.closeWithComment(pullRequest.number, `Night Janitor could not verify this change. ${reason}`);
            return { status: "merge_limit_reached", qualityGate: gate, reason };
          }

          const merged = await this.options.github.mergePullRequest(pullRequest.number, {
            expectedHeadSha: pullRequest.head.sha,
            commitTitle: `Night Janitor: verify and merge PR #${pullRequest.number}`,
          });
          return { status: merged.status, qualityGate: gate };
        }
        if (gate.status === "ERROR" || gate.status === "WARN") {
          return this.fail(pullRequest, gate, qualityGateReason(gate), input.dryRun);
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        this.options.logger.debug("Quality Gate is not ready", { pullRequest: pullRequest.number, reason: lastError });
      }

      if (elapsed < this.timeoutMs) await this.sleep(this.pollIntervalMs);
    }

    return this.fail(
      pullRequest,
      lastGate,
      `Quality Gate polling timed out${lastError ? `: ${lastError}` : " before a successful result was available"}`,
      input.dryRun,
    );
  }
}
