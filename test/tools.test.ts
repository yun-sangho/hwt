// End-to-end tests of plain folders, init/doctor/hooks, install.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellWords, slug } from "../src/util.ts";
import { peekScreen } from "../src/screen.ts";
import { hcReads } from "../src/guard.ts";
import { parseSince, parseTranscript, projectDirName, select, render, type Entry } from "../src/transcript.ts";
import { holdOver, parseUntil } from "../src/hold.ts";
import type { FakePr, FakeState } from "./fake/state.ts";
import { CLI, FAKE, dir, repo, env, sh, hwt, json, fake, ledger, config, sandbox } from "./helpers.ts";

sandbox();
describe("plain folder (no git)", () => {
  let plain: string;
  const m1 = { HC_TERMINAL_ID: "m1" };
  const at = (e: Record<string, string> = {}, cwd = plain) => ({ cwd, env: { ...e } });
  const stateRoot = () => join(dir, "state", "hwt", "projects");
  const ledgerOf = () => {
    const [d] = require("node:fs").readdirSync(stateRoot()) as string[];
    return JSON.parse(readFileSync(join(stateRoot(), d!, "ledger.json"), "utf8"));
  };

  beforeEach(() => {
    plain = join(dir, "plain");
    sh(["mkdir", "-p", join(plain, "sub")], dir);
    env.XDG_STATE_HOME = join(dir, "state");
    const s = fake();
    s.terminals.push({ address: "m1", name: null, agent: "claude-code", status: "done", state: "live", cwd: plain, labels: {}, parent: null, created_ms: 1 });
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  });

  test("a child opens in the folder with its name and project; tell, send, status, rm", () => {
    const o = json(hwt(["new", "docs", "--task", "write the docs", "--title", "Docs"], at(m1)));
    expect(o).toMatchObject({ path: plain, branch: "docs", kind: "folder", owner: "m1", terminal: "t100", name: "docs" });
    const call = fake().calls.find((c) => c.cmd === "space.new")!;
    const argv = call.arg.argv as string[];
    expect(call.arg).toMatchObject({ folder: plain, name: "Docs", tab: "docs" });
    expect(argv.slice(0, 4)).toEqual(["env", `HWT_PROJECT=${plain}`, "HWT_CHILD=docs", "claude"]);
    expect(argv.at(-1)).toContain('child session "docs"');
    // The ledger lives outside the folder; the maker became a main.
    expect(existsSync(join(plain, ".git"))).toBe(false);
    expect(ledgerOf().worktrees.docs).toMatchObject({ kind: "folder", owner: "m1", space: "sp100", terminal: "t100" });
    expect(Object.keys(ledgerOf().mains)).toEqual(["m1"]);
    // The child, in the same folder, reaches its main; it can't make children of its own.
    const child = at({ HC_TERMINAL_ID: "t100", HWT_CHILD: "docs", HWT_PROJECT: plain });
    expect(json(hwt(["tell", "[done] README"], child))).toMatchObject({ main: "m1", owner: "m1", delivered: true });
    expect(fake().sent.at(-1)!.text).toStartWith("[done] README — docs: Docs");
    expect(hwt(["inbox"], at(m1)).out).toContain("[done] README");
    expect(hwt(["new", "more", "--agent", "none"], child).err).toContain("main session");
    expect(hwt(["inbox"], child).code).toBe(1);
    // Found by its terminal even without HWT_CHILD/HWT_PROJECT (say a shell that dropped them), in its folder.
    expect(json(hwt(["tell", "x"], at({ HC_TERMINAL_ID: "t100" })))).toMatchObject({ owner: "m1" });
    expect(json(hwt(["send", "docs", "next part"], at(m1)))).toMatchObject({ worktree: "docs", terminal: "t100" });
    const st = json(hwt(["status"], at(m1)));
    expect(st.worktrees).toHaveLength(1);
    expect(st.worktrees[0]).toMatchObject({ branch: "docs", kind: "folder", mine: true, terminals: [{ address: "t100" }] });
    // rm closes its space and terminal only; the folder (and the main's terminal there) stay.
    expect(hwt(["rm", "docs"], at(m1)).err).toContain("agent is live");
    expect(json(hwt(["rm", "docs", "--kill-agents"], at(m1)))).toMatchObject({ spaces_closed: 1, terminals_killed: 1 });
    expect(hwt(["rm", "docs", "--kill-agents"], at(m1)).err).toContain("already removed");
    expect(existsSync(plain)).toBe(true);
    expect(fake().terminals.find((t) => t.address === "m1")!.state).toBe("live");
    expect(ledgerOf().worktrees.docs.state).toBe("removed");
  });

  test("--dir, a promoted folder child, and what needs git", () => {
    const o = json(hwt(["new", "api", "--dir", "sub", "--agent", "none"], at(m1)));
    expect(o.path).toBe(join(plain, "sub"));
    const argv = fake().calls[0]!.arg.argv as string[];
    expect(argv.slice(3)).toEqual(["sh", "-c", 'exec "${SHELL:-/bin/sh}" -l']);
    expect(hwt(["new", "api"], at(m1)).err).toContain("child api exists");
    expect(hwt(["new", "x", "--no-space"], at(m1)).err).toContain("plain folder");
    expect(hwt(["mq", "ls"], at(m1)).err).toContain("needs a git repository");
    // The child becomes a main of its own and makes its own children.
    const child = at({ HC_TERMINAL_ID: "t100", HWT_CHILD: "api", HWT_PROJECT: plain }, join(plain, "sub"));
    expect(json(hwt(["claim"], child))).toMatchObject({ id: "t100", promoted_from: "m1" });
    expect(ledgerOf().worktrees.api).toMatchObject({ self_main: true, owner: "t100" });
    expect(json(hwt(["new", "api-tests", "--agent", "none"], child))).toMatchObject({ owner: "t100", path: plain });
    expect(hwt(["inbox", "--log"], at(m1)).out).toContain("[now a main] sub (api)");
  });

  test("hook: silent in an unconfigured folder (no ledger left behind); a child gets its briefing", () => {
    expect(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: plain, session_id: "s1" }) }).out).toBe("");
    expect(existsSync(stateRoot())).toBe(false);
    hwt(["new", "docs", "--agent", "none"], at(m1));
    const w = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: plain, session_id: "c1" }), env: { HWT_CHILD: "docs", HWT_PROJECT: plain } });
    expect(w.out).toContain("working session of plain (worktree docs");
    expect(w.out).toContain('child session "docs"');
    // With a .hwt.json, sessions in the folder are mains.
    writeFileSync(join(plain, ".hwt.json"), JSON.stringify({ mainSession: true }));
    const m = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: join(plain, "sub"), session_id: "s2" }) });
    expect(m.out).toContain("main session of plain");
  });
});

