// Unit tests of small helpers: shellWords (an agent command line), slug (Herdr's worktree folder rule).
import { describe, expect, test } from "bun:test";
import { shellWords, slug } from "../../src/util.ts";

describe("util", () => {
  test("shellWords splits like a shell", () => {
    expect(shellWords(`claude --model "opus 5" -p 'it''s' a\\ b`)).toEqual(["claude", "--model", "opus 5", "-p", "its", "a b"]);
  });
  test("slug matches Herdr's rule", () => {
    expect(slug("feat/t14 slot-edit")).toBe("feat-t14-slot-edit");
  });
});
