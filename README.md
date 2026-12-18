# Night Janitor

Night Janitor: Omega agents that fix SonarQube issues overnight using Tirion.

It ranks small, well-scoped issues, runs a bounded Tirion worker in an isolated checkout, verifies the SonarQube Quality Gate, and merges only while the daily merge budget allows. Atomic checkpoints preserve progress across crashes and shutdowns; every run leaves redacting logs and a self-contained morning dashboard in `runs/`.

## Architecture

```mermaid
flowchart TD
    Clock[Cycle timer and run deadline] --> O[Night Janitor orchestrator]
    O <--> CP[(Atomic state checkpoint)]
    O --> SQ[SonarQube open issues]
    SQ --> Rank[Effort and scope ranking]
    Rank -->|Failures below 3| PF[Planner / fixer]
    PF --> TR[Tirion shell subagent]
    TR --> CO[(Isolated checkouts)]
    CO --> GH[GitHub branch and pull request]
    GH --> V[Verifier]
    V <-->|Poll status| QG[SonarQube Quality Gate]
    QG -->|OK and merge budget available| M[Idempotent merge]
    QG -->|ERROR, WARN, or timeout| C[Close PR with reason]
    O --> R[JSONL, text, and HTML reports]
    R --> D[Optional Discord handover]
```

The GitHub client checks for an existing branch PR before creation and re-reads PR state before merging. `DRY_RUN` mode fetches and ranks issues without creating checkouts, invoking agents, opening PRs, or merging.

## Requirements

- Node.js **22.18.0 or newer** and npm.
- Git and the `tirion` executable available on `PATH` (or set `TIRION_COMMAND`).
- A GitHub token able to read and create PRs, push fix branches, comment, close, and merge.
- A SonarQube/SonarCloud token with access to issues and Quality Gate status.
- Git credentials that allow the Tirion worker to push branches to `origin`.

No dotenv package or repository-local Node/fnm installation is used. Node's built-in `--env-file-if-exists` support loads the optional `.env` file.

## Setup

```bash
npm ci
cp .env.example .env
# Edit .env with real credentials and repository settings.
npm run build
npm test
```

Required environment variables:

| Variable | Purpose |
| --- | --- |
| `GITHUB_TOKEN` | GitHub API authentication. |
| `GITHUB_OWNER` | Repository owner or organization. |
| `GITHUB_REPO` | Repository name. |
| `SONARQUBE_URL` | SonarQube URL, such as `https://sonarcloud.io`. |
| `SONARQUBE_TOKEN` | SonarQube API token. |
| `SONARQUBE_PROJECT_KEY` | Project key; this repository uses `v0ice-04_night-janitor`. |

Optional settings include `CYCLE_MINUTES` (15), `RUN_HOURS` (8), `DRY_RUN` (true), `MAX_MERGES_PER_DAY` (5), `QUALITY_GATE_POLL_SECONDS` (30), `QUALITY_GATE_TIMEOUT_MINUTES` (15), `TIRION_COMMAND` (`tirion`), and `DISCORD_WEBHOOK_URL` (unset). Missing required variables, malformed URLs, and invalid numeric or boolean values fail at startup.

## Run the night shift

Start with the safe default:

```bash
npm run start:night
```

Inspect the dry-run report, then set `DRY_RUN=false` in `.env` for real fixes and PR operations. The orchestrator processes ranked work in cycles until `RUN_HOURS` expires. `SIGINT` and `SIGTERM` request cancellation and synchronously save a checkpoint before the final report is written.

Each Tirion invocation uses a 900-second timeout, non-interactive permission failures, and structured result output. Exit code 75 is retryable; exit code 1 records a failed attempt. Issues are skipped after three failed attempts. A successful Quality Gate is necessary but not sufficient for merging: the PR head must still match, and `MAX_MERGES_PER_DAY` is enforced against the current UTC day.

## Morning dashboard and logs

All run artifacts are under `runs/`, which is intentionally **not** gitignored so run logs can be committed:

- `RUN_ID.jsonl`: structured JSON Lines events.
- `RUN_ID.log`: the same events as human-readable text.
- `report-YYYY-MM-DD.html`: a self-contained interactive Night Shift Handover.

Sensitive keys and configured token values are redacted from both log formats. The dashboard includes real cycle/merge/effort metrics, outcome filters, live issue search, expandable issue evidence, an inline SVG outcome chart, a crash-recovery timeline, and a morning checklist persisted in browser `localStorage`. If `DISCORD_WEBHOOK_URL` is set, the summary and HTML report are also sent to Discord.

Checkpoints live in ignored `state/`; isolated working trees live in ignored `checkouts/`. Omega Core writes checkpoints through a durable temporary file and atomic rename. Corrupt JSON is quarantined rather than silently destroyed.

## Crash-recovery demo

```bash
npm run demo:crash
```

The demo spawns a worker, saves three completed units in `state/crash-demo/`, sends the worker `SIGKILL`, starts a new process, and verifies that the replacement resumes and completes the same checkpoint.

## Tests, coverage, and CI

```bash
npm run build
npm test
```

Unit tests cover configuration, secret redaction, retry backoff, checkpoint recovery, ranking, GitHub idempotency, and interactive report generation. Node's test runner writes LCOV coverage to `coverage/lcov.info`.

The GitHub Actions workflow runs `npm ci`, the build, tests, and a SonarCloud scan. Configure the repository's `SONAR_TOKEN` secret; `sonar-project.properties` supplies the project key, test layout, TypeScript configuration, and LCOV path.

## Credits

Built by **Aryan** with Tirion, Future AGI Omega, Octokit, and SonarQube. Licensed under the MIT License; see `LICENSE`.
