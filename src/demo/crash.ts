import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorld } from "./fake-world.js";

/**
 * Pull-the-plug demo: no tokens, no network.
 * It runs the real orchestrator, verifier and checkpoint code against a fake GitHub and SonarQube stored in a file,
 * kills the process with SIGKILL while a pull request waits for its Quality Gate, restarts it,
 * and proves that nothing was duplicated: no second pull request and no second merge.
 */
const workerPath = fileURLToPath(new URL("./crash-worker.js", import.meta.url));

function startWorker(directory: string, phase: "first" | "second"): ChildProcess {
  return spawn(process.execPath, [workerPath], {
    env: { ...process.env, NIGHT_JANITOR_DEMO_DIR: directory, NIGHT_JANITOR_DEMO_PHASE: phase },
    stdio: ["ignore", "ignore", "inherit"],
  });
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

function check(condition: boolean, message: string): void {
  console.log(`${condition ? "PASS" : "FAIL"}  ${message}`);
  if (!condition) process.exitCode = 1;
}

async function main(): Promise<void> {
  const directory = resolve("state/crash-demo");
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  const worldPath = join(directory, "world.json");

  console.log("Starting the night shift (process 1)...");
  const first = startWorker(directory, "first");
  await waitFor(() => loadWorldSafe(worldPath)?.phase === "waiting-for-gate", "process 1 to reach the Quality Gate wait");
  const waiting = loadWorld(worldPath);
  console.log(`Process 1 opened pull request #${waiting.created[0]} and is waiting for its Quality Gate. Pulling the plug (SIGKILL)...`);
  const killed = once(first, "exit");
  first.kill("SIGKILL");
  const [, signal] = await killed;
  check(signal === "SIGKILL", `process 1 died from SIGKILL (${String(signal)})`);

  console.log("Restarting (process 2)...");
  const second = startWorker(directory, "second");
  const [exitCode] = await once(second, "exit");
  check(exitCode === 0, `process 2 finished cleanly (exit code ${String(exitCode)})`);

  const world = loadWorld(worldPath);
  const unique = (values: number[]) => new Set(values).size === values.length;
  check(world.created.length === 2 && unique(world.created), `exactly one pull request per issue was created: #${world.created.join(", #")}`);
  check(world.merges.length === 2 && unique(world.merges), `each pull request was merged exactly once: #${world.merges.join(", #")}`);
  check(world.fixCalls === world.created.length + 1, `the fixer re-ran once after the crash (${world.fixCalls} calls) and reused the open pull request instead of opening another`);
  check(world.closed.length === 0, "no pull request was closed by mistake");

  const runs = join(directory, "runs");
  const summaryFile = existsSync(runs) ? readdirSync(runs).find((name) => name.startsWith("run-summary-")) : undefined;
  const summary = summaryFile ? JSON.parse(readFileSync(join(runs, summaryFile), "utf8")) as { crashes: number; restarts: number; completed: boolean; issuesFixed: number } : undefined;
  check(summary?.crashes === 1 && summary.restarts === 1, `the run summary counts one crash and one restart (crashes ${summary?.crashes}, restarts ${summary?.restarts})`);
  check(summary?.completed === true && summary.issuesFixed === 2, `the run completed with both issues merged (fixed ${summary?.issuesFixed})`);

  const log = existsSync(join(runs, "demo-second.log")) ? readFileSync(join(runs, "demo-second.log"), "utf8") : "";
  const resumedLine = log.split("\n").find((line) => line.includes("Checkpoint resumed after a crash"));
  check(resumedLine !== undefined, "the log shows the checkpoint resume after the crash");
  if (resumedLine) console.log(`      ${resumedLine}`);

  console.log(process.exitCode ? "\nCrash demo FAILED." : "\nCrash demo passed: the restarted process picked up where the killed one stopped, and nothing was repeated.");
  console.log(`Evidence: ${directory}`);
}

function loadWorldSafe(path: string) {
  try {
    return existsSync(path) ? loadWorld(path) : undefined;
  } catch {
    return undefined; // The file was being replaced; try again on the next poll.
  }
}

await main();
