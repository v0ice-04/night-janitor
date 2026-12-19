import { withRetry, type RetryOptions } from "./retry.js";

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly component: string;
  readonly severity?: string;
  readonly status: string;
  readonly message: string;
  readonly type?: string;
  readonly effort?: string;
  readonly debt?: string;
  readonly line?: number;
  readonly textRange?: {
    readonly startLine: number;
    readonly endLine: number;
    readonly startOffset?: number;
    readonly endOffset?: number;
  };
  readonly tags?: readonly string[];
}

export interface QualityGateCondition {
  readonly metricKey: string;
  readonly status: string;
  readonly comparator?: string;
  readonly errorThreshold?: string;
  readonly actualValue?: string;
}

export interface QualityGateStatus {
  readonly status: string;
  readonly conditions: readonly QualityGateCondition[];
}

export interface SonarQubeClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly projectKey: string;
  readonly fetchImpl?: typeof fetch;
  readonly retry?: RetryOptions;
}

export class SonarHttpError extends Error {
  constructor(readonly status: number, url: string, body: string) {
    super(`SonarQube HTTP ${status} for ${url}${body ? `: ${body.slice(0, 500)}` : ""}`);
    this.name = "SonarHttpError";
  }
}

interface IssuePage {
  readonly total?: number;
  readonly paging?: { readonly total?: number };
  readonly issues?: readonly SonarIssue[];
}

export class SonarQubeClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly projectKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly retry?: RetryOptions;

  constructor(options: SonarQubeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authorization = `Basic ${Buffer.from(`${options.token}:`, "utf8").toString("base64")}`;
    this.projectKey = options.projectKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.retry = options.retry;
  }

  private async request<T>(path: string, parameters: Record<string, string>): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);

    return withRetry(async () => {
      const response = await this.fetchImpl(url, {
        headers: { accept: "application/json", authorization: this.authorization },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new SonarHttpError(response.status, url.toString(), await response.text());
      return await response.json() as T;
    }, this.retry);
  }

  /** Fetch every unresolved issue, following SonarQube's pagination. */
  async fetchOpenIssues(): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    const pageSize = 100;
    for (let page = 1; ; page += 1) {
      const result = await this.request<IssuePage>("/api/issues/search", {
        componentKeys: this.projectKey,
        resolved: "false",
        additionalFields: "_all",
        ps: String(pageSize),
        p: String(page),
      });
      const pageIssues = result.issues ?? [];
      if (pageIssues.length === 0) break;
      issues.push(...pageIssues);
      const total = result.paging?.total ?? result.total ?? issues.length;
      if (issues.length >= total) break;
      // Continue to next page if we haven't reached total, even if page has fewer than pageSize
      // (this handles the last partial page correctly)
    }
    return issues;
  }

  async getPullRequestQualityGate(pullRequest: number | string): Promise<QualityGateStatus> {
    const result = await this.request<{ projectStatus?: QualityGateStatus }>("/api/qualitygates/project_status", {
      projectKey: this.projectKey,
      pullRequest: String(pullRequest),
    });
    if (!result.projectStatus || typeof result.projectStatus.status !== "string") {
      throw new Error(`SonarQube returned no quality gate for pull request ${pullRequest}`);
    }
    return { status: result.projectStatus.status, conditions: result.projectStatus.conditions ?? [] };
  }
}
