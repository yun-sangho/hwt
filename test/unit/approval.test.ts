// Unit tests of who may merge: mergeApproval paths, maxLines and ignore, and branch notes (approvalReasons), and
// the moves an item may make (move, MOVES). The runner's end-to-end tests keep reading the diff with git.
import { describe, expect, test } from "bun:test";
import type { Merge } from "../../src/ledger.ts";
import { MOVES, approvalReasons, ignoreMatcher, move, numstatPath } from "../../src/mq.ts";
import { noteAsksMerge } from "../../src/session.ts";

const numstat = (...rows: [number | "-", number | "-", string][]) => rows.map((r) => r.join("\t")).join("\n");
const note = (branch: string | null, text: string, ask_merge?: boolean) => ({ branch, text, ...(ask_merge === undefined ? {} : { ask_merge }) });

describe("approvalReasons: mergeApproval paths", () => {
  test("a path glob that matches a changed file asks, naming the first file", () => {
    expect(approvalReasons({ paths: ["db/**"] }, ["src/a.ts", "db/s.sql", "db/t.sql"], "", [], "feat/a").reasons).toEqual([{ kind: "path", text: "db/**: db/s.sql" }]);
  });

  test("each matching glob is a reason of its own; no match, no reason", () => {
    const r = approvalReasons({ paths: ["db/**", ".github/workflows/**", "AGENTS.md"] }, ["db/s.sql", "AGENTS.md"], "", [], "feat/a");
    expect(r.reasons.map((x) => x.text)).toEqual(["db/**: db/s.sql", "AGENTS.md: AGENTS.md"]);
    expect(approvalReasons({ paths: ["db/**"] }, ["src/a.ts"], "", [], "feat/a").reasons).toEqual([]);
  });

  test("an ignored file under an approval path: no lines, but the path still asks", () => {
    const r = approvalReasons({ paths: ["db/**"], maxLines: 5, ignore: ["db/big.sql"] }, ["db/big.sql"], numstat([20, 0, "db/big.sql"]), [], "feat/a");
    expect(r).toEqual({ lines: 0, reasons: [{ kind: "path", text: "db/**: db/big.sql" }] });
  });
});

describe("approvalReasons: maxLines and ignore", () => {
  test("added and deleted lines count; over maxLines asks", () => {
    expect(approvalReasons({ maxLines: 5 }, [], numstat([3, 3, "a.ts"]), [], "feat/a")).toEqual({ lines: 6, reasons: [{ kind: "lines", text: "6 lines > 5" }] });
  });

  test("exactly maxLines doesn't ask; maxLines 0 or unset: no limit", () => {
    expect(approvalReasons({ maxLines: 6 }, [], numstat([3, 3, "a.ts"]), [], "feat/a").reasons).toEqual([]);
    expect(approvalReasons({ maxLines: 0 }, [], numstat([900, 0, "a.ts"]), [], "feat/a").reasons).toEqual([]);
    expect(approvalReasons({}, [], numstat([900, 0, "a.ts"]), [], "feat/a")).toEqual({ lines: 900, reasons: [] });
  });

  test("ignored files don't count: a glob with a / by path, one without by file name in any folder", () => {
    const r = approvalReasons({ maxLines: 5, ignore: ["**/*.test.ts", "*.lock"] }, [], numstat([20, 0, "src/deep/x.test.ts"], [20, 0, "src/deep/bun.lock"], [2, 0, "small.ts"]), [], "feat/a");
    expect(r).toEqual({ lines: 2, reasons: [] });
  });

  test("binary files (- -) count as no lines", () => {
    expect(approvalReasons({ maxLines: 1 }, [], numstat(["-", "-", "logo.png"]), [], "feat/a").lines).toBe(0);
  });

  test("a renamed file is ignored by its new path", () => {
    expect(approvalReasons({ maxLines: 1, ignore: ["**/*.snap"] }, [], numstat([9, 9, "t/{a.txt => a.snap}"]), [], "feat/a").lines).toBe(0);
  });
});

describe("approvalReasons: branch notes", () => {
  test("--ask-merge on this branch asks with the note's words; other branches' don't", () => {
    const notes = [note("feat/a", "hold until Friday", true), note("feat/b", "not this one", true)];
    expect(approvalReasons({}, [], "", notes, "feat/a").reasons).toEqual([{ kind: "note", text: "note: hold until Friday" }]);
  });

  test("a branch note without --ask-merge is only a note; one from before 0.4.11 (no field) still asks", () => {
    expect(approvalReasons({}, [], "", [note("feat/a", "uses the new API", false)], "feat/a").reasons).toEqual([]);
    expect(approvalReasons({}, [], "", [note("feat/a", "the person merges this one")], "feat/a").reasons).toEqual([{ kind: "note", text: "note: the person merges this one" }]);
  });

  test("paths, lines and notes together, in that order", () => {
    const r = approvalReasons({ paths: ["db/**"], maxLines: 1 }, ["db/s.sql"], numstat([2, 0, "db/s.sql"]), [note("feat/a", "look", true)], "feat/a");
    expect(r.reasons.map((x) => x.kind)).toEqual(["path", "lines", "note"]);
  });
});

describe("noteAsksMerge", () => {
  test.each([
    ["a branch note with --ask-merge", note("feat/a", "x", true), true],
    ["a branch note without it", note("feat/a", "x", false), false],
    ["a branch note from before 0.4.11", note("feat/a", "x"), true],
    ["a note on no branch", note(null, "x"), false],
  ])("%s", (_, n, want) => {
    expect(noteAsksMerge(n)).toBe(want);
  });
});

describe("numstatPath and ignoreMatcher", () => {
  test.each([
    ["a/b.ts", "a/b.ts"],
    ["old.ts => new.ts", "new.ts"],
    ["src/{a => b}/f.ts", "src/b/f.ts"],
    ["src/{ => deep}/f.ts", "src/deep/f.ts"],
    ["src/{deep => }/f.ts", "src/f.ts"],
  ])("numstatPath(%p) is %p", (raw, path) => {
    expect(numstatPath(raw)).toBe(path);
  });

  test("a glob without / matches a file name in any folder; one with / only the path", () => {
    const m = ignoreMatcher(["*.lock", "db/big.sql"]);
    expect([m("bun.lock"), m("a/b/bun.lock"), m("db/big.sql"), m("x/db/big.sql"), m("db/other.sql")]).toEqual([true, true, true, false, false]);
  });
});

describe("move: only the moves MOVES allows", () => {
  const item = (state: Merge["state"]): Merge => ({ id: "M1", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "now", state, why: null });

  test("an allowed move changes the state, stamps it and keeps the history", () => {
    const m = item("queued");
    move(m, "merging", "runner", "ready");
    expect(m).toMatchObject({ state: "merging", why: "ready" });
    expect(m.merging).toBeTruthy();
    expect(m.history).toMatchObject([{ from: "queued", to: "merging", by: "runner", why: "ready" }]);
  });

  test("done and dropped are final; a refused move says what is allowed", () => {
    expect(MOVES.done).toEqual([]);
    expect(MOVES.dropped).toEqual([]);
    expect(() => move(item("done"), "queued", "t1")).toThrow("done → queued is not allowed (from done: nothing)");
    expect(() => move(item("waiting_user"), "merging", "t1")).toThrow("waiting_user → merging is not allowed (from waiting_user: queued, returned, dropped)");
  });

  test("force is a person's override; staying in the same state is never refused", () => {
    const m = item("done");
    move(m, "queued", "t1", "by hand", true);
    expect(m.state).toBe("queued");
    expect(() => move(item("done"), "done", "t1")).not.toThrow();
  });
});
