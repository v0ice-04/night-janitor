# Night Janitor

Fix small SonarQube issues overnight with Tirion. Every pull request must pass the SonarQube Quality Gate before merge.

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=v0ice-04_night-janitor&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=v0ice-04_night-janitor&branch=main)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=v0ice-04_night-janitor&metric=coverage)](https://sonarcloud.io/summary/new_code?id=v0ice-04_night-janitor&branch=main)

## Why

Small code issues pile up while teams focus on larger work.
Nobody should trust an AI to change code overnight without checks.
Night Janitor automates the work and lets the Quality Gate decide what can merge.

## Results from a real overnight run

On the [validator.js fork](https://github.com/v0ice-04/validator.js), the December 21 run merged **9 pull requests** across **9 cycles**. We configured a **7-hour run window** to provide buffer around the intended **6-hour unattended run**. The recorded process runtime was **7h 14m**.

There were **0 crashes** during this overnight run. This is separate from the crash-recovery demo below, which deliberately kills a worker to demonstrate restart and checkpoint recovery. SonarQube issues went from **117 in cycle 1** to **108 in cycle 9**. The orchestrator checks the time limit between cycles, allowing an active cycle to finish rather than interrupting an in-progress operation.

Every merge happened only after the SonarQube Quality Gate passed. In the supervisor summary, `completed: true` means the worker exited cleanly and the supervised run ended; it does **not** mean every issue in SonarQube was fixed.

Full interactive report: [Night Shift Handover](https://v0ice-04.github.io/night-janitor/runs/report-2026-12-21.html).

### Evidence from the validator.js overnight run

The following screenshots show the real GitHub pull requests created during the run and the SonarQube issue count before and after the overnight cleanup.

![validator.js pull requests from the overnight run](docs/screenshots/validatorjs-pull-requests.webp)

#### SonarQube issues: before and after

The SonarQube issue count decreased from **117 before the run (cycle 1)** to **108 after the run (cycle 9)** — **9 fewer issues** across the overnight run.

| Before the run — 117 issues | After the run — 108 issues |
| --- | --- |
| ![SonarQube validator.js project before the overnight run: 117 issues](docs/screenshots/sonarqube-quality-gate.webp) | ![SonarQube validator.js project after the overnight run: 108 issues](docs/screenshots/sonarqube-quality-gate_after.webp) |

Both screenshots are included as before-and-after evidence of the issue-count reduction.

## Crash-recovery demo

The crash-recovery demo exercises Night Janitor's orchestration, verification, checkpoint, and supervisor restart flow. GitHub and SonarQube are simulated in this demo, so it requires no API tokens and does not create or merge real pull requests.

Run it with:

```bash
git clone https://github.com/v0ice-04/night-janitor.git
cd night-janitor
npm ci
npm run demo:crash
```

### What the demo proves

The demo deliberately terminates the first worker process with **SIGKILL** while it is waiting for the pull request's Quality Gate. The supervisor starts a replacement process, which resumes from the saved checkpoint.

The automated assertions shown in the terminal output verify that:

- The first worker was killed by SIGKILL and the replacement worker finished cleanly.
- Exactly one pull request was created per issue (pull requests **#1** and **#2**).
- Each pull request was merged exactly once.
- The fixer ran again after the crash and reused the existing open pull request instead of creating a duplicate.
- No pull request was mistakenly closed.
- The run summary recorded **1 crash** and **1 restart**, and the checkpoint was resumed after the crash.
- Both issues were completed.

The final line, `Crash demo passed: the restarted process picked up where the killed one stopped, and nothing was repeated.`, indicates that all demo assertions passed.

**Crash-recovery demo screenshot:** [View the terminal screenshot](docs/screenshots/crash-recovery-demo.webp). It shows the first worker being terminated with SIGKILL, the supervisor restarting the worker, and all recovery assertions passing.

### Reproduce a worker crash during a real run

Start Night Janitor with the supervisor in the first terminal:

```bash
npm run start:night:supervised
```

In a second terminal, list both the supervisor and its worker, including their PIDs and parent PIDs:

```bash
ps -eo pid,ppid,args | grep -E '[n]ode .*dist/(start-supervised|index)\\.js'
```

The supervisor runs `dist/start-supervised.js`. Its child worker runs `./dist/index.js`; the worker's PPID should match the supervisor's PID. Select the PID from the `./dist/index.js` row, not the `start-supervised.js` row. Verify the command and parent PID before continuing.

Terminate only the worker PID:

```bash
kill -KILL <WORKER_PID>
```

Keep the supervisor process running in the first terminal. It detects the worker's abnormal exit, starts a replacement worker, and the application resumes from its saved checkpoint. Watch the supervisor log for the crash and restart entries. Do not terminate the supervisor PID.

## How it works

```mermaid
flowchart LR
  SQ[SonarQube Cloud] -->|open issues| R[Rank: small first]
  R --> F[Orchestrator / Fixer]
  F -->|fresh clone, install, baseline tests| O[Omega Core: CommandSubagentRunner]
  O -->|runs Tirion coding subagent| T[Tirion CLI headless]
  T -->|edits files only| F
  F -->|tests pass, commit, push, open PR| GH[GitHub pull request]
  GH --> V[Deterministic Verifier]
  SQ -->|PR Quality Gate| V
  V -->|gate OK and under cap| M[Squash merge of the verified commit]
  V -->|gate fails or times out| C[Close PR with the reason]
  F -.->|atomic checkpoint| ST[(state/checkpoint.json)]
  V -.->|logs and report| RN[(runs/)]
```

* SonarQube issues are ranked by scope and previous attempts.
* The orchestrator selects and ranks issues, then prepares a fresh clone and baseline checks.
* Night Janitor uses **Omega Core as the execution layer for its Tirion coding subagent**. The application orchestrator controls the workflow, while Omega Core's `CommandSubagentRunner` manages the subagent execution; Tirion edits files only.
* Tests run before and after the change. The orchestrator commits the fix and opens a pull request.
* The deterministic verifier waits for the SonarQube Quality Gate and merges only the verified commit.
* Omega Core persistence utilities support atomic checkpoints; a separate Node.js supervisor restarts the worker process after a crash.
* The Fixer and Verifier are application logic, not separate autonomous Omega agents. Omega durable runs and native agent-to-agent handoffs are not implemented yet.

## Test repositories

These are example repositories used during testing, **not an enforced allowlist**. At runtime, Night Janitor targets the repository specified by `GITHUB_OWNER` and `GITHUB_REPO`. The current configuration check blocks a repository named `night-janitor` unless `ALLOW_SELF_TARGET=true`; it does not verify that the target is a fork or restrict targets to the two examples below. Use a dedicated, trusted target repository and scope the GitHub token to that repository.

* [validator.js](https://github.com/v0ice-04/validator.js) — the repository used for the overnight run.
* [devmoji](https://github.com/v0ice-04/devmoji) — another repository used to test the full flow end to end.

These are example test targets; users can configure another suitable repository.

## Run it yourself

We ran Night Janitor in Ubuntu on WSL2 (Windows Subsystem for Linux). Linux and macOS are also supported. You need Node.js 22.18 or newer, Git, and the Tirion CLI signed in to a model.

Copy `.env.example` to `.env` and fill in the required values. Set `GITHUB_OWNER` and `GITHUB_REPO` to the target repository (not this Night Janitor repository). The GitHub fine-grained token needs read/write access to Contents and Pull requests on that target repository. The SonarQube token and project key must grant access to the matching SonarQube project. Sign in to the Tirion CLI separately; if your Tirion model needs an API key, pass only that key's environment-variable name through `TIRION_ENV_PASSTHROUGH`. Start with `DRY_RUN=true`, then set `DRY_RUN=false` for live pull requests and merges.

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

**Where logs and reports are saved**

Night Janitor writes logs and reports to a `runs/` directory **relative to the directory from which you start the command**. If you follow the instructions above and run it from the cloned repository root, the locations are:

| Operating system | Log and report folder |
| --- | --- |
| Windows (PowerShell) | `C:\\path\\to\\night-janitor\\runs\\` |
| macOS | `/path/to/night-janitor/runs/` (often `~/night-janitor/runs/`) |
| Linux | `/path/to/night-janitor/runs/` (often `~/night-janitor/runs/`) |
| WSL2 | `/home/<user>/night-janitor/runs/` (often `~/night-janitor/runs/`) |

Replace the example path with the location where you cloned the repository. The folder contains a human-readable `<run-id>.log`, a structured `<run-id>.jsonl` log, and the HTML morning handover report. The run summary is also written under `runs/`. Each run gets a unique ID, so files from earlier runs are retained.

The crash demo uses a separate folder: `state/crash-demo/runs/` for its logs and reports, and `state/crash-demo/state/checkpoint.json` for its checkpoint.

**Watch the live logs**

Run these commands from the repository root in a second terminal.

Linux, macOS, and WSL2:
```bash
tail -f "$(ls -t runs/*.log | head -n 1)"
```

Windows PowerShell:
```powershell
$log = Get-ChildItem .\\runs\\*.log | Sort-Object LastWriteTime -Descending | Select-Object -First 1
Get-Content $log.FullName -Wait
```

To inspect structured events, open the matching `.jsonl` file in `runs/` with a text editor or JSONL viewer.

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

**Before sharing logs or reports**

Run logs, JSONL events, and generated reports may contain local file paths, prompts, repository details, or other operational information. Review them before sharing or publishing, and remove or redact anything sensitive. Do not commit the `runs/` directory blindly.

The supervisor restarts after a crash, stops after a clean finish, and resumes from checkpoints. The daily merge cap is controlled by `MAX_MERGES_PER_DAY`.

## Tools used

* **Tirion:** Main tool used to build the project and fix issues.
* **Omega:** Checkpoints and the subagent runner.
* **SonarQube Cloud:** The quality gate for every merge.
* **Tirion agents:** Nemotron and Kimi K3 (through NVIDIA NIM) were added as agents for testing; Gemini Flash was the model used for the actual overnight run.
* **Claude and ChatGPT:** Planning, design discussions, and development assistance.
* **Project plan:** [plan written by Tirion](docs/PLAN.md).

## Known limits

* Omega durable runs and native agent-to-agent handoffs are not implemented yet.
* Fixer and Verifier are deterministic application logic, not autonomous agents.
* Targets need SonarQube Cloud pull-request analysis.

## License

MIT. See [LICENSE](LICENSE).
