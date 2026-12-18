import type { SonarIssue } from "./sonarqube.js";

export const MAX_FAILED_ATTEMPTS = 3;
export type AttemptCounts = ReadonlyMap<string, number> | Readonly<Record<string, number>>;

export interface IssueRanking {
  readonly effortMinutes?: number;
  readonly affectedLines?: number;
  readonly scopeRank: number;
}

export function failedAttemptCount(issueKey: string, attempts: AttemptCounts): number {
  if (attempts instanceof Map) return attempts.get(issueKey) ?? 0;
  return (attempts as Readonly<Record<string, number>>)[issueKey] ?? 0;
}

export function shouldSkipIssue(issueKey: string, attempts: AttemptCounts): boolean {
  return failedAttemptCount(issueKey, attempts) >= MAX_FAILED_ATTEMPTS;
}

/** Parse SonarQube effort/debt strings such as "5min", "1h 30min", and "2d". */
export function parseEffortMinutes(effort: string | undefined): number | undefined {
  if (!effort) return undefined;
  let total = 0;
  let matched = false;
  for (const match of effort.matchAll(/(\d+(?:\.\d+)?)\s*(d|h|min|m)\b/gi)) {
    const amount = Number(match[1]);
    const unit = match[2]?.toLowerCase();
    total += amount * (unit === "d" ? 480 : unit === "h" ? 60 : 1);
    matched = true;
  }
  return matched ? total : undefined;
}

export function issueRanking(issue: SonarIssue): IssueRanking {
  const range = issue.textRange;
  const affectedLines = range
    ? Math.max(1, range.endLine - range.startLine + 1)
    : issue.line === undefined ? undefined : 1;
  return {
    effortMinutes: parseEffortMinutes(issue.effort ?? issue.debt),
    affectedLines,
    scopeRank: range ? 0 : issue.line === undefined ? 2 : 1,
  };
}

const severityOrder: Readonly<Record<string, number>> = {
  BLOCKER: 0,
  CRITICAL: 1,
  MAJOR: 2,
  MINOR: 3,
  INFO: 4,
};

function compareOptionalNumbers(left: number | undefined, right: number | undefined): number {
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left - right;
}

/** Return a new list with cheap, narrowly located issues first and repeated failures omitted. */
export function rankIssues(issues: readonly SonarIssue[], attempts: AttemptCounts = {}): SonarIssue[] {
  return issues
    .filter((issue) => !shouldSkipIssue(issue.key, attempts))
    .map((issue, index) => ({ issue, index, ranking: issueRanking(issue) }))
    .sort((left, right) => {
      return compareOptionalNumbers(left.ranking.effortMinutes, right.ranking.effortMinutes)
        || compareOptionalNumbers(left.ranking.affectedLines, right.ranking.affectedLines)
        || left.ranking.scopeRank - right.ranking.scopeRank
        || (severityOrder[left.issue.severity ?? ""] ?? 5) - (severityOrder[right.issue.severity ?? ""] ?? 5)
        || left.index - right.index;
    })
    .map(({ issue }) => issue);
}
