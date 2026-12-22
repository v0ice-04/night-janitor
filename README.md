# Night Janitor

Fix small SonarQube issues overnight with Tirion. Every pull request must pass the SonarQube Quality Gate before merge.

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=v0ice-04_night-janitor&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=v0ice-04_night-janitor&branch=main)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=v0ice-04_night-janitor&metric=coverage)](https://sonarcloud.io/summary/new_code?id=v0ice-04_night-janitor&branch=main)

## Why

Small code issues pile up while teams focus on larger work.
Nobody should trust an AI to change code overnight without checks.
Night Janitor automates the work and lets the Quality Gate decide what can merge.

## Results from a real overnight run

On the [validator.js fork](https://github.com/v0ice-04/validator.js), the December 21 run merged **9 pull requests** after **7h 14m unattended** across **9 cycles**.

There were **0 crashes** in that run. SonarQube issues went from **117 in cycle 1** to **108 in cycle 9**.

Every merge happened only after the SonarQube Quality Gate passed.

Full interactive report: [Night Shift Handover](https://v0ice-04.github.io/night-janitor/runs/report-2026-12-21.html).

## Try it in 30 seconds

No API tokens or live GitHub or SonarQube connection are needed. npm ci needs package registry access to install dependencies.

```bash
git clone https://github.com/v0ice-04/night-janitor.git
cd night-janitor
npm ci
npm run build
npm run demo:crash
```

The demo kills the real orchestrator with SIGKILL mid job, restarts it, and proves there is no duplicate pull request and each pull request is merged once.

## How it works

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

* SonarQube issues are ranked by scope and previous attempts.
* The Fixer uses a fresh clone and asks Tirion to edit files only.
* Tests run before and after the change. The janitor opens a pull request.
* The Verifier waits for the Quality Gate and merges only the verified commit.
* Atomic checkpoints and idempotent steps allow safe recovery after a restart.

## Test repositories

The janitor only opens pull requests on these configured forks. It refuses to run against its own repository.

* [validator.js](https://github.com/v0ice-04/validator.js) is a fork of an open source project used for the 6 hour unattended run.
* [devmoji](https://github.com/v0ice-04/devmoji) is a fork used to test the full flow end to end.

## Run it yourself

We ran Night Janitor in Ubuntu on WSL2 (Windows Subsystem for Linux). Linux and macOS are also supported. You need Node.js 22.18 or newer, Git, and the Tirion CLI signed in to a model.

Copy `.env.example` to `.env` and fill in the required values. Set the target fork with `GITHUB_OWNER` and `GITHUB_REPO`. Start with a dry run, then set `DRY_RUN=false` for live pull requests and merges.

```bash
cp .env.example .env
npm ci
npm run build
DRY_RUN=true npm run start:night
```

After checking the dry run, set `DRY_RUN=false` in `.env` and start the supervisor:

```bash
npm run start:night:supervised
```

**Watch the live logs**

Run this in a second terminal. This command works on Linux, macOS, and WSL:

```bash
cd ~/night-janitor
tail -f "$(ls -t runs/*.log | head -n 1)"
```

**View the morning handover report**

We used Ubuntu on WSL2 as our sandbox, so the WSL command is shown first. Choose the command for your environment. Change `~/night-janitor` if you cloned the repository somewhere else.

WSL2:
```bash
explorer.exe "$(wslpath -w ~/night-janitor/runs)"
```

Linux:
```bash
xdg-open ~/night-janitor/runs
```

macOS:
```bash
open ~/night-janitor/runs
```

**Commit and push the 6 hour log and report**

```bash
cd ~/night-janitor
git add runs
git commit -m "Add 6+ hour run log and morning report"
git push origin main
```

The supervisor restarts after a crash, stops after a clean finish, and resumes from checkpoints. The daily merge cap is controlled by `MAX_MERGES_PER_DAY`.

## Tools used

* **Tirion:** Main tool used to build the project and fix issues.
* **Omega:** Checkpoints and the subagent runner.
* **SonarQube Cloud:** The quality gate for every merge.
* **Tirion agents:** Nemotron and Kimi K3 (through NVIDIA NIM) were added as agents for testing; Gemini Flash was the model used for the actual overnight run.
* **Claude and ChatGPT:** Planning, design discussions, and development assistance.
* **Project plan:** [plan written by Tirion](docs/PLAN.md).

## Known limits

* Omega durable runs are not used yet.
* Fixer and Verifier are deterministic code around Tirion.
* The target project needs SonarQube Cloud pull request analysis.

## License

MIT. See [LICENSE](LICENSE).
