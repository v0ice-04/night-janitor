import type { Checkout, CheckoutManager, GitHubClient, PullRequest } from "../github.js";
import type { Logger } from "../logger.js";
import type { SonarIssue } from "../sonarqube.js";
import { runCommand, type CommandResult } from "../workspace.js";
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
  readonly changedFiles?: readonly string[];
  readonly reason?: string;
}

export type CheckoutPort = Pick<CheckoutManager, "prepare" | "changedFiles" | "commitAll" | "push">;
export type FixerGitHubPort = Pick<GitHubClient, "findOpenPullRequestForIssue" | "openPullRequest">;

export interface PlannerFixerOptions {
  readonly tirion: Pick<TirionRunner, "run">;
  readonly checkouts: CheckoutPort;
  readonly github: FixerGitHubPort;
  readonly logger: Logger;
  /** Dependency install, run by the janitor and never by Tirion. Empty or undefined skips it. */
  readonly installCommand?: string;
  /** Test command, run before the fix (baseline) and after it. Empty or undefined skips the test gate. */
  readonly testCommand?: string;
  readonly commandTimeoutMs?: number;
  /** A fix touching more files than this is rejected, which also keeps stray tool files out of the commit. */
  readonly maxChangedFiles?: number;
  readonly run?: typeof runCommand;
}

export function issueSlug(issue: SonarIssue): string {
  const key = issue.key.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return key || "issue";
}

/** One branch per attempt, so a retry never collides with an earlier closed pull request. */
export function branchFor(issue: SonarIssue, attempt = 1): string {
  return `janitor/${issueSlug(issue)}-a${attempt}`;
}

function sourceFile(issue: SonarIssue): string {
  const separator = issue.component.indexOf(":");
  return separator >= 0 ? issue.component.slice(separator + 1) : issue.component;
}

export function promptFor(issue: SonarIssue, attempt: number, testCommand: string | undefined): string {
  const line = issue.line ?? issue.textRange?.startLine;
  const lastLine = issue.textRange?.endLine;
  return [
    "Fix exactly one SonarQube issue in this checkout.",
    "",
    `Issue key: ${issue.key}`,
    `Rule: ${issue.rule}`,
    `File: ${sourceFile(issue)}`,
    `Line: ${line ?? "unknown"}${lastLine && lastLine !== line ? ` to ${lastLine}` : ""}`,
    `Severity: ${issue.severity ?? "UNKNOWN"}`,
    `Message: ${issue.message}`,
    `Attempt: ${attempt}`,
    "",
    "Rules for this task:",
    "- Make the smallest possible change, ideally under 20 changed lines, in the file named above.",
    "- Do not change unrelated code, test expectations, lint settings or quality settings.",
    "- Dependencies are already installed. Do not install or update anything and do not use the network.",
    "- Do not run git commit, git push or open pull requests. The caller does that.",
    testCommand ? `- Check your change once at the end with: ${testCommand}` : "- No test command is configured, so read the code carefully instead.",
    "- Finish with one short paragraph that says what you changed and why.",
  ].join("\n");
}

function tail(result: CommandResult): string {
  return result.output.split("\n").slice(-12).join("\n").slice(-1200);
}

export class PlannerFixerAgent {
  constructor(private readonly options: PlannerFixerOptions) {}

  private async step(command: string, cwd: string, signal: AbortSignal | undefined): Promise<CommandResult> {
    const run = this.options.run ?? runCommand;
    return run(command, { cwd, timeoutMs: this.options.commandTimeoutMs ?? 10 * 60_000, ...(signal ? { signal } : {}) });
  }

