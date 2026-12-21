import { spawn } from "node:child_process";

export interface RunCommandOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface CommandResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  /** The last part of stdout and stderr, for logs and failure reasons. */
  readonly output: string;
  readonly durationMs: number;
}

const OUTPUT_LIMIT = 6_000;
const PASSTHROUGH_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "TERM", "USER", "LOGNAME", "SHELL"] as const;

/** A minimal environment so target repository scripts never see the janitor's tokens. */
export function cleanEnvironment(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of PASSTHROUGH_KEYS) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return { ...environment, CI: "true", HUSKY: "0", NO_COLOR: "1", ...extra };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

/** Run a shell command with a timeout, killing its whole process group on timeout or abort. */
export function runCommand(command: string, options: RunCommandOptions): Promise<CommandResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    const child = spawn(command, {
      cwd: options.cwd,
      env: cleanEnvironment(options.env),
      shell: true,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const append = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, options.timeoutMs);
    const onAbort = () => killGroup(child.pid);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    const finish = (exitCode: number | null, signal: string | null, extra = "") => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        ok: exitCode === 0 && !timedOut,
        exitCode,
        signal,
        timedOut,
        output: (output + extra).trim(),
        durationMs: Date.now() - startedAt,
      });
    };
    child.once("error", (error) => finish(null, null, `\n${error.message}`));
    child.once("close", (exitCode, signal) => finish(exitCode, signal));
  });
}
