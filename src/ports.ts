import type { FixIssueInput, FixIssueResult } from "./agents/planner-fixer.js";
import type { VerificationResult, VerifyInput } from "./agents/verifier.js";
import type { SonarIssue } from "./sonarqube.js";

/** Small interfaces so the orchestrator can run against real clients, test doubles or the crash demo's fakes. */
export interface IssueSource {
  fetchOpenIssues(): Promise<SonarIssue[]>;
}

export interface FixerPort {
  fixIssue(input: FixIssueInput): Promise<FixIssueResult>;
}

export interface VerifierPort {
  verify(input: VerifyInput): Promise<VerificationResult>;
}
