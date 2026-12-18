import type { Checkout, CheckoutManager, GitHubClient, PullRequest } from "../github.js";
import type { Logger } from "../logger.js";
import type { SonarIssue } from "../sonarqube.js";
import type { TirionRunner } from "./tirion-runner.js";

export interface FixIssueInput {
  readonly issue: SonarIssue;
  readonly attempt: number;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

export interface FixIssueResult {
  readonly status: "opened" | "existing" | "retryable" | "failed" | "dry_run";
  readonly issueKey: string;
  readonly branch: string;
  readonly pullRequest?: PullRequest;
  readonly checkout?: Checkout;
  readonly reason?: string;
}

export interface PlannerFixerOptions {
  readonly tirion: TirionRunner;
  readonly checkouts: CheckoutManager;
  readonly github: GitHubClient;
  readonly logger: Logger;
}

function branchFor(issue: SonarIssue): string {
  const key = issue.key.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return `night-janitor/${key || "issue"}`;
}

function promptFor(issue: SonarIssue, branch: string, attempt: number): string {
  return [
    "Fix exactly one SonarQube issue in this checkout. Keep the change small and well scoped.",
    `Issue key: ${issue.key}`,
    `Rule: ${issue.rule}`,
    `Component: ${issue.component}`,
    `Severity: ${issue.severity ?? "UNKNOWN"}`,
    `Line: ${issue.line ?? issue.textRange?.startLine ?? "unknown"}`,
    `Message: ${issue.message}`,
    `Attempt: ${attempt}`,
    `Work on branch ${branch}. Inspect nearby code and tests, implement the fix, run the relevant tests, commit, and push the branch to origin.`,
    "Do not open or merge a pull request, change unrelated issues, install a runtime, or weaken tests and quality gates.",
    "Return a concise result JSON summary of the files changed and checks run.",
  ].join("\n");
}

export class PlannerFixerAgent {
  constructor(private readonly options: PlannerFixerOptions) {}

  async fixIssue(input: FixIssueInput): Promise<FixIssueResult> {
    const { issue } = input;
    const branch = branchFor(issue);
    if (input.dryRun) return { status: "dry_run", issueKey: issue.key, branch };

    const checkout = await this.options.checkouts.prepare(issue.key, branch);
    const prompt = promptFor(issue, branch, input.attempt);
    this.options.logger.info("Starting Tirion fix", { issueKey: issue.key, rule: issue.rule, attempt: input.attempt, branch });
    const result = await this.options.tirion.run({ prompt, cwd: checkout.path, ...(input.signal ? { signal: input.signal } : {}) });
    if (result.status === "retryable") {
      return { status: "retryable", issueKey: issue.key, branch, checkout, reason: result.reason };
    }
    if (result.status === "failed") {
      return { status: "failed", issueKey: issue.key, branch, checkout, reason: result.reason ?? "Tirion failed" };
    }

    const opened = await this.options.github.openPullRequest({
      branch,
      title: `Fix ${issue.rule} (${issue.key})`,
      body: [
        "Automated Night Janitor fix.",
        "",
        `- SonarQube issue: \`${issue.key}\``,
        `- Rule: \`${issue.rule}\``,
        `- Component: \`${issue.component}\``,
        "",
        "Quality Gate verification is required before merge.",
      ].join("\n"),
    });
    if (opened.pullRequest.state !== "open") {
      return {
        status: "failed",
        issueKey: issue.key,
        branch,
        checkout,
        pullRequest: opened.pullRequest,
        reason: `Existing pull request #${opened.pullRequest.number} is ${opened.pullRequest.state}`,
      };
    }
    return {
      status: opened.created ? "opened" : "existing",
      issueKey: issue.key,
      branch,
      checkout,
      pullRequest: opened.pullRequest,
    };
  }
}
