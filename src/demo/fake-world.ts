import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FixIssueInput, FixIssueResult } from "../agents/planner-fixer.js";
import type { VerifierGitHubPort, VerifierSonarPort } from "../agents/verifier.js";
import type { PullRequest } from "../github.js";
import type { FixerPort, IssueSource } from "../ports.js";
import type { SonarIssue } from "../sonarqube.js";

/**
 * A tiny fake "GitHub plus SonarQube" that lives in one JSON file, so it survives a killed process.
 * It lets the crash demo run the REAL orchestrator, verifier and checkpoint code with no network and no tokens.
 */
export type FakePullRequest = { -readonly [Key in keyof PullRequest]: PullRequest[Key] } & { issueKey: string };

export interface World {
  nextPullRequest: number;
  pullRequests: Record<string, FakePullRequest>;
  /** Every pull request number ever created, in order. */
  created: number[];
  /** Every merge, in order. A number appearing twice would be a duplicate merge. */
  merges: number[];
  closed: number[];
  fixCalls: number;
  gateChecks: number;
  /** Set to "waiting-for-gate" when the first process is stuck mid-job, ready to be killed. */
  phase: string;
}

export const demoIssues: readonly SonarIssue[] = [
  { key: "DEMO-1", rule: "typescript:S1481", component: "demo:src/a.ts", severity: "MINOR", status: "OPEN", message: "Remove this unused variable.", effort: "2min", line: 3 },
  { key: "DEMO-2", rule: "typescript:S1854", component: "demo:src/b.ts", severity: "MAJOR", status: "OPEN", message: "Remove this useless assignment.", effort: "5min", line: 9 },
];

export function emptyWorld(): World {
  return { nextPullRequest: 1, pullRequests: {}, created: [], merges: [], closed: [], fixCalls: 0, gateChecks: 0, phase: "" };
}

export function loadWorld(path: string): World {
  if (!existsSync(path)) return emptyWorld();
  return JSON.parse(readFileSync(path, "utf8")) as World;
}

export function saveWorld(path: string, world: World): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(world, null, 2), "utf8");
  renameSync(temporary, path);
}

function update<T>(path: string, change: (world: World) => T): T {
  const world = loadWorld(path);
  const result = change(world);
  saveWorld(path, world);
  return result;
}

export interface Fakes {
  readonly sonarqube: IssueSource & VerifierSonarPort;
  readonly planner: FixerPort;
  readonly github: VerifierGitHubPort;
}

/**
 * phase "first": the quality gate never becomes ready, so the process is stuck waiting mid-job and gets killed.
 * phase "second": the gate passes, so the restarted process can finish the job.
 */
export function createFakes(worldPath: string, phase: "first" | "second"): Fakes {
  const sonarqube: Fakes["sonarqube"] = {
    async fetchOpenIssues() {
      const world = loadWorld(worldPath);
      const mergedKeys = new Set(world.merges.map((number) => world.pullRequests[String(number)]?.issueKey));
      return demoIssues.filter((issue) => !mergedKeys.has(issue.key)).map((issue) => ({ ...issue }));
    },
    async getPullRequestQualityGate() {
      const ready = update(worldPath, (world) => {
        world.gateChecks += 1;
        if (phase === "first") {
          world.phase = "waiting-for-gate";
          return false;
        }
        return true;
      });
      if (!ready) throw new Error("Quality Gate analysis is not ready yet");
      return { status: "OK", conditions: [] };
    },
  };

  const planner: FixerPort = {
    async fixIssue(input: FixIssueInput): Promise<FixIssueResult> {
      return update(worldPath, (world) => {
        world.fixCalls += 1;
        const branch = `janitor/${input.issue.key.toLowerCase()}-a${input.attempt}`;
        // Idempotency: an open pull request for this issue is reused, never duplicated.
        const existing = Object.values(world.pullRequests).find((pr) => pr.issueKey === input.issue.key && pr.state === "open");
        if (existing) return { status: "existing" as const, issueKey: input.issue.key, branch: existing.head.ref, pullRequest: existing };
        const number = world.nextPullRequest++;
        const pullRequest: FakePullRequest = {
          number,
          title: `Fix ${input.issue.rule} (${input.issue.key})`,
          state: "open",
          html_url: `https://example.invalid/pull/${number}`,
          head: { ref: branch, sha: `sha-${number}` },
          base: { ref: "main" },
          issueKey: input.issue.key,
        };
        world.pullRequests[String(number)] = pullRequest;
        world.created.push(number);
        return { status: "opened" as const, issueKey: input.issue.key, branch, pullRequest };
      });
    },
  };

  const github: Fakes["github"] = {
    async countMergedSince() {
      return loadWorld(worldPath).merges.length;
    },
    async mergePullRequest(number, options = {}) {
      return update(worldPath, (world) => {
        const pullRequest = world.pullRequests[String(number)];
        if (!pullRequest) throw new Error(`Pull request #${number} does not exist`);
        if (pullRequest.state === "merged") return { status: "already_merged" as const, pullRequest };
        if (pullRequest.state !== "open") throw new Error(`Pull request #${number} is ${pullRequest.state}`);
        if (options.expectedHeadSha && options.expectedHeadSha !== pullRequest.head.sha) throw new Error("Head changed; refusing to merge");
        pullRequest.state = "merged";
        world.merges.push(number);
        return { status: "merged" as const, pullRequest };
      });
    },
    async closeWithComment(number) {
      return update(worldPath, (world) => {
        const pullRequest = world.pullRequests[String(number)];
        if (!pullRequest || pullRequest.state !== "open") return false;
        pullRequest.state = "closed";
        world.closed.push(number);
        return true;
      });
    },
  };

  return { sonarqube, planner, github };
}
