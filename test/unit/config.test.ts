// Unit tests of the repo config: the committed .hwt.json under the personal <git common dir>/hwt/config.json,
// merged a top-level key at a time, and the warnings that name the file a stale setting is in.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutConfig, localConfigPath, mainConfig, repoConfigFiles } from "../../src/config.ts";

let dir: string;
let main: string;
let warnings: string[];
let spy: ReturnType<typeof spyOn>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "hwt-config-")));
  main = join(dir, "repo");
  Bun.spawnSync({ cmd: ["git", "init", "-q", main] });
  mkdirSync(join(main, ".git", "hwt"), { recursive: true });
  warnings = [];
  spy = spyOn(process.stderr, "write").mockImplementation((s) => (warnings.push(String(s)), true));
});
afterEach(() => {
  spy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const committed = (c: object) => writeFileSync(join(main, ".hwt.json"), JSON.stringify(c));
const personal = (c: object) => writeFileSync(join(main, ".git", "hwt", "config.json"), JSON.stringify(c));

describe("mainConfig", () => {
  test("the personal file sits next to the ledger", () => {
    expect(localConfigPath(main)).toBe(join(main, ".git", "hwt", "config.json"));
  });

  test("the personal file wins whole top-level keys; the rest come from .hwt.json", () => {
    committed({ setup: "pnpm install", mainSession: true, mergeLine: { method: "merge", gc: "make gc" } });
    personal({ setup: "bun install", mergeLine: { verify: "scripts/check" }, lang: "ko" });
    expect(mainConfig(main)).toEqual({ setup: "bun install", mainSession: true, mergeLine: { verify: "scripts/check" }, lang: "ko" });
  });

  test("only the personal file, only .hwt.json, or neither", () => {
    personal({ mainSession: true });
    expect(mainConfig(main)).toEqual({ mainSession: true });
    rmSync(join(main, ".git", "hwt", "config.json"));
    committed({ agent: "codex" });
    expect(mainConfig(main)).toEqual({ agent: "codex" });
    rmSync(join(main, ".hwt.json"));
    expect(mainConfig(main)).toEqual({});
  });

  test("a personal file that links elsewhere (dotfiles) is read; a broken link warns and is skipped", () => {
    const target = join(dir, "dotfiles", "hwt-repo.json");
    mkdirSync(join(dir, "dotfiles"));
    writeFileSync(target, JSON.stringify({ lang: "ko" }));
    symlinkSync(target, join(main, ".git", "hwt", "config.json"));
    committed({ lang: "en", setup: "make" });
    expect(mainConfig(main)).toEqual({ lang: "ko", setup: "make" });
    rmSync(target);
    expect(mainConfig(main)).toEqual({ lang: "en", setup: "make" });
    expect(warnings.join("")).toContain(`can't read ${join(main, ".git", "hwt", "config.json")}: broken link`);
  });

  test("a setting no longer read warns, naming the file it is in", () => {
    committed({ mergeQueue: {}, notes: { hideAfterDays: 3 } });
    personal({ mergeLine: { deploy: "x" } });
    repoConfigFiles(main);
    const out = warnings.join("");
    expect(out).toContain(".hwt.json mergeQueue is no longer read");
    expect(out).toContain(".hwt.json notes.hideAfterDays is no longer read");
    expect(out).toContain(".git/hwt/config.json mergeLine.deploy is no longer read");
    expect(out).not.toContain(".git/hwt/config.json mergeQueue");
  });
});

describe("checkoutConfig", () => {
  test("a checkout's own .hwt.json replaces the main's, and the personal file still wins over it", () => {
    const wt = join(dir, "wt");
    mkdirSync(wt);
    committed({ setup: "main setup", agent: "codex" });
    personal({ agent: "claude" });
    expect(checkoutConfig(wt, main)).toEqual({ setup: "main setup", agent: "claude" });
    writeFileSync(join(wt, ".hwt.json"), JSON.stringify({ setup: "branch setup" }));
    expect(checkoutConfig(wt, main)).toEqual({ setup: "branch setup", agent: "claude" });
    personal({ setup: "my setup" });
    expect(checkoutConfig(wt, main).setup).toBe("my setup");
  });
});
