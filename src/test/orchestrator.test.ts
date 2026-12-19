import { test, describe, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointStore } from "../checkpoint.js";
import type { NightJanitorState } from "../orchestrator.js";
import type { SonarIssue } from "../sonarqube.js";

// Mock dependencies
const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

const mockSonarqube = {
  fetchOpenIssues: vi.fn(),
};

const mockGithub = {
  countMergedSince: vi.fn(),
};

const mockPlanner = {
  fixIssue: vi.fn(),
};

const mockVerifier = {
  verify: vi.fn(),
};

const mockNow = () => new Date("2026-01-02T00:00:00.000Z");

describe("NightJanitorOrchestrator", () => {
  let testDirectory: string;
  let orchestrator: any;
  let sleepCalls: number[];

  beforeEach(async () => {
    vi.resetModules();
    const { NightJanitorOrchestrator } = await import("../orchestrator.js");
    
    sleepCalls = [];
    const sleep = async (ms: number) => {
      sleepCalls.push(ms);
    };

    const checkpointPath = join(tmpdir(), `night-janitor-test-${Date.now()}.json`);
    const checkpoint = new CheckpointStore<NightJanitorState>(checkpointPath);
    
    orchestrator = new NightJanitorOrchestrator({
      config: {
        githubToken: "test-token",
        githubOwner: "test-owner",
        githubRepo: "test-repo",
        sonarqubeUrl: "https://sonarcloud.io",
        sonarqubeToken: "sonar-token",
        sonarqubeProjectKey: "test-project",
        cycleMinutes: 15,
        runHours: 8,
        dryRun: true,
        maxMergesPerDay: 5,
        qualityGatePollSeconds: 30,
        qualityGateTimeoutMinutes: 15,
        tirionCommand: "tirion",
      },
      sonarqube: mockSonarqube,
      github: mockGithub,
      planner: mockPlanner,
      verifier: mockVerifier,
      logger: mockLogger,
      checkpoint,
      now: mockNow,
      sleep,
    });
  });

  afterEach(async () => {
    vi.clearAllMocks();
  });

  test("resumes from checkpoint and increments cycle", async () => {
    mockSonarqube.fetchOpenIssues.mockResolvedValue([]);
    
    const result = await orchestrator.run();
    
    assert.equal(result.state.cycle, 1);
    assert.equal(result.state.cycles.length, 1);
    assert.equal(result.state.cycles[0].status, "dry_run");
  });

  test("dry run creates issues with observed status", async () => {
    const issues: SonarIssue[] = [
      { key: "SONAR-1", rule: "typescript:S100", component: "src/a.ts", severity: "MAJOR", status: "OPEN", message: "Issue 1" },
      { key: "SONAR-2", rule: "typescript:S200", component: "src/b.ts", severity: "MINOR", status: "OPEN", message: "Issue 2" },
    ];
    mockSonarqube.fetchOpenIssues.mockResolvedValue(issues);
    
    const result = await orchestrator.run();
    
    assert.equal(result.state.cycles[0].issuesFound, 2);
    assert.equal(Object.keys(result.state.issues).length, 2);
    assert.equal(result.state.issues["SONAR-1"].status, "observed");
    assert.equal(result.state.issues["SONAR-2"].status, "observed");
  });

  test("stops when deadline reached", async () => {
    mockSonarqube.fetchOpenIssues.mockResolvedValue([]);
    const mockNowLate = () => new Date("2026-01-02T09:00:00.000Z"); // Past 8-hour deadline from midnight start
    
    const { NightJanitorOrchestrator } = await import("../orchestrator.js");
    const checkpoint = new CheckpointStore<NightJanitorState>(join(tmpdir(), `test-${Date.now()}.json`));
    // Create a checkpoint with startedAt at midnight (8 hours ago)
    checkpoint.save({
      startedAt: "2026-01-02T00:00:00.000Z",
      cycle: 0,
      attempts: {},
      issues: {},
      cycles: [],
      recoveries: [],
    });
    
    const lateOrchestrator = new NightJanitorOrchestrator({
      config: {
        githubToken: "test-token",
        githubOwner: "test-owner",
        githubRepo: "test-repo",
        sonarqubeUrl: "https://sonarcloud.io",
        sonarqubeToken: "sonar-token",
        sonarqubeProjectKey: "test-project",
        cycleMinutes: 15,
        runHours: 8,
        dryRun: true,
        maxMergesPerDay: 5,
        qualityGatePollSeconds: 30,
        qualityGateTimeoutMinutes: 15,
        tirionCommand: "tirion",
      },
      sonarqube: mockSonarqube,
      github: mockGithub,
      planner: mockPlanner,
      verifier: mockVerifier,
      logger: mockLogger,
      checkpoint,
      now: mockNowLate,
      sleep: async () => {},
    });
    
    const result = await lateOrchestrator.run();
    assert.equal(result.state.cycle, 0); // Should not start a cycle past deadline
  });
});