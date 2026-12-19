import assert from "node:assert/strict";
import { test, describe } from "vitest";
import { loadConfig, requiredEnvironmentVariables } from "../config.js";

const validEnvironment: Readonly<Record<string, string>> = {
  GITHUB_TOKEN: "github-secret",
  GITHUB_OWNER: "v0ice-04",
  GITHUB_REPO: "night-janitor",
  SONARQUBE_URL: "https://sonarcloud.io/",
  SONARQUBE_TOKEN: "sonar-secret",
  SONARQUBE_PROJECT_KEY: "v0ice-04_night-janitor",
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
  });
  assert.equal(config.cycleMinutes, 2.5);
  assert.equal(config.dryRun, false);
  assert.equal(config.maxMergesPerDay, 0);
  assert.equal(config.qualityGatePollSeconds, 3);
  assert.equal(config.qualityGateTimeoutMinutes, 4);
  assert.equal(config.discordWebhookUrl, "https://discord.example/webhook");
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
});
