import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, afterEach } from "vitest";
import { createLogger, REDACTED, redact } from "../logger.js";

let testDirectory: string;

afterEach(async () => {
  if (testDirectory) {
    await rm(testDirectory, { recursive: true, force: true });
    testDirectory = "";
  }
});

test("logger writes matching redacted JSONL and text events", async () => {
  testDirectory = await mkdtemp(join(tmpdir(), "night-janitor-logs-"));
  const logger = createLogger({
    directory: testDirectory,
    runId: "unit-test",
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    secretValues: ["super-secret-value"],
  });
  const context: Record<string, unknown> = {
    token: "field-secret",
    nested: { password: "hunter2", safe: "visible" },
    message: "contains super-secret-value",
  };
  context.circular = context;
  logger.info("super-secret-value Bearer abc.def", context);

  const jsonl = await readFile(logger.jsonlPath, "utf8");
  const text = await readFile(logger.textPath, "utf8");
  for (const output of [jsonl, text]) {
    assert.ok(!output.includes("super-secret-value"));
    assert.ok(!output.includes("abc.def"));
    assert.ok(!output.includes("field-secret"));
    assert.ok(!output.includes("hunter2"));
    assert.ok(output.includes(REDACTED));
    assert.ok(output.includes("visible"));
  }
  const event = JSON.parse(jsonl.trim()) as {
    timestamp: string;
    level: string;
    context: { token: string; nested: { password: string }; circular: string };
  };
  assert.equal(event.timestamp, "2026-01-02T03:04:05.000Z");
  assert.equal(event.level, "info");
  assert.equal(event.context.token, REDACTED);
  assert.equal(event.context.nested.password, REDACTED);
  assert.equal(event.context.circular, "[Circular]");
  assert.match(logger.jsonlPath, /unit-test\.jsonl$/);
  assert.match(logger.textPath, /unit-test\.log$/);
});

test("redact handles errors and authorization headers", () => {
  const value = redact({ error: new Error("failed with known-secret"), authorization: "Bearer visible" }, ["known-secret"]) as {
    error: { message: string };
    authorization: string;
  };
  assert.equal(value.error.message, `failed with ${REDACTED}`);
  assert.equal(value.authorization, REDACTED);
});