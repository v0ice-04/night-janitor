export const requiredEnvironmentVariables = [
  "GITHUB_TOKEN",
  "GITHUB_OWNER",
  "GITHUB_REPO",
  "SONARQUBE_URL",
  "SONARQUBE_TOKEN",
  "SONARQUBE_PROJECT_KEY",
] as const;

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

/** Read configuration only from the supplied environment (process.env by default). */
export function loadConfig(env: Environment = process.env): AppConfig {
  const missing = requiredEnvironmentVariables.filter((name) => env[name]?.trim() === undefined || env[name]?.trim() === "");
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const sonarqubeUrl = readHttpUrl(env.SONARQUBE_URL!.trim(), "SONARQUBE_URL");
  const discordWebhook = env.DISCORD_WEBHOOK_URL?.trim();

  return {
    githubToken: env.GITHUB_TOKEN!.trim(),
    githubOwner: env.GITHUB_OWNER!.trim(),
    githubRepo: env.GITHUB_REPO!.trim(),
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
    ...(discordWebhook ? { discordWebhookUrl: readHttpUrl(discordWebhook, "DISCORD_WEBHOOK_URL") } : {}),
  };
}
