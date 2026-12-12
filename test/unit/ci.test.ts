// Unit tests of the merge queue's pure decisions: what gh's check rollup says about CI.
import { describe, expect, test } from "bun:test";
import { ciOf } from "../../src/mq.ts";

const run = (name: string, conclusion: string, startedAt: string, extra: object = {}) =>
  ({ __typename: "CheckRun", workflowName: "lint", name, conclusion, status: "COMPLETED", startedAt, ...extra });
const early = "2026-12-01T08:31:16Z";
const late = "2026-12-01T08:31:36Z";

describe("ciOf: check runs repeated on one commit", () => {
  test.each([
    ["a later passing run replaces an earlier failed one", [run("Lint", "CANCELLED", early), run("Lint", "SUCCESS", late)], "pass"],
    ["a later passing run wins whichever order GitHub lists them in", [run("Lint", "SUCCESS", late), run("Lint", "FAILURE", early)], "pass"],
    ["a later failing run fails even though an earlier one passed", [run("Lint", "SUCCESS", early), run("Lint", "FAILURE", late)], "fail"],
    ["the same job name in another workflow is a different check", [run("Lint", "FAILURE", late), run("Lint", "SUCCESS", early, { workflowName: "other" })], "fail"],
    ["a re-run still queued is pending, not the old failure", [run("Lint", "FAILURE", early), run("Lint", "", "0001-01-01T00:00:00Z", { status: "QUEUED" })], "pending"],
    ["a re-run not started yet (no start) is pending", [run("Lint", "FAILURE", early), run("Lint", "", "", { status: "QUEUED" })], "pending"],
    [
      "a status context counts by its latest report",
      [
        { __typename: "StatusContext", context: "ci/legacy", state: "ERROR", createdAt: "2026-12-01T08:00:00Z" },
        { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS", createdAt: "2026-12-01T09:00:00Z" },
      ],
      "pass",
    ],
    ["skipped and neutral checks pass", [run("Lint", "SKIPPED", early), run("Docs", "NEUTRAL", early)], "pass"],
    ["a check still running holds it", [run("Lint", "SUCCESS", late), run("CodeRabbit", "", late, { status: "IN_PROGRESS" })], "pending"],
  ])("%s", (_, rollup, ci) => {
    expect(ciOf(rollup, []).ci as string | null).toBe(ci);
  });

  test("failing names the checks that failed, once each", () => {
    expect(ciOf([run("Lint", "SUCCESS", early), run("Lint", "FAILURE", late), run("Test", "TIMED_OUT", early)], [])).toEqual({ ci: "fail", failing: ["Lint", "Test"] });
  });

  test("no checks: null (the queue decides with requireChecks)", () => {
    expect(ciOf([], []).ci).toBeNull();
  });
});

describe("ciOf: mergeQueue.ignoreChecks", () => {
  test("drops a bot check that never finishes", () => {
    expect(ciOf([run("Lint", "SUCCESS", late), run("CodeRabbit", "", late, { status: "IN_PROGRESS" })], ["CodeRabbit*"]).ci).toBe("pass");
  });

  test("matches names that contain a slash", () => {
    expect(ciOf([run("Lint", "SUCCESS", late), run("chart-lint / chart Lint", "", late, { status: "IN_PROGRESS" })], ["chart-lint / *"]).ci).toBe("pass");
  });

  test("an ignored check that fails doesn't fail the PR", () => {
    expect(ciOf([run("Lint", "SUCCESS", late), run("CodeRabbit", "FAILURE", late)], ["CodeRabbit"])).toEqual({ ci: "pass", failing: [] });
  });

  test("every check ignored: no checks", () => {
    expect(ciOf([run("Lint", "SUCCESS", late)], ["*"]).ci).toBeNull();
  });
});
