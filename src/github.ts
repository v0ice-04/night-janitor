import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Octokit } from "octokit";

const execFileAsync = promisify(execFile);

export interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly html_url: string;
  readonly merged?: boolean;
  readonly merged_at?: string | null;
  readonly head: { readonly ref: string; readonly sha: string };
  readonly base: { readonly ref: string };
}

export interface GitHubApi {
  readonly pulls: {
    list(parameters: Record<string, unknown>): Promise<{ data: PullRequest[] }>;
    get(parameters: Record<string, unknown>): Promise<{ data: PullRequest }>;
    create(parameters: Record<string, unknown>): Promise<{ data: PullRequest }>;
    merge(parameters: Record<string, unknown>): Promise<{ data: { merged: boolean; message?: string; sha?: string } }>;
    update(parameters: Record<string, unknown>): Promise<{ data: PullRequest }>;
  };
  readonly issues: {
    createComment(parameters: Record<string, unknown>): Promise<{ data: unknown }>;
  };
}

export interface GitHubClientOptions {
  readonly owner: string;
  readonly repo: string;
  readonly token?: string;
  readonly api?: GitHubApi;
}

export interface OpenPullRequestInput {
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly base?: string;
}

export interface OpenPullRequestResult {
  readonly pullRequest: PullRequest;
  readonly created: boolean;
}

export interface MergePullRequestOptions {
  readonly expectedHeadSha?: string;
  readonly commitTitle?: string;
  readonly mergeMethod?: "merge" | "squash" | "rebase";
}

export interface MergePullRequestResult {
  readonly status: "merged" | "already_merged";
  readonly pullRequest: PullRequest;
  readonly sha?: string;
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

export class GitHubClient {
  readonly owner: string;
  readonly repo: string;
  private readonly api: GitHubApi;

  constructor(options: GitHubClientOptions) {
    if (!options.api && !options.token) throw new Error("GitHubClient requires a token or an API client");
    this.owner = options.owner;
    this.repo = options.repo;
    this.api = options.api ?? new Octokit({ auth: options.token }).rest as unknown as GitHubApi;
  }

  get repositoryUrl(): string {
    return `https://github.com/${this.owner}/${this.repo}.git`;
  }

  private parameters(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { owner: this.owner, repo: this.repo, ...extra };
  }

  async findPullRequestByBranch(branch: string): Promise<PullRequest | undefined> {
    const { data } = await this.api.pulls.list(this.parameters({
      state: "all",
      head: `${this.owner}:${branch}`,
      per_page: 100,
    }));
    return data.find((pullRequest) => pullRequest.head.ref === branch && pullRequest.state === "open")
      ?? data.find((pullRequest) => pullRequest.head.ref === branch);
  }

  /** Return an existing branch PR (open or closed) before attempting creation. */
  async openPullRequest(input: OpenPullRequestInput): Promise<OpenPullRequestResult> {
    const existing = await this.findPullRequestByBranch(input.branch);
    if (existing) return { pullRequest: existing, created: false };

    const { data } = await this.api.pulls.create(this.parameters({
      title: input.title,
      body: input.body,
      head: input.branch,
      base: input.base ?? "main",
    }));
    return { pullRequest: data, created: true };
  }

  /** Re-read the PR before merging and tolerate another worker winning the merge race. */
  async mergePullRequest(number: number, options: MergePullRequestOptions = {}): Promise<MergePullRequestResult> {
    const { data: current } = await this.api.pulls.get(this.parameters({ pull_number: number }));
    if (current.merged || current.merged_at) return { status: "already_merged", pullRequest: current };
    if (current.state !== "open") throw new Error(`Pull request #${number} is closed and not merged`);
    if (options.expectedHeadSha && current.head.sha !== options.expectedHeadSha) {
      throw new Error(`Pull request #${number} head changed; refusing to merge`);
    }

    try {
      const { data } = await this.api.pulls.merge(this.parameters({
        pull_number: number,
        ...(options.commitTitle ? { commit_title: options.commitTitle } : {}),
        merge_method: options.mergeMethod ?? "squash",
      }));
      if (!data.merged) throw new Error(`GitHub did not merge pull request #${number}: ${data.message ?? "unknown reason"}`);
      return { status: "merged", pullRequest: current, ...(data.sha ? { sha: data.sha } : {}) };
    } catch (error) {
      if (errorStatus(error) !== 405) throw error;
      const { data: afterRace } = await this.api.pulls.get(this.parameters({ pull_number: number }));
      if (afterRace.merged || afterRace.merged_at) return { status: "already_merged", pullRequest: afterRace };
      throw error;
    }
  }

  async closeWithComment(number: number, comment: string): Promise<boolean> {
    const { data: current } = await this.api.pulls.get(this.parameters({ pull_number: number }));
    if (current.state !== "open") return false;
    await this.api.issues.createComment(this.parameters({ issue_number: number, body: comment }));
    await this.api.pulls.update(this.parameters({ pull_number: number, state: "closed" }));
    return true;
  }

  async countMergedSince(since: Date): Promise<number> {
    let count = 0;
    for (let page = 1; ; page += 1) {
      const { data } = await this.api.pulls.list(this.parameters({
        state: "closed",
        sort: "updated",
        direction: "desc",
        per_page: 100,
        page,
      }));
      count += data.filter((pullRequest) => pullRequest.merged_at && new Date(pullRequest.merged_at) >= since).length;
      if (data.length < 100) return count;
    }
  }
}

export interface Checkout {
  readonly path: string;
  readonly branch: string;
}

export interface CheckoutManagerOptions {
  readonly repositoryUrl: string;
  readonly rootDirectory?: string;
  readonly baseBranch?: string;
}

function safeName(value: string): string {
  const name = value.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return name || "issue";
}

/** Keep every issue's working tree isolated under the ignored checkouts/ directory. */
export class CheckoutManager {
  private readonly repositoryUrl: string;
  private readonly rootDirectory: string;
  private readonly baseBranch: string;

  constructor(options: CheckoutManagerOptions) {
    this.repositoryUrl = options.repositoryUrl;
    this.rootDirectory = resolve(options.rootDirectory ?? "checkouts");
    this.baseBranch = options.baseBranch ?? "main";
  }

  private async git(arguments_: readonly string[], cwd?: string): Promise<void> {
    await execFileAsync("git", [...arguments_], { cwd, maxBuffer: 1024 * 1024 });
  }

  async prepare(issueKey: string, branch: string): Promise<Checkout> {
    await mkdir(this.rootDirectory, { recursive: true });
    const path = join(this.rootDirectory, safeName(issueKey));
    if (existsSync(path)) {
      if (!existsSync(join(path, ".git"))) throw new Error(`Checkout path exists but is not a Git repository: ${path}`);
      await this.git(["checkout", branch], path);
      return { path, branch };
    }

    await this.git(["clone", "--single-branch", "--branch", this.baseBranch, this.repositoryUrl, path]);
    await this.git(["checkout", "-b", branch], path);
    return { path, branch };
  }

  async remove(issueKey: string): Promise<void> {
    await rm(join(this.rootDirectory, safeName(issueKey)), { recursive: true, force: true });
  }
}
