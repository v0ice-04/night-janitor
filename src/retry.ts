export interface RetryOptions {
  /** Total attempts, including the initial call. Defaults to 4. */
  readonly maxAttempts?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly random?: () => number;
  readonly sleep?: (delayMs: number) => Promise<void>;
}

const defaultSleep = (delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs));

/** Extract common fetch, Octokit, and Node HTTP error status shapes. */
export function getHttpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const status = candidate.status ?? candidate.statusCode ?? candidate.response?.status;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

export function isRetryableHttpError(error: unknown): boolean {
  const status = getHttpStatus(error);
  return status === 429 || (status !== undefined && status >= 500 && status <= 599);
}

/** Retry only HTTP 429 and 5xx failures, using exponential backoff with full jitter. */
export async function withRetry<T>(operation: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 4));
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 250);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 10_000);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableHttpError(error)) throw error;
      const exponentialDelay = Math.min(maxDelayMs, initialDelayMs * 2 ** (attempt - 1));
      const jitteredDelay = Math.floor(random() * (exponentialDelay + 1));
      await sleep(jitteredDelay);
    }
  }
}
