// Unit tests of which notes status shows (shownNotes: nothing hidden for being over or old, only a cap on the
// non---keep ones) and approval-like text (looksLikeApproval).
import { describe, expect, test } from "bun:test";
import type { Ledger, Merge, Note } from "../../src/ledger.ts";
import { looksLikeApproval } from "../../src/session.ts";
import { SHOWN_NOTES, shownNotes } from "../../src/commands/session.ts";

const note = (text: string, x: Partial<Note> = {}): Note => ({ at: "2026-12-01T10:00:00+0900", owner: null, branch: null, text, ...x });
const ledger = (notes: Note[], x: { worktrees?: Record<string, unknown>; merges?: Merge[] } = {}) =>
  ({ mains: {}, notes, worktrees: x.worktrees ?? {}, merges: x.merges ?? [], tasks: [] }) as unknown as Ledger;

describe("shownNotes", () => {
  test("a note is not hidden when its branch merges, its worktree is gone or it is old", () => {
    const l = ledger(
      [note("feat/a waits for the API", { branch: "feat/a", ask_merge: false, at: "2025-01-01T10:00:00+0900" }), note("#7 next")],
      {
        worktrees: { "feat/a": { path: "/w/feat-a", state: "removed", created: "then" } },
        merges: [{ id: "M1", branch: "feat/a", pr: 7, path: "/w/feat-a", from: "", note: "", requested: "then", state: "done", why: null } as Merge],
      },
    );
    const r = shownNotes(l, { all: false, me: "" });
    expect(r.notes.map((x) => x.n)).toEqual([1, 2]);
    expect(r.omitted).toBe(0);
  });

  test("every --keep note and the newest others; the rest counted, all with --all", () => {
    const notes = [note("rule", { keep: true }), ...Array.from({ length: SHOWN_NOTES + 3 }, (_, i) => note(`n${i}`))];
    const r = shownNotes(ledger(notes), { all: false, me: "" });
    expect(r.omitted).toBe(3);
    expect(r.notes[0]!.text).toBe("rule");
    expect(r.notes[1]!.n).toBe(5);
    expect(r.notes).toHaveLength(SHOWN_NOTES + 1);
    expect(shownNotes(ledger(notes), { all: true, me: "" }).notes).toHaveLength(notes.length);
  });
});

describe("looksLikeApproval", () => {
  test.each([
    ["사용자 승인 PR #12 머지", true],
    ["the person approved the merge", true],
    ["approved #12", true],
    ["사용자가 머지를 직접 승인한다", true],
    ["approved the design", false],
    ["merge on Friday", false],
  ])("%s", (text, yes) => {
    expect(looksLikeApproval(text)).toBe(yes);
  });
});
