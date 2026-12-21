import { join } from "node:path";
import { VerifierAgent } from "../agents/verifier.js";
import { CheckpointStore } from "../checkpoint.js";
import type { AppConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { NightJanitorOrchestrator, type NightJanitorState } from "../orchestrator.js";
import { createFakes } from "./fake-world.js";

/** One process of the demo. The parent starts it twice and kills the first one with SIGKILL. */
const directory = process.env.NIGHT_JANITOR_DEMO_DIR;
const phase = process.env.NIGHT_JANITOR_DEMO_PHASE === "second" ? "second" : "first";
if (!directory) throw new Error("NIGHT_JANITOR_DEMO_DIR is required");

const config: AppConfig = {
  githubToken: "demo",
  githubOwner: "demo",
  githubRepo: "demo-target",
  sonarqubeUrl: "https://example.invalid",
  sonarqubeToken: "demo",
  sonarqubeProjectKey: "demo",
  cycleMinutes: 0.005,
  runHours: 0.05,
  dryRun: false,
  maxMergesPerDay: 10,
  qualityGatePollSeconds: 0.2,
  qualityGateTimeoutMinutes: 10,
  tirionCommand: "tirion",
  installCommand: "",
  testCommand: "",
  tirionPassthroughEnv: [],
  exitWhenIdle: true,
};

const fakes = createFakes(join(directory, "world.json"), phase);
const logger = createLogger({ directory: join(directory, "runs"), runId: `demo-${phase}` });
const orchestrator = new NightJanitorOrchestrator({
  config,
  sonarqube: fakes.sonarqube,
  planner: fakes.planner,
  verifier: new VerifierAgent({
    github: fakes.github,
    sonarqube: fakes.sonarqube,
    logger,
    pollIntervalMs: 200,
    timeoutMs: 10 * 60_000,
  }),
  logger,
  checkpoint: new CheckpointStore<NightJanitorState>(join(directory, "state", "checkpoint.json")),
  reportDirectory: join(directory, "runs"),
  heartbeatMs: 500,
});

const result = await orchestrator.run();
console.log(JSON.stringify({ event: "finished", completed: result.completed, cycles: result.state.cycle }));
