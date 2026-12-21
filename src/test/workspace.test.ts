import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import { cleanEnvironment, runCommand } from "../workspace.js";

describe("runCommand", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "nj-workspace-"));
  });
  afterEach(() => {
    delete process.env.NIGHT_JANITOR_TEST_SECRET;
    rmSync(directory, { recursive: true, force: true });
  });

  test("returns ok with the output of a successful command", async () => {
    const result = await runCommand("echo hello", { cwd: directory, timeoutMs: 10_000 });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "hello");
  });

  test("reports a failing command with its exit code and output", async () => {
    const result = await runCommand("echo broken >&2; exit 3", { cwd: directory, timeoutMs: 10_000 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 3);
    assert.match(result.output, /broken/);
  });

  test("kills a command that runs past its timeout", async () => {
    const result = await runCommand("sleep 30", { cwd: directory, timeoutMs: 300 });
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.ok(result.durationMs < 10_000);
  });

  test("stops a command when the abort signal fires", async () => {
    const controller = new AbortController();
    const pending = runCommand("sleep 30", { cwd: directory, timeoutMs: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.ok(result.durationMs < 10_000);
  });

  test("never passes the janitor's secrets to the command", async () => {
    process.env.NIGHT_JANITOR_TEST_SECRET = "super-secret";
    const result = await runCommand("printenv NIGHT_JANITOR_TEST_SECRET", { cwd: directory, timeoutMs: 10_000 });
    assert.equal(result.ok, false);
    assert.equal(result.output, "");
    const withCi = await runCommand("echo $CI-$HUSKY", { cwd: directory, timeoutMs: 10_000 });
    assert.equal(withCi.output, "true-0");
  });

  test("cleanEnvironment lets callers add explicit variables", () => {
    const environment = cleanEnvironment({ EXTRA: "1" });
    assert.equal(environment.EXTRA, "1");
    assert.equal(environment.CI, "true");
  });

  test("reports a spawn failure instead of throwing", async () => {
    const result = await runCommand("true", { cwd: join(directory, "does-not-exist"), timeoutMs: 5_000 });
    assert.equal(result.ok, false);
  });
});
