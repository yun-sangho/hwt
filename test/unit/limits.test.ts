// Unit tests of hwt new's limits and guesses: how many worktrees a repo allows open (overLimit under .hwt.json
// maxActive, a number or { code, light }) and the setup command hwt init guesses from the lockfiles (guessSetup).
import { describe, expect, test } from "bun:test";
import { guessSetup } from "../../src/commands/tools.ts";
import { overLimit } from "../../src/commands/worktree.ts";
import type { Ledger } from "../../src/ledger.ts";

type W = Ledger["worktrees"][string];
const w = (x: Partial<W> = {}): W => ({ path: "/w/x", state: "active", created: "then", ...x }) as W;
const wts = (...xs: [string, Partial<W>?][]) => Object.fromEntries(xs.map(([b, x]) => [b, w({ path: `/w/${b}`, ...x })]));
const there = () => true;

describe("overLimit", () => {
  test("a plain number: past it refused, naming the open ones and the ways out; under it, fits", () => {
    const two = wts(["feat/m1"], ["feat/m2"]);
    const why = overLimit(2, two, false, "feat/m3", there)!;
    expect(why).toStartWith("2 worktrees are open and this repo allows 2 at once (.hwt.json maxActive): feat/m1, feat/m2\n");
    expect(why).toContain('"maxActive": { "code": N, "light": M }');
    expect(why).toContain("--over-limit");
    expect(why).toContain('hwt task decide <id> later --why "maxActive"');
    expect(overLimit(3, two, false, "feat/m3", there)).toBeNull();
  });

  test("the worktree being made or changed doesn't count; nor removed, folder, self-main or deleted ones", () => {
    expect(overLimit(2, wts(["feat/m1"], ["feat/m2"]), false, "feat/m1", there)).toBeNull();
    const others = wts(["feat/a"], ["feat/r", { state: "removed" }], ["docs", { kind: "folder" } as Partial<W>], ["feat/me", { self_main: true } as Partial<W>], ["feat/gone"]);
    expect(overLimit(2, others, false, "new", (p) => p !== "/w/feat/gone")).toBeNull();
    expect(overLimit(2, others, false, "new", there)).not.toBeNull();
  });

  test("a plain number counts light worktrees too", () => {
    expect(overLimit(1, wts(["docs/r1", { light: true }]), true, "new", there)).toContain("(.hwt.json maxActive)");
    expect(overLimit(1, wts(["docs/r1", { light: true }]), false, "new", there)).not.toBeNull();
  });

  test("{ code, light }: each kind against its own; code is pointed at --light", () => {
    const m = { code: 1, light: 2 };
    const open = wts(["feat/c1"], ["docs/r1", { light: true }]);
    const code = overLimit(m, open, false, "new", there)!;
    expect(code).toStartWith("1 code worktrees are open and this repo allows 1 at once (.hwt.json maxActive.code): feat/c1\n");
    expect(code).toContain("hwt new … --light");
    expect(overLimit(m, open, true, "new", there)).toBeNull();
    const light = overLimit(m, wts(["feat/c1"], ["docs/r1", { light: true }], ["docs/r2", { light: true }]), true, "new", there)!;
    expect(light).toStartWith("2 light worktrees are open and this repo allows 2 at once (.hwt.json maxActive.light): docs/r1, docs/r2\n");
    expect(light).not.toContain("feat/c1");
    expect(light).not.toContain("--light\n");
  });

  test("no limit: none set, 0, or a kind left out", () => {
    const many = wts(["a/1"], ["a/2"], ["a/3"]);
    expect(overLimit(undefined, many, false, "new", there)).toBeNull();
    expect(overLimit(0, many, false, "new", there)).toBeNull();
    expect(overLimit({ code: 1 }, wts(["d/1", { light: true }], ["d/2", { light: true }]), true, "new", there)).toBeNull();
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
