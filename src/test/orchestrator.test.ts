import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CheckpointStore } from "../checkpoint.js";
import { NightJanitorOrchestrator, type NightJanitorState } from "../orchestrator.js";
import type { SonarIssue } from "../sonarqube.js";

function createMocks() {
  return {
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    sonarqube: {
      fetchOpenIssues: vi.fn<() => Promise<SonarIssue[]>>(),
    },
    github: {
      countMergedSince: vi.fn<() => Promise<number>>(),
    },
    planner: {
      fixIssue: vi.fn(),
    },
    verifier: {
      verify: vi.fn(),
    },
  };
}

function createConfig(dryRun: boolean) {
  return {
    githubToken: "test-token",
    githubOwner: "test-owner",
    githubRepo: "test-repo",
    sonarqubeUrl: "https://sonarcloud.io",
    sonarqubeToken: "sonar-token",
    sonarqubeProjectKey: "test-project",
    cycleMinutes: 15,
    runHours: 8,
    dryRun,
    maxMergesPerDay: 5,
    qualityGatePollSeconds: 30,
    qualityGateTimeoutMinutes: 15,
    tirionCommand: "tirion",
  };
}

describe("NightJanitorOrchestrator", () => {
  let tempDir: string;
  let currentTimeMs: number;
  let sleepCalls: number[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "nj-orch-"));
    currentTimeMs = new Date("2026-01-02T00:00:00.000Z").getTime();
    sleepCalls = [];
  });

  afterEach(() => {
    vi.clearAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function buildOrchestrator(mocks: ReturnType<typeof createMocks>, dryRun = true) {
    const checkpoint = new CheckpointStore<NightJanitorState>(join(tempDir, "checkpoint.json"));
    return new NightJanitorOrchestrator({
      config: createConfig(dryRun),
      sonarqube: mocks.sonarqube as never,
      github: mocks.github as never,
      planner: mocks.planner as never,
      verifier: mocks.verifier as never,
      logger: mocks.logger as never,
      checkpoint,
      reportDirectory: join(tempDir, "runs"),
      now: () => new Date(currentTimeMs),
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
        currentTimeMs += ms;
      },
    });
  }

  test("resumes from checkpoint and increments cycle", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const orchestrator = buildOrchestrator(mocks, true);

    const result = await orchestrator.run();

    assert.equal(result.state.cycle, 1);
    assert.equal(result.state.cycles.length, 1);
    assert.equal(result.state.cycles[0]?.status, "dry_run");
  });

  test("dry run creates issues with observed status", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([
      {
        key: "SONAR-1",
        rule: "typescript:S100",
        component: "src/a.ts",
        severity: "MAJOR",
        status: "OPEN",
        message: "Issue 1",
      },
      {
        key: "SONAR-2",
        rule: "typescript:S200",
        component: "src/b.ts",
        severity: "MINOR",
        status: "OPEN",
        message: "Issue 2",
      },
    ]);
    const orchestrator = buildOrchestrator(mocks, true);

    const result = await orchestrator.run();

    assert.equal(result.state.cycles[0]?.issuesFound, 2);
    assert.equal(Object.keys(result.state.issues).length, 2);
    assert.equal(result.state.issues["SONAR-1"]?.status, "observed");
    assert.equal(result.state.issues["SONAR-2"]?.status, "observed");
  });

  test("stops when deadline reached", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const checkpoint = new CheckpointStore<NightJanitorState>(join(tempDir, "checkpoint.json"));
    checkpoint.save({
      startedAt: "2026-01-02T00:00:00.000Z",
      cycle: 0,
      attempts: {},
      issues: {},
      cycles: [],
      recoveries: [],
      heartbeats: [],
      crashes: 0,
      restarts: 0,
    });
    currentTimeMs = new Date("2026-01-02T09:00:00.000Z").getTime();

    const orchestrator = new NightJanitorOrchestrator({
      config: createConfig(true),
      sonarqube: mocks.sonarqube as never,
      github: mocks.github as never,
      planner: mocks.planner as never,
      verifier: mocks.verifier as never,
      logger: mocks.logger as never,
      checkpoint,
      reportDirectory: join(tempDir, "runs"),
      now: () => new Date(currentTimeMs),
      sleep: async () => {},
    });

    const result = await orchestrator.run();
    assert.equal(result.state.cycle, 0);
  });

  test("processes single issue in non-dry-run mode", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([
      {
        key: "SONAR-1",
        rule: "typescript:S100",
        component: "src/a.ts",
        severity: "MAJOR",
        status: "OPEN",
        message: "Issue 1",
      },
    ]);
    mocks.github.countMergedSince.mockResolvedValue(0);
    mocks.planner.fixIssue.mockResolvedValue({
      status: "opened",
      issueKey: "SONAR-1",
      pullRequest: {
        number: 42,
        title: "Fix",
        state: "open",
        html_url: "https://github.com/test/repo/pull/42",
        head: { ref: "branch", sha: "abc" },
        base: { ref: "main" },
      },
    });
    mocks.verifier.verify.mockResolvedValue({
      status: "merged",
      pullRequestNumber: 42,
    });

    const orchestrator = buildOrchestrator(mocks, false);
    const result = await orchestrator.run();

    expect(mocks.planner.fixIssue).toHaveBeenCalled();
    expect(mocks.verifier.verify).toHaveBeenCalled();
    assert.equal(result.state.issues["SONAR-1"]?.status, "merged");
    assert.ok(sleepCalls.length > 0);
  });
});
