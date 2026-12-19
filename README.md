# Night Janitor 🧹🌙

> **Omega agents that fix SonarQube issues overnight using Tirion.**  
> Wake up to clean PRs, a green Quality Gate, and an interactive Morning Handover Report—not a backlog of code smells.

[![SonarCloud Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=v0ice-04_night-janitor&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=v0ice-04_night-janitor&branch=main)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=v0ice-04_night-janitor&metric=coverage)](https://sonarcloud.io/summary/new_code?id=v0ice-04_night-janitor&branch=main)

---

## ⚡ Try it in 2 minutes (No tokens or network needed)

Judges can test the full crash-recovery and idempotency flow locally right away:

```bash
git clone https://github.com/v0ice-04/night-janitor.git
cd night-janitor
npm install
npm run build
npm test
```

**What to expect:**
- `npm test` runs **14 test suites (86 tests)** using Vitest + V8 coverage (`coverage/lcov.info`) in ~38 seconds.
- `npm run demo:crash` runs the crash-recovery demo, saving atomic checkpoints, sending `SIGKILL` mid-job, and proving it resumes cleanly without repeating completed work.

---

## 🧠 How It Works

1. **Fetch & Rank:** Pulls open issues from SonarQube/SonarCloud and ranks small, well-scoped issues first (skipping any issue after 3 failed attempts).
2. **Agent 1 — Planner & Fixer:** Checks out an isolated branch, invokes **Tirion CLI** (`--format result-json`, `--prompt-permission-mode fail-on-ask`, `--timeout 900`), runs the target repo's tests, and opens a GitHub PR (idempotently—never duplicates an open PR).
3. **Agent 2 — Verifier:** Polls SonarQube's Quality Gate on the PR. If it passes (`OK`) and `MAX_MERGES_PER_DAY` isn't reached, it squash-merges the exact verified head commit; otherwise it closes the PR with a reason.
4. **Crash-Safe Checkpoints:** Every step is saved atomically to `state/checkpoint.json` via `@future-agi/omega-core` (`writeJsonFileGuarded` + `readJsonFileSoft`).

```mermaid
flowchart LR
  SQ[SonarQube / SonarCloud] -->|Open issues| R[Issue Ranker]
  R -->|Top eligible| PF[Agent 1: Planner & Fixer]
  PF -->|ShellSubagentProfile| T[Tirion CLI]
  T -->|Edit + Test| GH[GitHub PR]
  GH -->|Poll Quality Gate| V[Agent 2: Verifier]
  V -->|OK & under cap| M[Squash Merge]
  V -->|Fail| C[Close PR + Comment]
  PF -.->|Atomic write| ST[(state/checkpoint.json)]
  V -.->|Logs & HTML| RN[(runs/)]
```

---

## 🌙 How the 6-Hour Overnight Run Works

Use the supervised runner so Night Janitor automatically restarts on any unexpected crash or signal until `RUN_HOURS` elapses:

```bash
cp .env.example .env
# Add your SONARQUBE_TOKEN, GITHUB_TOKEN, and target repo in .env
npm run build
npm run start:night:supervised
```

- **1-Minute Heartbeats & Summary:** Writes heartbeat timestamps to `runs/` every minute and a final JSON summary (`runs/run-summary-*.json`) when finished.
- **Morning Handover Report:** Open `runs/report-YYYY-MM-DD.html` in any browser for an interactive dashboard with outcome filters, live search, expandable PR cards, an SVG chart, and a `localStorage` morning checklist.
- **Safe Defaults:** Start with `DRY_RUN=true` to preview what would happen; set `DRY_RUN=false` for live PRs and merges (capped by `MAX_MERGES_PER_DAY`).

---

## 🛠️ Tools Used

- **Tirion** — main tool used to build this project
- **Omega** (`@future-agi/omega-core`) — agent runtime & atomic checkpoints
- **SonarQube Cloud** — quality gate & issue discovery
- **Other tools:** `<!-- TODO: add any other tools used -->`

---

## 📄 License

MIT License — see [LICENSE](LICENSE).