describe("tools", () => {
  test("init guesses setup from the lockfile", () => {
    writeFileSync(join(repo, "package.json"), "{}");
    writeFileSync(join(repo, "pnpm-lock.yaml"), "");
    const r = json(hwt(["init", "--main-session", "--lang", "ko"]));
    expect(r.config).toMatchObject({ version: 1, setup: "pnpm install", mainSession: true, lang: "ko" });
    expect(hwt(["init"]).code).toBe(1);
  });

  test("init: a JS lockfile without package.json doesn't count; each ecosystem gets its setup; the guess is shown", () => {
    writeFileSync(join(repo, "package-lock.json"), '{"packages": {}}');
    writeFileSync(join(repo, "go.sum"), "");
    let r = hwt(["init"]);
    expect(json(r).config.setup).toBe("go mod download");
    expect(r.err).toContain("setup: go mod download (from go.sum)");
    writeFileSync(join(repo, "package.json"), "{}");
    r = hwt(["init", "--force"]);
    expect(json(r).config.setup).toBe("npm ci && go mod download");
    expect(hwt(["init", "--force", "--setup", "make"]).err).not.toContain("from");
  });

  test("doctor reports required tools and a leftover teardown", () => {
    config({ teardown: "x" });
    const r = hwt(["doctor"]);
    const d = json(r);
    expect(d.ok).toBe(true);
    expect(d.checks.find((c: { name: string }) => c.name === "repo config").ok).toBe(false);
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
    // With a session id, each session in the main checkout is claimed as a main of its own.
    for (const id of ["s1", "s2"]) hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: id }) });
    expect(Object.keys(ledger().mains)).toEqual(["s1", "s2"]);
    const s2 = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s2" }) });
    expect(s2.out).toContain('"me":"s2","other_mains":1');
    // feat/h has no owner, so every main sees it.
    expect(s2.out).toContain('"branch":"feat/h"');
    // A worktree session that claimed itself a main starts as a main again.
    hwt(["claim"], { cwd: wt, env: { CLAUDE_CODE_SESSION_ID: "w1" } });
    const p = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: wt, session_id: "w1" }) });
    expect(p.out).toContain("main session of repo (worktree feat-h)");
  });

  const brief = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);
  const setNotes = (notes: object[], tasks?: object[]) => {
    if (!existsSync(join(repo, ".git", "hwt", "ledger.json"))) hwt(["note", "seed"]);
    const l = ledger();
    l.notes = notes;
    if (tasks) l.tasks = tasks;
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
  };

  test("hook session-start: notes as status shows them (over and old hidden, --keep stays), ledger first, notes last", () => {
    config({ mainSession: true, notes: { hideAfterDays: 14 } });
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
    expect(b.notes).toEqual(["standing rule", "fresh"]);
    expect(b.notes_hidden).toBe(2);
    expect(b.notes_hidden_by).toEqual({ done: 1, old: 1, replaced: 0 });
    expect(b.notes_omitted).toBeUndefined();
    // The ledger summary comes before the notes, so a cut preview still shows it.
    const keys = Object.keys(b);
    expect(keys.indexOf("tasks")).toBeLessThan(keys.indexOf("notes"));
    expect(keys.indexOf("worktrees")).toBeLessThan(keys.indexOf("notes"));
    expect(keys.at(-1)).toBe("notes");
    expect(out.indexOf('"tasks"')).toBeLessThan(out.indexOf('"notes"'));
  });

  test("hook session-start: stays under Claude Code's 10,000-character cap; --keep and the newest notes go in, the rest are counted", () => {
    config({ mainSession: true });
    hwt(["new", "feat/live", "--no-space"]);
    hwt(["task", "add", "ship it"]);
    const now = Date.now();
    const at = (i: number) => new Date(now - (600 - i) * 60_000).toISOString();
    setNotes([
      { at: at(0), owner: null, branch: null, text: "oldest rule", keep: true },
      ...Array.from({ length: 300 }, (_, i) => ({ at: at(i + 1), owner: null, branch: null, text: `note ${i + 1} ${"x".repeat(60)}` })),
    ]);
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    expect(out.length).toBeLessThanOrEqual(9000);
    const b = brief(out);
    expect(b.tasks.map((t: { title: string }) => t.title)).toEqual(["ship it"]);
    expect(b.worktrees.map((w: { branch: string }) => w.branch)).toEqual(["feat/live"]);
    expect(b.notes[0]).toBe("oldest rule");
    expect(b.notes[1]).toStartWith("note 300 ");
    expect(b.notes[5]).toStartWith("note 296 ");
    expect(b.notes).toHaveLength(6);
    expect(b.notes_omitted).toBe(295);
    expect(b.notes_hint).toContain("hwt note ls --grep");
    expect(Object.keys(b).at(-1)).toBe("notes");
  });

  test("hook session-start: a very long note is cut; an oversized ledger summary is trimmed, never the cap broken", () => {
    config({ mainSession: true });
    setNotes([{ at: new Date().toISOString(), owner: null, branch: null, text: "y".repeat(5000) }]);
    let b = brief(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.notes[0].length).toBeLessThan(600);
    expect(b.notes[0]).toContain("hwt note ls");
    setNotes(ledger().notes, Array.from({ length: 150 }, (_, i) => ({
      id: `T${i}`, title: `task ${i} ${"z".repeat(80)}`, detail: "", touches: [], from: "main", owner: null,
      added: new Date().toISOString(), state: "queued", decision: null, why: null, branch: null,
    })));
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    expect(out.length).toBeLessThanOrEqual(9000);
    b = brief(out);
    expect(b.tasks_omitted).toBe(150 - b.tasks.length);
    expect(b.tasks[0].title).toStartWith("task 0 ");
    expect(b.hint).toContain("hwt status");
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

  test("claude: skill + hook, idempotent, keeps other settings, replaces the old script hook", () => {
    sh(["mkdir", "-p", claude()]);
    writeFileSync(
      join(claude(), "settings.json"),
      JSON.stringify({
        model: "opus",
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "~/.claude/skills/herdr-worktree/scripts/hwt-session-start", timeout: 20 }] }],
          Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
        },
      }),
    );
    const r = json(hwt(["install", "claude", "--lang", "ko"]));
    expect(changes(r)).toEqual(["create", "update", "update"]);
    expect(r.actions[1].note).toContain("replaced the old hook");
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

  test("codex: skill + marked AGENTS.md block, kept apart from the person's own text", () => {
    const codex = join(dir, ".codex");
    sh(["mkdir", "-p", codex]);
    writeFileSync(join(codex, "AGENTS.md"), "# My rules\n\n- be brief\n");
    const r = json(hwt(["install", "codex", "--lang", "ko"]));
    expect(r.actions.map((x: { change: string }) => x.change)).toEqual(["create", "update"]);
    let md = readFileSync(join(codex, "AGENTS.md"), "utf8");
    expect(md).toStartWith("# My rules\n\n- be brief\n\n<!-- hwt:begin");
    expect(md).toContain("hwt hook session-start");
    expect(json(hwt(["install", "codex", "--lang", "ko"])).actions.map((x: { change: string }) => x.change)).toEqual(["unchanged", "unchanged"]);
    hwt(["install", "codex", "--lang", "en"]);
    md = readFileSync(join(codex, "AGENTS.md"), "utf8");
    expect(md.match(/hwt:begin/g)).toHaveLength(1);
    expect(md).toContain("Make and remove worktrees only with");
    hwt(["uninstall", "codex"]);
    expect(readFileSync(join(codex, "AGENTS.md"), "utf8")).toBe("# My rules\n\n- be brief\n");
    expect(existsSync(join(codex, "skills", "hwt"))).toBe(false);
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
