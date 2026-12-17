// Unit tests of which tell text reads like a target (tellTarget): hwt tell t141 "…" meant as hwt send.
import { describe, expect, test } from "bun:test";
import type { Ledger } from "../../src/ledger.ts";
import { tellTarget } from "../../src/commands/session.ts";

const wt = (path: string, state = "active") => ({ path, state, name: null, terminal: null, session: null, created: "" });
const l = {
  mains: {}, notes: [], merges: [], tasks: [],
  worktrees: { "feat/a": wt("/w/feat-a"), "feat/b": wt("/w/feat-b"), "feat/gone": wt("/w/feat-gone", "removed") },
} as unknown as Ledger;

describe("tellTarget", () => {
  test("a terminal id or another active worktree first is a target", () => {
    for (const [text, word] of [["t141 do x", "t141"], ["t13y: do x", "t13y"], ["feat-b, do x", "feat-b"], ["feat/b do x", "feat/b"]]) {
      expect(tellTarget(text!, l, "/w/feat-a"), text).toBe(word!);
    }
  });

  test("a tag, its own worktree, a removed one, or a word that only starts with t is not", () => {
    for (const text of ["[decision] t141 can go", "feat-a is done", "feat/a is done", "feat-gone again", "token refresh", "t-shirt", "T141 x", ""]) {
      expect(tellTarget(text, l, "/w/feat-a"), text).toBeNull();
    }
  });
});
