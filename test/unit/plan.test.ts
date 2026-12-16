// Unit tests of the merge line's pure decisions: plan (an item and its checks → the next step), the dirtyGrace
// clock (settling), after: (blockedBy) and which steps hold the turn at the head of the line. The runner's
// end-to-end tests (test/mq-*.test.ts) keep what needs git, gh and the ledger: reading the checks, doing the step.
import { describe, expect, test } from "bun:test";
import type { Ledger, Merge } from "../../src/ledger.ts";
import { BEHIND_WAIT, COMPUTING_WAIT, blockedBy, holdsTurn, plan, settling, type Checks, type PrInfo } from "../../src/mq.ts";

const merge = (m: Partial<Merge> = {}): Merge => ({ id: "M1", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "now", state: "queued", why: null, ...m });
/** Approved by its main for the change p1. */
const ok = (m: Partial<Merge> = {}) => merge({ approved: "now", approved_patch: "p1", ...m });
const prInfo = (p: Partial<PrInfo> = {}): PrInfo => ({ state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", ci: "pass", failing: [], base: "main", head: "abc", ref: null, title: null, ...p });
const checks = (c: Partial<Checks> = {}, p: Partial<PrInfo> = {}): Checks => ({
  base: "origin/main", head: "abc", conflict: false, dirty: false, unpushed: 0, ahead: 1, behind: 0, pr: prInfo(p), files: 1, lines: 1,
  approval_why: [], approval_reasons: [], patch: "p1", ready: true, ...c,
});
/** What a change under a mergeApproval path looks like. */
const asks: Partial<Checks> = { approval_why: ["db/**: db/s.sql"], approval_reasons: [{ kind: "path", text: "db/**: db/s.sql" }], patch: "p1" };
const o = { maxUpdates: 3, blockedBy: [] as string[] };

describe("plan: what comes before anything else", () => {
  test.each([
    ["after: blocked by the branches not merged yet", merge(), checks(), { blockedBy: ["feat/x", "feat/y"] }, { act: "blocked", why: "after feat/x, feat/y" }],
    ["no PR: back, to open one", merge({ pr: null }), checks(), {}, { act: "return", why: "no PR: open one, then hwt line add --pr <n>" }],
    ["gh can't read the PR: waits", merge(), { ...checks(), pr: null }, {}, { act: "wait", why: "can't read the PR (gh)" }],
    ["merged outside the line", merge(), checks({}, { state: "MERGED" }), {}, { act: "merged_elsewhere" }],
    ["PR closed: dropped", merge(), checks({}, { state: "CLOSED" }), {}, { act: "drop", why: "PR closed" }],
    ["no commits ahead of the base: back", merge(), checks({ ahead: 0 }), {}, { act: "return", why: "no commits ahead of origin/main" }],
  ])("%s", (_, m, c, extra, step) => {
    expect(plan(m, c, { ...o, ...extra })).toEqual(step as ReturnType<typeof plan>);
  });

  test("blocked wins over a PR that could merge", () => {
    expect(plan(merge(), checks(), { ...o, blockedBy: ["feat/x"] }).act).toBe("blocked");
  });
});

describe("plan: a dirty or unpushed worktree never merges", () => {
  test.each([
    ["uncommitted, within dirtyGrace: waits", { dirty: true }, true, { act: "wait", why: "uncommitted changes in the worktree; waiting" }],
    ["uncommitted, past dirtyGrace: back", { dirty: true }, false, { act: "return", why: "uncommitted changes in the worktree: commit and push them" }],
    ["unpushed, within dirtyGrace: waits", { unpushed: 1 }, true, { act: "wait", why: "1 commit(s) not pushed; waiting" }],
    ["unpushed, past dirtyGrace: back", { unpushed: 2 }, false, { act: "return", why: "2 commit(s) not pushed: push them" }],
    ["uncommitted and unpushed: the uncommitted changes are named", { dirty: true, unpushed: 1 }, false, { act: "return", why: "uncommitted changes in the worktree: commit and push them" }],
  ])("%s", (_, c, settle, step) => {
    expect(plan(merge(), checks(c), { ...o, settling: settle })).toEqual(step as ReturnType<typeof plan>);
  });

  test("before a conflict or failed CI: the session is most likely still at it", () => {
    expect(plan(merge(), checks({ dirty: true, conflict: true }, { ci: "fail", failing: ["ci"] }), { ...o, settling: true }).act).toBe("wait");
  });
});

describe("plan: conflicts and CI go back to the working session", () => {
  test.each([
    ["a conflict git found against the base as it is now", checks({ conflict: true })],
    ["GitHub says CONFLICTING", checks({}, { mergeable: "CONFLICTING" })],
    ["GitHub says DIRTY", checks({}, { mergeStateStatus: "DIRTY" })],
  ])("%s: back for a rebase", (_, c) => {
    expect(plan(merge(), c, o)).toEqual({ act: "return", why: "conflicts with origin/main: rebase and push", rebase: true });
  });

  test("CI failed: back, naming the failing checks", () => {
    expect(plan(merge(), checks({}, { ci: "fail", failing: ["lint", "test"] }), o)).toEqual({ act: "return", why: "CI failed: lint, test" });
  });

  test.each([
    ["CI running: waits, holding the turn", checks({}, { ci: "pending" }), { act: "wait", why: "CI running", holds: true }],
    ["GitHub still computing mergeability: waits, looked at again in the same run", checks({}, { mergeable: "UNKNOWN" }), { act: "wait", why: COMPUTING_WAIT, computing: true, holds: true }],
    ["no checks yet, the repo has CI workflows: waits", checks({}, { ci: null }), { act: "wait", why: "no CI checks reported yet", holds: true }],
  ])("%s", (_, c, step) => {
    expect(plan(merge(), c, { ...o, requireChecks: true })).toEqual(step as ReturnType<typeof plan>);
  });

  test("no checks and no requireChecks: merges", () => {
    expect(plan(ok(), checks({}, { ci: null }), o)).toEqual({ act: "merge" });
  });
});

describe("plan: a PR that is only behind", () => {
  const behind = checks({ behind: 2 });
  test("merges as it is: no update, no new CI run", () => {
    expect(plan(ok(), behind, o)).toEqual({ act: "merge" });
  });

  test("GitHub requires it up to date (BEHIND): updated", () => {
    expect(plan(merge(), checks({ behind: 2 }, { mergeStateStatus: "BEHIND" }), o)).toEqual({ act: "update", why: "2 commit(s) behind origin/main" });
  });

  test("not its turn: waits, to be updated when its turn comes", () => {
    expect(plan(merge(), checks({ behind: 2 }, { mergeStateStatus: "BEHIND" }), { ...o, turn: false })).toEqual({ act: "wait", why: BEHIND_WAIT });
  });

  test("after maxUpdates updates: back for a rebase", () => {
    expect(plan(merge({ updates: 3 }), checks({ behind: 2 }, { mergeStateStatus: "BEHIND" }), o)).toEqual({ act: "return", why: "still behind origin/main after 3 update(s): rebase and push", rebase: true });
    expect(plan(merge({ updates: 2 }), checks({ behind: 2 }, { mergeStateStatus: "BEHIND" }), o).act).toBe("update");
  });
});

describe("plan: the main decides every merge", () => {
  test("ready and not approved: asks its main instead of merging", () => {
    expect(plan(merge(), checks(), o)).toEqual({ act: "ask", why: "ready to merge", patch: "p1", reasons: [] });
  });

  test("approved for this change: merges; for another: asked again, saying so", () => {
    expect(plan(ok(), checks(), o)).toEqual({ act: "merge" });
    expect(plan(ok({ approved_patch: "p0" }), checks(), o)).toEqual({ act: "ask", why: "changed since it was approved", patch: "p1", reasons: [], changed: true });
  });

  test("not asked before it is ready: updated and waiting for CI first, holding the turn", () => {
    expect(plan(merge(), checks({ behind: 2 }, { mergeStateStatus: "BEHIND" }), o).act).toBe("update");
    expect(plan(merge(), checks({}, { ci: "pending" }), o)).toEqual({ act: "wait", why: "CI running", holds: true });
  });
});

describe("plan: mergeApproval, the person asked too", () => {
  test("asked about the change once CI passed: why, the patch it is for, the reasons", () => {
    expect(plan(merge(), checks(asks), o)).toEqual({ act: "ask", why: "db/**: db/s.sql", patch: "p1", reasons: asks.approval_reasons });
  });

  test("not asked while CI runs, and not holding the turn meanwhile", () => {
    expect(plan(merge(), checks(asks, { ci: "pending" }), o)).toEqual({ act: "wait", why: "CI running" });
  });

  test("not asked when CI failed: back, so an approval is never followed by a return for CI", () => {
    expect(plan(merge(), checks(asks, { ci: "fail", failing: ["ci"] }), o)).toEqual({ act: "return", why: "CI failed: ci" });
  });

  test("asked as it is when only behind, before any update (the approval holds through the update)", () => {
    expect(plan(merge(), checks({ ...asks, behind: 2 }, { mergeStateStatus: "BEHIND" }), o).act).toBe("ask");
  });

  test.each([
    ["approved for this change: merges", { approved: "now", approved_patch: "p1" }, { act: "merge" }],
    ["approved for another change: asked again, saying so", { approved: "now", approved_patch: "p0" }, { act: "ask", why: "changed since it was approved; db/**: db/s.sql", patch: "p1", reasons: asks.approval_reasons, changed: true }],
  ])("%s", (_, m, step) => {
    expect(plan(merge(m), checks(asks), o)).toEqual(step as ReturnType<typeof plan>);
  });

  test("git couldn't read the patch: the approval stands", () => {
    expect(plan(merge({ approved: "now", approved_patch: "p0" }), checks({ ...asks, patch: null }), o)).toEqual({ act: "merge" });
  });

  test("approved and behind as GitHub requires: updated, the approval kept", () => {
    expect(plan(merge({ approved: "now", approved_patch: "p1" }), checks({ ...asks, behind: 1 }, { mergeStateStatus: "BEHIND" }), o).act).toBe("update");
  });

  test("branch protection blocks the merge: asked, as protection, approved or not", () => {
    const why = "branch protection blocks the merge (review?)";
    const reasons = [{ kind: "protection" as const, text: why }];
    expect(plan(merge(), checks({}, { mergeStateStatus: "BLOCKED" }), o)).toEqual({ act: "ask", why, patch: "p1", reasons });
    expect(plan(ok(), checks({}, { mergeStateStatus: "BLOCKED" }), o)).toEqual({ act: "ask", why, patch: "p1", reasons });
  });
});

describe("holdsTurn: what keeps the items behind from being updated", () => {
  test.each([
    [{ act: "update", why: "" }, true],
    [{ act: "wait", why: "CI running", holds: true }, true],
    [{ act: "wait", why: "CI running" }, false],
    [{ act: "ask", why: "" }, false],
    [{ act: "merge" }, false],
  ] as const)("%o → %p", (step, held) => {
    expect(holdsTurn(step)).toBe(held);
  });
});

describe("settling: the dirtyGrace clock", () => {
  const now = Date.parse("2026-12-12T12:00:00Z");
  const ago = (s: number) => new Date(now - s * 1000).toISOString();
  test.each([
    ["clean: not settling", {}, checks(), 300, false],
    ["dirty, first sight (no dirty_since yet): counts from now", {}, checks({ dirty: true }), 300, true],
    ["dirty for 299s of 300", { dirty_since: ago(299) }, checks({ dirty: true }), 300, true],
    ["dirty for 301s of 300: over", { dirty_since: ago(301) }, checks({ dirty: true }), 300, false],
    ["unpushed counts like dirty", { dirty_since: ago(10) }, checks({ unpushed: 1 }), 300, true],
    ["dirtyGrace 0: back at once", {}, checks({ dirty: true }), 0, false],
    ["a dirty_since that doesn't read as a time: over", { dirty_since: "garbage" }, checks({ dirty: true }), 300, false],
  ])("%s", (_, x, c, grace, want) => {
    expect(settling(x, c, grace, now)).toBe(want);
  });
});

describe("blockedBy: after: branches not merged yet", () => {
  const l = (merges: Partial<Merge>[], worktrees: Record<string, { state: string }> = {}) =>
    ({ merges: merges.map((m) => merge(m)), worktrees }) as unknown as Ledger;
  const m = merge({ branch: "feat/b", after: ["feat/a"] });
  test.each([
    ["its merge is done", l([{ branch: "feat/a", state: "done" }]), []],
    ["its merge is still in line", l([{ branch: "feat/a", state: "queued" }]), ["feat/a"]],
    ["its latest request counts: done once, in line again", l([{ branch: "feat/a", state: "done" }, { branch: "feat/a", state: "queued" }]), ["feat/a"]],
    ["a dropped request doesn't count", l([{ branch: "feat/a", state: "done" }, { branch: "feat/a", state: "dropped" }]), []],
    ["no request, a live worktree: still being worked on", l([], { "feat/a": { state: "active" } }), ["feat/a"]],
    ["no request and no live worktree: counts as merged", l([], { "feat/a": { state: "removed" } }), []],
  ])("%s", (_, ledger, want) => {
    expect(blockedBy(ledger, m)).toEqual(want);
  });

  test("no after: never blocked", () => {
    expect(blockedBy(l([{ branch: "feat/a", state: "queued" }]), merge())).toEqual([]);
  });
});
