import assert from "node:assert/strict";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AppConfig } from "../config.js";

vi.mock("../github.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../github.js")>();
  class OfflineGitHubClient extends original.GitHubClient {
    override async getDefaultBranch(): Promise<string | undefined> {
      if (process.env.NIGHT_JANITOR_TEST_DETECT === "fail") throw new Error("offline");
      return "master";
    }
  }
  return { ...original, GitHubClient: OfflineGitHubClient };
});

vi.mock("../sonarqube.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../sonarqube.js")>();
  class OfflineSonarQubeClient extends original.SonarQubeClient {
    override async fetchOpenIssues() {
      return [];
    }
  }
  return { ...original, SonarQubeClient: OfflineSonarQubeClient };
});

const { createOrchestrator } = await import("../bootstrap.js");
const { NightJanitorOrchestrator } = await import("../orchestrator.js");

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    githubToken: "t",
    githubOwner: "o",
    githubRepo: "r",
    sonarqubeUrl: "https://sonarcloud.io",
    sonarqubeToken: "s",
    sonarqubeProjectKey: "k",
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

const logger = () => ({ runId: "t", jsonlPath: "", textPath: "", debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe("createOrchestrator", () => {
  afterEach(() => {
    delete process.env.NIGHT_JANITOR_TEST_DETECT;
  });

  test("detects the target's default branch when none is configured", async () => {
    const log = logger();
    const orchestrator = await createOrchestrator(config(), log);
    assert.ok(orchestrator instanceof NightJanitorOrchestrator);
    expect(log.info).toHaveBeenCalledWith("Target repository", expect.objectContaining({ repository: "o/r", baseBranch: "master" }));
  });

  test("uses the configured base branch without asking GitHub", async () => {
    const log = logger();
    await createOrchestrator(config({ baseBranch: "develop" }), log);
    expect(log.info).toHaveBeenCalledWith("Target repository", expect.objectContaining({ baseBranch: "develop" }));
  });

  test("falls back to main when the default branch cannot be detected", async () => {
    process.env.NIGHT_JANITOR_TEST_DETECT = "fail";
    const log = logger();
    await createOrchestrator(config(), log);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("Could not read the repository"), expect.anything());
    expect(log.info).toHaveBeenCalledWith("Target repository", expect.objectContaining({ baseBranch: "main" }));
  });
});
