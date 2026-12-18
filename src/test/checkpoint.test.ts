import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore } from "../checkpoint.js";

interface State {
  readonly cycle: number;
  readonly issues: readonly string[];
}

test("checkpoint save/resume round-trips state through an atomic JSON file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "night-janitor-state-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "nested", "checkpoint.json");
  const store = new CheckpointStore<State>(path, { now: () => new Date("2026-01-02T00:00:00.000Z") });
  assert.equal(store.resume(), undefined);
  store.save({ cycle: 2, issues: ["SONAR-1"] });
  store.save({ cycle: 3, issues: ["SONAR-1", "SONAR-2"] });

  const resumed = store.resume();
  assert.deepEqual(resumed, {
    version: 1,
    savedAt: "2026-01-02T00:00:00.000Z",
    state: { cycle: 3, issues: ["SONAR-1", "SONAR-2"] },
  });
  assert.equal(store.lastCorruption, undefined);
  assert.deepEqual(await readdir(join(directory, "nested")), ["checkpoint.json"]);
  assert.match(await readFile(path, "utf8"), /"cycle": 3/);
});

test("checkpoint resume quarantines corrupt JSON without destroying evidence", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "night-janitor-corrupt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "checkpoint.json");
  await writeFile(path, "{not-json", "utf8");
  const store = new CheckpointStore<State>(path);
  assert.equal(store.resume(), undefined);
  assert.ok(store.lastCorruption);
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^checkpoint\.json\.corrupt-/);
  assert.equal(await readFile(join(directory, files[0]!), "utf8"), "{not-json");
});

test("checkpoint rejects undefined state and invalid envelopes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "night-janitor-envelope-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "checkpoint.json");
  const store = new CheckpointStore<State>(path);
  assert.throws(() => store.save(undefined as unknown as State), /must not be undefined/);
  await writeFile(path, JSON.stringify({ version: 99 }), "utf8");
  assert.throws(() => store.resume(), /Invalid checkpoint envelope/);
});
