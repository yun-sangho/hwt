// Unit tests of the line's scheduling within a pass: turns at the head of the line (who is updated now), what may
// go ahead while merges are on their way (pending), GitHub merge queue admission and capacity, and how GitHub's
// answers about a merge on its way read (liveMergeStatus, mergeState, pendingMerge). GitHub's answers are given.
import { describe, expect, test } from "bun:test";
import type { Ledger, Merge } from "../../src/ledger.ts";
import {
  BEHIND_WAIT, liveMergeStatus, mergeState, newTurns, pendingMerge, schedule,
  type Checks, type NativeAdmission, type PendingMerges, type PrInfo, type ScheduleConfig,
} from "../../src/mq.ts";

const merge = (x: Partial<Merge> = {}): Merge => ({ id: "M1", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "now", state: "queued", why: null, ...x });
const prInfo = (p: Partial<PrInfo> = {}): PrInfo => ({ state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", ci: "pass", failing: [], base: "main", head: "abc", ref: null, ...p });
const checks = (c: Partial<Checks> = {}, p: Partial<PrInfo> = {}): Checks => ({
  base: "origin/main", head: "abc", conflict: false, dirty: false, unpushed: 0, ahead: 1, behind: 0, pr: prInfo(p), lines: 1,
  approval: "auto", approval_why: [], approval_reasons: [], patch: null, ready: true, ...c,
});
const behind = checks({ behind: 1 }, { mergeStateStatus: "BEHIND" });
const ledger = (merges: Merge[] = []) => ({ mains: {}, notes: [], worktrees: {}, merges }) as unknown as Ledger;
const cfg = (x: Partial<ScheduleConfig> = {}): ScheduleConfig => ({ maxUpdates: 3, requireChecks: false, dirtyGrace: 300, ...x });
const admission = (capacity: number, queue = "github.com/Q1"): NativeAdmission => ({ ref: { id: "PR_1", host: "github.com" }, head: "abc", queue, capacity });
/** An admit that counts how often it was asked. */
const admitOf = (a: NativeAdmission | null) => {
  const f = Object.assign(() => (f.calls++, a), { calls: 0 });
  return f;
};
const none = new Map() as PendingMerges;

describe("turns: only the head of the line is updated", () => {
  test("the first behind PR is updated; the next waits for its turn", () => {
    const turns = newTurns([]);
    const admit = admitOf(null);
    expect(schedule(merge({ id: "B" }), behind, ledger(), cfg(), none, turns, admit).act).toBe("update");
    expect(schedule(merge({ id: "C" }), behind, ledger(), cfg(), none, turns, admit)).toEqual({ act: "wait", why: BEHIND_WAIT });
  });

  test("an item waiting for its CI holds the turn; one asking the person doesn't", () => {
    const turns = newTurns([]);
    const asks: Partial<Checks> = { approval: "user", approval_why: ["db/**: db/s.sql"], patch: "p1" };
    expect(schedule(merge({ id: "DB" }), checks(asks), ledger(), cfg(), none, turns, admitOf(null)).act).toBe("ask");
    expect(schedule(merge({ id: "C" }), behind, ledger(), cfg(), none, turns, admitOf(null)).act).toBe("update");
    expect(schedule(merge({ id: "D" }), checks({}, { ci: "pending" }), ledger(), cfg(), none, newTurns([]), admitOf(null))).toMatchObject({ act: "wait", holds: true });
  });

  test("an item already updating keeps its turn, even behind one that moved up meanwhile", () => {
    const updating = merge({ id: "C", state: "updating" });
    const turns = newTurns([updating]);
    // db was approved and is now ahead of c in line: it waits; c, looked at next, keeps its turn.
    expect(schedule(merge({ id: "DB" }), behind, ledger(), cfg(), none, turns, admitOf(null))).toEqual({ act: "wait", why: BEHIND_WAIT });
    expect(schedule(updating, behind, ledger(), cfg(), none, turns, admitOf(null)).act).toBe("update");
  });

  test("with a GitHub merge queue, as many are updated as it builds at once", () => {
    const turns = newTurns([]);
    const admit = admitOf(admission(2));
    const acts = ["A", "B", "C"].map((id) => schedule(merge({ id }), behind, ledger(), cfg(), none, turns, admit).act);
    expect(acts).toEqual(["update", "update", "wait"]);
    expect(admit.calls).toBe(1); // the capacity is read once a pass
  });

  test("a deploy check or gc takes merges one by one: one turn, whatever the queue builds", () => {
    for (const c of [cfg({ verify: "true" }), cfg({ deploy: {} }), cfg({ gc: "true" })]) {
      const turns = newTurns([]);
      const admit = admitOf(admission(5));
      expect(["A", "B"].map((id) => schedule(merge({ id }), behind, ledger(), c, none, turns, admit).act)).toEqual(["update", "wait"]);
      expect(admit.calls).toBe(0);
    }
  });
});

describe("while merges are on their way (pending)", () => {
  const serial: PendingMerges = new Map([["M0", { kind: "serial", why: "waiting for the GitHub merge queue or auto-merge" }]]);
  const native = (n: number, queue = "github.com/Q1"): PendingMerges =>
    new Map(Array.from({ length: n }, (_, i) => [`M${i}`, { kind: "native", queue, why: "waiting for the GitHub merge queue" }] as const));

  test("what isn't a merge goes ahead: blocked, asked, returned", () => {
    const asks: Partial<Checks> = { approval: "user", approval_why: ["note: review first"], patch: "p1" };
    const l = ledger([merge({ id: "R", branch: "feat/root", state: "merging" })]);
    expect(schedule(merge({ after: ["feat/root"] }), checks(), l, cfg(), serial, newTurns([]), admitOf(null))).toEqual({ act: "blocked", why: "after feat/root" });
    expect(schedule(merge(), checks(asks), l, cfg(), serial, newTurns([]), admitOf(null)).act).toBe("ask");
    expect(schedule(merge(), checks({}, { ci: "fail", failing: ["ci"] }), l, cfg(), serial, newTurns([]), admitOf(null))).toEqual({ act: "return", why: "CI failed: ci" });
  });

  test("an update or a merge seen elsewhere waits for them", () => {
    const wait = { act: "wait", why: "waiting for in-flight merges" } as const;
    expect(schedule(merge(), behind, ledger(), cfg(), serial, newTurns([]), admitOf(null))).toEqual(wait);
    expect(schedule(merge(), checks({}, { state: "MERGED" }), ledger(), cfg(), serial, newTurns([]), admitOf(null))).toEqual(wait);
  });

  test("a merge waits behind a serial one, a deploy check or gc, or a PR GitHub won't admit", () => {
    const wait = { act: "wait", why: "waiting for in-flight merges" } as const;
    expect(schedule(merge(), checks(), ledger(), cfg(), serial, newTurns([]), admitOf(admission(5)))).toEqual(wait);
    for (const c of [cfg({ verify: "true" }), cfg({ deploy: {} }), cfg({ gc: "true" })]) {
      expect(schedule(merge(), checks(), ledger(), c, native(1), newTurns([]), admitOf(admission(5)))).toEqual(wait);
    }
    expect(schedule(merge(), checks(), ledger(), cfg(), native(1), newTurns([]), admitOf(null))).toEqual(wait);
  });

  test("a GitHub merge queue takes more up to its build capacity, counted per queue", () => {
    const a = admission(2);
    expect(schedule(merge(), checks(), ledger(), cfg(), native(1), newTurns([]), admitOf(a))).toEqual({ act: "enqueue", admission: a });
    expect(schedule(merge(), checks(), ledger(), cfg(), native(2), newTurns([]), admitOf(a))).toEqual({ act: "wait", why: "GitHub merge queue is at its build capacity" });
    expect(schedule(merge(), checks(), ledger(), cfg(), native(2, "github.com/OTHER"), newTurns([]), admitOf(a))).toEqual({ act: "enqueue", admission: a });
  });

  test("nothing on its way: a merge is a merge, GitHub isn't asked", () => {
    const admit = admitOf(admission(2));
    expect(schedule(merge(), checks(), ledger(), cfg(), none, newTurns([]), admit)).toEqual({ act: "merge" });
    expect(admit.calls).toBe(0);
  });
});

describe("pendingMerge: what a merge on its way holds back", () => {
  test.each([
    ["in a GitHub merge queue that builds several", { kind: "queued", queue: "q" }, true, { kind: "native", queue: "q", why: "waiting for the GitHub merge queue" }],
    ["in a GitHub merge queue, but not one this item may overlap in", { kind: "queued", queue: "q" }, false, { kind: "serial", why: "waiting for the GitHub merge queue or auto-merge" }],
    ["auto-merge pending", { kind: "pending" }, true, { kind: "serial", why: "waiting for the GitHub merge queue or auto-merge" }],
    ["GitHub can't say", { kind: "unknown" }, true, { kind: "serial", why: "can't confirm PR merge status (gh)" }],
  ] as const)("%s", (_, status, overlap, want) => {
    expect(pendingMerge(status, overlap)).toEqual(want);
  });
});

describe("liveMergeStatus and mergeState: GitHub's PR node", () => {
  test.each([
    ["no answer", null, { kind: "unknown" }],
    ["merged: its merge commit and the head GitHub merged", { state: "MERGED", mergeCommit: { oid: "m1" }, headRefOid: "h1" }, { kind: "merged", sha: "m1", head: "h1" }],
    ["merged without a merge commit yet: unknown", { state: "MERGED", mergeCommit: null }, { kind: "unknown" }],
    ["closed", { state: "CLOSED" }, { kind: "closed" }],
    ["open, no queue entry and no auto-merge: open", { state: "OPEN", mergeQueueEntry: null, autoMergeRequest: null }, { kind: "open" }],
    ["open, in a merge queue: that queue", { state: "OPEN", mergeQueueEntry: { id: "E1", mergeQueue: { id: "Q1" } }, autoMergeRequest: null }, { kind: "queued", queue: "github.com/Q1" }],
    ["open, an entry whose queue can't be read: pending", { state: "OPEN", mergeQueueEntry: { id: "E1" }, autoMergeRequest: null }, { kind: "pending" }],
    ["open, auto-merge enabled: pending", { state: "OPEN", mergeQueueEntry: null, autoMergeRequest: { enabledAt: "2026-12-01T00:00:00Z" } }, { kind: "pending" }],
    ["open, the fields missing (an error): unknown", { state: "OPEN" }, { kind: "unknown" }],
  ])("%s", (_, node, want) => {
    expect(liveMergeStatus(node as Record<string, unknown> | null, "github.com")).toEqual(want as ReturnType<typeof liveMergeStatus>);
  });

  test("mergeState reads only state and merge commit", () => {
    expect(mergeState({ state: "OPEN", mergeQueueEntry: { id: "E1" } })).toEqual({ kind: "open" });
    expect(mergeState({ state: "MERGED", mergeCommit: { oid: "m1" } })).toEqual({ kind: "merged", sha: "m1", head: null });
  });
});
