export const requiredEnvironmentVariables = [
  "GITHUB_TOKEN",
  "GITHUB_OWNER",
  "GITHUB_REPO",
  "SONARQUBE_URL",
  "SONARQUBE_TOKEN",
  "SONARQUBE_PROJECT_KEY",
] as const;

export const DEFAULT_INSTALL_COMMAND = "npm install --no-audit --no-fund --ignore-scripts --legacy-peer-deps";
export const DEFAULT_TEST_COMMAND = "npm test";

export interface AppConfig {
  readonly githubToken: string;
  readonly githubOwner: string;
  readonly githubRepo: string;
  readonly sonarqubeUrl: string;
  readonly sonarqubeToken: string;
  readonly sonarqubeProjectKey: string;
  readonly cycleMinutes: number;
  readonly runHours: number;
  readonly dryRun: boolean;
  readonly maxMergesPerDay: number;
  readonly qualityGatePollSeconds: number;
  readonly qualityGateTimeoutMinutes: number;
  readonly tirionCommand: string;
  readonly discordWebhookUrl?: string;
  /** Base branch of the target repository. Detected from GitHub when omitted. */
  readonly baseBranch?: string;
  /** Run by the janitor (never by Tirion) in a fresh checkout. An empty string disables it. */
  readonly installCommand: string;
  /** Run before and after each fix. An empty string disables the test gate. */
  readonly testCommand: string;
  /** Host environment variable names that Tirion's sandbox may see (for example a model API key). */
  readonly tirionPassthroughEnv: readonly string[];
  /** Finish early when no eligible issue is left. Off for real overnight runs. */
  readonly exitWhenIdle: boolean;
}

type Environment = Readonly<Record<string, string | undefined>>;

function readNumber(
  env: Environment,
  name: string,
  fallback: number,
  options: { integer?: boolean; allowZero?: boolean } = {},
): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;

  const value = Number(raw);
  const validMinimum = options.allowZero ? value >= 0 : value > 0;
  if (!Number.isFinite(value) || !validMinimum || (options.integer && !Number.isInteger(value))) {
    const qualifier = options.integer ? "an integer" : "a number";
    const minimum = options.allowZero ? "zero or greater" : "greater than zero";
    throw new Error(`${name} must be ${qualifier} ${minimum}; received ${JSON.stringify(raw)}`);
  }
  return value;
}

function readBoolean(env: Environment, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new Error(`${name} must be true or false; received ${JSON.stringify(raw)}`);
}

function readHttpUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }
  return value.replace(/\/+$/, "");
}

/** A command variable that is set but empty means "disabled"; an unset variable means "use the default". */
function readCommand(env: Environment, name: string, fallback: string): string {
  const raw = env[name];
  return raw === undefined ? fallback : raw.trim();
}

function readList(env: Environment, name: string): string[] {
  return (env[name] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(item));
}

/** The janitor must never fix and merge into its own repository by accident. */
const ownRepositoryName = /^night[-_]janitor$/i;

/** Read configuration only from the supplied environment (process.env by default). */
export function loadConfig(env: Environment = process.env): AppConfig {
  const missing = requiredEnvironmentVariables.filter((name) => env[name]?.trim() === undefined || env[name]?.trim() === "");
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const githubRepo = env.GITHUB_REPO!.trim();
  if (ownRepositoryName.test(githubRepo) && !readBoolean(env, "ALLOW_SELF_TARGET", false)) {
    throw new Error(
      `GITHUB_REPO=${githubRepo} is this project's own repository. Point GITHUB_OWNER and GITHUB_REPO at the repository the janitor should clean (for example your fork of an open-source project), or set ALLOW_SELF_TARGET=true to override.`,
    );
  }

  const sonarqubeUrl = readHttpUrl(env.SONARQUBE_URL!.trim(), "SONARQUBE_URL");
  const discordWebhook = env.DISCORD_WEBHOOK_URL?.trim();
  const baseBranch = env.TARGET_BASE_BRANCH?.trim();

  return {
    githubToken: env.GITHUB_TOKEN!.trim(),
    githubOwner: env.GITHUB_OWNER!.trim(),
    githubRepo,
    sonarqubeUrl,
    sonarqubeToken: env.SONARQUBE_TOKEN!.trim(),
    sonarqubeProjectKey: env.SONARQUBE_PROJECT_KEY!.trim(),
    cycleMinutes: readNumber(env, "CYCLE_MINUTES", 15),
    runHours: readNumber(env, "RUN_HOURS", 8),
    dryRun: readBoolean(env, "DRY_RUN", true),
    maxMergesPerDay: readNumber(env, "MAX_MERGES_PER_DAY", 5, { integer: true, allowZero: true }),
    qualityGatePollSeconds: readNumber(env, "QUALITY_GATE_POLL_SECONDS", 30),
    qualityGateTimeoutMinutes: readNumber(env, "QUALITY_GATE_TIMEOUT_MINUTES", 15),
    tirionCommand: env.TIRION_COMMAND?.trim() || "tirion",
    installCommand: readCommand(env, "TARGET_INSTALL_COMMAND", DEFAULT_INSTALL_COMMAND),
    testCommand: readCommand(env, "TARGET_TEST_COMMAND", DEFAULT_TEST_COMMAND),
    tirionPassthroughEnv: readList(env, "TIRION_ENV_PASSTHROUGH"),
    exitWhenIdle: readBoolean(env, "EXIT_WHEN_IDLE", false),
    ...(baseBranch ? { baseBranch } : {}),
    ...(discordWebhook ? { discordWebhookUrl: readHttpUrl(discordWebhook, "DISCORD_WEBHOOK_URL") } : {}),
  };
}
