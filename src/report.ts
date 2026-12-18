import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { withRetry } from "./retry.js";

export type ReportIssueStatus = "merged" | "fixed" | "needs_attention" | "observed" | "skipped";

export interface ReportIssue {
  readonly key: string;
  readonly rule: string;
  readonly component: string;
  readonly severity: string;
  readonly status: ReportIssueStatus;
  readonly attempts: number;
  readonly effortMinutes?: number;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly failureReason?: string;
  readonly qualityGateReason?: string;
}

export interface CycleReport {
  readonly number: number;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly status: "running" | "completed" | "interrupted" | "failed" | "dry_run";
  readonly issuesFound: number;
  readonly mergedPrs: number;
  readonly recoveredFromCrash?: boolean;
  readonly note?: string;
}

export interface CrashRecoveryReport {
  readonly at: string;
  readonly checkpointSavedAt?: string;
  readonly detail: string;
}

export interface MorningReport {
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly dryRun: boolean;
  readonly cycles: readonly CycleReport[];
  readonly issues: readonly ReportIssue[];
  readonly recoveries?: readonly CrashRecoveryReport[];
}

export interface ReportWriteOptions {
  readonly directory?: string;
  readonly now?: () => Date;
}

function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

function safeLink(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function issueAttention(issue: ReportIssue): boolean {
  return issue.status === "needs_attention" || issue.status === "skipped";
}

export function buildHandoverSummary(report: MorningReport): string {
  const merged = report.issues.filter((issue) => issue.status === "merged").length;
  const attention = report.issues.filter(issueAttention).length;
  const recoveries = report.recoveries?.length ?? 0;
  const cycles = report.cycles.length;
  const effort = report.issues
    .filter((issue) => issue.status === "merged")
    .reduce((total, issue) => total + (issue.effortMinutes ?? 0), 0);

  if (cycles === 0) return "The janitor clocked in but never completed a cycle. Coffee refill recommended.";
  if (recoveries > 0) {
    return `${merged} PR${merged === 1 ? "" : "s"} merged across ${cycles} cycles; ${recoveries} crash ${recoveries === 1 ? "recovery" : "recoveries"} proved the checkpoint mop still works. ${attention ? `${attention} issues need a human with coffee.` : "No loose screws left for morning."}`;
  }
  if (merged > 0 && attention === 0) {
    return `The janitor merged ${merged} PR${merged === 1 ? "" : "s"} and reclaimed about ${effort} minutes. The bugs never saw the mop coming.`;
  }
  if (merged > 0) {
    return `${merged} PR${merged === 1 ? "" : "s"} merged and roughly ${effort} minutes reclaimed; ${attention} sticky mess${attention === 1 ? "" : "es"} await your morning review.`;
  }
  if (attention > 0) {
    return `No PRs crossed the finish line this time. ${attention} issue${attention === 1 ? "" : "s"} left a sticky note for the day shift.`;
  }
  if (report.dryRun) return `Dry run complete across ${cycles} cycles: the janitor inspected the mess without moving a single mop.`;
  return "No open issues made the queue. The janitor polished the doorknobs and called it a night.";
}

function issueLabel(status: ReportIssueStatus): string {
  return {
    merged: "Fixed & Merged",
    fixed: "Fixed, awaiting merge",
    needs_attention: "Needs Attention",
    observed: "Observed",
    skipped: "Skipped — Needs Attention",
  }[status];
}

function renderIssue(issue: ReportIssue): string {
  const attention = issueAttention(issue);
  const outcome = issue.status === "merged" ? "merged" : attention ? "attention" : "other";
  const search = `${issue.key} ${issue.rule} ${issue.component}`.toLowerCase();
  const prUrl = safeLink(issue.prUrl);
  const pr = prUrl
    ? `<a href="${escapeHtml(prUrl)}" target="_blank" rel="noopener noreferrer">Open PR${issue.prNumber ? ` #${issue.prNumber}` : ""}</a>`
    : "<span>No pull request link</span>";
  return `<details class="issue-card" data-outcome="${outcome}" data-search="${escapeHtml(search)}">
  <summary><span class="issue-key">${escapeHtml(issue.key)}</span><span class="pill ${issue.status}">${issueLabel(issue.status)}</span><span class="chevron" aria-hidden="true">⌄</span></summary>
  <div class="issue-body">
    <dl>
      <div><dt>SonarQube rule</dt><dd><code>${escapeHtml(issue.rule)}</code></dd></div>
      <div><dt>Component</dt><dd><code>${escapeHtml(issue.component)}</code></dd></div>
      <div><dt>Severity</dt><dd>${escapeHtml(issue.severity)}</dd></div>
      <div><dt>Attempts</dt><dd>${issue.attempts}</dd></div>
      <div><dt>Pull request</dt><dd>${pr}</dd></div>
      ${issue.effortMinutes === undefined ? "" : `<div><dt>Estimated effort</dt><dd>${issue.effortMinutes} min</dd></div>`}
    </dl>
    ${issue.failureReason ? `<p class="reason"><strong>Failure reason:</strong> ${escapeHtml(issue.failureReason)}</p>` : ""}
    ${issue.qualityGateReason ? `<p class="reason"><strong>Quality Gate:</strong> ${escapeHtml(issue.qualityGateReason)}</p>` : ""}
  </div>
</details>`;
}

export function renderMorningReportHtml(report: MorningReport, reportDate: string): string {
  const merged = report.issues.filter((issue) => issue.status === "merged").length;
  const attention = report.issues.filter(issueAttention).length;
  const other = report.issues.length - merged - attention;
  const effort = report.issues
    .filter((issue) => issue.status === "merged")
    .reduce((total, issue) => total + (issue.effortMinutes ?? 0), 0);
  const recoveries = report.recoveries?.length ?? 0;
  const status = report.dryRun ? "DRY RUN" : attention > 0 ? "NEEDS REVIEW" : recoveries > 0 ? "RECOVERED" : merged > 0 ? "CLEAN SWEEP" : "QUIET NIGHT";
  const summary = buildHandoverSummary(report);
  const chartMax = Math.max(1, merged, attention, other);
  const bars = [
    { label: "Fixed & Merged", count: merged, color: "#6ee7b7" },
    { label: "Needs Attention", count: attention, color: "#fda4af" },
    { label: "Observed / Awaiting", count: other, color: "#93c5fd" },
  ].map((bar, index) => {
    const width = Math.round((bar.count / chartMax) * 300);
    const y = 28 + index * 54;
    return `<text x="0" y="${y + 13}" class="bar-label">${bar.label}</text><rect x="174" y="${y}" width="300" height="22" rx="7" class="bar-track"/><rect x="174" y="${y}" width="${width}" height="22" rx="7" fill="${bar.color}"/><text x="486" y="${y + 15}" class="bar-value">${bar.count}</text>`;
  }).join("");

  const timeline = [
    ...report.cycles.map((cycle) => ({
      at: cycle.startedAt,
      html: `<li class="timeline-event cycle"><time datetime="${escapeHtml(cycle.startedAt)}">${escapeHtml(cycle.startedAt)}</time><div><strong>Cycle ${cycle.number} · ${escapeHtml(cycle.status)}</strong><p>${cycle.issuesFound} issues found, ${cycle.mergedPrs} merged${cycle.recoveredFromCrash ? " · crash recovery active" : ""}${cycle.note ? ` · ${escapeHtml(cycle.note)}` : ""}</p></div></li>`,
    })),
    ...(report.recoveries ?? []).map((recovery) => ({
      at: recovery.at,
      html: `<li class="timeline-event recovery"><time datetime="${escapeHtml(recovery.at)}">${escapeHtml(recovery.at)}</time><div><strong>Crash recovery</strong><p>${escapeHtml(recovery.detail)}${recovery.checkpointSavedAt ? ` · checkpoint ${escapeHtml(recovery.checkpointSavedAt)}` : ""}</p></div></li>`,
    })),
  ].sort((left, right) => left.at.localeCompare(right.at)).map((event) => event.html).join("");

  const checklist = report.issues.filter(issueAttention).map((issue) => `<label class="check-item"><input type="checkbox" data-check-id="${escapeHtml(issue.key)}"><span><strong>${escapeHtml(issue.key)}</strong> — ${escapeHtml(issue.failureReason ?? issue.qualityGateReason ?? "Review this issue before the next night shift.")}</span></label>`).join("");
  const issues = report.issues.map(renderIssue).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>Night Shift Handover · ${escapeHtml(reportDate)}</title>
  <style>
    :root { --bg:#0b1020; --panel:#121a2d; --line:#273451; --text:#e5edf9; --muted:#98a7bf; --accent:#a5b4fc; --green:#6ee7b7; --rose:#fda4af; }
    * { box-sizing:border-box; } body { margin:0; background:radial-gradient(circle at top right,#1e2747 0,var(--bg) 38%); color:var(--text); font:15px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
    main { width:min(1120px,calc(100% - 32px)); margin:0 auto; padding:48px 0 64px; } header { border-bottom:1px solid var(--line); padding-bottom:28px; }
    .eyebrow { color:var(--accent); font-size:12px; font-weight:800; letter-spacing:.18em; text-transform:uppercase; } h1 { font-size:clamp(32px,6vw,58px); line-height:1.05; margin:10px 0 16px; }
    h2 { margin:0 0 16px; font-size:21px; } code { overflow-wrap:anywhere; color:#c4b5fd; } a { color:#93c5fd; } a:hover { color:#dbeafe; }
    .badge,.pill { display:inline-flex; align-items:center; border:1px solid var(--line); border-radius:999px; padding:4px 10px; font-size:11px; font-weight:800; letter-spacing:.08em; }
    .badge { color:var(--green); border-color:#3b7666; background:#12372f; } .handover { max-width:800px; color:#c6d2e5; font-size:17px; }
    .metrics { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; margin-top:24px; } .metric,.panel { background:color-mix(in srgb,var(--panel) 94%,transparent); border:1px solid var(--line); border-radius:16px; }
    .metric { padding:18px; } .metric strong { display:block; font-size:30px; } .metric span { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.08em; }
    .dashboard-grid { display:grid; grid-template-columns:1fr 1fr; gap:16px; margin:16px 0; } .panel { padding:22px; margin-top:16px; } .dashboard-grid .panel { margin-top:0; }
    .controls { display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between; } .tabs { display:flex; gap:6px; flex-wrap:wrap; }
    .tab { border:1px solid var(--line); border-radius:9px; background:transparent; color:var(--muted); padding:8px 12px; cursor:pointer; } .tab[aria-selected="true"] { background:#29365a; color:white; border-color:#64748b; }
    #issue-search { min-width:min(100%,280px); background:#0b1222; color:var(--text); border:1px solid var(--line); border-radius:9px; padding:9px 12px; } #visible-count { color:var(--muted); font-size:13px; }
    #issue-list { display:grid; gap:10px; margin-top:18px; } .issue-card { border:1px solid var(--line); border-radius:12px; background:#0d1527; overflow:hidden; } .issue-card[hidden] { display:none; }
    .issue-card summary { display:grid; grid-template-columns:1fr auto auto; align-items:center; gap:12px; padding:15px 17px; cursor:pointer; list-style:none; } .issue-card summary::-webkit-details-marker { display:none; }
    .issue-card[open] .chevron { transform:rotate(180deg); } .issue-key { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; overflow-wrap:anywhere; } .chevron { color:var(--muted); transition:transform .18s; }
    .pill.merged { color:var(--green); } .pill.needs_attention,.pill.skipped { color:var(--rose); } .pill.fixed,.pill.observed { color:#93c5fd; }
    .issue-body { padding:0 17px 17px; } dl { display:grid; grid-template-columns:1fr 1fr; gap:12px; margin:0; } dl div { min-width:0; } dt { color:var(--muted); font-size:12px; } dd { margin:3px 0 0; }
    .reason { border-left:3px solid var(--rose); background:#281827; padding:10px 12px; overflow-wrap:anywhere; } .empty { color:var(--muted); padding:20px 0; }
    .checklist { display:grid; gap:10px; } .check-item { display:flex; align-items:flex-start; gap:10px; border:1px solid var(--line); border-radius:10px; padding:11px; cursor:pointer; } .check-item:has(input:checked) { opacity:.62; text-decoration:line-through; } input { accent-color:var(--accent); margin-top:4px; }
    svg { width:100%; height:auto; } .bar-label,.bar-value { fill:var(--text); font:12px system-ui; } .bar-track { fill:#202b45; } .bar-value { font-weight:800; }
    .timeline { list-style:none; margin:0; padding:0; } .timeline-event { display:grid; grid-template-columns:190px 1fr; gap:18px; position:relative; padding:0 0 22px; } .timeline-event time { color:var(--muted); font:12px ui-monospace,monospace; }
    .timeline-event div { border-left:3px solid #64748b; padding-left:15px; } .timeline-event.recovery div { border-color:var(--rose); } .timeline-event p { color:var(--muted); margin:4px 0 0; } footer { color:var(--muted); margin-top:28px; font-size:12px; }
    @media (max-width:760px) { .metrics { grid-template-columns:1fr 1fr; } .dashboard-grid { grid-template-columns:1fr; } dl { grid-template-columns:1fr; } .timeline-event { grid-template-columns:1fr; gap:5px; } .issue-card summary { grid-template-columns:1fr auto; } .chevron { display:none; } }
  </style>
</head>
<body data-report-date="${escapeHtml(reportDate)}">
<main>
  <header>
    <div class="eyebrow">Night Janitor · ${escapeHtml(reportDate)}</div>
    <h1>Night Shift Handover</h1>
    <span class="badge" id="run-status">${status}</span>
    <p class="handover">${escapeHtml(summary)}</p>
    <div class="metrics" aria-label="Run statistics">
      <div class="metric"><strong>${report.cycles.length}</strong><span>Cycles</span></div>
      <div class="metric"><strong>${merged}</strong><span>Merged PRs</span></div>
      <div class="metric"><strong>${effort}</strong><span>Est. minutes saved</span></div>
      <div class="metric"><strong>${recoveries}</strong><span>Crash recoveries</span></div>
    </div>
  </header>

  <section class="panel" aria-labelledby="issues-heading">
    <h2 id="issues-heading">Issue Handover</h2>
    <div class="controls">
      <div class="tabs" role="tablist" aria-label="Filter issue outcomes">
        <button class="tab" role="tab" aria-selected="true" data-filter="all" aria-controls="issue-list">All</button>
        <button class="tab" role="tab" aria-selected="false" data-filter="merged" aria-controls="issue-list">Fixed &amp; Merged</button>
        <button class="tab" role="tab" aria-selected="false" data-filter="attention" aria-controls="issue-list">Needs Attention</button>
      </div>
      <label><span class="eyebrow">Live search </span><input id="issue-search" type="search" placeholder="Issue key, rule, component…" autocomplete="off"></label>
      <span id="visible-count" aria-live="polite"></span>
    </div>
    <div id="issue-list">${issues || '<p class="empty">No issues were recorded during this run.</p>'}</div>
  </section>

  <div class="dashboard-grid">
    <section class="panel" aria-labelledby="attention-heading">
      <h2 id="attention-heading">Needs Your Attention</h2>
      <p class="empty">Morning checklist · progress is saved in this browser.</p>
      <div class="checklist">${checklist || '<p class="empty">Nothing needs a human mop this morning. ✨</p>'}</div>
    </section>
    <section class="panel" aria-labelledby="outcomes-heading">
      <h2 id="outcomes-heading">Outcomes</h2>
      <svg viewBox="0 0 520 176" role="img" aria-labelledby="chart-title chart-desc">
        <title id="chart-title">Issue outcome bar chart</title><desc id="chart-desc">${merged} merged, ${attention} needing attention, ${other} observed or awaiting merge.</desc>${bars}
      </svg>
    </section>
  </div>

  <section class="panel" aria-labelledby="timeline-heading">
    <h2 id="timeline-heading">Cycle &amp; Crash-Recovery Timeline</h2>
    <ol class="timeline">${timeline || '<li class="empty">No cycle or recovery events were recorded.</li>'}</ol>
  </section>
  <footer>Self-contained Night Janitor report · Started ${escapeHtml(report.startedAt)}${report.finishedAt ? ` · Finished ${escapeHtml(report.finishedAt)}` : ""}</footer>
</main>
<script>
(() => {
  const cards = Array.from(document.querySelectorAll('.issue-card'));
  const tabs = Array.from(document.querySelectorAll('[data-filter]'));
  const search = document.getElementById('issue-search');
  const visibleCount = document.getElementById('visible-count');
  let filter = 'all';
  function applyFilters() {
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    for (const card of cards) {
      const matchesTab = filter === 'all' || card.dataset.outcome === filter;
      const matchesSearch = !query || card.dataset.search.includes(query);
      card.hidden = !(matchesTab && matchesSearch);
      if (!card.hidden) visible += 1;
    }
    visibleCount.textContent = visible + ' of ' + cards.length + ' issues';
  }
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      filter = tab.dataset.filter;
      for (const item of tabs) item.setAttribute('aria-selected', String(item === tab));
      applyFilters();
    });
  }
  search.addEventListener('input', applyFilters);
  applyFilters();

  const storageKey = 'night-janitor-checklist:' + document.body.dataset.reportDate;
  const checkboxes = Array.from(document.querySelectorAll('[data-check-id]'));
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey) || '{}'); } catch { saved = {}; }
  for (const checkbox of checkboxes) {
    checkbox.checked = saved[checkbox.dataset.checkId] === true;
    checkbox.addEventListener('change', () => {
      saved[checkbox.dataset.checkId] = checkbox.checked;
      try { localStorage.setItem(storageKey, JSON.stringify(saved)); } catch { /* Storage can be disabled; the checklist still works for this view. */ }
    });
  }
})();
</script>
</body>
</html>`;
}

/** Write runs/report-YYYY-MM-DD.html with all CSS, SVG, data, and JavaScript inline. */
export async function writeMorningReportHtml(report: MorningReport, options: ReportWriteOptions = {}): Promise<string> {
  const finishedAt = report.finishedAt ?? (options.now ?? (() => new Date()))().toISOString();
  const reportDate = finishedAt.slice(0, 10);
  const directory = resolve(options.directory ?? "runs");
  const filePath = join(directory, `report-${reportDate}.html`);
  await mkdir(directory, { recursive: true });
  await writeFile(filePath, renderMorningReportHtml({ ...report, finishedAt }, reportDate), "utf8");
  return filePath;
}

/** Optionally send the morning summary and self-contained HTML file to Discord. */
export async function sendDiscordReport(
  webhookUrl: string,
  reportPath: string,
  report: MorningReport,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  const html = await readFile(reportPath, "utf8");
  const summary = buildHandoverSummary(report);
  await withRetry(async () => {
    const form = new FormData();
    form.append("payload_json", JSON.stringify({ username: "Night Janitor", content: `**Night Shift Handover**\n${summary}` }));
    form.append("files[0]", new Blob([html], { type: "text/html" }), basename(reportPath));
    const response = await fetchImpl(webhookUrl, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      const error = new Error(`Discord webhook HTTP ${response.status}`) as Error & { status: number };
      error.status = response.status;
      throw error;
    }
  });
}
