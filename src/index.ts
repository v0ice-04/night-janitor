import { PlannerFixerAgent } from "./agents/planner-fixer.js";
import { TirionRunner } from "./agents/tirion-runner.js";
import { VerifierAgent } from "./agents/verifier.js";
import { loadConfig } from "./config.js";
import { CheckoutManager, GitHubClient } from "./github.js";
import { createLogger } from "./logger.js";
import { NightJanitorOrchestrator } from "./orchestrator.js";
import { SonarQubeClient } from "./sonarqube.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    secretValues: [config.githubToken, config.sonarqubeToken, config.discordWebhookUrl],
  });
  const sonarqube = new SonarQubeClient({
    baseUrl: config.sonarqubeUrl,
    token: config.sonarqubeToken,
    projectKey: config.sonarqubeProjectKey,
  });
  const github = new GitHubClient({ owner: config.githubOwner, repo: config.githubRepo, token: config.githubToken });
  const checkouts = new CheckoutManager({ repositoryUrl: github.repositoryUrl });
  const tirion = new TirionRunner({ command: config.tirionCommand });
  const planner = new PlannerFixerAgent({ tirion, checkouts, github, logger });
  const verifier = new VerifierAgent({
    github,
    sonarqube,
    logger,
    pollIntervalMs: config.qualityGatePollSeconds * 1_000,
    timeoutMs: config.qualityGateTimeoutMinutes * 60_000,
  });
  const orchestrator = new NightJanitorOrchestrator({ config, sonarqube, github, planner, verifier, logger });

  try {
    const result = await orchestrator.run();
    logger.info("Night shift complete", { reportPath: result.reportPath, cycles: result.state.cycle });
  } catch (error) {
    logger.error("Night shift failed", { error });
    process.exitCode = 1;
  }
}

await main();
