// Unit tests of which notes status shows (noteHidden: replaced, done, old; noteOver: what a note's text points at
// is over), what an action touches (expandAbout), similar notes (similarNotes), approval-like text
// (looksLikeApproval), and facts' lines and owners (factLine, factOwner, factIsAbout).
import { describe, expect, test } from "bun:test";
import { factIsAbout, factLine, factOwner, type Fact } from "../../src/facts.ts";
import type { Ledger, Merge, MergeState, Note } from "../../src/ledger.ts";
import { expandAbout, looksLikeApproval, noteHidden, noteIsOver, noteOver, similarNotes } from "../../src/session.ts";

const NOW = Date.parse("2026-12-12T00:00:00Z");
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();
const merge = (branch: string, state: MergeState, pr: number | null = null): Merge =>
  ({ id: `M-${branch}`, branch, pr, path: `/w/${branch}`, from: "t1", note: "", requested: "then", state, why: null, seq: 1 }) as Merge;
const wt = (path: string, state: "active" | "removed", owner: string | null = null) => ({ path, state, owner, created: "then" });
const task = (id: string, state: string, branch: string | null = null) => ({ id, title: id, state, branch });
const ledger = (x: { worktrees?: Record<string, unknown>; merges?: Merge[]; tasks?: unknown[] } = {}) =>
  ({ mains: {}, notes: [], worktrees: x.worktrees ?? {}, merges: x.merges ?? [], tasks: x.tasks ?? [] }) as unknown as Ledger;
const note = (text: string, x: Partial<Note> = {}): Note => ({ at: daysAgo(1), branch: null, text, ...x });
const hidden = (l: Ledger, n: Note, days = 14, prs?: { number: number; state: string }[]) => noteHidden(l, n, { days, now: NOW, prs });

describe("noteIsOver: a branch note's work is over", () => {
  test("removed worktree, or a done merge; never while the worktree is open", () => {
    expect(noteIsOver(ledger({ worktrees: { "feat/a": wt("/w/feat-a", "removed") } }), "feat/a")).toBe(true);
    expect(noteIsOver(ledger({ merges: [merge("feat/a", "done")] }), "feat/a")).toBe(true);
    expect(noteIsOver(ledger({ worktrees: { "feat/a": wt("/w/feat-a", "active") }, merges: [merge("feat/a", "done")] }), "feat/a")).toBe(false);
    expect(noteIsOver(ledger({ merges: [merge("feat/a", "queued")] }), "feat/a")).toBe(false);
    expect(noteIsOver(ledger(), null)).toBe(false);
  });
});

describe("noteOver: everything a note's text points at is over", () => {
  const l = ledger({
    worktrees: { "feat/gone": wt("/w/feat-gone", "removed"), "research/global-market": wt("/w/research-global-market", "removed"), "feat/live": wt("/w/feat-live", "active"), docs: wt("/w/docs", "removed") },
    merges: [merge("feat/gone", "done", 7), merge("feat/drop", "dropped", 9), merge("feat/live", "queued", 8)],
    tasks: [task("T1", "done"), task("T2", "running")],
  });

  test.each([
    ["PR merged by the line", "the person approved PR #7 merge", true],
    ["a PR whose every request was dropped", "#9 waits", true],
    ["one PR still open", "#7 and #8 go together", false],
    ["a branch named in the text", "feat/gone waits for the API", true],
    ["a worktree folder named for its branch", "the person reads research-global-market before deciding", true],
    ["a task done", "order: T1 goes first", true],
    ["a task still running", "T2 after T1", false],
    ["no refs: never over by refs", "standing rule with no refs", false],
    ["a plain word is not a branch, even one the ledger has", "docs need a pass", false],
    ["a name inside a longer one is not it", "feat/gone-v2 is next", false],
  ])("%s", (_, text, over) => {
    expect(noteOver(l, note(text))).toBe(over);
  });

  test("its branch over is enough; GitHub's PR state over the ledger's", () => {
    expect(noteOver(l, note("anything", { branch: "feat/gone" }))).toBe(true);
    expect(noteOver(l, note("#8 next"), [{ number: 8, state: "MERGED" }])).toBe(true);
    expect(noteOver(l, note("#7 next"), [{ number: 7, state: "OPEN" }])).toBe(false);
  });
});

