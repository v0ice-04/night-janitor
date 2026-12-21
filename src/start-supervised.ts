import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { runSupervised } from "./supervisor.js";

async function main(): Promise<void> {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const logger = createLogger({
    secretValues: [config.githubToken, config.sonarqubeToken, config.discordWebhookUrl],
  });

  const result = await runSupervised({
    command: process.execPath,
    args: ["./dist/index.js"],
    runHours: config.runHours,
    logger,
  });

  if (result.gaveUp || (!result.completed && result.signal !== "SIGTERM" && result.signal !== "SIGINT" && result.exitCode !== 0)) {
    logger.error("Supervised run ended without finishing", { exitCode: result.exitCode, signal: result.signal, restarts: result.restarts, gaveUp: result.gaveUp });
    process.exitCode = 1;
  }
}

await main();
