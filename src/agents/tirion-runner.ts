import {
  CommandSubagentRunner,
  createSandbox,
  createShellSubagentProfile,
  type Sandbox,
  type SubagentProfile,
  type SubagentRunResult,
} from "@future-agi/omega-core";

export const TIRION_TIMEOUT_SECONDS = 900;
export const TIRION_RETRYABLE_EXIT_CODE = 75;

export interface TirionRunInput {
  readonly prompt: string;
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

export interface TirionRunResult {
  readonly status: "succeeded" | "retryable" | "failed";
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly resultJson?: unknown;
  readonly reason?: string;
}

export interface TirionRunnerOptions {
  readonly command?: string;
  /** Host variable names Tirion's sandbox may see, for example a model API key. Nothing else is inherited. */
  readonly passthroughEnv?: readonly string[];
  readonly runner?: CommandSubagentRunner;
  readonly sandboxFactory?: (root: string) => Sandbox;
}

export function createTirionProfile(command: string, input: TirionRunInput): SubagentProfile {
  return createShellSubagentProfile({
    id: "night-janitor-tirion",
    name: "Night Janitor Tirion worker",
    runtime: "custom",
    command,
    args: [
      "--prompt", input.prompt,
      "--format", "result-json",
      "--prompt-permission-mode", "fail-on-ask",
      "--timeout", String(TIRION_TIMEOUT_SECONDS),
    ],
    cwd: input.cwd,
    timeoutMs: TIRION_TIMEOUT_SECONDS * 1_000,
    description: "Runs one bounded, non-interactive Night Janitor fix task.",
  });
}

function parseResultJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    for (const line of trimmed.split("\n").reverse()) {
      try {
        return JSON.parse(line);
      } catch {
        // Tirion may emit human-readable lines before its result JSON.
      }
    }
  }
  return undefined;
}

function classify(result: SubagentRunResult): TirionRunResult {
  const resultJson = parseResultJson(result.stdout);
  const base = {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(resultJson === undefined ? {} : { resultJson }),
  };
  if (result.exitCode === 0 && result.status === "succeeded") return { ...base, status: "succeeded" };
  if (result.exitCode === TIRION_RETRYABLE_EXIT_CODE) {
    return { ...base, status: "retryable", reason: result.stderr || "Tirion requested a retry (exit 75)" };
  }
  return {
    ...base,
    status: "failed",
    reason: result.stderr || result.summary || `Tirion failed with exit code ${result.exitCode}`,
  };
}

export class TirionRunner {
  private readonly command: string;
  private readonly runner: CommandSubagentRunner;
  private readonly sandboxFactory: (root: string) => Sandbox;

  constructor(options: TirionRunnerOptions = {}) {
    this.command = options.command ?? "tirion";
    this.runner = options.runner ?? new CommandSubagentRunner({ defaultTimeoutMs: TIRION_TIMEOUT_SECONDS * 1_000 });
    const secretEnv = [...(options.passthroughEnv ?? [])];
    this.sandboxFactory = options.sandboxFactory
      ?? ((root) => createSandbox({ mode: "local", root, ...(secretEnv.length > 0 ? { secretEnv } : {}) }));
  }

  async run(input: TirionRunInput): Promise<TirionRunResult> {
    const profile = createTirionProfile(this.command, input);
    const sandbox = this.sandboxFactory(input.cwd);
    try {
      const result = await this.runner.run({
        task: input.prompt,
        profile,
        sandbox,
        cwd: input.cwd,
        timeoutMs: TIRION_TIMEOUT_SECONDS * 1_000,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return classify(result);
    } finally {
      await sandbox.dispose?.();
    }
  }
}
