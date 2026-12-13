// Unit tests of letting a worktree go: when a hold may be released (holdReleaseOf), a merge request's id
// (uniqueId), and which merged branches are looked at for work after the merge (afterMergeCandidates, sameWorktree).
import { describe, expect, test } from "bun:test";
import { holdReleaseOf } from "../../src/commands/worktree.ts";
import { afterMergeCandidates, sameWorktree } from "../../src/drift.ts";
import type { Ledger, Merge, WorktreeRecord } from "../../src/ledger.ts";
import { uniqueId } from "../../src/mq.ts";
import { moveWorktree } from "../../src/session.ts";

const w = (x: Partial<WorktreeRecord>) => ({ path: "/w", terminal: null, name: null, session: null, created: "2026-12-01T10:00:00+0900", state: "active", ...x }) as WorktreeRecord;
const release = (rec: WorktreeRecord | undefined, o: { releaseHold?: boolean }) => holdReleaseOf("feat-h", rec, o);

describe("holdReleaseOf", () => {
  test("nothing held: nothing to release", () => {
    expect(release(undefined, {})).toBeNull();
    expect(release(w({}), { releaseHold: true })).toBeNull();
  });

  test("a hold goes only with --release-hold (the person said so)", () => {
    expect(() => release(w({ hold: "the person reads it" }), {})).toThrow("feat-h is on hold: the person reads it");
    expect(release(w({ hold: "the person reads it", hold_until: "reviewed" }), { releaseHold: true })).toEqual({ at: expect.any(String), hold: "the person reads it", until: "reviewed" });
  });
});

describe("uniqueId", () => {
  test("the id, or the first free -2, -3, …", () => {
    expect(uniqueId("M1", [])).toBe("M1");
    expect(uniqueId("M1", ["M1"])).toBe("M1-2");
    expect(uniqueId("M1", ["M1", "M1-2", "M1-3"])).toBe("M1-4");
  });
});

describe("afterMergeCandidates: merged branches to look at for work after the merge", () => {
  const now = Date.parse("2026-12-12T12:00:00+0900");
  const m = (x: Partial<Merge>): Merge => ({
    id: "M1", branch: "feat/a", pr: 1, path: "/wt/a", from: "t1", note: "", requested: "2026-12-10T10:00:00+0900", state: "done", why: null,
    merged_head: "h1", history: [{ at: "2026-12-10T11:00:00+0900", from: "cleaning", to: "done", by: "line", why: null }], ...x,
  });
  const l = (merges: Merge[], worktrees: Record<string, WorktreeRecord> = {}) => ({ mains: {}, notes: [], worktrees, merges }) as unknown as Ledger;
  const branches = (x: Ledger) => afterMergeCandidates(x, now).map((c) => c.branch);

  test("a done merge with a merged head, its worktree removed or still there", () => {
    expect(afterMergeCandidates(l([m({})]), now)).toEqual([{ branch: "feat/a", pr: 1, path: "/wt/a", head: "h1", active: false, item: "M1" }]);
    const own = w({ path: "/wt/a", created: "2026-12-09T10:00:00+0900" });
    expect(afterMergeCandidates(l([m({})], { "feat/a": own }), now)[0]).toMatchObject({ active: true });
  });

  test.each([
    ["not done", [m({ state: "verifying" })]],
    ["no merged head", [m({ merged_head: undefined })]],
    ["done over 30 days ago", [m({ history: [{ at: "2026-11-01T10:00:00+0900", from: "cleaning", to: "done", by: "line", why: null }] })]],
    ["a later request for the branch carries the follow-up", [m({}), m({ id: "M2", state: "queued" })]],
    ["a later request from the same worktree, on another branch", [m({}), m({ id: "M2", branch: "feat/a-2", state: "queued" })]],
  ])("left out: %s", (_, merges) => {
    expect(branches(l(merges as Merge[]))).not.toContain("feat/a");
  });

  test("a later request that was dropped doesn't count", () => {
    expect(branches(l([m({}), m({ id: "M2", state: "dropped" })]))).toEqual(["feat/a"]);
  });

  test("a worktree merged outside the line (hwt sync) is looked at too", () => {
    const outside = w({ path: "/wt/x", pr_merged: 9, merged_head: "hx" } as Partial<WorktreeRecord>);
    expect(afterMergeCandidates(l([], { "feat/x": outside }), now)).toEqual([{ branch: "feat/x", pr: 9, path: "/wt/x", head: "hx", active: true }]);
  });
});

describe("sameWorktree: the branch name taken again by a new worktree is new work", () => {
  const m = (x: Partial<Merge>) => ({ requested: "2026-12-10T10:00:00+0900", ...x }) as Merge;
  test.each([
    ["by uid: the same", m({ wt_uid: "u1" }), w({ uid: "u1" } as Partial<WorktreeRecord>), true],
    ["by uid: another, even made in the same second", m({ wt_uid: "u1", wt_created: "2026-12-10T10:00:00+0900" }), w({ uid: "u2", created: "2026-12-10T10:00:00+0900" } as Partial<WorktreeRecord>), false],
    ["before uids, by created", m({ wt_created: "2026-12-09T10:00:00+0900" }), w({ created: "2026-12-09T10:00:00+0900" }), true],
    ["before uids, another created", m({ wt_created: "2026-12-09T10:00:00+0900" }), w({ created: "2026-12-11T10:00:00+0900" }), false],
    ["before wt_created: made before the request", m({}), w({ created: "2026-12-09T10:00:00+0900" }), true],
    ["before wt_created: made after it", m({}), w({ created: "2026-12-11T10:00:00+0900" }), false],
  ])("%s", (_, x, rec, want) => {
    expect(sameWorktree(x, rec)).toBe(want);
  });
});

describe("a worktree that moved to another branch after its PR merged (git switch -c)", () => {
  const now = Date.parse("2026-12-13T12:00:00+0900");
  const merged = () =>
    ({
      mains: {}, notes: [{ id: "N1", branch: "refactor/a" }], tasks: [{ id: "T1", branch: "refactor/a", state: "running" }], merges: [],
      worktrees: {
        "refactor/a": w({ path: "/wt/a", pr: 83, pr_merged: 83, merged_head: "7af2e54", after_merge: { merged_head: "7af2e54", commits: 1, pushed: false, dirty: false, at: "x" } } as Partial<WorktreeRecord>),
      },
    }) as unknown as Ledger;

  test("moved: the new branch carries none of the old branch's PR or merge, so no work-after-merge on it", () => {
    const l = merged();
    moveWorktree(l, "refactor/a", "docs/b");
    expect(l.worktrees["refactor/a"]).toBeUndefined();
    const moved = l.worktrees["docs/b"]!;
    expect(moved.path).toBe("/wt/a");
    for (const k of ["pr", "pr_merged", "merged_head", "after_merge"] as const) expect(moved[k]).toBeUndefined();
    expect(l.tasks![0]!.branch).toBe("docs/b");
    expect(l.notes[0]!.branch).toBe("docs/b");
    expect(afterMergeCandidates(l, now)).toEqual([]);
  });

  test("a record that followed with the old merge, now queued with its own PR: not looked at", () => {
    const l = merged();
    l.worktrees["docs/b"] = { ...l.worktrees["refactor/a"]!, pr: 89 };
    delete l.worktrees["refactor/a"];
    expect(afterMergeCandidates(l, now)).toEqual([]);
  });

  test("still on the merged branch, with commits added: looked at", () => {
    expect(afterMergeCandidates(merged(), now)).toEqual([{ branch: "refactor/a", pr: 83, path: "/wt/a", head: "7af2e54", active: true }]);
  });
});