describe("noteHidden: why status leaves a note out", () => {
  const l = ledger({ worktrees: { "feat/live": wt("/w/feat-live", "active") }, merges: [merge("feat/gone", "done", 7)] });

  test("replaced first; --keep never for done or age", () => {
    expect(hidden(l, note("x", { replaced: "now", keep: true }))).toBe("replaced");
    expect(hidden(l, note("#7 done", { keep: true, at: daysAgo(90) }))).toBeNull();
  });

  test("done before old; old past the days; 0 days never old", () => {
    expect(hidden(l, note("#7 done", { at: daysAgo(90) }))).toBe("done");
    expect(hidden(l, note("old general", { at: daysAgo(15) }))).toBe("old");
    expect(hidden(l, note("recent", { at: daysAgo(13) }))).toBeNull();
    expect(hidden(l, note("old general", { at: daysAgo(400) }), 0)).toBeNull();
  });

  test("a live branch's --ask-merge holds its merge: never hidden for age; a plain branch note is", () => {
    expect(hidden(l, note("ask me", { branch: "feat/live", ask_merge: true, at: daysAgo(90) }))).toBeNull();
    expect(hidden(l, note("before 0.4.11", { branch: "feat/live", at: daysAgo(90) }))).toBeNull();
    expect(hidden(l, note("fyi", { branch: "feat/live", ask_merge: false, at: daysAgo(90) }))).toBe("old");
  });
});

describe("expandAbout: what an action touches, widened", () => {
  test("a task brings its branch, a PR its branch, a branch its tasks, PRs and worktree folder", () => {
    const l = ledger({ worktrees: { "feat/a": wt("/w/feat-a", "active") }, merges: [merge("feat/a", "queued", 4)], tasks: [task("T1", "running", "feat/a")] });
    for (const about of [{ tasks: ["T1"] }, { prs: [4] }, { branches: ["feat/a"] }]) {
      const x = expandAbout(l, about);
      expect([...x.branches].sort()).toEqual(["feat-a", "feat/a"]);
      expect([...x.tasks]).toEqual(["T1"]);
      expect([...x.prs]).toEqual([4]);
    }
    expect(expandAbout(l, {}).branches.size).toBe(0);
  });
});

describe("similarNotes", () => {
  const notes = [
    { n: 1, text: "사용자 결정(12-05): 하단 탭 순서 = 홈 · 포트폴리오 · 리밸런싱 · 계좌" },
    { n: 2, text: "사용자 결정(12-05): 배포는 금요일에 하지 않는다" },
  ];
  test("alike past the leading label; unlike or too short: none", () => {
    expect(similarNotes("사용자 결정(12-09): 하단 탭 순서 = 홈 · 자산 · 포트폴리오 · 리밸런싱", notes).map((x) => x.n)).toEqual([1]);
    expect(similarNotes("사용자 결정(12-09): iOS 최소 버전은 16.2", notes)).toEqual([]);
    expect(similarNotes("ab", notes)).toEqual([]);
    // The label every note has doesn't make two notes alike.
    expect(similarNotes("사용자 결정(12-05): 다크 모드", notes)).toEqual([]);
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

describe("facts", () => {
  const f = (x: Partial<Fact> = {}): Fact => ({ id: "F1", at: "2026-12-11T14:03:00+0900", branch: "feat/x", worktree: "feat-x", task: null, owner: "m1", by: "worktree", session: null, terminal: null, text: "ran the backfill", ...x });

  test("factLine: date, time, folder, (main) when a main wrote it, the text on one line and cut", () => {
    expect(factLine(f())).toBe("12-11 14:03 feat-x: ran the backfill");
    expect(factLine(f({ by: "main", text: "a\n  b" }))).toBe("12-11 14:03 feat-x (main): a b");
    expect(factLine(f({ text: "y".repeat(30) }), 10)).toBe(`12-11 14:03 feat-x: ${"y".repeat(10)}…`);
  });

  test("factOwner: the worktree's owner now (adopt moves it); the one it was written with once the worktree is another", () => {
    expect(factOwner(ledger({ worktrees: { "feat/x": wt("/w/feat-x", "active", "m2") } }), f())).toBe("m2");
    expect(factOwner(ledger({ worktrees: { "feat/x": wt("/w/feat-x-2", "active", "m2") } }), f())).toBe("m1");
    expect(factOwner(ledger(), f())).toBe("m1");
  });

  test("factIsAbout: its branch or its folder", () => {
    expect([factIsAbout(f(), "feat/x"), factIsAbout(f(), "feat-x"), factIsAbout(f(), "feat/y")]).toEqual([true, true, false]);
  });
});
