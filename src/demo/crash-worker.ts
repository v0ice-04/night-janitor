import { CheckpointStore } from "../checkpoint.js";

interface DemoCheckpoint {
  readonly stage: "running" | "completed";
  readonly completedUnits: number;
  readonly originalPid: number;
  readonly restartedPid?: number;
}

const checkpointPath = process.env.NIGHT_JANITOR_DEMO_CHECKPOINT;
if (!checkpointPath) throw new Error("NIGHT_JANITOR_DEMO_CHECKPOINT is required");
const store = new CheckpointStore<DemoCheckpoint>(checkpointPath);
const resumed = store.resume();

if (resumed) {
  const state: DemoCheckpoint = {
    ...resumed.state,
    stage: "completed",
    restartedPid: process.pid,
  };
  store.save(state);
  console.log(JSON.stringify({ event: "resumed", pid: process.pid, state }));
} else {
  const state: DemoCheckpoint = { stage: "running", completedUnits: 3, originalPid: process.pid };
  store.save(state);
  console.log(JSON.stringify({ event: "checkpoint_saved", pid: process.pid, state }));
  // Stay alive until the parent proves a hard crash with SIGKILL.
  setInterval(() => {}, 1_000);
}
