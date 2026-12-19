import assert from "node:assert/strict";
import { test, describe } from "vitest";
import { issueRanking, parseEffortMinutes, rankIssues, shouldSkipIssue } from "../ranking.js";
import type { SonarIssue } from "../sonarqube.js";

function issue(key: string, effort?: string, startLine?: number, endLine?: number, severity = "MAJOR"): SonarIssue {
  return {
    key,
    rule: "typescript:S100",
    component: `src/${key}.ts`,
    severity,
    status: "OPEN",
    message: "Fix this issue",
    ...(effort ? { effort } : {}),
    ...(startLine === undefined ? {} : {
      line: startLine,
      textRange: { startLine, endLine: endLine ?? startLine },
    }),
  };
}

test("rankIssues puts small well-scoped issues first without mutating input", () => {
  const input = [
    issue("large", "2h", 1, 80, "BLOCKER"),
    issue("small-wide", "5min", 10, 20),
    issue("small-focused", "5min", 4, 4),
    issue("unknown"),
    issue("line-only", "5min"),
  ];
  const snapshot = [...input];
  const ranked = rankIssues(input);
  assert.deepEqual(ranked.map((item) => item.key), ["small-focused", "small-wide", "line-only", "large", "unknown"]);
  assert.deepEqual(input, snapshot);
});

test("rankIssues skips issues after three failed attempts using maps or records", () => {
  const issues = [issue("retry", "1min"), issue("skip", "1min"), issue("fresh", "1min")];
  const attempts = new Map([["skip", 3], ["retry", 2]]);
  assert.deepEqual(rankIssues(issues, attempts).map((item) => item.key), ["retry", "fresh"]);
  assert.deepEqual(rankIssues(issues, { skip: 4 }).map((item) => item.key), ["retry", "fresh"]);
  assert.equal(shouldSkipIssue("skip", attempts), true);
  assert.equal(shouldSkipIssue("retry", attempts), false);
});

test("ranking parses Sonar effort and line scope", () => {
  assert.equal(parseEffortMinutes("1h 30min"), 90);
  assert.equal(parseEffortMinutes("2d"), 960);
  assert.equal(parseEffortMinutes("eventually"), undefined);
  assert.deepEqual(issueRanking(issue("scoped", "5min", 3, 5)), { effortMinutes: 5, affectedLines: 3, scopeRank: 0 });
});
