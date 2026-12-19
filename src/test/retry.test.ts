import assert from "node:assert/strict";
import { test, describe } from "vitest";
import { getHttpStatus, isRetryableHttpError, withRetry } from "../retry.js";

function httpError(status: number): Error & { status: number } {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

test("withRetry retries HTTP 429 and 5xx with exponential full-jitter delays", async () => {
  const failures = [httpError(429), httpError(503)];
  const delays: number[] = [];
  let attempts = 0;
  const result = await withRetry(async (attempt) => {
    attempts += 1;
    assert.equal(attempt, attempts);
    const failure = failures.shift();
    if (failure) throw failure;
    return "fixed";
  }, {
    maxAttempts: 4,
    initialDelayMs: 100,
    maxDelayMs: 1_000,
    random: () => 0.5,
    sleep: async (delay) => { delays.push(delay); },
  });
  assert.equal(result, "fixed");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [50, 100]);
});

test("withRetry does not retry non-retryable HTTP or non-HTTP errors", async () => {
  for (const error of [httpError(400), new Error("socket closed")]) {
    let attempts = 0;
    await assert.rejects(withRetry(async () => {
      attempts += 1;
      throw error;
    }, { sleep: async () => assert.fail("must not sleep") }), (caught: unknown) => caught === error);
    assert.equal(attempts, 1);
  }
});

test("withRetry preserves the last error after the attempt budget", async () => {
  let attempts = 0;
  const delays: number[] = [];
  await assert.rejects(withRetry(async () => {
    attempts += 1;
    throw httpError(500);
  }, {
    maxAttempts: 3,
    initialDelayMs: 10,
    random: () => 1,
    sleep: async (delay) => { delays.push(delay); },
  }), /HTTP 500/);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [11, 21]);
});

test("HTTP status detection supports Octokit response shapes", () => {
  const error = { response: { status: 502 } };
  assert.equal(getHttpStatus(error), 502);
  assert.equal(isRetryableHttpError(error), true);
  assert.equal(isRetryableHttpError({ statusCode: 429 }), true);
  assert.equal(isRetryableHttpError({ status: 302 }), false);
});
