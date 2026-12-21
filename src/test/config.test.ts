import assert from "node:assert/strict";
import { test } from "vitest";
import { DEFAULT_INSTALL_COMMAND, DEFAULT_TEST_COMMAND, loadConfig, requiredEnvironmentVariables } from "../config.js";

const validEnvironment: Readonly<Record<string, string>> = {
  GITHUB_TOKEN: "github-secret",
  GITHUB_OWNER: "v0ice-04",
  GITHUB_REPO: "devmoji",
  SONARQUBE_URL: "https://sonarcloud.io/",
  SONARQUBE_TOKEN: "sonar-secret",
  SONARQUBE_PROJECT_KEY: "v0ice-04_devmoji",
};

test("loadConfig reads process-style environment variables and safe defaults", () => {
  const config = loadConfig(validEnvironment);
  assert.equal(config.githubToken, "github-secret");
  assert.equal(config.sonarqubeUrl, "https://sonarcloud.io");
  assert.equal(config.cycleMinutes, 15);
  assert.equal(config.runHours, 8);
  assert.equal(config.dryRun, true);
  assert.equal(config.maxMergesPerDay, 5);
  assert.equal(config.tirionCommand, "tirion");
  assert.equal(config.discordWebhookUrl, undefined);
  assert.equal(config.baseBranch, undefined);
  assert.equal(config.installCommand, DEFAULT_INSTALL_COMMAND);
  assert.equal(config.testCommand, DEFAULT_TEST_COMMAND);
  assert.deepEqual(config.tirionPassthroughEnv, []);
  assert.equal(config.exitWhenIdle, false);
});

test("loadConfig parses optional values without reading a dotenv file", () => {
  const config = loadConfig({
    ...validEnvironment,
    CYCLE_MINUTES: "2.5",
    RUN_HOURS: "1",
    DRY_RUN: "false",
    MAX_MERGES_PER_DAY: "0",
    QUALITY_GATE_POLL_SECONDS: "3",
    QUALITY_GATE_TIMEOUT_MINUTES: "4",
    TIRION_COMMAND: "/usr/local/bin/tirion",
    DISCORD_WEBHOOK_URL: "https://discord.example/webhook",
    TARGET_BASE_BRANCH: "master",
    EXIT_WHEN_IDLE: "yes",
  });
  assert.equal(config.cycleMinutes, 2.5);
  assert.equal(config.dryRun, false);
  assert.equal(config.maxMergesPerDay, 0);
  assert.equal(config.qualityGatePollSeconds, 3);
  assert.equal(config.qualityGateTimeoutMinutes, 4);
  assert.equal(config.discordWebhookUrl, "https://discord.example/webhook");
  assert.equal(config.baseBranch, "master");
  assert.equal(config.exitWhenIdle, true);
});

test("loadConfig fails fast and names every missing or blank required variable", () => {
  assert.throws(() => loadConfig({ GITHUB_TOKEN: "  " }), (error: unknown) => {
    assert.ok(error instanceof Error);
    for (const name of requiredEnvironmentVariables) assert.match(error.message, new RegExp(name));
    return true;
  });
});

test("loadConfig rejects malformed URLs, numbers, and booleans", () => {
  assert.throws(() => loadConfig({ ...validEnvironment, SONARQUBE_URL: "file:///tmp/sonar" }), /HTTP\(S\) URL/);
  assert.throws(() => loadConfig({ ...validEnvironment, CYCLE_MINUTES: "soon" }), /CYCLE_MINUTES/);
  assert.throws(() => loadConfig({ ...validEnvironment, MAX_MERGES_PER_DAY: "1.5" }), /MAX_MERGES_PER_DAY/);
  assert.throws(() => loadConfig({ ...validEnvironment, DRY_RUN: "perhaps" }), /DRY_RUN/);
  assert.throws(() => loadConfig({ ...validEnvironment, EXIT_WHEN_IDLE: "later" }), /EXIT_WHEN_IDLE/);
});

test("loadConfig refuses to target the janitor's own repository unless explicitly allowed", () => {
  for (const repo of ["night-janitor", "night_janitor", "Night-Janitor"]) {
    assert.throws(() => loadConfig({ ...validEnvironment, GITHUB_REPO: repo }), /own repository/);
  }
  const allowed = loadConfig({ ...validEnvironment, GITHUB_REPO: "night-janitor", ALLOW_SELF_TARGET: "true" });
  assert.equal(allowed.githubRepo, "night-janitor");
  assert.equal(loadConfig({ ...validEnvironment, GITHUB_REPO: "night-janitor-demo" }).githubRepo, "night-janitor-demo");
});

test("an empty command disables a step, while an unset command uses the default", () => {
  const disabled = loadConfig({ ...validEnvironment, TARGET_INSTALL_COMMAND: "", TARGET_TEST_COMMAND: "  " });
  assert.equal(disabled.installCommand, "");
  assert.equal(disabled.testCommand, "");
  const custom = loadConfig({ ...validEnvironment, TARGET_INSTALL_COMMAND: "yarn install --ignore-scripts", TARGET_TEST_COMMAND: "yarn test" });
  assert.equal(custom.installCommand, "yarn install --ignore-scripts");
  assert.equal(custom.testCommand, "yarn test");
});

test("TIRION_ENV_PASSTHROUGH keeps only valid variable names", () => {
  const config = loadConfig({ ...validEnvironment, TIRION_ENV_PASSTHROUGH: " NVIDIA_API_KEY, bad name ,OPENROUTER_API_KEY,1BAD,, " });
  assert.deepEqual(config.tirionPassthroughEnv, ["NVIDIA_API_KEY", "OPENROUTER_API_KEY"]);
});
