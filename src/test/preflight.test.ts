import assert from "node:assert/strict";
import { describe, expect, test, vi } from "vitest";
import { preflight } from "../preflight.js";

const logger = () => ({ runId: "t", jsonlPath: "", textPath: "", debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

function options(overrides: { sonar?: () => Promise<unknown>; branch?: () => Promise<string | undefined> } = {}) {
  return {
    sonarqube: { fetchOpenIssues: vi.fn(overrides.sonar ?? (async () => [])) } as never,
    github: { getDefaultBranch: vi.fn(overrides.branch ?? (async () => "master")) },
    repository: "o/r",
    logger: logger(),
  };
}

describe("preflight", () => {
  test("returns the default branch when both services answer", async () => {
    assert.equal(await preflight(options()), "master");
  });

  test.each([401, 403, 404])("stops with a clear message when SonarQube answers %i", async (status) => {
    const o = options({ sonar: async () => { throw httpError(status); } });
    await assert.rejects(() => preflight(o), new RegExp(`SonarQube answered HTTP ${status}.*SONARQUBE_TOKEN`));
  });

  test.each([401, 403, 404])("stops with a clear message when GitHub answers %i", async (status) => {
    const o = options({ branch: async () => { throw httpError(status); } });
    await assert.rejects(() => preflight(o), new RegExp(`GitHub answered HTTP ${status} for o/r.*GITHUB_TOKEN`));
  });

  test("only warns about network problems and server errors, so a brief outage does not block the night", async () => {
    const o = options({ sonar: async () => { throw new Error("fetch failed"); }, branch: async () => { throw httpError(502); } });
    assert.equal(await preflight(o), undefined);
    expect(o.logger.warn).toHaveBeenCalledTimes(2);
  });
});
