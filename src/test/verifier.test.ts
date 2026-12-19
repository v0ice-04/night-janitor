import { test, describe, vi, beforeEach, afterEach, expect } from "vitest";
import assert from "node:assert/strict";
import { VerifierAgent } from "../agents/verifier.js";
import type { VerifyInput, VerificationResult } from "../agents/verifier.js";
import type { PullRequest } from "../github.js";
import type { QualityGateStatus } from "../sonarqube.js";

function createMockPullRequest(): PullRequest {
  return { number: 42, title: "Fix", state: "open", html_url: "https://github.com/test/repo/pull/42", head: { ref: "branch", sha: "abc" }, base: { ref: "main" } };
}

describe("VerifierAgent", () => {
  const mockGithub = {
    countMergedSince: vi.fn(),
    mergePullRequest: vi.fn(),
    closeWithComment: vi.fn(),
  };
  const mockSonarqube = {
    getPullRequestQualityGate: vi.fn(),
  };
  const mockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGithub.countMergedSince.mockReset();
    mockGithub.mergePullRequest.mockReset();
    mockGithub.closeWithComment.mockReset();
    mockSonarqube.getPullRequestQualityGate.mockReset();
  });

  test("returns dry_run when dryRun is true and gate is OK", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
    });

    const gate: QualityGateStatus = { status: "OK", conditions: [] };
    mockSonarqube.getPullRequestQualityGate.mockResolvedValue(gate);

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
      dryRun: true,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "dry_run");
    assert.equal(result.qualityGate?.status, "OK");
    expect(mockGithub.countMergedSince).not.toHaveBeenCalled();
    expect(mockGithub.mergePullRequest).not.toHaveBeenCalled();
  });

  test("merges PR when gate is OK and under merge limit", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
    });

    const gate: QualityGateStatus = { status: "OK", conditions: [] };
    mockSonarqube.getPullRequestQualityGate.mockResolvedValue(gate);
    mockGithub.countMergedSince.mockResolvedValue(2);
    mockGithub.mergePullRequest.mockResolvedValue({ status: "merged", pullRequest: createMockPullRequest(), sha: "merge-sha" });

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "merged");
    assert.equal(result.qualityGate?.status, "OK");
    expect(mockGithub.countMergedSince).toHaveBeenCalled();
    expect(mockGithub.mergePullRequest).toHaveBeenCalled();
  });

  test("returns merge_limit_reached when daily limit exceeded", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
    });

    const gate: QualityGateStatus = { status: "OK", conditions: [] };
    mockSonarqube.getPullRequestQualityGate.mockResolvedValue(gate);
    mockGithub.countMergedSince.mockResolvedValue(5);

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "merge_limit_reached");
    expect(mockGithub.closeWithComment).toHaveBeenCalled();
    expect(mockGithub.mergePullRequest).not.toHaveBeenCalled();
  });

  test("returns quality_gate_failed when gate status is ERROR", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
    });

    const gate: QualityGateStatus = {
      status: "ERROR",
      conditions: [{ metricKey: "coverage", status: "ERROR", comparator: "LT", errorThreshold: "80", actualValue: "75" }],
    };
    mockSonarqube.getPullRequestQualityGate.mockResolvedValue(gate);

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "quality_gate_failed");
    assert.ok(result.qualityGate?.conditions[0].metricKey === "coverage");
    expect(mockGithub.closeWithComment).toHaveBeenCalled();
  });

  test("returns quality_gate_failed when gate status is WARN", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
    });

    const gate: QualityGateStatus = {
      status: "WARN",
      conditions: [{ metricKey: "duplicated_lines_density", status: "WARN", comparator: "GT", errorThreshold: "3", actualValue: "5" }],
    };
    mockSonarqube.getPullRequestQualityGate.mockResolvedValue(gate);

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "quality_gate_failed");
    expect(mockGithub.closeWithComment).toHaveBeenCalled();
  });

  test("retries when quality gate not ready (throws)", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
      pollIntervalMs: 10,
      timeoutMs: 100,
    });

    const gate: QualityGateStatus = { status: "OK", conditions: [] };
    mockSonarqube.getPullRequestQualityGate
      .mockRejectedValueOnce(new Error("Not found"))
      .mockResolvedValueOnce(gate);
    mockGithub.countMergedSince.mockResolvedValue(0);
    mockGithub.mergePullRequest.mockResolvedValue({ status: "merged", pullRequest: createMockPullRequest(), sha: "merge-sha" });

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "merged");
    assert.equal(mockSonarqube.getPullRequestQualityGate.mock.calls.length, 2);
  });

  test("times out when quality gate never ready", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
      pollIntervalMs: 10,
      timeoutMs: 50,
    });

    mockSonarqube.getPullRequestQualityGate.mockRejectedValue(new Error("Not found"));

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "quality_gate_failed");
    assert.ok(result.reason?.includes("timed out"));
    expect(mockGithub.closeWithComment).toHaveBeenCalled();
  });

  test("returns already_merged when PR already merged", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
    });

    const gate: QualityGateStatus = { status: "OK", conditions: [] };
    mockSonarqube.getPullRequestQualityGate.mockResolvedValue(gate);
    mockGithub.countMergedSince.mockResolvedValue(0);
    mockGithub.mergePullRequest.mockResolvedValue({ status: "already_merged", pullRequest: createMockPullRequest() });

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "already_merged");
  });

  test("respects abort signal", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
      pollIntervalMs: 1000,
      timeoutMs: 10000,
    });

    const gate: QualityGateStatus = { status: "OK", conditions: [] };
    mockSonarqube.getPullRequestQualityGate.mockResolvedValue(gate);

    const abortController = new AbortController();
    abortController.abort();

    const input: VerifyInput = {
      pullRequest: createMockPullRequest(),
      maxMergesPerDay: 5,
      signal: abortController.signal,
    };

    const result = await agent.verify(input);

    assert.equal(result.status, "quality_gate_failed");
    assert.ok(result.reason?.includes("interrupted"));
    expect(mockGithub.closeWithComment).toHaveBeenCalled();
  });

  test("passes expectedHeadSha to mergePullRequest", async () => {
    const agent = new VerifierAgent({
      github: mockGithub,
      sonarqube: mockSonarqube,
      logger: mockLogger,
    });

    const gate: QualityGateStatus = { status: "OK", conditions: [] };
    mockSonarqube.getPullRequestQualityGate.mockResolvedValue(gate);
    mockGithub.countMergedSince.mockResolvedValue(0);
    mockGithub.mergePullRequest.mockResolvedValue({ status: "merged", pullRequest: createMockPullRequest(), sha: "merge-sha" });

    const input: VerifyInput = {
      pullRequest: { number: 42, title: "Fix", state: "open", html_url: "https://github.com/test/repo/pull/42", head: { ref: "branch", sha: "abc123" }, base: { ref: "main" } },
      maxMergesPerDay: 5,
    };

    await agent.verify(input);

    const mergeCall = mockGithub.mergePullRequest.mock.calls[0][1];
    assert.equal(mergeCall.expectedHeadSha, "abc123");
  });
});