  async fixIssue(input: FixIssueInput): Promise<FixIssueResult> {
    const { issue } = input;
    const { logger, installCommand, testCommand } = this.options;
    const branch = branchFor(issue, input.attempt);
    const fail = (reason: string, extra: Partial<FixIssueResult> = {}): FixIssueResult => {
      logger.warn("Fix attempt failed", { issueKey: issue.key, attempt: input.attempt, reason });
      return { status: "failed", issueKey: issue.key, branch, reason, ...extra };
    };
    if (input.dryRun) return { status: "dry_run", issueKey: issue.key, branch };

    // Idempotency: after a crash the pull request may already exist. Never open a second one.
    const existing = await this.options.github.findOpenPullRequestForIssue(issueSlug(issue));
    if (existing) {
      logger.info("Reusing the open pull request for this issue", { issueKey: issue.key, pullRequest: existing.number });
      return { status: "existing", issueKey: issue.key, branch: existing.head.ref, pullRequest: existing };
    }

    const checkout = await this.options.checkouts.prepare(issue.key, branch);
    if (installCommand) {
      const installed = await this.step(installCommand, checkout.path, input.signal);
      if (!installed.ok) return fail(`Dependency install failed (${installed.timedOut ? "timeout" : `exit ${installed.exitCode}`}): ${tail(installed)}`, { checkout });
    }
    if (testCommand) {
      const baseline = await this.step(testCommand, checkout.path, input.signal);
      if (!baseline.ok) return fail(`Baseline tests already fail on the base branch, so the issue was skipped: ${tail(baseline)}`, { checkout });
    }

    logger.info("Starting Tirion fix", { issueKey: issue.key, rule: issue.rule, attempt: input.attempt, branch });
    const result = await this.options.tirion.run({
      prompt: promptFor(issue, input.attempt, testCommand || undefined),
      cwd: checkout.path,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (result.status === "retryable") {
      return { status: "retryable", issueKey: issue.key, branch, checkout, reason: result.reason ?? "Tirion asked for a retry" };
    }
    if (result.status === "failed") return fail(result.reason ?? "Tirion failed", { checkout });

    const changedFiles = await this.options.checkouts.changedFiles(checkout.path);
    if (changedFiles.length === 0) return fail("Tirion finished without changing any file", { checkout });
    const maxFiles = this.options.maxChangedFiles ?? 8;
    if (changedFiles.length > maxFiles) {
      return fail(`Tirion changed ${changedFiles.length} files (limit ${maxFiles}): ${changedFiles.slice(0, 5).join(", ")}`, { checkout, changedFiles });
    }
    if (testCommand) {
      const after = await this.step(testCommand, checkout.path, input.signal);
      if (!after.ok) return fail(`Tests failed after the fix: ${tail(after)}`, { checkout, changedFiles });
    }

    try {
      await this.options.checkouts.commitAll(checkout.path, `fix(${issue.rule}): resolve SonarQube issue ${issue.key}`);
      await this.options.checkouts.push(checkout.path, branch);
    } catch (error) {
      return fail(`Commit or push failed: ${error instanceof Error ? error.message : String(error)}`, { checkout, changedFiles });
    }

    const opened = await this.options.github.openPullRequest({
      branch,
      title: `Fix ${issue.rule} (${issue.key})`,
      body: [
        "Automated Night Janitor fix.",
        "",
        `- SonarQube issue: \`${issue.key}\``,
        `- Rule: \`${issue.rule}\``,
        `- File: \`${sourceFile(issue)}\``,
        `- Changed files: ${changedFiles.map((file) => `\`${file}\``).join(", ")}`,
        `- Local tests: ${testCommand ? "passed before and after the change" : "not configured"}`,
        "",
        "The change was written by Tirion. It is merged only if SonarQube's Quality Gate passes for this pull request.",
      ].join("\n"),
    });
    if (opened.pullRequest.state !== "open") {
      return fail(`Existing pull request #${opened.pullRequest.number} is ${opened.pullRequest.state}`, { checkout, pullRequest: opened.pullRequest });
    }
    return {
      status: opened.created ? "opened" : "existing",
      issueKey: issue.key,
      branch,
      checkout,
      changedFiles,
      pullRequest: opened.pullRequest,
    };
  }
}
