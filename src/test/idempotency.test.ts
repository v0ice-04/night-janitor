import assert from "node:assert/strict";
import { test, describe } from "vitest";
import { GitHubClient, type GitHubApi, type PullRequest } from "../github.js";

function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 42,
    title: "Fix Sonar issue",
    state: "open",
    html_url: "https://github.com/v0ice-04/night-janitor/pull/42",
    head: { ref: "night-janitor/sonar-1", sha: "abc123" },
    base: { ref: "main" },
    ...overrides,
  };
}

function api(overrides: {
  list?: GitHubApi["pulls"]["list"];
  get?: GitHubApi["pulls"]["get"];
  create?: GitHubApi["pulls"]["create"];
  merge?: GitHubApi["pulls"]["merge"];
} = {}): GitHubApi {
  return {
    pulls: {
      list: overrides.list ?? (async () => ({ data: [] })),
      get: overrides.get ?? (async () => ({ data: pullRequest() })),
      create: overrides.create ?? (async () => ({ data: pullRequest() })),
      merge: overrides.merge ?? (async () => ({ data: { merged: true, sha: "merge-sha" } })),
      update: async () => ({ data: pullRequest({ state: "closed" }) }),
    },
    issues: { createComment: async () => ({ data: {} }) },
  };
}

test("openPullRequest returns an existing branch PR without creating another", async () => {
  let creates = 0;
  const existing = pullRequest();
  const client = new GitHubClient({
    owner: "v0ice-04",
    repo: "night-janitor",
    api: api({
      list: async () => ({ data: [existing] }),
      create: async () => { creates += 1; return { data: pullRequest({ number: 99 }) }; },
    }),
  });
  const result = await client.openPullRequest({ branch: existing.head.ref, title: "title", body: "body" });
  assert.equal(result.created, false);
  assert.equal(result.pullRequest.number, 42);
  assert.equal(creates, 0);
});

test("openPullRequest creates only when no branch PR exists", async () => {
  let creates = 0;
  const client = new GitHubClient({
    owner: "v0ice-04",
    repo: "night-janitor",
    api: api({ create: async () => { creates += 1; return { data: pullRequest() }; } }),
  });
  const result = await client.openPullRequest({ branch: "night-janitor/sonar-1", title: "title", body: "body" });
  assert.equal(result.created, true);
  assert.equal(creates, 1);
});

test("mergePullRequest is idempotent for an already merged PR", async () => {
  let merges = 0;
  const client = new GitHubClient({
    owner: "v0ice-04",
    repo: "night-janitor",
    api: api({
      get: async () => ({ data: pullRequest({ state: "closed", merged: true, merged_at: "2026-01-02T00:00:00Z" }) }),
      merge: async () => { merges += 1; return { data: { merged: true } }; },
    }),
  });
  const result = await client.mergePullRequest(42);
  assert.equal(result.status, "already_merged");
  assert.equal(merges, 0);
});

test("mergePullRequest checks the expected head and returns the merge SHA", async () => {
  let merges = 0;
  const client = new GitHubClient({ owner: "v0ice-04", repo: "night-janitor", api: api({
    merge: async (parameters) => {
      merges += 1;
      assert.equal(parameters.merge_method, "squash");
      return { data: { merged: true, sha: "merge-sha" } };
    },
  }) });
  const result = await client.mergePullRequest(42, { expectedHeadSha: "abc123" });
  assert.equal(result.status, "merged");
  assert.equal(result.sha, "merge-sha");
  assert.equal(merges, 1);
  await assert.rejects(client.mergePullRequest(42, { expectedHeadSha: "changed" }), /head changed/);
  assert.equal(merges, 1);
});
