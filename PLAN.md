# Night Janitor Implementation Plan

## Phase 1 — Foundation

- Configure an ESM TypeScript project for Node.js 22.18.0 or newer.
- Add fail-fast environment configuration without dotenv.
- Add redacting JSONL/text run logs and retryable HTTP backoff.
- Add atomic, resumable checkpoints in `state/` using Omega Core.

## Phase 2 — Integrations and Ranking

- Fetch open SonarQube issues and pull-request quality gates with retries.
- Rank small, well-scoped issues first and skip repeatedly failing work.
- Add idempotent GitHub pull-request operations and isolated checkouts.

## Phases 3 and 4 — Agents and Orchestration

- Run Tirion planner/fixer agents with bounded, non-interactive permissions.
- Verify quality gates and merge or close pull requests according to policy.
- Orchestrate timed cycles, dry runs, shutdown checkpoints, and reports.

## Phases 5 and 6 — Reliability and Documentation

- Demonstrate checkpoint recovery after a killed worker.
- Add unit tests and LCOV coverage output.
- Add CI and SonarCloud configuration.
- Document architecture, setup, operation, logs, recovery, and credits.
