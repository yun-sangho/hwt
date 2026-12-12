// Unit tests of the merge-line daemon's choices: which repos have work for a worker (hasWork), and which wait
// reasons go in the log (waitChanges: only those that changed since the round before).
import { describe, expect, test } from "bun:test";
import { hasWork, waitChanges } from "../../src/daemon.ts";
import type { Ledger, Merge, MergeState } from "../../src/ledger.ts";
import type { RunReport } from "../../src/mq.ts";

const m = (state: MergeState, x: Partial<Merge> = {}): Merge => ({ id: "M1", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "now", state, why: null, seq: 1, ...x });
const l = (...merges: Merge[]) => ({ mains: {}, notes: [], worktrees: {}, merges }) as unknown as Ledger;

describe("hasWork", () => {
  test.each(["queued", "updating", "merging", "verifying", "cleaning", "cleanup_asked"] as const)("%s: work", (s) => {
    expect(hasWork(l(m(s)))).toBe(true);
  });

  test.each(["returned", "done", "failed", "dropped"] as const)("%s: none", (s) => {
    expect(hasWork(l(m(s)))).toBe(false);
  });

  test("waiting for the person: none until approved", () => {
    expect(hasWork(l(m("waiting_user")))).toBe(false);
    expect(hasWork(l(m("waiting_user", { approved: "now" })))).toBe(true);
  });

  test("checking: work while it may run out of time or is released; none once overdue and not released", () => {
    expect(hasWork(l(m("checking")))).toBe(true);
    expect(hasWork(l(m("checking", { check_overdue: "then" })))).toBe(false);
    expect(hasWork(l(m("checking", { check_overdue: "then", released: "now" })))).toBe(true);
  });

  test("no merges, or any one item with work", () => {
    expect(hasWork(l())).toBe(false);
    expect(hasWork(l(m("done"), m("queued", { id: "M2" })))).toBe(true);
  });
});

describe("waitChanges", () => {
  type W = RunReport["waiting"][number];
  const w = (id: string, step: W["step"], branch = "feat/w"): W => ({ id, branch, state: "queued", step });

  test("a new reason is logged and kept; the same one next round is not logged again", () => {
    const one = waitChanges({}, [w("M1", { act: "wait", why: "CI running" })]);
    expect(one).toEqual({ now: { M1: "waits: CI running" }, lines: ["M1 feat/w queued waits: CI running"] });
    expect(waitChanges(one.now, [w("M1", { act: "wait", why: "CI running" })])).toEqual({ now: one.now, lines: [] });
  });

  test("a changed reason is logged; blocked reads blocked", () => {
    const r = waitChanges({ M1: "waits: CI running" }, [w("M1", { act: "wait", why: "GitHub is still computing whether it can merge" }), w("M2", { act: "blocked", why: "after feat/a" }, "feat/b")]);
    expect(r.lines).toEqual(["M1 feat/w queued waits: GitHub is still computing whether it can merge", "M2 feat/b queued blocked: after feat/a"]);
  });

  test("other steps aren't waits: left out, and an item no longer waiting is dropped from what is kept", () => {
    const r = waitChanges({ M1: "waits: CI running" }, [w("M1", { act: "merge" }), w("M2", { act: "ask", why: "db/**" } as W["step"])]);
    expect(r).toEqual({ now: {}, lines: [] });
  });
});
