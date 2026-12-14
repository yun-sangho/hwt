// End-to-end tests of init/doctor/hooks, install, and what hwt says outside a git repo.
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dir, repo, env, sh, hwt, json, ledger, config, sandbox } from "./helpers.ts";

sandbox();
describe("plain folder (no git)", () => {
  let plain: string;

  beforeEach(() => {
    plain = join(dir, "plain");
    sh(["mkdir", "-p", plain], dir);
    env.XDG_STATE_HOME = join(dir, "state");
  });

  test("hwt needs a git repo: commands stop and point to the README; the hook stays silent and leaves nothing", () => {
    for (const args of [["new", "docs", "--agent", "none"], ["status"], ["tell", "x"], ["line", "ls"], ["init"]]) {
      const r = hwt(args, { cwd: plain });
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err, args.join(" ")).toContain('not a git repository — for a plain folder, see README "Plain folders"');
    }
    writeFileSync(join(plain, ".hwt.json"), JSON.stringify({ mainSession: true }));
    const h = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: plain, session_id: "s1" }) });
    expect(h).toMatchObject({ code: 0, out: "" });
    expect(existsSync(join(dir, "state", "hwt", "projects"))).toBe(false);
  });
});

describe("tools", () => {
  test("init guesses setup from the repo's lockfiles and shows the guess; --setup wins (which lockfiles: test/unit/limits.test.ts)", () => {
    writeFileSync(join(repo, "package.json"), "{}");
    writeFileSync(join(repo, "pnpm-lock.yaml"), "");
    const r = hwt(["init", "--main-session", "--lang", "ko"]);
    expect(json(r).config).toMatchObject({ version: 1, setup: "pnpm install", mainSession: true, lang: "ko" });
    expect(r.err).toContain("setup: pnpm install (from pnpm-lock.yaml)");
    expect(hwt(["init"]).code).toBe(1);
    const own = hwt(["init", "--force", "--setup", "make"]);
    expect(json(own).config.setup).toBe("make");
    expect(own.err).not.toContain("from");
  });

  test("init --local writes the personal file, outside the checkout, without .hwt.json in mergeApproval (merge order: test/unit/config.test.ts)", () => {
    const r = hwt(["init", "--local", "--main-session", "--setup", "make"]);
    const f = join(repo, ".git", "hwt", "config.json");
    expect(json(r)).toMatchObject({ written: f, config: { setup: "make", mainSession: true, mergeApproval: { paths: [".github/workflows/**"] } } });
    expect(JSON.parse(readFileSync(f, "utf8")).mainSession).toBe(true);
    expect(existsSync(join(repo, ".hwt.json"))).toBe(false);
    expect(hwt(["init", "--local"]).code).toBe(1);
    expect(json(hwt(["init", "--main-session"])).config.mergeApproval.paths).toContain(".hwt.json");
  });

  test("doctor reports required tools and the repo config: the files read and which keys each gives", () => {
    config({ mainSession: true, setup: "make" });
    const r = hwt(["doctor"]);
    const d = json(r);
    expect(d.ok).toBe(true);
    expect(d.checks.find((c: { name: string }) => c.name === "repo config")).toMatchObject({ ok: true });
    mkdirSync(join(repo, ".git", "hwt"), { recursive: true });
    writeFileSync(join(repo, ".git", "hwt", "config.json"), JSON.stringify({ setup: "bun install", lang: "ko" }));
    const rc = json(hwt(["doctor"])).checks.find((c: { name: string }) => c.name === "repo config");
    expect(rc.detail).toContain(`read ${join(repo, ".hwt.json")}, ${join(repo, ".git", "hwt", "config.json")}`);
    expect(rc.detail).toContain("keys from .hwt.json: mainSession; .git/hwt/config.json: setup, lang");
    expect(rc.detail).toContain("setup: bun install");
  });

  test("hook session-start: main and worker briefings, silent elsewhere", () => {
    expect(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo }) }).out).toBe("");
    config({ mainSession: true });
    const wt = json(hwt(["new", "feat/h", "--no-space"])).path;
    const m = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo }) });
    expect(m.out).toContain("main session of repo");
    expect(m.out).toContain('"branch":"feat/h"');
    const w = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: wt }) });
    expect(w.out).toContain("working session of repo (worktree feat-h, branch feat/h)");
    // With a session id, each session in the main checkout is claimed as a main.
    for (const id of ["s1", "s2"]) hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: id }) });
    expect(Object.keys(ledger().mains)).toEqual(["s1", "s2"]);
    const s2 = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s2" }) });
    expect(s2.out).toContain('"me":"s2","other_mains":1');
    // feat/h has no owner, so every main sees it.
    expect(s2.out).toContain('"branch":"feat/h"');
    // A worktree an older hwt made a main of its own (self_main, a main record there) starts as a working session.
    const f = join(repo, ".git", "hwt", "ledger.json");
    const l = JSON.parse(readFileSync(f, "utf8"));
    Object.assign(l.worktrees["feat/h"], { self_main: true, owner: "w1" });
    l.mains.w1 = { terminal: null, session: "w1", path: wt, claimed: "then" };
    writeFileSync(f, JSON.stringify(l));
    const p = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: wt, session_id: "w1" }) });
    expect(p.out).toContain("working session of repo (worktree feat-h, branch feat/h)");
    expect(hwt(["new", "feat/h-sub", "--no-space"], { cwd: wt, env: { CLAUDE_CODE_SESSION_ID: "w1" } }).code).toBe(1);
  });

  const brief = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);

  test("hook session-start: every --keep note, then the newest others (none hidden for being over or old), ledger first, notes last", () => {
    config({ mainSession: true });
    hwt(["new", "feat/live", "--no-space"]);
    hwt(["task", "add", "ship it"]);
    hwt(["note", "old general"]);
    hwt(["note", "--keep", "standing rule"]);
    hwt(["note", "feat/gone waits for the API"]);
    hwt(["note", "fresh"]);
    const l = ledger();
    for (const n of l.notes.slice(0, -1)) n.at = "2026-01-01T10:00:00+0900";
    l.merges = [{ id: "M1", seq: 1, branch: "feat/gone", pr: 7, path: "/x", state: "done", requested: "2026-01-01T10:00:00+0900", history: [] }];
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    const b = brief(out);
    // --keep first, then newest first.
    expect(b.notes).toEqual(["standing rule", "fresh", "feat/gone waits for the API", "old general"]);
    expect(b.notes_hidden).toBeUndefined();
    expect(b.notes_omitted).toBeUndefined();
    // The ledger summary comes before the notes, so a cut preview still shows it.
    const keys = Object.keys(b);
    expect(keys.indexOf("tasks")).toBeLessThan(keys.indexOf("notes"));
    expect(keys.indexOf("worktrees")).toBeLessThan(keys.indexOf("notes"));
    expect(keys.at(-1)).toBe("notes");
    expect(out.indexOf('"tasks"')).toBeLessThan(out.indexOf('"notes"'));
  });

  test("shell-init prints a wrapper", () => {
    expect(hwt(["shell-init", "bash"]).out).toContain("command hwt");
    expect(hwt(["shell-init", "fish"]).out).toContain("function hwt");
  });
});

