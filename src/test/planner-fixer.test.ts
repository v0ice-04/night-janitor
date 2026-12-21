import assert from "node:assert/strict";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { PlannerFixerAgent, branchFor, issueSlug, promptFor } from "../agents/planner-fixer.js";
import type { PullRequest } from "../github.js";
import type { SonarIssue } from "../sonarqube.js";
import type { CommandResult } from "../workspace.js";

const issue: SonarIssue = {
  key: "AaKNYCl6dFLeNZfjAKLp",
  rule: "typescript:S1854",
  component: "v0ice-04_devmoji:src/scripts/updater.ts",
  severity: "MAJOR",
  status: "OPEN",
  message: "Remove this useless assignment.",
  line: 12,
};

function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    title: "Fix",
    state: "open",
    html_url: "https://github.com/o/r/pull/7",
    head: { ref: "janitor/x-a1", sha: "abc" },
    base: { ref: "main" },
    ...overrides,
  };
}

const ok: CommandResult = { ok: true, exitCode: 0, signal: null, timedOut: false, output: "fine", durationMs: 1 };
const bad = (output: string): CommandResult => ({ ok: false, exitCode: 1, signal: null, timedOut: false, output, durationMs: 1 });

describe("PlannerFixerAgent", () => {
  const calls: string[] = [];
  const logger = { runId: "t", jsonlPath: "", textPath: "", debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const tirion = { run: vi.fn() };
  const checkouts = { prepare: vi.fn(), changedFiles: vi.fn(), commitAll: vi.fn(), push: vi.fn() };
  const github = { findOpenPullRequestForIssue: vi.fn(), openPullRequest: vi.fn() };
  const run = vi.fn();

  function agent(options: { installCommand?: string; testCommand?: string; maxChangedFiles?: number } = {}) {
    return new PlannerFixerAgent({
      tirion,
      checkouts,
      github,
      logger,
      run,
      installCommand: "npm install",
      testCommand: "npm test",
      ...options,
    });
  }

  beforeEach(() => {
    calls.length = 0;
    vi.resetAllMocks();
    run.mockImplementation(async (command: string) => {
      calls.push(command);
      return ok;
    });
    github.findOpenPullRequestForIssue.mockResolvedValue(undefined);
    checkouts.prepare.mockResolvedValue({ path: "/tmp/checkout", branch: "janitor/x-a1" });
    checkouts.changedFiles.mockResolvedValue(["src/scripts/updater.ts"]);
    checkouts.commitAll.mockImplementation(async () => { calls.push("commit"); });
    checkouts.push.mockImplementation(async () => { calls.push("push"); });
    tirion.run.mockImplementation(async () => {
      calls.push("tirion");
      return { status: "succeeded", exitCode: 0, stdout: "", stderr: "" };
    });
    github.openPullRequest.mockImplementation(async () => {
      calls.push("open-pr");
      return { pullRequest: pullRequest(), created: true };
    });
  });

  test("branch names carry the issue and the attempt", () => {
    assert.equal(issueSlug(issue), "aaknycl6dflenzfjaklp");
    assert.equal(branchFor(issue, 2), "janitor/aaknycl6dflenzfjaklp-a2");
    assert.equal(branchFor({ ...issue, key: "!!!" }), "janitor/issue-a1");
  });

  test("the prompt names the issue and forbids git, installs and the network", () => {
    const prompt = promptFor(issue, 2, "npm test");
    assert.match(prompt, /Issue key: AaKNYCl6dFLeNZfjAKLp/);
    assert.match(prompt, /File: src\/scripts\/updater\.ts/);
    assert.match(prompt, /Line: 12/);
    assert.match(prompt, /Do not run git commit, git push/);
    assert.match(prompt, /Do not install or update anything/);
    assert.match(prompt, /npm test/);
    assert.match(promptFor({ ...issue, textRange: { startLine: 3, endLine: 5 }, line: undefined } as SonarIssue, 1, undefined), /Line: 3 to 5/);
    assert.match(promptFor(issue, 1, undefined), /No test command is configured/);
  });

  test("dry run does nothing", async () => {
    const result = await agent().fixIssue({ issue, attempt: 1, dryRun: true });
    assert.equal(result.status, "dry_run");
    expect(github.findOpenPullRequestForIssue).not.toHaveBeenCalled();
    expect(tirion.run).not.toHaveBeenCalled();
  });

  test("reuses an open pull request after a restart without running Tirion again", async () => {
    github.findOpenPullRequestForIssue.mockResolvedValue(pullRequest({ head: { ref: "janitor/aaknycl6dflenzfjaklp-a1", sha: "s" } }));
    const result = await agent().fixIssue({ issue, attempt: 2 });
    assert.equal(result.status, "existing");
    assert.equal(result.pullRequest?.number, 7);
    assert.equal(result.branch, "janitor/aaknycl6dflenzfjaklp-a1");
    expect(checkouts.prepare).not.toHaveBeenCalled();
    expect(tirion.run).not.toHaveBeenCalled();
  });

  test("runs install, baseline tests, Tirion, tests, commit, push and the pull request in that order", async () => {
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "opened");
    assert.deepEqual(calls, ["npm install", "npm test", "tirion", "npm test", "commit", "push", "open-pr"]);
    assert.deepEqual(result.changedFiles, ["src/scripts/updater.ts"]);
    const prompt = tirion.run.mock.calls[0]?.[0].prompt as string;
    assert.match(prompt, /Issue key/);
    expect(checkouts.push).toHaveBeenCalledWith("/tmp/checkout", "janitor/aaknycl6dflenzfjaklp-a1");
    expect(github.openPullRequest.mock.calls[0]?.[0].body).toContain("src/scripts/updater.ts");
  });

  test("skips install and tests when no commands are configured", async () => {
    const result = await agent({ installCommand: "", testCommand: "" }).fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "opened");
    assert.deepEqual(calls, ["tirion", "commit", "push", "open-pr"]);
  });

  test("fails without running Tirion when the install fails", async () => {
    run.mockResolvedValueOnce(bad("ERESOLVE could not resolve"));
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /Dependency install failed.*ERESOLVE/s);
    expect(tirion.run).not.toHaveBeenCalled();
  });

  test("fails without running Tirion when the baseline tests already fail", async () => {
    run.mockResolvedValueOnce(ok).mockResolvedValueOnce(bad("3 failing"));
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /Baseline tests already fail/);
    expect(tirion.run).not.toHaveBeenCalled();
  });

  test("passes a retryable Tirion result through", async () => {
    tirion.run.mockResolvedValue({ status: "retryable", exitCode: 75, stdout: "", stderr: "", reason: "provider lost" });
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "retryable");
    assert.equal(result.reason, "provider lost");
    expect(checkouts.push).not.toHaveBeenCalled();
  });

  test("fails when Tirion fails", async () => {
    tirion.run.mockResolvedValue({ status: "failed", exitCode: 1, stdout: "", stderr: "", reason: "incomplete after 11m" });
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "incomplete after 11m");
    expect(github.openPullRequest).not.toHaveBeenCalled();
  });

  test("fails when Tirion changed nothing", async () => {
    checkouts.changedFiles.mockResolvedValue([]);
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /without changing any file/);
  });

  test("rejects a fix that touches too many files", async () => {
    checkouts.changedFiles.mockResolvedValue(["a", "b", "c"]);
    const result = await agent({ maxChangedFiles: 2 }).fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /changed 3 files \(limit 2\)/);
    expect(checkouts.commitAll).not.toHaveBeenCalled();
  });

  test("does not commit or push when the tests fail after the fix", async () => {
    run.mockResolvedValueOnce(ok).mockResolvedValueOnce(ok).mockResolvedValueOnce(bad("1 failing after fix"));
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /Tests failed after the fix.*1 failing/s);
    expect(checkouts.commitAll).not.toHaveBeenCalled();
    expect(checkouts.push).not.toHaveBeenCalled();
  });

  test("never calls the pull request API when the push fails", async () => {
    checkouts.push.mockRejectedValue(new Error("git push failed: permission denied"));
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /Commit or push failed.*permission denied/);
    expect(github.openPullRequest).not.toHaveBeenCalled();
  });

  test("fails when GitHub returns a pull request that is not open", async () => {
    github.openPullRequest.mockResolvedValue({ pullRequest: pullRequest({ state: "closed" }), created: false });
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /is closed/);
  });

  test("reports existing when the pull request already existed at creation time", async () => {
    github.openPullRequest.mockResolvedValue({ pullRequest: pullRequest(), created: false });
    const result = await agent().fixIssue({ issue, attempt: 1 });
    assert.equal(result.status, "existing");
  });

  test("passes the abort signal to Tirion and to the commands", async () => {
    const controller = new AbortController();
    await agent().fixIssue({ issue, attempt: 1, signal: controller.signal });
    assert.equal(tirion.run.mock.calls[0]?.[0].signal, controller.signal);
    assert.equal(run.mock.calls[0]?.[1].signal, controller.signal);
  });
});
