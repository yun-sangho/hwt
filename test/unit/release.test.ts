// Unit tests of letting a worktree go: when a hold may be released (holdReleaseOf, with the talk check given), the
// talk mark taken at line add (markOf), a merge request's id (uniqueId), and which merged branches are looked at
// for work after the merge (afterMergeCandidates, sameWorktree).
import { describe, expect, test } from "bun:test";
import { holdReleaseOf } from "../../src/commands/worktree.ts";
import { afterMergeCandidates, sameWorktree } from "../../src/drift.ts";
import { markOf, type Terminal } from "../../src/herdr.ts";
import type { Ledger, Merge, WorktreeRecord } from "../../src/ledger.ts";
import { uniqueId } from "../../src/mq.ts";

const w = (x: Partial<WorktreeRecord>) => ({ path: "/w", terminal: null, name: null, session: null, created: "2026-12-01T10:00:00+0900", state: "active", ...x }) as WorktreeRecord;
const talkHold = w({ hold: "still talking after the merge (turn 4→6)", hold_talk: { terminal: "tw", turn: 6 } as WorktreeRecord["hold_talk"] });
const noTalk = () => null;
const release = (rec: WorktreeRecord | undefined, o: { releaseHold?: boolean; personSaid?: string }, talk: () => string | null = noTalk) =>
  holdReleaseOf("feat-h", rec, o, "rm", talk);

describe("holdReleaseOf", () => {
  test("nothing held: nothing to release", () => {
    expect(release(undefined, {})).toBeNull();
    expect(release(w({}), { releaseHold: true })).toBeNull();
  });

  test("a hold goes only when the person said so (--release-hold or their words)", () => {
    expect(() => release(w({ hold: "the person reads it" }), {})).toThrow("feat-h is on hold: the person reads it");
    expect(release(w({ hold: "the person reads it", hold_until: "reviewed" }), { releaseHold: true })).toMatchObject({ hold: "the person reads it", until: "reviewed" });
    expect(release(w({ hold: "the person reads it" }), { personSaid: "it can go" })).toMatchObject({ person_said: "it can go" });
  });

  test("kept by its working session at cleanup: only the person's words release it", () => {
    const kept = w({ hold: "keeps notes in /tmp", hold_by: "session" });
    expect(() => release(kept, { releaseHold: true })).toThrow("That is the session's answer, not the person's");
    expect(release(kept, { personSaid: "fine, remove it" })).toMatchObject({ hold: "keeps notes in /tmp", person_said: "fine, remove it" });
  });

  test("still talking: their words release it; empty words don't count", () => {
    expect(release(talkHold, { releaseHold: true, personSaid: "다 끝났어" })).toMatchObject({ person_said: "다 끝났어" });
    expect(() => release(talkHold, { personSaid: " " })).toThrow("--person-said-done needs the person's words");
  });

  test("still talking, no words: released when the terminal shows no talk since; refused with why when it may", () => {
    expect(release(talkHold, { releaseHold: true })).toMatchObject({ talk: "no talk since the hold" });
    const refused = () => release(talkHold, { releaseHold: true }, () => "1 turn since the hold (turn 6→7)");
    expect(refused).toThrow("they may still be: 1 turn since the hold (turn 6→7)");
    expect(refused).toThrow("Ask the person");
  });

  test("the talk check runs only for a still-talking hold without words", () => {
    let asked = 0;
    const count = () => (asked++, null);
    release(w({ hold: "the person reads it" }), { releaseHold: true }, count);
    release(talkHold, { personSaid: "done" }, count);
    expect(asked).toBe(0);
  });
});

describe("markOf: where a talk stands at line add", () => {
  const t = (status: string, turn?: number) => ({ address: "tw", status, ...(turn === undefined ? {} : { turn }) }) as unknown as Terminal;
  test.each([
    ["idle: the turn it is at", t("done", 3), { terminal: "tw", turn: 3 }],
    ["working: the turn it reaches when this one ends", t("working", 3), { terminal: "tw", turn: 4 }],
    ["no turn to read", t("working"), null],
    ["no agent", null, null],
  ])("%s", (_, term, want) => {
    expect(markOf(term)).toEqual(want);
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
