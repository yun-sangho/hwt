// Unit tests of the deploy checks: the built-in one over GitHub's runs (checkDeploy, newestRuns), given runs instead
// of gh, and the mergeLine.verify script (verifyScript), run for real but without the CLI or a repo.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDeploy, newestRuns, type DeployTarget, type FindRuns, type Run } from "../../src/deploy.ts";
import type { Merge } from "../../src/ledger.ts";
import { verifyScript } from "../../src/mq.ts";

const saved = { poll: process.env.HWT_DEPLOY_POLL_MS, appear: process.env.HWT_DEPLOY_APPEAR_MS };
beforeAll(() => {
  process.env.HWT_DEPLOY_POLL_MS = "1";
  process.env.HWT_DEPLOY_APPEAR_MS = "40";
});
afterAll(() => {
  for (const [k, v] of [["HWT_DEPLOY_POLL_MS", saved.poll], ["HWT_DEPLOY_APPEAR_MS", saved.appear]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const a: DeployTarget = { sha: "aaaaaaa111", branch: "feat/a", pr: 1 };
const b: DeployTarget = { sha: "bbbbbbb222", branch: "feat/b", pr: 2 };
const done = (id: number, conclusion: string, workflowName = "deploy.yml"): Run => ({ databaseId: id, status: "completed", conclusion, url: `u/${id}`, workflowName });
/** Runs per commit; a run listed with `after` stays in_progress for that many reads of its commit. */
const finder = (by: Record<string, (Run & { after?: number })[] | "error">): FindRuns => {
  const reads: Record<string, number> = {};
  return (sha) => {
    const runs = by[sha];
    if (runs === undefined) return [];
    if (runs === "error") return "error";
    reads[sha] = (reads[sha] ?? 0) + 1;
    return runs.map(({ after, ...r }) => (reads[sha]! <= (after ?? 0) ? { ...r, status: "in_progress", conclusion: "" } : r));
  };
};
const check = (workflows: string[] | undefined, targets: DeployTarget[], find: FindRuns, o: { cancelledOk?: boolean; timeout?: number; undeployed?: Set<string> } = {}) =>
  checkDeploy("/nowhere", { workflows, cancelledOk: o.cancelledOk }, targets, o.timeout ?? 5, o.undeployed, find);

describe("newestRuns", () => {
  test("the newest run per workflow; one at most when the workflow is given", () => {
    const runs = [done(1, "failure", "web"), done(3, "success", "web"), done(2, "success", "api")];
    expect(newestRuns(runs).map((r) => r.databaseId)).toEqual([3, 2]);
    expect(newestRuns(runs, "deploy.yml").map((r) => r.databaseId)).toEqual([3]);
  });
});

describe("checkDeploy: a listed workflow", () => {
  test("its run on the merge commit succeeds, after a few reads: passes", () => {
    expect(check(["deploy.yml"], [a], finder({ [a.sha]: [{ ...done(1, "success"), after: 3 }] }))).toBeNull();
  });

  test("no run appears: fails, naming the workflow and commit, and says to list only workflows that always run", () => {
    const r = check(["deploy.yml"], [a], finder({}));
    expect(r!.why).toBe("no deploy run appeared: deploy.yml for feat/a (PR #1) aaaaaaa");
    expect(r!.log).toContain("list only workflows that always run");
  });

  test("gh fails throughout: no run appeared, and gh failed", () => {
    expect(check(["deploy.yml"], [a], finder({ [a.sha]: "error" }))!.why).toEndWith("(gh failed)");
  });

  test("a failed run fails with its log command", () => {
    const r = check(["deploy.yml"], [a], finder({ [a.sha]: [{ ...done(7, "failure"), after: 1 }] }));
    expect(r).toEqual({ why: "deploy failure: deploy.yml for feat/a", log: "deploy.yml feat/a (PR #1) aaaaaaa: failure u/7\nlog: gh run view 7 --log-failed" });
  });

  test("a run still going past verifyTimeout: didn't finish, with the run's status", () => {
    const r = check(["deploy.yml"], [a], finder({ [a.sha]: [{ ...done(1, "success"), after: 1e9 }] }), { timeout: 0.05 });
    expect(r).toEqual({ why: "deploy didn't finish in 0.05s", log: "deploy.yml feat/a (PR #1) aaaaaaa: in_progress u/1" });
  });
});

describe("checkDeploy: no workflows listed", () => {
  test("a commit with no runs at all deployed nothing: passes, and it is marked undeployed", () => {
    const undeployed = new Set<string>();
    expect(check(undefined, [a], finder({}), { undeployed })).toBeNull();
    expect([...undeployed]).toEqual([a.sha]);
  });

  test("every workflow that ran must succeed: one failing fails the check", () => {
    const find = finder({ [a.sha]: [{ ...done(1, "success", "deploy-web"), after: 2 }, { ...done(2, "failure", "deploy-api"), after: 2 }] });
    expect(check(undefined, [a], find)!.why).toBe("deploy failure: deploy-api for feat/a");
  });
});

describe("checkDeploy: several merged commits (batch), oldest first", () => {
  const cancelledThenOk = () => finder({ [a.sha]: [done(1, "cancelled")], [b.sha]: [done(2, "success")] });

  test("every commit's run must succeed", () => {
    expect(check(["deploy.yml"], [a, b], finder({ [a.sha]: [done(1, "success")], [b.sha]: [done(2, "success")] }))).toBeNull();
    expect(check(["deploy.yml"], [a, b], finder({ [a.sha]: [done(1, "failure")], [b.sha]: [done(2, "success")] }))!.why).toBe("deploy failure: deploy.yml for feat/a");
  });

  test("a run cancelled by a later push fails: its changes may not be deployed", () => {
    expect(check(["deploy.yml"], [a, b], cancelledThenOk())!.why).toStartWith("the deploy of feat/a was cancelled by a later push");
  });

  test("cancelledOk: the later run deployed everything, so it passes", () => {
    expect(check(["deploy.yml"], [a, b], cancelledThenOk(), { cancelledOk: true })).toBeNull();
  });

  test("the newest commit's run must succeed even with cancelledOk", () => {
    const find = finder({ [a.sha]: [done(1, "success")], [b.sha]: [done(2, "cancelled")] });
    expect(check(["deploy.yml"], [a, b], find, { cancelledOk: true })!.why).toBe("deploy cancelled: deploy.yml for feat/b");
  });
});

describe("checkDeploy: skipped runs", () => {
  test("skipped passes; a commit whose runs were all skipped is marked undeployed, one that deployed is not", () => {
    const undeployed = new Set<string>();
    const find = finder({ [a.sha]: [done(1, "skipped")], [b.sha]: [done(2, "success")] });
    expect(check(["deploy.yml"], [a, b], find, { undeployed })).toBeNull();
    expect([...undeployed]).toEqual([a.sha]);
  });
});

describe("verifyScript: mergeLine.verify", () => {
  let dir: string;
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "hwt-verify-"))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const m = (id: string, branch: string, pr: number, sha: string): Merge => ({ id, branch, pr, sha, path: "/wt", from: "t1", note: "", requested: "now", state: "verifying", why: null });
  const xs = [m("M1", "feat/a", 1, "s1"), m("M2", "feat/b", 2, "s2")];

  test("exit 0 passes", () => {
    expect(verifyScript(dir, "true", xs, 5)).toBeNull();
  });

  test("a non-zero exit fails with the exit code and the output's tail", () => {
    expect(verifyScript(dir, "echo boom; exit 3", xs, 5)).toEqual({ why: "deploy check failed (exit 3)", log: "boom" });
  });

  test("the script gets the newest merge, and every merge oldest first", () => {
    verifyScript(dir, 'env | grep ^HWT_MQ_ | sort > env.txt', xs, 5);
    expect(readFileSync(join(dir, "env.txt"), "utf8").trim().split("\n")).toEqual([
      "HWT_MQ_BRANCH=feat/b", "HWT_MQ_BRANCHES=feat/a feat/b", "HWT_MQ_ID=M2", "HWT_MQ_IDS=M1 M2",
      "HWT_MQ_PR=2", "HWT_MQ_PRS=1 2", "HWT_MQ_SHA=s2", "HWT_MQ_SHAS=s1 s2",
    ]);
  });

  test.if(!!Bun.which("perl"))("past verifyTimeout: fails, and its own children are ended too, not only its shell", () => {
    const r = verifyScript(dir, '(sleep 0.6; touch late) & wait', xs, 0.2);
    expect(r!.why).toBe("deploy check didn't finish in 0.2s (mergeLine.verifyTimeout)");
    Bun.sleepSync(900);
    expect(existsSync(join(dir, "late"))).toBe(false);
  });
});
