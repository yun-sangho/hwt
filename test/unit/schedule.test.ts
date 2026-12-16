// Unit tests of the line's scheduling within a pass: turns at the head of the line (who is updated now), what may
// go ahead while a merge is on its way (pending), and how GitHub's answers about a merge on its way read
// (liveMergeStatus, mergeState, pendingMerge). GitHub's answers are given.
import { describe, expect, test } from "bun:test";
import type { Ledger, Merge } from "../../src/ledger.ts";
import {
  BEHIND_WAIT, liveMergeStatus, mergeState, newTurns, pendingMerge, schedule,
  type Checks, type PendingMerges, type PrInfo, type ScheduleConfig,
} from "../../src/mq.ts";

const merge = (x: Partial<Merge> = {}): Merge => ({ id: "M1", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "now", state: "queued", why: null, ...x });
const prInfo = (p: Partial<PrInfo> = {}): PrInfo => ({ state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", ci: "pass", failing: [], base: "main", head: "abc", ref: null, title: null, ...p });
const checks = (c: Partial<Checks> = {}, p: Partial<PrInfo> = {}): Checks => ({
  base: "origin/main", head: "abc", conflict: false, dirty: false, unpushed: 0, ahead: 1, behind: 0, pr: prInfo(p), files: 1, lines: 1,
  approval_why: [], approval_reasons: [], patch: "p1", ready: true, ...c,
});
/** Approved by its main for the change p1. */
const ok = (x: Partial<Merge> = {}) => merge({ approved: "now", approved_patch: "p1", ...x });
const behind = checks({ behind: 1 }, { mergeStateStatus: "BEHIND" });
const ledger = (merges: Merge[] = []) => ({ mains: {}, notes: [], worktrees: {}, merges }) as unknown as Ledger;
const cfg = (x: Partial<ScheduleConfig> = {}): ScheduleConfig => ({ maxUpdates: 3, requireChecks: false, dirtyGrace: 300, ...x });
const none = new Map() as PendingMerges;

describe("turns: only the head of the line is updated", () => {
  test("the first behind PR is updated; the next waits for its turn", () => {
    const turns = newTurns([]);
    expect(schedule(merge({ id: "B" }), behind, ledger(), cfg(), none, turns).act).toBe("update");
    expect(schedule(merge({ id: "C" }), behind, ledger(), cfg(), none, turns)).toEqual({ act: "wait", why: BEHIND_WAIT });
  });

  test("an item waiting for its CI holds the turn; one asking the person doesn't", () => {
    const turns = newTurns([]);
    const asks: Partial<Checks> = { approval_why: ["db/**: db/s.sql"], approval_reasons: [{ kind: "path", text: "db/**: db/s.sql" }], patch: "p2" };
    expect(schedule(merge({ id: "DB" }), checks(asks), ledger(), cfg(), none, turns).act).toBe("ask");
    expect(schedule(merge({ id: "C" }), behind, ledger(), cfg(), none, turns).act).toBe("update");
    expect(schedule(merge({ id: "D" }), checks({}, { ci: "pending" }), ledger(), cfg(), none, newTurns([]))).toMatchObject({ act: "wait", holds: true });
  });

  test("an item already updating keeps its turn, even behind one that moved up meanwhile", () => {
    const updating = merge({ id: "C", state: "updating" });
    const turns = newTurns([updating]);
    // db was approved and is now ahead of c in line: it waits; c, looked at next, keeps its turn.
    expect(schedule(merge({ id: "DB" }), behind, ledger(), cfg(), none, turns)).toEqual({ act: "wait", why: BEHIND_WAIT });
    expect(schedule(updating, behind, ledger(), cfg(), none, turns).act).toBe("update");
  });
});

describe("while a merge is on its way (pending)", () => {
  const pending: PendingMerges = new Map([["M0", { why: "waiting for the GitHub merge queue or auto-merge" }]]);

  test("what isn't a merge goes ahead: blocked, asked, returned", () => {
    const asks: Partial<Checks> = { approval_why: ["note: review first"], approval_reasons: [{ kind: "note", text: "note: review first" }], patch: "p2" };
    const l = ledger([merge({ id: "R", branch: "feat/root", state: "merging" })]);
    expect(schedule(merge({ after: ["feat/root"] }), checks(), l, cfg(), pending, newTurns([]))).toEqual({ act: "blocked", why: "after feat/root" });
    expect(schedule(merge(), checks(asks), l, cfg(), pending, newTurns([])).act).toBe("ask");
    expect(schedule(merge(), checks({}, { ci: "fail", failing: ["ci"] }), l, cfg(), pending, newTurns([]))).toEqual({ act: "return", why: "CI failed: ci" });
  });

  test("a merge, an update or a merge seen elsewhere waits for it (one at a time, a GitHub merge queue included)", () => {
    const wait = { act: "wait", why: "waiting for in-flight merges" } as const;
    expect(schedule(ok(), checks(), ledger(), cfg(), pending, newTurns([]))).toEqual(wait);
    expect(schedule(merge(), behind, ledger(), cfg(), pending, newTurns([]))).toEqual(wait);
    expect(schedule(merge(), checks({}, { state: "MERGED" }), ledger(), cfg(), pending, newTurns([]))).toEqual(wait);
  });

  test("nothing on its way: a merge is a merge", () => {
    expect(schedule(ok(), checks(), ledger(), cfg(), none, newTurns([]))).toEqual({ act: "merge" });
  });
});

describe("pendingMerge: what a merge on its way holds back", () => {
  test.each([
    ["in a GitHub merge queue or auto-merge", { kind: "pending" }, { why: "waiting for the GitHub merge queue or auto-merge" }],
    ["GitHub can't say", { kind: "unknown" }, { why: "can't confirm PR merge status (gh)" }],
  ] as const)("%s", (_, status, want) => {
    expect(pendingMerge(status)).toEqual(want);
  });
});

describe("liveMergeStatus and mergeState: GitHub's PR node", () => {
  test.each([
    ["no answer", null, { kind: "unknown" }],
    ["merged: its merge commit and the head GitHub merged", { state: "MERGED", mergeCommit: { oid: "m1" }, headRefOid: "h1" }, { kind: "merged", sha: "m1", head: "h1" }],
    ["merged without a merge commit yet: unknown", { state: "MERGED", mergeCommit: null }, { kind: "unknown" }],
    ["closed", { state: "CLOSED" }, { kind: "closed" }],
    ["open, no queue entry and no auto-merge: open", { state: "OPEN", mergeQueueEntry: null, autoMergeRequest: null }, { kind: "open" }],
    ["open, in a merge queue: pending", { state: "OPEN", mergeQueueEntry: { id: "E1" }, autoMergeRequest: null }, { kind: "pending" }],
    ["open, auto-merge enabled: pending", { state: "OPEN", mergeQueueEntry: null, autoMergeRequest: { enabledAt: "2026-12-01T00:00:00Z" } }, { kind: "pending" }],
    ["open, the fields missing (an error): unknown", { state: "OPEN" }, { kind: "unknown" }],
  ])("%s", (_, node, want) => {
    expect(liveMergeStatus(node as Record<string, unknown> | null)).toEqual(want as ReturnType<typeof liveMergeStatus>);
  });

  test("mergeState reads only state and merge commit", () => {
    expect(mergeState({ state: "OPEN", mergeQueueEntry: { id: "E1" } })).toEqual({ kind: "open" });
    expect(mergeState({ state: "MERGED", mergeCommit: { oid: "m1" } })).toEqual({ kind: "merged", sha: "m1", head: null });
  });
});
