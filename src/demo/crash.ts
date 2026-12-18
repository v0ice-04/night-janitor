import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CheckpointStore } from "../checkpoint.js";

interface DemoState {
  readonly stage: "running" | "completed";
  readonly completedUnits: number;
  readonly originalPid: number;
  readonly restartedPid?: number;
}

interface WorkerEvent {
  readonly event: "checkpoint_saved" | "resumed";
  readonly pid: number;
  readonly state: DemoState;
}

function spawnWorker(checkpointPath: string): ChildProcessWithoutNullStreams {
  const workerPath = fileURLToPath(new URL("./crash-worker.js", import.meta.url));
  return spawn(process.execPath, [workerPath], {
    env: { ...process.env, NIGHT_JANITOR_DEMO_CHECKPOINT: checkpointPath },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function nextWorkerEvent(worker: ChildProcessWithoutNullStreams): Promise<WorkerEvent> {
  return new Promise((resolveEvent, reject) => {
    let buffered = "";
    const timer = setTimeout(() => cleanup(new Error("Timed out waiting for demo worker")), 10_000);
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      try {
        const event = JSON.parse(buffered.slice(0, newline)) as WorkerEvent;
        cleanup();
        resolveEvent(event);
      } catch (error) {
        cleanup(error);
      }
    };
    const onError = (error: Error) => cleanup(error);
    const onExit = (code: number | null, signal: string | null) => cleanup(new Error(`Worker exited before reporting (${code ?? signal})`));
    const cleanup = (error?: unknown) => {
      clearTimeout(timer);
      worker.stdout.off("data", onData);
      worker.off("error", onError);
      worker.off("exit", onExit);
      if (error !== undefined) reject(error instanceof Error ? error : new Error(String(error)));
    };
    worker.stdout.on("data", onData);
    worker.once("error", onError);
    worker.once("exit", onExit);
  });
}

async function main(): Promise<void> {
  const directory = resolve("state/crash-demo");
  await mkdir(directory, { recursive: true });
  const checkpointPath = join(directory, `checkpoint-${process.pid}.json`);
  const workerPath = fileURLToPath(new URL("./crash-worker.js", import.meta.url));

  const firstWorker = spawnWorker(checkpointPath);
  const saved = await nextWorkerEvent(firstWorker);
  if (saved.event !== "checkpoint_saved") throw new Error("Initial worker did not save a checkpoint");
  const killed = once(firstWorker, "exit");
  firstWorker.kill("SIGKILL");
  const [, signal] = await killed;
  if (signal !== "SIGKILL") throw new Error(`Expected SIGKILL, received ${signal}`);

  const restartedWorker = spawnWorker(checkpointPath);
  const resumed = await nextWorkerEvent(restartedWorker);
  const [exitCode] = await once(restartedWorker, "exit");
  if (exitCode !== 0) throw new Error(`Restarted worker exited with ${exitCode}`);
  if (resumed.event !== "resumed" || resumed.state.completedUnits !== saved.state.completedUnits || resumed.pid === saved.pid) {
    throw new Error("Restarted worker did not resume the original checkpoint");
  }

  const checkpoint = await new CheckpointStore<DemoState>(checkpointPath).resume();
  if (checkpoint?.state.stage !== "completed" || checkpoint.state.restartedPid !== resumed.pid) {
    throw new Error("Final checkpoint does not contain the verified resumed state");
  }

  console.log(`Crash demo passed: worker ${saved.pid} saved ${saved.state.completedUnits} units, was SIGKILLed, and worker ${resumed.pid} resumed them.`);
  console.log(`Verified checkpoint: ${checkpointPath}`);
  console.log(`Worker module: ${workerPath}`);
}

await main();
