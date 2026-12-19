import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { NightJanitorSupervisor, runSupervised } from "./supervisor.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    secretValues: [config.githubToken, config.sonarqubeToken, config.discordWebhookUrl],
  });

  const runHours = Number(process.env.RUN_HOURS ?? config.runHours);

  const result = await runSupervised({
    command: process.execPath,
    args: ["./dist/index.js"],
    runHours,
    logger,
  });

  if (result.exitCode !== 0 && result.signal !== "SIGTERM" && result.signal !== "SIGINT") {
    logger.error("Supervised run ended with failure", { exitCode: result.exitCode, signal: result.signal, restarts: result.restarts });
    process.exitCode = 1;
  }
}

await main();