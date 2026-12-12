// Unit tests of delegated approvals (hwt line policy): which delegations are in force for a branch, whether one
// covers an ask, how old items read their reasons, and what status shows.
import { describe, expect, test } from "bun:test";
import type { Ledger, Merge } from "../../src/ledger.ts";
import {
  activeDelegations, coveredWaiting, delegationOver, delegationsFor, describeDelegation, reasonsOf, stampMs, untilFrom, verdict,
  type Delegation,
} from "../../src/delegation.ts";

const d = (x: Partial<Delegation> = {}): Delegation => ({ id: "D1", at: "2026-12-01T10:00:00+0900", branch: null, words: "go", ...x });
const m = (x: Partial<Merge>): Merge => ({ id: "M1", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "2026-12-01T09:00:00+0900", state: "queued", why: null, ...x });
const now = Date.parse("2026-12-05T12:00:00+0900");

describe("verdict: what a delegation covers", () => {
  test("mergeApproval's reasons (paths, lines) are covered", () => {
    expect(verdict([{ kind: "path", text: "db/**: db/a" }, { kind: "lines", text: "3 lines > 2" }], [d()])).toEqual({ delegated: true, by: d() });
  });

  test("a --ask-merge note and branch protection stay the person's; the note is named first", () => {
    expect(verdict([{ kind: "protection", text: "x" }], [d()])).toEqual({ delegated: false, by: d(), why: "protection" });
    expect(verdict([{ kind: "path", text: "x" }, { kind: "protection", text: "y" }, { kind: "note", text: "z" }], [d()])).toEqual({ delegated: false, by: d(), why: "note" });
  });

  test("no delegation: ask the person", () => {
    expect(verdict([{ kind: "lines", text: "x" }], [])).toEqual({ delegated: false, by: null, why: null });
  });

  test("the first delegation given is the one named", () => {
    expect(verdict([{ kind: "path", text: "x" }], [d({ id: "D2" }), d()])).toMatchObject({ by: { id: "D2" } });
  });
});

describe("delegationOver", () => {
  test.each([
    ["in force", d(), [], null],
    ["dropped, with why", d({ dropped: "2026-12-02T10:00:00+0900", drop_why: "taken back" }), [], "dropped 2026-12-02T10:00:00+0900: taken back"],
    ["dropped, no why", d({ dropped: "2026-12-02T10:00:00+0900" }), [], "dropped 2026-12-02T10:00:00+0900"],
    ["--until in the past", d({ until: "2026-12-01" }), [], "until 2026-12-01"],
    ["--until a date still ahead: to the end of that day", d({ until: "2026-12-05" }), [], null],
    ["one branch's: spent once that branch merged", d({ branch: "feat/a" }), [m({ state: "done", done: "2026-12-02T10:00:00+0900" })], "feat/a merged (M1)"],
    ["one branch's: a merge of the branch before it was given doesn't spend it", d({ branch: "feat/a" }), [m({ state: "done", done: "2026-11-30T10:00:00+0900" })], null],
    ["one branch's: still in line", d({ branch: "feat/a" }), [m({ state: "waiting_user" })], null],
    ["--all: a branch's merge doesn't spend it", d(), [m({ state: "done", done: "2026-12-02T10:00:00+0900" })], null],
  ])("%s", (_, del, merges, want) => {
    expect(delegationOver({ merges: merges as Merge[] }, del, now)).toBe(want);
  });
});

describe("delegationsFor", () => {
  const l = (delegations: Delegation[]) => ({ merges: [], delegations });
  test("the branch's own first, then --all ones; newest first in each", () => {
    const all1 = d({ id: "A1", at: "2026-12-01T10:00:00+0900" });
    const all2 = d({ id: "A2", at: "2026-12-03T10:00:00+0900" });
    const own1 = d({ id: "B1", branch: "feat/a", at: "2026-12-02T10:00:00+0900" });
    const own2 = d({ id: "B2", branch: "feat/a", at: "2026-12-04T10:00:00+0900" });
    const other = d({ id: "C1", branch: "feat/b" });
    expect(delegationsFor(l([all1, own1, other, all2, own2]), "feat/a", "t1", now).map((x) => x.id)).toEqual(["B2", "B1", "A2", "A1"]);
  });

  test("only the owner's, and ones with no owner; none that are over", () => {
    const ds = [d({ id: "MINE", owner: "t1" }), d({ id: "THEIRS", owner: "t2" }), d({ id: "ANY" }), d({ id: "OLD", owner: "t1", until: "2026-12-01" })];
    expect(delegationsFor(l(ds), "feat/a", "t1", now).map((x) => x.id).sort()).toEqual(["ANY", "MINE"]);
  });
});

