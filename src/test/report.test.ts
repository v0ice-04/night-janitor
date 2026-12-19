import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, afterEach } from "vitest";
import { buildHandoverSummary, writeMorningReportHtml, type MorningReport } from "../report.js";

const report: MorningReport = {
  startedAt: "2026-01-01T22:00:00.000Z",
  finishedAt: "2026-01-02T06:00:00.000Z",
  dryRun: false,
  cycles: [
    { number: 1, startedAt: "2026-01-01T22:00:00.000Z", endedAt: "2026-01-01T22:15:00.000Z", status: "completed", issuesFound: 3, mergedPrs: 1 },
    { number: 2, startedAt: "2026-01-01T22:20:00.000Z", endedAt: "2026-01-01T22:35:00.000Z", status: "interrupted", issuesFound: 2, mergedPrs: 1, recoveredFromCrash: true },
  ],
  recoveries: [{ at: "2026-01-01T22:20:00.000Z", checkpointSavedAt: "2026-01-01T22:19:00.000Z", detail: "Resumed after SIGKILL" }],
  issues: [
    { key: "SONAR-1", rule: "typescript:S1", component: "src/a.ts", severity: "MAJOR", status: "merged", attempts: 1, effortMinutes: 15, prNumber: 11, prUrl: "https://github.com/v0ice-04/night-janitor/pull/11" },
    { key: "SONAR-2", rule: "typescript:S2", component: "src/b.ts", severity: "CRITICAL", status: "merged", attempts: 2, effortMinutes: 20, prNumber: 12, prUrl: "https://github.com/v0ice-04/night-janitor/pull/12" },
    { key: "SONAR-3", rule: "typescript:S3", component: "src/c.ts", severity: "BLOCKER", status: "needs_attention", attempts: 3, failureReason: "Tirion failed", qualityGateReason: "Quality Gate ERROR — coverage below 80" },
    { key: "SONAR-4", rule: "typescript:S4", component: "src/d.ts", severity: "INFO", status: "observed", attempts: 0 },
  ],
};

let testDirectory: string;

afterEach(async () => {
  if (testDirectory) {
    await rm(testDirectory, { recursive: true, force: true });
    testDirectory = "";
  }
});

test("writeMorningReportHtml creates a dated self-contained interactive dashboard", async () => {
  testDirectory = await mkdtemp(join(tmpdir(), "night-janitor-report-"));
  const path = await writeMorningReportHtml(report, { directory: testDirectory });
  assert.equal(basename(path), "report-2026-01-02.html");
  const html = await readFile(path, "utf8");

  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /Night Shift Handover/);
  assert.match(html, /RECOVERED|NEEDS REVIEW/);
  assert.match(html, /<strong>2<\/strong><span>Cycles<\/span>/);
  assert.match(html, /<strong>2<\/strong><span>Merged PRs<\/span>/);
  assert.match(html, /<strong>35<\/strong><span>Est\. minutes saved<\/span>/);
  assert.match(html, /2 PRs merged across 2 cycles; 1 crash recovery/);
  assert.match(html, /data-filter="all"/);
  assert.match(html, /data-filter="merged"/);
  assert.match(html, /data-filter="attention"/);
  assert.match(html, /id="issue-search"/);
  assert.match(html, /data-search="sonar-1 typescript:s1 src\/a\.ts"/);
  assert.match(html, /<details class="issue-card"/);
  assert.match(html, /SonarQube rule/);
  assert.match(html, /typescript:S3/);
  assert.match(html, /BLOCKER/);
  assert.match(html, /href="https:\/\/github\.com\/v0ice-04\/night-janitor\/pull\/11"/);
  assert.match(html, /<dt>Attempts<\/dt><dd>3<\/dd>/);
  assert.match(html, /Tirion failed/);
  assert.match(html, /Quality Gate ERROR/);
  assert.match(html, /Needs Your Attention/);
  assert.match(html, /data-check-id="SONAR-3"/);
  assert.match(html, /localStorage\.getItem/);
  assert.match(html, /localStorage\.setItem/);
  assert.match(html, /night-janitor-checklist:/);
  assert.match(html, /<svg[\s\S]*Issue outcome bar chart/);
  assert.match(html, /Cycle &amp; Crash-Recovery Timeline/);
  assert.match(html, /Resumed after SIGKILL/);
  assert.match(html, /addEventListener\('input', applyFilters\)/);
  assert.match(html, /addEventListener\('click'/);
  assert.ok(!html.includes("<script src="));
  assert.ok(!html.includes("<link rel=\"stylesheet\""));
});

test("dashboard escapes issue content and rejects unsafe PR links", async () => {
  testDirectory = await mkdtemp(join(tmpdir(), "night-janitor-safe-report-"));
  const path = await writeMorningReportHtml({
    ...report,
    recoveries: [],
    issues: [{
      key: "<script>alert(1)</script>",
      rule: "rule:<unsafe>",
      component: "<img src=x onerror=alert(1)>",
      severity: "MAJOR",
      status: "needs_attention",
      attempts: 1,
      failureReason: "<b>failed</b>",
      prUrl: "javascript:alert(1)",
    }],
  }, { directory: testDirectory });
  const html = await readFile(path, "utf8");
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(!html.includes("<img src=x"));
  assert.ok(!html.includes("href=\"javascript:"));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;b&gt;failed&lt;\/b&gt;/);
});

test("handover summaries respond to real empty, dry-run, merged, and attention stats", () => {
  assert.match(buildHandoverSummary({ ...report, cycles: [] }), /never completed a cycle/);
  assert.match(buildHandoverSummary({ ...report, cycles: report.cycles, issues: [], recoveries: [] }), /No open issues/);
  assert.match(buildHandoverSummary({ ...report, dryRun: true, issues: [], recoveries: [] }), /Dry run complete across 2 cycles/);
  assert.match(buildHandoverSummary({ ...report, issues: report.issues.slice(0, 2), recoveries: [] }), /35 minutes/);
  assert.match(buildHandoverSummary({ ...report, issues: [report.issues[0]!, report.issues[2]!], recoveries: [] }), /1 sticky mess/);
});