describe("install / uninstall", () => {
  const claude = () => join(dir, ".claude");
  const settings = () => JSON.parse(readFileSync(join(claude(), "settings.json"), "utf8"));
  const sessionStart = () => settings().hooks.SessionStart.flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command));
  const changes = (r: { actions: { change: string }[] }) => r.actions.map((x) => x.change);

  test("claude: skill + hook, idempotent, keeps other settings", () => {
    sh(["mkdir", "-p", claude()]);
    writeFileSync(
      join(claude(), "settings.json"),
      JSON.stringify({
        model: "opus",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
        },
      }),
    );
    const r = json(hwt(["install", "claude", "--lang", "ko"]));
    expect(changes(r)).toEqual(["create", "update", "update"]);
    expect(r.actions[2]).toMatchObject({ what: "PreToolUse hook" });
    expect(settings().hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "hwt hook pre-tool-use", timeout: 10 }] }]);
    expect(readFileSync(join(claude(), "skills", "hwt", "SKILL.md"), "utf8")).toContain("name: hwt\ndescription: git 워크트리를");
    expect(sessionStart()).toEqual(["hwt hook session-start"]);
    expect(settings().model).toBe("opus");
    expect(settings().hooks.Stop[0].hooks[0].command).toBe("say done");
    expect(existsSync(join(claude(), "settings.json.hwt-backup"))).toBe(true);
    const again = json(hwt(["install", "claude", "--lang", "ko"]));
    expect(changes(again)).toEqual(["unchanged", "unchanged", "unchanged"]);
    // switching language rewrites only the skill
    expect(changes(json(hwt(["install", "claude", "--lang", "en"])))).toEqual(["update", "unchanged", "unchanged"]);
    // our PreToolUse hook moved under another matcher (or doubled) is put back in one Bash group; the person's own stay
    const moved = settings();
    moved.hooks.PreToolUse = [
      { matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] },
      { matcher: "*", hooks: [{ type: "command", command: "hwt hook pre-tool-use" }] },
    ];
    writeFileSync(join(claude(), "settings.json"), JSON.stringify(moved));
    expect(changes(json(hwt(["install", "claude"])))).toEqual(["unchanged", "unchanged", "update"]);
    expect(settings().hooks.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] },
      { matcher: "Bash", hooks: [{ type: "command", command: "hwt hook pre-tool-use", timeout: 10 }] },
    ]);
    const doc = json(hwt(["doctor"])).checks.find((c: { name: string }) => c.name === "claude integration");
    expect(doc.ok).toBe(true);
    const u = json(hwt(["uninstall", "claude"]));
    expect(changes(u)).toEqual(["remove", "remove", "remove"]);
    expect(existsSync(join(claude(), "skills", "hwt"))).toBe(false);
    expect(settings().hooks.SessionStart).toBeUndefined();
    expect(settings().hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] }]);
    expect(settings().hooks.Stop).toHaveLength(1);
  });

  test("claude: --dry-run changes nothing; a broken settings.json is left alone", () => {
    const r = json(hwt(["install", "claude", "--dry-run"]));
    expect(changes(r)).toEqual(["create", "create", "create"]);
    expect(existsSync(claude())).toBe(false);
    sh(["mkdir", "-p", claude()]);
    writeFileSync(join(claude(), "settings.json"), "{ not json");
    const bad = hwt(["install", "claude"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("won't overwrite");
    expect(readFileSync(join(claude(), "settings.json"), "utf8")).toBe("{ not json");
  });

  test("codex: no install (README \"Codex\" says what to copy); all is claude", () => {
    const r = hwt(["install", "codex"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('README "Codex"');
    expect(existsSync(join(dir, ".codex"))).toBe(false);
    const all = json(hwt(["install", "all", "--dry-run"]));
    expect(all.actions.map((x: { target: string }) => x.target)).toEqual(["claude", "claude", "claude"]);
  });

  test("uninstall leaves a skill that isn't hwt's", () => {
    const d = join(dir, ".claude", "skills", "hwt");
    sh(["mkdir", "-p", d]);
    writeFileSync(join(d, "SKILL.md"), "---\nname: something-else\n---\n");
    const u = json(hwt(["uninstall", "claude"]));
    expect(u.actions[0]).toMatchObject({ change: "unchanged" });
    expect(existsSync(join(d, "SKILL.md"))).toBe(true);
  });
});
