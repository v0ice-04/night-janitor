import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vitest";
import { CheckpointStore } from "../checkpoint.js";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "nj-archive-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

test("archive moves the checkpoint aside so the next start is fresh", () => {
  const store = new CheckpointStore<{ value: number }>(join(directory, "checkpoint.json"));
  store.save({ value: 1 });
  const archived = store.archive("completed/2026-01-02T00:00:00Z");
  assert.ok(archived && existsSync(archived));
  assert.equal(existsSync(store.filePath), false);
  assert.equal(store.resume(), undefined);
  assert.equal(readdirSync(join(directory, "archive")).length, 1);
  assert.match(archived, /checkpoint-completed-2026-01-02T00-00-00Z\.json$/);
});

test("archive does nothing when there is no checkpoint", () => {
  const store = new CheckpointStore<{ value: number }>(join(directory, "checkpoint.json"));
  assert.equal(store.archive("x"), undefined);
});
