import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { NightJanitorSupervisor, runSupervised } from "../supervisor.js";

function quietLogger() {
  return { runId: "t", jsonlPath: "", textPath: "", info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

const instantly = async () => {};

describe("NightJanitorSupervisor", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "nj-supervisor-"));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  /** A child that runs `first` the first time and `later` afterwards, using a marker file. */
  function flaky(first: string, later: string): string[] {
    const marker = join(directory, "marker");
    return ["-e", `const fs=require("fs");const m=${JSON.stringify(marker)};if(fs.existsSync(m)){${later}}else{fs.writeFileSync(m,"x");${first}}`];
  }

  test("stops for good when the child exits cleanly, and does not restart it", async () => {
    const logger = quietLogger();
    const result = await runSupervised({ command: process.execPath, args: ["-e", "process.exit(0)"], runHours: 1, logger, sleep: instantly });
    assert.equal(result.completed, true);
    assert.equal(result.restarts, 0);
    assert.equal(result.gaveUp, false);
    assert.equal(logger.info.mock.calls.filter((call) => call[0] === "Starting Night Janitor").length, 1);
  });

  test("restarts after a crash with a non-zero exit code, then finishes when the child succeeds", async () => {
    const result = await runSupervised({ command: process.execPath, args: flaky("process.exit(1)", "process.exit(0)"), runHours: 1, logger: quietLogger(), sleep: instantly });
    assert.equal(result.restarts, 1);
    assert.equal(result.completed, true);
  });

  test("restarts after the child is killed by a signal (the pull-the-plug case)", async () => {
    const result = await runSupervised({ command: process.execPath, args: flaky('process.kill(process.pid,"SIGKILL")', "process.exit(0)"), runHours: 1, logger: quietLogger(), sleep: instantly });
    assert.equal(result.restarts, 1);
    assert.equal(result.completed, true);
  });

  test("gives up on a crash loop instead of restarting forever", async () => {
    const logger = quietLogger();
    const result = await runSupervised({
      command: process.execPath,
      args: ["-e", "process.exit(1)"],
      runHours: 1,
      logger,
      sleep: instantly,
      maxCrashesInWindow: 2,
    });
    assert.equal(result.gaveUp, true);
    assert.equal(result.completed, false);
    assert.equal(result.restarts, 2);
    assert.equal(logger.error.mock.calls.some((call) => call[0].includes("Crash loop")), true);
  });

  test("crashes outside the window do not count toward the crash loop limit", async () => {
    let now = new Date("2026-01-02T00:00:00.000Z").getTime();
    const supervisor = new NightJanitorSupervisor({ command: "x", args: [], runHours: 1, logger: quietLogger(), crashWindowMs: 1_000, maxCrashesInWindow: 2 });
    const record = (supervisor as unknown as { recordCrash(at: number): boolean }).recordCrash.bind(supervisor);
    assert.equal(record(now), false);
    assert.equal(record(now + 100), false);
    assert.equal(record(now + 200), true);
    now += 60_000;
    assert.equal(record(now), false);
  });

  test("does not start the child when the run window has already ended", async () => {
    const result = await runSupervised({ command: process.execPath, args: ["-e", "process.exit(0)"], runHours: 0, logger: quietLogger(), sleep: instantly });
    assert.equal(result.completed, false);
    assert.equal(result.restarts, 0);
  });

  test("reports a command that cannot be started as a crash", async () => {
    const result = await runSupervised({ command: join(directory, "no-such-binary"), args: [], runHours: 1, logger: quietLogger(), sleep: instantly, maxCrashesInWindow: 1 });
    assert.equal(result.gaveUp, true);
    assert.equal(result.exitCode, null);
  });

  test("forwards SIGTERM to the child and stops without restarting", async () => {
    const logger = quietLogger();
    const ready = join(directory, "ready");
    const pending = runSupervised({
      command: process.execPath,
      args: ["-e", `require("fs").writeFileSync(${JSON.stringify(ready)},"1");process.on("SIGTERM",()=>process.exit(0));setInterval(()=>{},1000)`],
      runHours: 1,
      logger,
      sleep: instantly,
    });
    for (let waited = 0; !existsSync(ready) && waited < 5_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    process.emit("SIGTERM");
    const result = await pending;
    assert.equal(result.restarts, 0);
    assert.equal(logger.info.mock.calls.some((call) => String(call[0]).includes("stopped by signal")), true);
  });

  test("computeBackoff grows exponentially with jitter and respects the maximum", () => {
    const supervisor = new NightJanitorSupervisor({ command: "node", args: [], runHours: 1, logger: quietLogger(), backoffBaseMs: 1000, backoffMaxMs: 5000 });
    const backoff = (attempt: number) => (supervisor as unknown as { computeBackoff(attempt: number): number }).computeBackoff(attempt);
    assert.ok(backoff(0) >= 1000 && backoff(0) <= 1500);
    assert.ok(backoff(1) >= 2000 && backoff(1) <= 2500);
    assert.ok(backoff(8) <= 5000);
  });

  test("the deadline is computed from the start time and the run hours", () => {
    const fixed = new Date("2026-01-02T00:00:00.000Z");
    const supervisor = new NightJanitorSupervisor({ command: "node", args: [], runHours: 6, logger: quietLogger(), now: () => fixed });
    assert.equal((supervisor as unknown as { deadline: number }).deadline, fixed.getTime() + 6 * 3_600_000);
  });
});
