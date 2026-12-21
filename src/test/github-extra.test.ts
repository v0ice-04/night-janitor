import assert from "node:assert/strict";
import { describe, expect, test, vi } from "vitest";
import { GitHubClient, type GitHubApi, type PullRequest } from "../github.js";

function pr(number: number, ref: string, state = "open"): PullRequest {
  return { number, title: "t", state, html_url: "u", head: { ref, sha: `sha${number}` }, base: { ref: "main" } };
}

function clientWith(pages: PullRequest[][], extra: Partial<GitHubApi> = {}) {
  const list = vi.fn(async (parameters: Record<string, unknown>) => ({ data: pages[(parameters.page as number ?? 1) - 1] ?? [] }));
  const create = vi.fn(async () => ({ data: pr(99, "janitor/x-a1") }));
  const api = {
    pulls: { list, get: vi.fn(), create, merge: vi.fn(), update: vi.fn() },
    issues: { createComment: vi.fn() },
    ...extra,
  } as unknown as GitHubApi;
  return { client: new GitHubClient({ owner: "o", repo: "r", api }), list, create };
}

describe("GitHubClient additions", () => {
  test("finds an open pull request for an issue by any attempt, but not a different issue with a similar key", async () => {
    const { client } = clientWith([[pr(1, "janitor/abc2-a1"), pr(2, "feature/abc"), pr(3, "janitor/abc-a2")]]);
    const found = await client.findOpenPullRequestForIssue("abc");
    assert.equal(found?.number, 3);
    assert.equal((await clientWith([[pr(1, "janitor/abc2-a1")]]).client.findOpenPullRequestForIssue("abc")), undefined);
  });

  test("matches the bare janitor/<slug> branch too", async () => {
    const { client } = clientWith([[pr(5, "janitor/abc")]]);
    assert.equal((await client.findOpenPullRequestForIssue("abc"))?.number, 5);
  });

  test("follows pagination when looking for the pull request", async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => pr(index + 1, `other/${index}`));
    const { client, list } = clientWith([fullPage, [pr(500, "janitor/abc-a1")]]);
    assert.equal((await client.findOpenPullRequestForIssue("abc"))?.number, 500);
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("returns undefined when there is nothing to find", async () => {
    assert.equal(await clientWith([[]]).client.findOpenPullRequestForIssue("abc"), undefined);
  });

  test("detects the default branch, or returns undefined when the API cannot", async () => {
    const get = vi.fn(async () => ({ data: { default_branch: "master" } }));
    assert.equal(await clientWith([[]], { repos: { get } }).client.getDefaultBranch(), "master");
    assert.equal(await clientWith([[]]).client.getDefaultBranch(), undefined);
  });

  test("opens pull requests against the configured base branch", async () => {
    const { client, create } = clientWith([[]]);
    client.baseBranch = "master";
    await client.openPullRequest({ branch: "janitor/x-a1", title: "t", body: "b" });
    expect(create.mock.calls[0]?.[0]).toMatchObject({ base: "master", head: "janitor/x-a1" });
  });
});
