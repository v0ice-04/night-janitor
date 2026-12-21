import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CheckpointStore } from "../checkpoint.js";
import type { AppConfig } from "../config.js";
import { NightJanitorOrchestrator, type NightJanitorState } from "../orchestrator.js";
import type { SonarIssue } from "../sonarqube.js";

const START = "2026-01-02T00:00:00.000Z";

function createMocks() {
  return {
    logger: { runId: "t", jsonlPath: "", textPath: "", info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    sonarqube: { fetchOpenIssues: vi.fn<() => Promise<SonarIssue[]>>() },
    planner: { fixIssue: vi.fn() },
    verifier: { verify: vi.fn() },
  };
}

function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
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
    installCommand: "",
    testCommand: "",
    tirionPassthroughEnv: [],
    exitWhenIdle: false,
    ...overrides,
  };
}

function issue(key: string, extra: Partial<SonarIssue> = {}): SonarIssue {
  return { key, rule: "typescript:S100", component: `p:src/${key}.ts`, severity: "MAJOR", status: "OPEN", message: key, ...extra };
}

function pullRequest(number: number) {
  return { number, title: "Fix", state: "open", html_url: `https://github.com/t/r/pull/${number}`, head: { ref: "b", sha: "abc" }, base: { ref: "main" } };
}

function savedState(overrides: Partial<NightJanitorState> = {}): NightJanitorState {
  return { startedAt: START, cycle: 2, attempts: {}, issues: {}, cycles: [], recoveries: [], heartbeats: [], crashes: 0, restarts: 0, ...overrides };
}

