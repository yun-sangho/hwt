// Unit tests of hwt new's limits and guesses: how many worktrees a repo allows open (overLimit under .hwt.json
// maxActive) and the setup command hwt init guesses from the lockfiles (guessSetup).
import { describe, expect, test } from "bun:test";
import { guessSetup } from "../../src/commands/tools.ts";
import { overLimit } from "../../src/commands/worktree.ts";
import type { Ledger } from "../../src/ledger.ts";

type W = Ledger["worktrees"][string];
const w = (x: Partial<W> = {}): W => ({ path: "/w/x", state: "active", created: "then", ...x }) as W;
const wts = (...xs: [string, Partial<W>?][]) => Object.fromEntries(xs.map(([b, x]) => [b, w({ path: `/w/${b}`, ...x })]));
const there = () => true;

describe("overLimit", () => {
  test("past it refused, naming the open ones and the ways out; under it, fits", () => {
    const two = wts(["feat/m1"], ["feat/m2"]);
    const why = overLimit(2, two, "feat/m3", there)!;
    expect(why).toStartWith("2 worktrees are open and this repo allows 2 at once (.hwt.json maxActive): feat/m1, feat/m2\n");
    expect(why).not.toContain("light");
    expect(why).toContain("--over-limit");
    expect(why).toContain('hwt task decide <id> later --why "maxActive"');
    expect(overLimit(3, two, "feat/m3", there)).toBeNull();
  });

  test("the worktree being made doesn't count; nor removed, folder, self-main or deleted ones", () => {
    expect(overLimit(2, wts(["feat/m1"], ["feat/m2"]), "feat/m1", there)).toBeNull();
    const others = wts(["feat/a"], ["feat/r", { state: "removed" }], ["docs", { kind: "folder" } as Partial<W>], ["feat/me", { self_main: true } as Partial<W>], ["feat/gone"]);
    expect(overLimit(2, others, "new", (p) => p !== "/w/feat/gone")).toBeNull();
    expect(overLimit(2, others, "new", there)).not.toBeNull();
  });

  test("an old { code, light }: code is the limit for every worktree (an old light record counts too)", () => {
    const old = { code: 1, light: 2 } as unknown as number;
    const open = wts(["docs/r1", { light: true } as Partial<W>]);
    expect(overLimit(old, open, "new", there)).toStartWith("1 worktrees are open and this repo allows 1 at once (.hwt.json maxActive): docs/r1\n");
    expect(overLimit({ light: 2 } as unknown as number, open, "new", there)).toBeNull();
  });

  test("no limit: none set, or 0", () => {
    const many = wts(["a/1"], ["a/2"], ["a/3"]);
    expect(overLimit(undefined, many, "new", there)).toBeNull();
    expect(overLimit(0, many, "new", there)).toBeNull();
  });
});

describe("guessSetup", () => {
  const guess = (...files: string[]) => guessSetup((f) => files.includes(f));
  test.each([
    [["package.json", "pnpm-lock.yaml"], "pnpm install"],
    [["package.json", "bun.lock", "yarn.lock"], "bun install"],
    [["package.json", "bun.lockb"], "bun install"],
    [["package.json", "yarn.lock"], "yarn install"],
    [["package.json", "package-lock.json"], "npm ci"],
    [["uv.lock"], "uv sync"],
    [["poetry.lock"], "poetry install"],
    [["Gemfile.lock"], "bundle install"],
    [["go.sum"], "go mod download"],
    [["package-lock.json", "go.sum"], "go mod download"],
    [["package.json", "package-lock.json", "go.sum"], "npm ci && go mod download"],
  ])("%o → %s", (files, setup) => {
    expect(guess(...files)!.setup).toBe(setup);
  });

  test("what it came from; nothing found: none", () => {
    expect(guess("package.json", "package-lock.json", "go.sum")!.from).toEqual(["package-lock.json", "go.sum"]);
    expect(guess("package.json")).toBeUndefined();
  });
});
