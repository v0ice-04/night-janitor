import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import { CheckoutManager } from "../github.js";

const identity = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: { ...process.env, ...identity }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** These tests use real git against a local bare repository, so they cover clone, commit and push for real. */
describe("CheckoutManager with a real git remote", () => {
  let root: string;
  let origin: string;
  let manager: CheckoutManager;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nj-checkout-"));
    origin = join(root, "origin.git");
    git(root, "init", "--bare", "-b", "main", origin);
    const seed = join(root, "seed");
    git(root, "clone", origin, seed);
    git(seed, "checkout", "-b", "main");
    writeFileSync(join(seed, "a.txt"), "one\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "seed");
    git(seed, "push", "origin", "main");
    manager = new CheckoutManager({ repositoryUrl: origin, rootDirectory: join(root, "checkouts"), baseBranch: "main" });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("clones, detects changes, commits and pushes a branch", async () => {
    const checkout = await manager.prepare("ISSUE-1", "janitor/issue-1-a1");
    assert.deepEqual(await manager.changedFiles(checkout.path), []);

    writeFileSync(join(checkout.path, "a.txt"), "two\n");
    writeFileSync(join(checkout.path, "new.txt"), "new\n");
    assert.deepEqual((await manager.changedFiles(checkout.path)).sort(), ["a.txt", "new.txt"]);

    await manager.commitAll(checkout.path, "fix: change");
    await manager.push(checkout.path, "janitor/issue-1-a1");

    assert.match(git(origin, "branch", "--list", "janitor/issue-1-a1"), /janitor\/issue-1-a1/);
    assert.equal(git(origin, "log", "-1", "--format=%an|%s", "janitor/issue-1-a1").trim(), "Night Janitor|fix: change");
    assert.equal((await manager.headSha(checkout.path)).length, 40);
  });

  test("always starts from a fresh clone, discarding leftovers from an earlier attempt", async () => {
    const first = await manager.prepare("ISSUE-2", "janitor/issue-2-a1");
    writeFileSync(join(first.path, "leftover.txt"), "junk\n");
    const second = await manager.prepare("ISSUE-2", "janitor/issue-2-a2");
    assert.equal(existsSync(join(second.path, "leftover.txt")), false);
    assert.equal(git(second.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "janitor/issue-2-a2");
  });

  test("never force-pushes: a second push of a diverged branch is rejected with a clear message", async () => {
    const one = await manager.prepare("ISSUE-3", "janitor/issue-3-a1");
    writeFileSync(join(one.path, "a.txt"), "first\n");
    await manager.commitAll(one.path, "first");
    await manager.push(one.path, "janitor/issue-3-a1");

    const two = await manager.prepare("ISSUE-3", "janitor/issue-3-a1");
    writeFileSync(join(two.path, "a.txt"), "second\n");
    await manager.commitAll(two.path, "second");
    await assert.rejects(() => manager.push(two.path, "janitor/issue-3-a1"), /git push failed/);
  });

  test("reports a clone failure without leaking anything but git's message", async () => {
    const broken = new CheckoutManager({ repositoryUrl: join(root, "missing.git"), rootDirectory: join(root, "c2"), baseBranch: "main" });
    await assert.rejects(() => broken.prepare("X", "janitor/x-a1"), /git clone failed/);
  });

  test("setBaseBranch changes the branch that is cloned", async () => {
    const seed = join(root, "seed");
    git(seed, "checkout", "-b", "develop");
    writeFileSync(join(seed, "dev.txt"), "d\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "dev");
    git(seed, "push", "origin", "develop");
    manager.setBaseBranch("develop");
    const checkout = await manager.prepare("ISSUE-4", "janitor/issue-4-a1");
    assert.equal(existsSync(join(checkout.path, "dev.txt")), true);
    await manager.remove("ISSUE-4");
    assert.equal(existsSync(checkout.path), false);
  });
});