describe("NightJanitorOrchestrator", () => {
  let tempDir: string;
  let currentTimeMs: number;
  let sleepCalls: number[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "nj-orch-"));
    currentTimeMs = new Date(START).getTime();
    sleepCalls = [];
  });
  afterEach(() => {
    vi.clearAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const checkpointPath = () => join(tempDir, "state", "checkpoint.json");

  function build(mocks: ReturnType<typeof createMocks>, config: Partial<AppConfig> = {}) {
    const checkpoint = new CheckpointStore<NightJanitorState>(checkpointPath());
    const orchestrator = new NightJanitorOrchestrator({
      config: createConfig(config),
      sonarqube: mocks.sonarqube,
      planner: mocks.planner,
      verifier: mocks.verifier,
      logger: mocks.logger,
      checkpoint,
      reportDirectory: join(tempDir, "runs"),
      now: () => new Date(currentTimeMs),
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
        currentTimeMs += ms;
      },
    });
    return { orchestrator, checkpoint };
  }

  const summaryOf = () => {
    const file = readdirSync(join(tempDir, "runs")).find((name) => name.startsWith("run-summary-"))!;
    return JSON.parse(readFileSync(join(tempDir, "runs", file), "utf8"));
  };

  test("a dry run observes issues in one cycle without touching anything", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([issue("A"), issue("B")]);
    const result = await build(mocks).orchestrator.run();
    assert.equal(result.state.cycle, 1);
    assert.equal(result.state.cycles[0]?.status, "dry_run");
    assert.equal(result.state.cycles[0]?.issuesFound, 2);
    assert.equal(result.state.issues["A"]?.status, "observed");
    expect(mocks.planner.fixIssue).not.toHaveBeenCalled();
    assert.equal(result.completed, true);
    assert.equal(summaryOf().dryRun, true);
  });

  test("a finished run archives its checkpoint so the next start is fresh", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const { orchestrator } = build(mocks);
    const result = await orchestrator.run();
    assert.equal(result.completed, true);
    assert.equal(existsSync(checkpointPath()), false);
    assert.equal(readdirSync(join(tempDir, "state", "archive")).length, 1);
    assert.equal(summaryOf().completed, true);
    assert.ok(existsSync(result.reportPath));
  });

  test("a restart after a crash is counted as a crash and listed as a recovery", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const { orchestrator, checkpoint } = build(mocks);
    checkpoint.save(savedState({ status: "running", cycles: [{ number: 2, startedAt: START, status: "running", issuesFound: 0, mergedPrs: 0 }] }));
    currentTimeMs += 60 * 60_000;

    const result = await orchestrator.run();
    assert.equal(result.state.crashes, 1);
    assert.equal(result.state.restarts, 1);
    assert.equal(result.state.recoveries.length, 1);
    assert.equal(result.state.cycles[0]?.status, "interrupted");
    assert.equal(result.state.cycle, 3);
    assert.equal(result.state.cycles[1]?.recoveredFromCrash, true);
    assert.equal(summaryOf().crashes, 1);
  });

  test("a checkpoint from an older version without a status counts as a crash", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const { orchestrator, checkpoint } = build(mocks);
    checkpoint.save(savedState());
    currentTimeMs += 30 * 60_000;
    assert.equal((await orchestrator.run()).state.crashes, 1);
  });

  test("a restart after a clean stop is a restart, not a crash", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const { orchestrator, checkpoint } = build(mocks);
    checkpoint.save(savedState({ status: "stopped" }));
    currentTimeMs += 30 * 60_000;
    const result = await orchestrator.run();
    assert.equal(result.state.crashes, 0);
    assert.equal(result.state.restarts, 1);
    assert.equal(result.state.recoveries.length, 0);
  });

  test("a saved run whose window already ended is archived and a fresh run starts", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const { orchestrator, checkpoint } = build(mocks);
    checkpoint.save(savedState({ status: "running", crashes: 3, restarts: 3 }));
    currentTimeMs = new Date("2026-01-02T09:00:00.000Z").getTime();

    const result = await orchestrator.run();
    assert.equal(result.state.startedAt, "2026-01-02T09:00:00.000Z");
    assert.equal(result.state.crashes, 0);
    assert.equal(result.state.restarts, 0);
    assert.ok(readdirSync(join(tempDir, "state", "archive")).length >= 1);
  });

  test("a completed checkpoint is never replayed", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const { orchestrator, checkpoint } = build(mocks);
    checkpoint.save(savedState({ status: "completed" }));
    currentTimeMs += 60_000;
    const result = await orchestrator.run();
    assert.equal(result.state.restarts, 0);
    assert.equal(result.state.startedAt, new Date(currentTimeMs).toISOString());
  });

  test("a live run fixes, verifies and merges one issue per cycle until the window ends", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([issue("A")]);
    mocks.planner.fixIssue.mockResolvedValue({ status: "opened", issueKey: "A", branch: "janitor/a-a1", pullRequest: pullRequest(42) });
    mocks.verifier.verify.mockResolvedValue({ status: "merged", qualityGate: { status: "OK", conditions: [] } });

    const result = await build(mocks, { dryRun: false, runHours: 1 }).orchestrator.run();
    expect(mocks.planner.fixIssue).toHaveBeenCalled();
    assert.equal(result.state.issues["A"]?.status, "merged");
    assert.equal(result.state.issues["A"]?.prNumber, 42);
    assert.ok(sleepCalls.length > 0);
    assert.equal(sleepCalls[0], 15 * 60_000);
    assert.equal(summaryOf().issuesFixed, 1);
  });

  test("records why a fix failed and counts it in the summary", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([issue("A")]);
    mocks.planner.fixIssue.mockResolvedValue({ status: "failed", issueKey: "A", branch: "b", reason: "Tests failed after the fix" });
    const result = await build(mocks, { dryRun: false, runHours: 0.3 }).orchestrator.run();
    assert.equal(result.state.issues["A"]?.status, "needs_attention");
    assert.equal(result.state.issues["A"]?.failureReason, "Tests failed after the fix");
    const summary = summaryOf();
    assert.equal(summary.issuesFixed, 0);
    assert.equal(summary.issuesFailed + summary.issuesSkipped, 1);
  });

  test("keeps the pull request status and reason when the quality gate fails", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([issue("A")]);
    mocks.planner.fixIssue.mockResolvedValue({ status: "opened", issueKey: "A", branch: "b", pullRequest: pullRequest(5) });
    mocks.verifier.verify.mockResolvedValue({ status: "quality_gate_failed", qualityGate: { status: "ERROR", conditions: [] }, reason: "Quality Gate ERROR - coverage" });
    const result = await build(mocks, { dryRun: false, runHours: 0.2 }).orchestrator.run();
    assert.equal(result.state.issues["A"]?.status, "needs_attention");
    assert.equal(result.state.issues["A"]?.prNumber, 5);
    assert.match(result.state.issues["A"]?.qualityGateReason ?? "", /coverage/);
  });

  test("a thrown error while processing an issue becomes needs_attention and the run continues", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([issue("A")]);
    mocks.planner.fixIssue.mockRejectedValue(new Error("network down"));
    const result = await build(mocks, { dryRun: false, runHours: 0.2 }).orchestrator.run();
    assert.equal(result.state.issues["A"]?.failureReason, "network down");
    assert.equal(result.completed, true);
  });

  test("a failing SonarQube call fails the cycle but not the run", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockRejectedValue(new Error("HTTP 503"));
    const result = await build(mocks, { dryRun: false, runHours: 0.2 }).orchestrator.run();
    assert.ok(result.state.cycles.every((cycle) => cycle.status === "failed"));
    assert.match(result.state.cycles[0]?.note ?? "", /503/);
    assert.equal(result.completed, true);
  });

  test("rotates between issues instead of retrying one stubborn issue first, and gives up after three attempts each", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([issue("A", { effort: "1min" }), issue("B", { effort: "2min" })]);
    mocks.planner.fixIssue.mockResolvedValue({ status: "failed", issueKey: "x", branch: "b", reason: "nope" });
    const result = await build(mocks, { dryRun: false, exitWhenIdle: true }).orchestrator.run();
    const order = mocks.planner.fixIssue.mock.calls.map((call) => `${call[0].issue.key}${call[0].attempt}`);
    assert.deepEqual(order, ["A1", "B1", "A2", "B2", "A3", "B3"]);
    assert.equal(result.completed, true);
    assert.equal(summaryOf().issuesSkipped, 2);
  });

  test("with exitWhenIdle the run ends as soon as there is nothing left to do", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const result = await build(mocks, { dryRun: false, exitWhenIdle: true }).orchestrator.run();
    assert.equal(result.state.cycle, 1);
    assert.equal(result.state.cycles[0]?.note, "No eligible unresolved issues");
    assert.deepEqual(sleepCalls, []);
  });

  test("without exitWhenIdle an idle night keeps polling until the window ends", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const result = await build(mocks, { dryRun: false, runHours: 1 }).orchestrator.run();
    assert.equal(result.state.cycle, 4);
  });

  test("heartbeats are recorded while the run is active", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return [];
    });
    const checkpoint = new CheckpointStore<NightJanitorState>(checkpointPath());
    const orchestrator = new NightJanitorOrchestrator({
      config: createConfig(),
      sonarqube: mocks.sonarqube,
      planner: mocks.planner,
      verifier: mocks.verifier,
      logger: mocks.logger,
      checkpoint,
      reportDirectory: join(tempDir, "runs"),
      heartbeatMs: 20,
    });
    const result = await orchestrator.run();
    assert.ok(result.state.heartbeats.length >= 2);
  });

  test("a SIGTERM stops the run cleanly, saves the checkpoint as stopped and does not archive it", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockImplementation(async () => {
      process.emit("SIGTERM");
      return [];
    });
    const { orchestrator } = build(mocks, { dryRun: false });
    const result = await orchestrator.run();
    assert.equal(result.completed, false);
    assert.equal(result.state.status, "stopped");
    assert.equal(existsSync(checkpointPath()), true);
    assert.equal(summaryOf().completed, false);
  });

  test("a corrupt checkpoint is quarantined and the run starts fresh", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(tempDir, "state"), { recursive: true });
    writeFileSync(checkpointPath(), "{ not json");
    const result = await build(mocks).orchestrator.run();
    assert.equal(result.state.restarts, 0);
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining("Corrupt checkpoint"), expect.anything());
  });

  test("a failing Discord webhook does not break the run", async () => {
    const mocks = createMocks();
    mocks.sonarqube.fetchOpenIssues.mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    try {
      const result = await build(mocks, { discordWebhookUrl: "https://discord.example/hook" }).orchestrator.run();
      assert.equal(result.completed, true);
      expect(mocks.logger.warn).toHaveBeenCalledWith("Discord report could not be sent", expect.anything());
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
