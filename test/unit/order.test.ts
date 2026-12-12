// Unit tests of the line's order (ordered: priority, then place) and of which item a reference names (findItem).
import { describe, expect, test } from "bun:test";
import type { Ledger, Merge } from "../../src/ledger.ts";
import { ordered } from "../../src/mq.ts";
import { findItem } from "../../src/show.ts";

const m = (x: Partial<Merge>): Merge => ({ id: "M", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "now", state: "queued", why: null, ...x });
const l = (merges: Merge[]) => ({ mains: {}, notes: [], worktrees: {}, merges }) as unknown as Ledger;

describe("ordered", () => {
  test("priority first (high first), then place in line", () => {
    const xs = [m({ id: "A", seq: 1 }), m({ id: "B", seq: 2, priority: 5 }), m({ id: "C", seq: 3 }), m({ id: "D", seq: 4, priority: 5 })];
    expect(ordered(l(xs)).map((x) => x.id)).toEqual(["B", "D", "A", "C"]);
  });

  test("a re-queued branch keeps its place (its seq), not its place in the list", () => {
    const xs = [m({ id: "NEW", seq: 9 }), m({ id: "KEPT", seq: 2 })];
    expect(ordered(l(xs)).map((x) => x.id)).toEqual(["KEPT", "NEW"]);
  });

  test("items from before seq go first, in list order", () => {
    const xs = [m({ id: "S", seq: 1 }), m({ id: "OLD1" }), m({ id: "OLD2" })];
    expect(ordered(l(xs)).map((x) => x.id)).toEqual(["OLD1", "OLD2", "S"]);
  });

  test("doesn't reorder the ledger itself", () => {
    const xs = [m({ id: "A", seq: 2 }), m({ id: "B", seq: 1 })];
    ordered(l(xs));
    expect(xs.map((x) => x.id)).toEqual(["A", "B"]);
  });
});

describe("findItem: a merge id, a PR number (#n or n), or a branch", () => {
  const xs = [
    m({ id: "M1", branch: "feat/a", pr: 1, state: "done" }),
    m({ id: "M2", branch: "feat/a", pr: 1, state: "queued" }),
    m({ id: "M3", branch: "feat/b", pr: 2, state: "dropped" }),
    m({ id: "M4", branch: "feat/c", pr: 3, state: "queued" }),
    m({ id: "M5", branch: "feat/c", pr: 3, state: "dropped" }),
  ];
  test.each([
    ["by id", "M1", "M1", 1, "feat/a"],
    ["by PR number: the latest that isn't dropped", "1", "M2", 1, "feat/a"],
    ["by #PR", "#1", "M2", 1, "feat/a"],
    ["by branch", "feat/a", "M2", 1, "feat/a"],
    ["only dropped ones: the latest of them", "feat/b", "M3", 2, "feat/b"],
    ["a later dropped one doesn't hide the one in line", "feat/c", "M4", 3, "feat/c"],
  ])("%s", (_, ref, id, pr, branch) => {
    expect(findItem(l(xs), ref)).toMatchObject({ item: { id }, pr, branch });
  });

  test("nothing by that name: the PR or branch asked about, no item", () => {
    expect(findItem(l(xs), "#9")).toEqual({ item: null, pr: 9, branch: null });
    expect(findItem(l(xs), "feat/zz")).toEqual({ item: null, pr: null, branch: "feat/zz" });
  });
});
