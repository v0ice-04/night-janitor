import { createOrchestrator } from "./bootstrap.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";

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

  try {
    const orchestrator = await createOrchestrator(config, logger);
    const result = await orchestrator.run();
    logger.info("Night shift complete", { reportPath: result.reportPath, cycles: result.state.cycle, completed: result.completed });
  } catch (error) {
    logger.error("Night shift failed", { error });
    process.exitCode = 1;
  }
}

await main();
