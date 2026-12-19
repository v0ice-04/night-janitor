import { test, describe, vi, beforeEach, afterEach, expect } from "vitest";
import assert from "node:assert/strict";
import { PlannerFixerAgent } from "../agents/planner-fixer.js";
import type { FixIssueInput, FixIssueResult } from "../agents/planner-fixer.js";
import type { SonarIssue } from "../sonarqube.js";
import type { PullRequest, Checkout } from "../github.js";

describe("PlannerFixerAgent", () => {
  const mockTirion = {
    run: vi.fn(),
  };
  const mockCheckouts = {
    prepare: vi.fn(),
  };
  const mockGithub = {
    openPullRequest: vi.fn(),
  };
  const mockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockTirion.run.mockReset();
    mockCheckouts.prepare.mockReset();
    mockGithub.openPullRequest.mockReset();
  });

  test("dryRun returns dry_run status without calling tirion", async () => {
    const agent = new PlannerFixerAgent({
      tirion: mockTirion,
      checkouts: mockCheckouts,
      github: mockGithub,
      logger: mockLogger,
    });

    const input: FixIssueInput = {
      issue: { key: "SONAR-1", rule: "typescript:S100", component: "src/a.ts", severity: "MAJOR", status: "OPEN", message: "Issue" },
      attempt: 1,
      dryRun: true,
    };

    const result = await agent.fixIssue(input);

    assert.equal(result.status, "dry_run");
    assert.equal(result.issueKey, "SONAR-1");
    expect(mockTirion.run).not.toHaveBeenCalled();
    expect(mockCheckouts.prepare).not.toHaveBeenCalled();
  });

  test("returns retryable when tirion returns retryable", async () => {
    const agent = new PlannerFixerAgent({
      tirion: mockTirion,
      checkouts: mockCheckouts,
      github: mockGithub,
      logger: mockLogger,
    });

    mockCheckouts.prepare.mockResolvedValue({ path: "/tmp/checkout", branch: "night-janitor/sonar-1" });
    mockTirion.run.mockResolvedValue({ status: "retryable", exitCode: 75, stdout: "", stderr: "Tirion requested retry", reason: "Tirion requested a retry (exit 75)" });

    const input: FixIssueInput = {
      issue: { key: "SONAR-1", rule: "typescript:S100", component: "src/a.ts", severity: "MAJOR", status: "OPEN", message: "Issue" },
      attempt: 1,
    };

    const result = await agent.fixIssue(input);

    assert.equal(result.status, "retryable");
    assert.equal(result.reason, "Tirion requested a retry (exit 75)");
    expect(mockCheckouts.prepare).toHaveBeenCalled();
    expect(mockTirion.run).toHaveBeenCalled();
  });

  test("returns failed when tirion fails", async () => {
    const agent = new PlannerFixerAgent({
      tirion: mockTirion,
      checkouts: mockCheckouts,
      github: mockGithub,
      logger: mockLogger,
    });

    mockCheckouts.prepare.mockResolvedValue({ path: "/tmp/checkout", branch: "night-janitor/sonar-1" });
    mockTirion.run.mockResolvedValue({ status: "failed", exitCode: 1, stdout: "", stderr: "Error", reason: "Tirion failed" });

    const input: FixIssueInput = {
      issue: { key: "SONAR-1", rule: "typescript:S100", component: "src/a.ts", severity: "MAJOR", status: "OPEN", message: "Issue" },
      attempt: 1,
    };

    const result = await agent.fixIssue(input);

    assert.equal(result.status, "failed");
    assert.equal(result.reason, "Tirion failed");
  });

  test("opens PR when tirion succeeds", async () => {
    const agent = new PlannerFixerAgent({
      tirion: mockTirion,
      checkouts: mockCheckouts,
      github: mockGithub,
      logger: mockLogger,
    });

    mockCheckouts.prepare.mockResolvedValue({ path: "/tmp/checkout", branch: "night-janitor/sonar-1" });
    mockTirion.run.mockResolvedValue({ status: "succeeded", exitCode: 0, stdout: "{}", stderr: "" });
    mockGithub.openPullRequest.mockResolvedValue({
      pullRequest: { number: 42, title: "Fix", state: "open", html_url: "https://github.com/test/repo/pull/42", head: { ref: "night-janitor/sonar-1", sha: "abc" }, base: { ref: "main" } },
      created: true,
    });

    const input: FixIssueInput = {
      issue: { key: "SONAR-1", rule: "typescript:S100", component: "src/a.ts", severity: "MAJOR", status: "OPEN", message: "Issue" },
      attempt: 1,
    };

    const result = await agent.fixIssue(input);

    assert.equal(result.status, "opened");
    assert.equal(result.pullRequest?.number, 42);
    expect(mockGithub.openPullRequest).toHaveBeenCalled();
  });

  test("returns existing when PR already exists", async () => {
    const agent = new PlannerFixerAgent({
      tirion: mockTirion,
      checkouts: mockCheckouts,
      github: mockGithub,
      logger: mockLogger,
    });

    mockCheckouts.prepare.mockResolvedValue({ path: "/tmp/checkout", branch: "night-janitor/sonar-1" });
    mockTirion.run.mockResolvedValue({ status: "succeeded", exitCode: 0, stdout: "{}", stderr: "" });
    mockGithub.openPullRequest.mockResolvedValue({
      pullRequest: { number: 42, title: "Fix", state: "open", html_url: "https://github.com/test/repo/pull/42", head: { ref: "night-janitor/sonar-1", sha: "abc" }, base: { ref: "main" } },
      created: false,
    });

    const input: FixIssueInput = {
      issue: { key: "SONAR-1", rule: "typescript:S100", component: "src/a.ts", severity: "MAJOR", status: "OPEN", message: "Issue" },
      attempt: 1,
    };

    const result = await agent.fixIssue(input);

    assert.equal(result.status, "existing");
  });

  test("returns failed when PR is not open", async () => {
    const agent = new PlannerFixerAgent({
      tirion: mockTirion,
      checkouts: mockCheckouts,
      github: mockGithub,
      logger: mockLogger,
    });

    mockCheckouts.prepare.mockResolvedValue({ path: "/tmp/checkout", branch: "night-janitor/sonar-1" });
    mockTirion.run.mockResolvedValue({ status: "succeeded", exitCode: 0, stdout: "{}", stderr: "" });
    mockGithub.openPullRequest.mockResolvedValue({
      pullRequest: { number: 42, title: "Fix", state: "closed", html_url: "https://github.com/test/repo/pull/42", head: { ref: "night-janitor/sonar-1", sha: "abc" }, base: { ref: "main" } },
      created: false,
    });

    const input: FixIssueInput = {
      issue: { key: "SONAR-1", rule: "typescript:S100", component: "src/a.ts", severity: "MAJOR", status: "OPEN", message: "Issue" },
      attempt: 1,
    };

    const result = await agent.fixIssue(input);

    assert.equal(result.status, "failed");
    assert.ok(result.reason?.includes("closed"));
  });

  test("passes signal to tirion run", async () => {
    const agent = new PlannerFixerAgent({
      tirion: mockTirion,
      checkouts: mockCheckouts,
      github: mockGithub,
      logger: mockLogger,
    });

    const abortController = new AbortController();
    mockCheckouts.prepare.mockResolvedValue({ path: "/tmp/checkout", branch: "night-janitor/sonar-1" });
    mockTirion.run.mockResolvedValue({ status: "succeeded", exitCode: 0, stdout: "{}", stderr: "" });
    mockGithub.openPullRequest.mockResolvedValue({
      pullRequest: { number: 42, title: "Fix", state: "open", html_url: "https://github.com/test/repo/pull/42", head: { ref: "night-janitor/sonar-1", sha: "abc" }, base: { ref: "main" } },
      created: true,
    });

    const input: FixIssueInput = {
      issue: { key: "SONAR-1", rule: "typescript:S100", component: "src/a.ts", severity: "MAJOR", status: "OPEN", message: "Issue" },
      attempt: 1,
      signal: abortController.signal,
    };

    await agent.fixIssue(input);

    expect(mockTirion.run).toHaveBeenCalled();
    const callArgs = mockTirion.run.mock.calls[0][0];
    assert.equal(callArgs.signal, abortController.signal);
  });
});