// Unit tests of letting a worktree go: when a hold may be released (holdReleaseOf), a merge request's id
// (uniqueId), and what a worktree that moved to another branch leaves behind (moveWorktree).
import { describe, expect, test } from "bun:test";
import { holdReleaseOf } from "../../src/commands/worktree.ts";
import { ledgerDrift } from "../../src/drift.ts";
import type { Ledger, WorktreeRecord } from "../../src/ledger.ts";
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
    expect(release(w({ hold: "the person reads it" }), { releaseHold: true })).toEqual({ at: expect.any(String), hold: "the person reads it" });
  });
});

describe("uniqueId", () => {
  test("the id, or the first free -2, -3, …", () => {
    expect(uniqueId("M1", [])).toBe("M1");
    expect(uniqueId("M1", ["M1"])).toBe("M1-2");
    expect(uniqueId("M1", ["M1", "M1-2", "M1-3"])).toBe("M1-4");
  });
});

describe("a worktree that moved to another branch after its PR merged (git switch -c)", () => {
  const merged = () =>
    ({
      mains: {}, notes: [{ id: "N1", branch: "refactor/a" }], tasks: [{ id: "T1", branch: "refactor/a", state: "running" }], merges: [],
      worktrees: { "refactor/a": w({ path: "/", pr: 83, pr_merged: 83 }) },
    }) as unknown as Ledger;

  test("moved: the new branch carries none of the old branch's PR or merge", () => {
    const l = merged();
    expect(ledgerDrift(l, "").map((d) => d.kind)).toEqual(["worktree_merged"]);
    moveWorktree(l, "refactor/a", "docs/b");
    expect(l.worktrees["refactor/a"]).toBeUndefined();
    const moved = l.worktrees["docs/b"]!;
    expect(moved.path).toBe("/");
    for (const k of ["pr", "pr_merged"] as const) expect(moved[k]).toBeUndefined();
    expect(l.tasks![0]!.branch).toBe("docs/b");
    expect(l.notes[0]!.branch).toBe("docs/b");
    expect(ledgerDrift(l, "")).toEqual([]);
  });
});
