import type { GitHubClient } from "./github.js";
import type { Logger } from "./logger.js";
import type { IssueSource } from "./ports.js";
import { getHttpStatus } from "./retry.js";

export interface PreflightOptions {
  readonly sonarqube: IssueSource;
  readonly github: Pick<GitHubClient, "getDefaultBranch">;
  readonly repository: string;
  readonly logger: Logger;
}

const REJECTED = new Set([401, 403, 404]);

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Check the credentials and names once at startup, so a typo stops the run immediately
 * instead of silently failing every cycle all night. Network hiccups only produce a warning.
 * Returns the target's default branch when GitHub reports one.
 */
export async function preflight(options: PreflightOptions): Promise<string | undefined> {
  const { logger } = options;

  try {
    await options.sonarqube.fetchOpenIssues();
  } catch (error) {
    const status = getHttpStatus(error);
    if (status !== undefined && REJECTED.has(status)) {
      throw new Error(`SonarQube answered HTTP ${status}. Check SONARQUBE_TOKEN, SONARQUBE_URL and SONARQUBE_PROJECT_KEY.`);
    }
    logger.warn("Could not reach SonarQube during the startup check; continuing", { reason: describe(error) });
  }

  try {
    return await options.github.getDefaultBranch();
  } catch (error) {
    const status = getHttpStatus(error);
    if (status !== undefined && REJECTED.has(status)) {
      throw new Error(`GitHub answered HTTP ${status} for ${options.repository}. Check GITHUB_TOKEN (it needs access to this repository) and GITHUB_OWNER / GITHUB_REPO.`);
    }
    logger.warn("Could not read the repository from GitHub during the startup check; continuing", { reason: describe(error) });
    return undefined;
  }
}
