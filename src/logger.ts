import { appendFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

export const REDACTED = "[REDACTED]";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogContext = Readonly<Record<string, unknown>>;

export interface Logger {
  readonly runId: string;
  readonly jsonlPath: string;
  readonly textPath: string;
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
}

export interface LoggerOptions {
  readonly directory?: string;
  readonly runId?: string;
  readonly secretValues?: Iterable<string | undefined>;
  readonly now?: () => Date;
}

const sensitiveKey = /(authorization|cookie|credential|password|secret|token|api[-_]?key|private[-_]?key)/i;

function redactString(value: string, secrets: readonly string[]): string {
  let redacted = value.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);
  for (const secret of secrets) {
    if (secret.length > 0) redacted = redacted.split(secret).join(REDACTED);
  }
  return redacted;
}

/** Recursively redact sensitive keys, known secret values, credentials, and circular structures. */
export function redact(value: unknown, secretValues: Iterable<string | undefined> = []): unknown {
  const secrets = [...new Set([...secretValues].filter((item): item is string => Boolean(item)))].sort((a, b) => b.length - a.length);
  const seen = new WeakSet<object>();

  function visit(item: unknown, key?: string): unknown {
    if (key && sensitiveKey.test(key)) return REDACTED;
    if (typeof item === "string") return redactString(item, secrets);
    if (typeof item === "bigint") return item.toString();
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return "[Circular]";
    seen.add(item);

    if (item instanceof Date) return item.toISOString();
    if (item instanceof Error) {
      return {
        name: item.name,
        message: redactString(item.message, secrets),
        ...(item.stack ? { stack: redactString(item.stack, secrets) } : {}),
      };
    }
    if (Array.isArray(item)) return item.map((entry) => visit(entry));

    return Object.fromEntries(Object.entries(item).map(([entryKey, entryValue]) => [entryKey, visit(entryValue, entryKey)]));
  }

  return visit(value);
}

/** Create a run logger that appends the same redacted event to JSONL and human-readable text files. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const now = options.now ?? (() => new Date());
  const generatedId = `${now().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  const runId = (options.runId ?? generatedId).replace(/[^A-Za-z0-9._-]/g, "_");
  const directory = resolve(options.directory ?? "runs");
  const jsonlPath = join(directory, `${runId}.jsonl`);
  const textPath = join(directory, `${runId}.log`);
  const secrets = options.secretValues ?? [];
  mkdirSync(directory, { recursive: true });

  function write(level: LogLevel, message: string, context?: LogContext): void {
    const timestamp = now().toISOString();
    const safeMessage = redact(message, secrets) as string;
    const safeContext = context === undefined ? undefined : redact(context, secrets);
    const event = { timestamp, level, message: safeMessage, ...(safeContext === undefined ? {} : { context: safeContext }) };
    appendFileSync(jsonlPath, `${JSON.stringify(event)}\n`, "utf8");
    const suffix = safeContext === undefined ? "" : ` ${JSON.stringify(safeContext)}`;
    appendFileSync(textPath, `${timestamp} ${level.toUpperCase()} ${safeMessage}${suffix}\n`, "utf8");
  }

  return {
    runId,
    jsonlPath,
    textPath,
    debug: (message, context) => write("debug", message, context),
    info: (message, context) => write("info", message, context),
    warn: (message, context) => write("warn", message, context),
    error: (message, context) => write("error", message, context),
  };
}
