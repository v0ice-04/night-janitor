import { PlannerFixerAgent } from "./agents/planner-fixer.js";
import { TirionRunner } from "./agents/tirion-runner.js";
import { VerifierAgent } from "./agents/verifier.js";
import type { AppConfig } from "./config.js";
import { CheckoutManager, GitHubClient } from "./github.js";
import type { Logger } from "./logger.js";
import { NightJanitorOrchestrator } from "./orchestrator.js";
import { preflight } from "./preflight.js";
import { SonarQubeClient } from "./sonarqube.js";

/** Wire the real clients together. Shared by the single-process and supervised entry points. */
export async function createOrchestrator(config: AppConfig, logger: Logger): Promise<NightJanitorOrchestrator> {
  const sonarqube = new SonarQubeClient({
    baseUrl: config.sonarqubeUrl,
    token: config.sonarqubeToken,
    projectKey: config.sonarqubeProjectKey,
  });
  const github = new GitHubClient({
    owner: config.githubOwner,
    repo: config.githubRepo,
    token: config.githubToken,
    ...(config.baseBranch ? { baseBranch: config.baseBranch } : {}),
  });

  const detected = await preflight({
    sonarqube,
    github,
    repository: `${config.githubOwner}/${config.githubRepo}`,
    logger,
  });
  if (!config.baseBranch) {
    if (detected) github.baseBranch = detected;
    else logger.warn("Could not detect the default branch; using main");
  }
  logger.info("Target repository", { repository: `${config.githubOwner}/${config.githubRepo}`, baseBranch: github.baseBranch, dryRun: config.dryRun });

  const checkouts = new CheckoutManager({
    repositoryUrl: github.repositoryUrl,
    baseBranch: github.baseBranch,
    token: config.githubToken,
  });
  const tirion = new TirionRunner({ command: config.tirionCommand, passthroughEnv: config.tirionPassthroughEnv });
  const planner = new PlannerFixerAgent({
    tirion,
    checkouts,
    github,
    logger,
    installCommand: config.installCommand,
    testCommand: config.testCommand,
  });
  const verifier = new VerifierAgent({
    github,
    sonarqube,
    logger,
    pollIntervalMs: config.qualityGatePollSeconds * 1_000,
    timeoutMs: config.qualityGateTimeoutMinutes * 60_000,
  });
  return new NightJanitorOrchestrator({ config, sonarqube, planner, verifier, logger });
}
