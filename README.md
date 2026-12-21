# Night Janitor

> Omega agents that fix SonarQube issues overnight using Tirion, and only merge what SonarQube's Quality Gate approves.

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=v0ice-04_night-janitor&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=v0ice-04_night-janitor&branch=main)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=v0ice-04_night-janitor&metric=coverage)](https://sonarcloud.io/summary/new_code?id=v0ice-04_night-janitor&branch=main)

Every team has a backlog of small code issues that nobody wants to fix. Night Janitor works through that backlog while you sleep. The hard part is trusting what an AI did while nobody was watching, so every change has to prove itself before it is merged.

## Try it in 2 minutes (no tokens, no network)

```bash
git clone https://github.com/v0ice-04/night-janitor.git
cd night-janitor
npm install
npm run build
npm test            # 130+ tests with coverage, about 20 seconds
npm run demo:crash  # the pull-the-plug test, about 5 seconds
```

`npm run demo:crash` runs the real orchestrator, verifier and checkpoint code against a small fake GitHub and SonarQube that live in a file. It then:

1. starts the night shift (process 1) and lets it open a pull request,
2. kills process 1 with `SIGKILL` while that pull request waits for its Quality Gate,
3. starts process 2, which resumes from the saved checkpoint,
4. checks that nothing was repeated: one pull request per issue, each merged exactly once, no pull request closed by mistake, and the run summary shows one crash and one restart.

The evidence (logs, checkpoint, fake GitHub state) is left in `state/crash-demo/`. Only the two services are fake there. The agents are the real code.

## What a night looks like

```mermaid
flowchart LR
  SQ[SonarQube Cloud] -->|open issues| R[Rank: small first]
  R --> F[Agent 1: Fixer]
  F -->|fresh clone, install, baseline tests| T[Tirion CLI headless]
  T -->|edits files only| F
  F -->|tests pass, commit, push, open PR| GH[GitHub pull request]
  GH --> V[Agent 2: Verifier]
  SQ -->|PR Quality Gate| V
  V -->|gate OK and under cap| M[Squash merge of the verified commit]
  V -->|gate fails or times out| C[Close PR with the reason]
  F -.->|atomic checkpoint| ST[(state/checkpoint.json)]
  V -.->|logs and report| RN[(runs/)]
```

1. **Rank.** Open issues are read from SonarQube Cloud. Small, narrowly located issues go first, and an issue is dropped after 3 failed attempts. Issues that were tried less are picked first, so one stubborn issue cannot block the rest.
2. **Fixer.** Works in a fresh clone on a branch named `janitor/<issue>-a<attempt>`. The janitor itself installs the dependencies and runs the baseline tests (an already failing repository is skipped), then runs Tirion in headless mode as a supervised Omega subagent (`--format result-json`, `--prompt-permission-mode fail-on-ask`, `--timeout 900`). Tirion only edits files. The janitor then checks the change (at least one file and no more than 8), runs the tests again, commits, pushes and opens the pull request. The GitHub token is never given to Tirion.
3. **Verifier.** Waits for SonarQube's Quality Gate on that pull request. If the gate passes and the daily cap is not reached, it squash-merges exactly the commit that was verified. Otherwise it closes the pull request and writes down why. It never changes a gate.
4. **Crash safety.** State is saved atomically after every step (`@future-agi/omega-core` file primitives). The step that was running when the process died runs again, so every side effect is idempotent: an open pull request for an issue is reused and never duplicated, and a merged one is never merged twice.
5. **Morning report.** A run summary (`runs/run-summary-*.json`), a timestamped log (`runs/*.jsonl` and `runs/*.log`) and an HTML handover report (`runs/report-*.html`), optionally posted to Discord. Real crashes are counted separately from clean restarts.

## Run it for real (Linux, macOS or WSL2 Ubuntu)

Requirements: Node.js 22.18 or newer, git, and the Tirion CLI signed in to a model. On Windows use WSL2 and keep the repository inside the Linux file system (`~/night-janitor`).

```bash
cp .env.example .env     # fill it in with an editor
npm run build
DRY_RUN=true npm run start:night   # observe only: reads issues, changes nothing
npm run start:night:supervised     # the real overnight run, with automatic restarts
```

- `GITHUB_OWNER` and `GITHUB_REPO` must point at the repository to clean, for example your fork of an open-source project. The program refuses to start if it points at this repository.
- Set `DRY_RUN=false` for live pull requests and merges (capped by `MAX_MERGES_PER_DAY`).
- The supervisor restarts the program after a crash or a kill, stops when the program finishes cleanly, and gives up if it crash-loops (more than 5 crashes in 10 minutes).
- Press Ctrl+C once to stop cleanly. The next start resumes from the checkpoint. A finished run is archived under `state/archive/`, so the next start is a fresh run.
- The program never asks questions at night: Tirion runs with `fail-on-ask`, and rate limits and HTTP 5xx errors are retried with backoff.

## Logs

`runs/` contains output of real runs only. Files from a rehearsal are kept in a clearly named subfolder and are not part of the 6 hour run.

## Tools used

- **Tirion**: the main tool used to build this project, and the tool the agents call to fix issues.
- **Omega** (`@future-agi/omega-core`): atomic checkpoint files and the sandboxed subagent runner that starts Tirion.
- **SonarQube Cloud**: issue discovery and the Quality Gate that decides every merge.
- **Claude** (chat assistant): used for a code review and for fixes to the supervisor, orchestrator, fixer and crash demo.
- <!-- Add any other tool you really used here, for example Antigravity for machine setup. Be specific and honest. -->

## Known limits

- The Fixer and Verifier are deterministic programs around Tirion. Tirion is the only model in the loop. The safety decisions (tests, gate, caps) are deliberately not left to a model.
- Omega is used for checkpoint files and the subagent runner. Its durable run and crew features are not used yet.
- The Quality Gate is read from SonarQube Cloud, so the target project needs pull request analysis there.

## License

MIT, see [LICENSE](LICENSE). A target repository keeps its own license.