describe("reasonsOf: why an item was asked about", () => {
  test("as recorded", () => {
    expect(reasonsOf({ why: "anything", ask_reasons: [{ kind: "lines", text: "3 lines > 2" }] })).toEqual([{ kind: "lines", text: "3 lines > 2" }]);
  });

  test.each([
    ["a note in its why", "db/**: db/a; note: ask me", ["note"]],
    ["a note first in its why", "note: ask me", ["note"]],
    ["branch protection", "branch protection blocks the merge (review?)", ["protection"]],
    ["anything else reads as mergeApproval's", "db/**: db/a", ["path"]],
  ])("asked before ask_reasons were kept: %s", (_, why, kinds) => {
    expect(reasonsOf({ why }).map((r) => r.kind as string)).toEqual(kinds);
  });
});

describe("coveredWaiting: what a delegation given after the ask covers", () => {
  test("waiting for the person and covered; not approved ones, not notes, not other states", () => {
    const merges = [
      m({ id: "W", branch: "feat/w", state: "waiting_user", ask_reasons: [{ kind: "lines", text: "3 lines > 2" }] } as Partial<Merge>),
      m({ id: "N", branch: "feat/n", state: "waiting_user", ask_reasons: [{ kind: "note", text: "note: x" }] } as Partial<Merge>),
      m({ id: "A", branch: "feat/x", state: "waiting_user", approved: "now", ask_reasons: [{ kind: "path", text: "x" }] } as Partial<Merge>),
      m({ id: "Q", branch: "feat/q", state: "queued" }),
    ];
    const l = { mains: {}, notes: [], worktrees: {}, merges, delegations: [d()] } as unknown as Ledger & { delegations: Delegation[] };
    expect(coveredWaiting(l, () => "t1", now).map((x) => x.id)).toEqual(["W"]);
  });
});

describe("describeDelegation and activeDelegations", () => {
  test.each([
    [d({ branch: "feat/a", pr: 2, words: "merge it" }), 'D1 feat/a (PR #2): "merge it"'],
    [d({ branch: "feat/a" }), 'D1 feat/a: "go"'],
    [d({ until: "2026-12-31" }), 'D1 every PR until 2026-12-31: "go"'],
  ])("%o", (del, line) => {
    expect(describeDelegation(del)).toBe(line);
  });

  test("status shows this main's delegations in force; none: nothing", () => {
    const l = (ds: Delegation[]) => ({ mains: {}, notes: [], worktrees: {}, merges: [], delegations: ds }) as unknown as Ledger;
    expect(activeDelegations(l([d({ owner: "t1" }), d({ id: "D2", owner: "t2" })]), "t1")).toEqual({ delegations: ['D1 every PR: "go"'] });
    expect(activeDelegations(l([d({ owner: "t1", dropped: "2026-12-02" })]), "t1")).toEqual({});
  });
});

describe("--until and stamps", () => {
  test.each([
    ["12h", "2026-12-05T15:00:00.000Z"],
    ["3d", "2026-12-08T03:00:00.000Z"],
    ["2w", "2026-12-19T03:00:00.000Z"],
    ["2026-12-31", "2026-12-31"],
    ["2026-12-31T10:00:00+0900", "2026-12-31T10:00:00+0900"],
    ["someday", null],
  ])("untilFrom(%p)", (v, want) => {
    expect(untilFrom(v, now)).toBe(want);
  });

  test("a ledger stamp reads with its offset; a date is the end of that day (local time)", () => {
    expect(stampMs("2026-12-01T10:00:00+0900")).toBe(Date.parse("2026-12-01T01:00:00Z"));
    expect(stampMs("2026-12-31")).toBe(new Date("2026-12-31T23:59:59").getTime());
  });
});
