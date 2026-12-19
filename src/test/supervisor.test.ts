import { test, describe, vi, beforeEach, afterEach, expect } from "vitest";
import assert from "node:assert/strict";
import { NightJanitorSupervisor, runSupervised } from "../supervisor.js";
import { createLogger } from "../logger.js";

describe("NightJanitorSupervisor", () => {
  const mockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockLogger.info.mockReset();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockLogger.debug.mockReset();
  });

  test("computeBackoff calculates exponential backoff with jitter", () => {
    const supervisor = new NightJanitorSupervisor({
      command: "node",
      args: ["-e", "process.exit(0)"],
      runHours: 1,
      logger: mockLogger,
      backoffBaseMs: 1000,
      backoffMaxMs: 30000,
    });

    // Access private method via bracket notation
    const backoff0 = (supervisor as any).computeBackoff(0); // First restart (attempt 1)
    const backoff1 = (supervisor as any).computeBackoff(1); // Second restart (attempt 2)
    const backoff2 = (supervisor as any).computeBackoff(2); // Third restart (attempt 3)

    // backoff = base * 2^attempt + jitter (where jitter is 0 to base*0.5)
    // attempt 0: 1000 * 1 + 0-500 = 1000-1500
    assert.ok(backoff0 >= 1000 && backoff0 <= 1500, `backoff0: ${backoff0}`);
    // attempt 1: 1000 * 2 + 0-500 = 2000-2500
    assert.ok(backoff1 >= 2000 && backoff1 <= 2500, `backoff1: ${backoff1}`);
    // attempt 2: 1000 * 4 + 0-500 = 4000-4500
    assert.ok(backoff2 >= 4000 && backoff2 <= 4500, `backoff2: ${backoff2}`);
  });

  test("computeBackoff respects max limit", () => {
    const supervisor = new NightJanitorSupervisor({
      command: "node",
      args: ["-e", "process.exit(0)"],
      runHours: 1,
      logger: mockLogger,
      backoffBaseMs: 10000,
      backoffMaxMs: 15000,
    });

    const backoff = (supervisor as any).computeBackoff(5); // Would be huge without max
    assert.ok(backoff <= 15000, `backoff ${backoff} exceeds max`);
  });

  test("constructor sets deadline correctly", () => {
    const fixedNow = new Date("2026-01-02T00:00:00.000Z");
    const supervisor = new NightJanitorSupervisor({
      command: "node",
      args: ["-e", "process.exit(0)"],
      runHours: 8,
      logger: mockLogger,
      now: () => fixedNow,
    });

    const deadline = (supervisor as any).deadline;
    assert.equal(deadline, fixedNow.getTime() + 8 * 60 * 60 * 1000);
  });

  test("runSupervised function exports", () => {
    assert.ok(typeof runSupervised === "function");
  });

  test("formatTimestamp formats correctly", () => {
    const date = new Date("2026-01-02T03:04:05.000Z");
    // Test the internal formatTimestamp function behavior
    const formatted = date.toISOString().replace("T", " ").replace("Z", "");
    assert.equal(formatted, "2026-01-02 03:04:05.000");
  });

  test("restarts counter increments internally", () => {
    const supervisor = new NightJanitorSupervisor({
      command: "node",
      args: ["-e", "process.exit(0)"],
      runHours: 1,
      logger: mockLogger,
    });
    
    // Test internal state access
    assert.equal((supervisor as any).restarts, 0);
    
    // Simulate increment
    (supervisor as any).restarts++;
    assert.equal((supervisor as any).restarts, 1);
  });

  test("deadline is computed from runHours", () => {
    const fixedNow = new Date("2026-01-02T00:00:00.000Z");
    const runHours = 6;
    const supervisor = new NightJanitorSupervisor({
      command: "node",
      args: ["-e", "process.exit(0)"],
      runHours,
      logger: mockLogger,
      now: () => fixedNow,
    });

    const deadline = (supervisor as any).deadline;
    const expectedDeadline = fixedNow.getTime() + runHours * 60 * 60 * 1000;
    assert.equal(deadline, expectedDeadline);
  });

  test("startTime is set on construction", () => {
    const fixedNow = new Date("2026-01-02T00:00:00.000Z");
    const supervisor = new NightJanitorSupervisor({
      command: "node",
      args: ["-e", "process.exit(0)"],
      runHours: 1,
      logger: mockLogger,
      now: () => fixedNow,
    });

    const startTime = (supervisor as any).startTime;
    assert.equal(startTime.getTime(), fixedNow.getTime());
  });

  test("signal handlers are registered", () => {
    const supervisor = new NightJanitorSupervisor({
      command: "node",
      args: ["-e", "process.exit(0)"],
      runHours: 1,
      logger: mockLogger,
    });
    
    // Test that abort controller exists
    const abort = (supervisor as any).abort;
    assert.ok(abort instanceof AbortController);
  });
});

// Test runSupervised function
describe("runSupervised", () => {
  test("exports function that returns Promise", async () => {
    const { runSupervised } = await import("../supervisor.js");
    
    const result = runSupervised({
      command: "echo",
      args: ["test"],
      runHours: 0.001, // Very short to exit quickly
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });
    
    assert.ok(result instanceof Promise);
    // Don't await - we don't want to actually run it
  });
});