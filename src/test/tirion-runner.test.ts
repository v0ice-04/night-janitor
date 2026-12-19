import { test, describe, vi, beforeEach, afterEach, expect } from "vitest";
import assert from "node:assert/strict";
import { TirionRunner, createTirionProfile, TIRION_TIMEOUT_SECONDS, TIRION_RETRYABLE_EXIT_CODE } from "../agents/tirion-runner.js";
import type { SubagentRunResult, Sandbox, SubagentProfile, CommandSubagentRunner } from "@future-agi/omega-core";

describe("TirionRunner", () => {
  const mockRunner = {
    run: vi.fn(),
  };
  const mockSandboxFactory = vi.fn();
  const mockSandbox = {
    dispose: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRunner.run.mockReset();
    mockSandboxFactory.mockReset();
    mockSandbox.dispose.mockReset();
    mockSandboxFactory.mockReturnValue(mockSandbox);
  });

  test("createTirionProfile creates correct profile", () => {
    const profile = createTirionProfile("tirion", {
      prompt: "Fix issue",
      cwd: "/tmp/test",
    });

    assert.equal(profile.id, "night-janitor-tirion");
    assert.equal(profile.name, "Night Janitor Tirion worker");
    assert.equal(profile.command, "tirion");
    assert.equal(profile.args[0], "--prompt");
    assert.equal(profile.args[1], "Fix issue");
    assert.equal(profile.args[2], "--format");
    assert.equal(profile.args[3], "result-json");
    assert.equal(profile.cwd, "/tmp/test");
    assert.equal(profile.timeoutMs, TIRION_TIMEOUT_SECONDS * 1000);
  });

  test("run returns succeeded for exit code 0", async () => {
    const runner = new TirionRunner({ runner: mockRunner, sandboxFactory: mockSandboxFactory });
    mockRunner.run.mockResolvedValue({ exitCode: 0, status: "succeeded", stdout: "{}", stderr: "", summary: "" });

    const result = await runner.run({ prompt: "Fix issue", cwd: "/tmp/test" });

    assert.equal(result.status, "succeeded");
    assert.equal(result.exitCode, 0);
  });

  test("run returns retryable for exit code 75", async () => {
    const runner = new TirionRunner({ runner: mockRunner, sandboxFactory: mockSandboxFactory });
    mockRunner.run.mockResolvedValue({ exitCode: TIRION_RETRYABLE_EXIT_CODE, status: "failed", stdout: "", stderr: "Retry requested", summary: "" });

    const result = await runner.run({ prompt: "Fix issue", cwd: "/tmp/test" });

    assert.equal(result.status, "retryable");
    assert.equal(result.exitCode, TIRION_RETRYABLE_EXIT_CODE);
    assert.equal(result.reason, "Retry requested");
  });

  test("run returns failed for other exit codes", async () => {
    const runner = new TirionRunner({ runner: mockRunner, sandboxFactory: mockSandboxFactory });
    mockRunner.run.mockResolvedValue({ exitCode: 1, status: "failed", stdout: "", stderr: "Error occurred", summary: "Failed" });

    const result = await runner.run({ prompt: "Fix issue", cwd: "/tmp/test" });

    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 1);
    assert.equal(result.reason, "Error occurred");
  });

  test("run parses resultJson from stdout", async () => {
    const runner = new TirionRunner({ runner: mockRunner, sandboxFactory: mockSandboxFactory });
    mockRunner.run.mockResolvedValue({ exitCode: 0, status: "succeeded", stdout: '{"filesChanged": ["src/a.ts"], "testsRun": 5}', stderr: "", summary: "" });

    const result = await runner.run({ prompt: "Fix issue", cwd: "/tmp/test" });

    assert.deepEqual(result.resultJson, { filesChanged: ["src/a.ts"], testsRun: 5 });
  });

  test("run handles multi-line stdout with JSON at end", async () => {
    const runner = new TirionRunner({ runner: mockRunner, sandboxFactory: mockSandboxFactory });
    mockRunner.run.mockResolvedValue({ exitCode: 0, status: "succeeded", stdout: "Some output\nMore output\n{\"result\": \"success\"}", stderr: "", summary: "" });

    const result = await runner.run({ prompt: "Fix issue", cwd: "/tmp/test" });

    assert.deepEqual(result.resultJson, { result: "success" });
  });

  test("run creates profile and uses runner", async () => {
    const runner = new TirionRunner({ runner: mockRunner, sandboxFactory: mockSandboxFactory });
    mockRunner.run.mockResolvedValue({ exitCode: 0, status: "succeeded", stdout: "{}", stderr: "", summary: "" });

    await runner.run({ prompt: "Fix issue", cwd: "/tmp/test" });

    expect(mockRunner.run).toHaveBeenCalled();
    expect(mockSandboxFactory).toHaveBeenCalledWith("/tmp/test");
    expect(mockSandbox.dispose).toHaveBeenCalled();
  });

  test("run passes signal to runner", async () => {
    const runner = new TirionRunner({ runner: mockRunner, sandboxFactory: mockSandboxFactory });
    const abortController = new AbortController();
    mockRunner.run.mockResolvedValue({ exitCode: 0, status: "succeeded", stdout: "{}", stderr: "", summary: "" });

    await runner.run({ prompt: "Fix issue", cwd: "/tmp/test", signal: abortController.signal });

    const callArgs = mockRunner.run.mock.calls[0][0];
    assert.equal(callArgs.signal, abortController.signal);
  });

  test("run disposes sandbox even on error", async () => {
    const runner = new TirionRunner({ runner: mockRunner, sandboxFactory: mockSandboxFactory });
    mockRunner.run.mockRejectedValue(new Error("Runner failed"));

    await assert.rejects(runner.run({ prompt: "Fix issue", cwd: "/tmp/test" }), /Runner failed/);
    expect(mockSandbox.dispose).toHaveBeenCalled();
  });

  test("run uses custom command", async () => {
    const runner = new TirionRunner({ command: "custom-tirion", runner: mockRunner, sandboxFactory: mockSandboxFactory });
    mockRunner.run.mockResolvedValue({ exitCode: 0, status: "succeeded", stdout: "{}", stderr: "", summary: "" });

    await runner.run({ prompt: "Fix issue", cwd: "/tmp/test" });

    const profileArg = mockRunner.run.mock.calls[0][0].profile;
    assert.equal(profileArg.command, "custom-tirion");
  });
});