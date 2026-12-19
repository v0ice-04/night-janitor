import { test, describe, vi, beforeEach, afterEach, expect } from "vitest";
import assert from "node:assert/strict";
import { GitHubClient, CheckoutManager } from "../github.js";
import type { GitHubApi, PullRequest } from "../github.js";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";

function createMockPullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 42,
    title: "Fix",
    state: "open",
    html_url: "https://github.com/test/repo/pull/42",
    head: { ref: "branch", sha: "abc123" },
    base: { ref: "main" },
    ...overrides,
  };
}

describe("GitHubClient", () => {
  const mockApi: GitHubApi = {
    pulls: {
      list: vi.fn(),
      get: vi.fn(),
      create: vi.fn(),
      merge: vi.fn(),
      update: vi.fn(),
    },
    issues: {
      createComment: vi.fn(),
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    Object.values(mockApi.pulls).forEach(fn => vi.isMockFunction(fn) && fn.mockReset());
    mockApi.issues.createComment.mockReset();
  });

  test("constructor requires token or api", () => {
    assert.throws(() => new GitHubClient({ owner: "test", repo: "test" }), /requires a token or an API client/);
  });

  test("findPullRequestByBranch returns existing open PR", async () => {
    const existing = createMockPullRequest({ number: 1, head: { ref: "feature", sha: "abc" } });
    mockApi.pulls.list.mockResolvedValue({ data: [existing] });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.findPullRequestByBranch("feature");

    assert.ok(result);
    assert.equal(result?.number, 1);
  });

  test("findPullRequestByBranch returns undefined when no PR", async () => {
    mockApi.pulls.list.mockResolvedValue({ data: [] });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.findPullRequestByBranch("feature");

    assert.equal(result, undefined);
  });

  test("openPullRequest returns existing PR without creating", async () => {
    const existing = createMockPullRequest({ number: 1, head: { ref: "feature", sha: "abc" } });
    mockApi.pulls.list.mockResolvedValue({ data: [existing] });
    mockApi.pulls.create.mockResolvedValue({ data: createMockPullRequest({ number: 99 }) });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.openPullRequest({ branch: "feature", title: "title", body: "body" });

    assert.equal(result.created, false);
    assert.equal(result.pullRequest.number, 1);
    expect(mockApi.pulls.create).not.toHaveBeenCalled();
  });

  test("openPullRequest creates when no branch PR exists", async () => {
    mockApi.pulls.list.mockResolvedValue({ data: [] });
    const newPR = createMockPullRequest({ number: 2 });
    mockApi.pulls.create.mockResolvedValue({ data: newPR });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.openPullRequest({ branch: "feature", title: "title", body: "body" });

    assert.equal(result.created, true);
    assert.equal(result.pullRequest.number, 2);
    expect(mockApi.pulls.create).toHaveBeenCalled();
  });

  test("mergePullRequest returns already_merged for merged PR", async () => {
    const mergedPR = createMockPullRequest({ state: "closed", merged: true, merged_at: "2026-01-02T00:00:00Z" });
    mockApi.pulls.get.mockResolvedValue({ data: mergedPR });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.mergePullRequest(1);

    assert.equal(result.status, "already_merged");
    expect(mockApi.pulls.merge).not.toHaveBeenCalled();
  });

  test("mergePullRequest throws for closed unmerged PR", async () => {
    const closedPR = createMockPullRequest({ state: "closed", merged: false });
    mockApi.pulls.get.mockResolvedValue({ data: closedPR });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    
    await assert.rejects(client.mergePullRequest(1), /closed and not merged/);
  });

  test("mergePullRequest refuses when head changed", async () => {
    const openPR = createMockPullRequest({ state: "open", head: { ref: "branch", sha: "abc123" } });
    mockApi.pulls.get.mockResolvedValue({ data: openPR });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    
    await assert.rejects(
      client.mergePullRequest(1, { expectedHeadSha: "different" }),
      /head changed/
    );
  });

  test("mergePullRequest merges successfully", async () => {
    const openPR = createMockPullRequest({ state: "open" });
    mockApi.pulls.get.mockResolvedValue({ data: openPR });
    mockApi.pulls.merge.mockResolvedValue({ data: { merged: true, sha: "merge-sha" } });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.mergePullRequest(1, { mergeMethod: "squash" });

    assert.equal(result.status, "merged");
    assert.equal(result.sha, "merge-sha");
    expect(mockApi.pulls.merge).toHaveBeenCalledWith(
      expect.objectContaining({ merge_method: "squash" })
    );
  });

  test("mergePullRequest handles 405 race condition", async () => {
    const openPR = createMockPullRequest({ state: "open" });
    mockApi.pulls.get.mockResolvedValue({ data: openPR });
    
    const error = new Error("Method Not Allowed") as Error & { status: number };
    error.status = 405;
    mockApi.pulls.merge.mockRejectedValueOnce(error);
    
    const mergedPR = createMockPullRequest({ state: "closed", merged: true, merged_at: "2026-01-02T00:00:00Z" });
    mockApi.pulls.get.mockResolvedValueOnce({ data: openPR });
    mockApi.pulls.get.mockResolvedValueOnce({ data: mergedPR });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.mergePullRequest(1);

    assert.equal(result.status, "already_merged");
  });

  test("closeWithComment closes open PR", async () => {
    const openPR = createMockPullRequest({ state: "open" });
    mockApi.pulls.get.mockResolvedValue({ data: openPR });
    mockApi.issues.createComment.mockResolvedValue({ data: {} });
    mockApi.pulls.update.mockResolvedValue({ data: createMockPullRequest({ state: "closed" }) });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.closeWithComment(1, "Comment");

    assert.equal(result, true);
    expect(mockApi.issues.createComment).toHaveBeenCalled();
    expect(mockApi.pulls.update).toHaveBeenCalledWith(expect.objectContaining({ state: "closed" }));
  });

  test("closeWithComment returns false for non-open PR", async () => {
    const closedPR = createMockPullRequest({ state: "closed" });
    mockApi.pulls.get.mockResolvedValue({ data: closedPR });

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const result = await client.closeWithComment(1, "Comment");

    assert.equal(result, false);
  });

  test("countMergedSince counts correctly", async () => {
    const since = new Date("2026-01-01T00:00:00Z");
    const pr1 = createMockPullRequest({ number: 1, merged_at: "2026-01-02T00:00:00Z" });
    const pr2 = createMockPullRequest({ number: 2, merged_at: "2025-12-31T00:00:00Z" }); // Before since
    
    mockApi.pulls.list
      .mockResolvedValueOnce({ data: [pr1, pr2] });
      // Function returns after first page since data.length < 100

    const client = new GitHubClient({ owner: "test", repo: "test", api: mockApi });
    const count = await client.countMergedSince(since);

    assert.equal(count, 1); // Only pr1 is >= since
  });

  test("repositoryUrl is correct", () => {
    const client = new GitHubClient({ owner: "myorg", repo: "myrepo", token: "token" });
    assert.equal(client.repositoryUrl, "https://github.com/myorg/myrepo.git");
  });
});

