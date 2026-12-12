// End-to-end tests: a throwaway git repo, the real CLI, and fake herdr-app/hc on PATH.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellWords, slug } from "../src/util.ts";
import { peekScreen } from "../src/screen.ts";
import { hcReads } from "../src/guard.ts";
import { parseSince, parseTranscript, projectDirName, select, render, type Entry } from "../src/transcript.ts";
import { holdOver, parseUntil } from "../src/hold.ts";
import type { FakePr, FakeState } from "./fake/state.ts";

setDefaultTimeout(30_000);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const FAKE = join(import.meta.dir, "fake");
chmodSync(join(FAKE, "herdr-app"), 0o755);
chmodSync(join(FAKE, "hc"), 0o755);
chmodSync(join(FAKE, "gh"), 0o755);

let dir: string;
let repo: string;
let env: Record<string, string>;

function sh(cmd: string[], cwd = repo) {
  const p = Bun.spawnSync({ cmd, cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
function hwt(args: string[], opts: { cwd?: string; env?: Record<string, string>; stdin?: string } = {}) {
  const p = Bun.spawnSync({
    cmd: [process.execPath, CLI, ...args],
    cwd: opts.cwd ?? repo,
    env: { ...env, ...opts.env },
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const json = (r: { out: string }) => JSON.parse(r.out);
const fake = (): FakeState => JSON.parse(readFileSync(env.HWT_FAKE_STATE!, "utf8"));
const ledger = () => JSON.parse(readFileSync(join(repo, ".git", "hwt", "ledger.json"), "utf8"));
const config = (c: object) => {
  writeFileSync(join(repo, ".hwt.json"), JSON.stringify(c));
  sh(["git", "add", "-A"]);
  sh(["git", "commit", "-qm", "config"]);
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "hwt-test-")));
  repo = join(dir, "repo");
  env = {
    PATH: `${FAKE}:${process.env.PATH}`,
    HOME: dir,
    HWT_ROOT: join(dir, "wts"),
    HWT_FAKE_STATE: join(dir, "fake.json"),
    XDG_CONFIG_HOME: join(dir, "cfg"),
    HERDR_APP_HOME: join(dir, "herdr"),
    HWT_SELF: "hwt",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  };
  writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify({ seq: 100, spaces: [], terminals: [], sent: [], calls: [] }));
  sh(["git", "init", "-q", "-b", "main", repo], dir);
  sh(["git", "commit", "-q", "--allow-empty", "-m", "init"]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("util", () => {
  test("shellWords splits like a shell", () => {
    expect(shellWords(`claude --model "opus 5" -p 'it''s' a\\ b`)).toEqual(["claude", "--model", "opus 5", "-p", "its", "a b"]);
  });
  test("slug matches Herdr's rule", () => {
    expect(slug("feat/t14 slot-edit")).toBe("feat-t14-slot-edit");
  });
});

describe("new / rm", () => {
  test("--no-space: worktree, setup in sh, ledger; rm removes without teardown", () => {
    writeFileSync(join(repo, ".gitignore"), "setup.out\n");
    config({ setup: "echo SETUP > setup.out", teardown: "echo TD > /tmp/never" });
    const r = hwt(["new", "feat/x", "--no-space"]);
    expect(r.code).toBe(0);
    const o = json(r);
    expect(o).toMatchObject({ branch: "feat/x", created: true, space: null, setup: "ok" });
    expect(readFileSync(join(o.path, "setup.out"), "utf8")).toBe("SETUP\n");
    expect(ledger().worktrees["feat/x"].state).toBe("active");
    const rm = hwt(["rm", "feat/x", "-D", "--no-hooks"]);
    expect(rm.code).toBe(0);
    expect(json(rm)).toMatchObject({ branch: "feat/x", branch_deleted: true });
    expect(json(rm).teardown).toBeUndefined();
    expect(existsSync(o.path)).toBe(false);
    expect(ledger().worktrees["feat/x"].state).toBe("removed");
  });

  describe("a new branch starts from the latest upstream", () => {
    let origin: string;
    const head = (cwd: string) => sh(["git", "rev-parse", "HEAD"], cwd).out.trim();
    const advanceOrigin = () => {
      const other = join(dir, "other");
      sh(["git", "clone", "-q", origin, other], dir);
      sh(["git", "commit", "-q", "--allow-empty", "-m", "upstream work"], other);
      sh(["git", "push", "-q", "origin", "main"], other);
      return head(other);
    };
    beforeEach(() => {
      origin = join(dir, "origin.git");
      sh(["git", "init", "-q", "--bare", "-b", "main", origin], dir);
      sh(["git", "remote", "add", "origin", origin]);
      sh(["git", "push", "-q", "-u", "origin", "main"]);
    });

    test("a checkout behind its upstream: the branch starts from the upstream, the checkout stays", () => {
      const behind = head(repo);
      const tip = advanceOrigin();
      const r = hwt(["new", "feat/fresh", "--no-space"]);
      expect(r.code).toBe(0);
      expect(head(json(r).path)).toBe(tip);
      expect(r.err).toContain("behind origin/main");
      expect(head(repo)).toBe(behind);
    });

    test("local commits not on the upstream: the branch starts from HEAD", () => {
      advanceOrigin();
      sh(["git", "commit", "-q", "--allow-empty", "-m", "local only"]);
      const local = head(repo);
      const r = hwt(["new", "feat/local", "--no-space"]);
      expect(r.code).toBe(0);
      expect(head(json(r).path)).toBe(local);
      expect(r.err).not.toContain("behind");
    });

    test("no upstream: the branch starts from HEAD", () => {
      sh(["git", "checkout", "-q", "-b", "scratch"]);
      const r = hwt(["new", "feat/noup", "--no-space"]);
      expect(r.code).toBe(0);
      expect(head(json(r).path)).toBe(head(repo));
    });

    test("a fetch that fails warns and starts from HEAD", () => {
      const local = head(repo);
      sh(["git", "remote", "set-url", "origin", join(dir, "gone.git")]);
      const r = hwt(["new", "feat/offline", "--no-space"]);
      expect(r.code).toBe(0);
      expect(head(json(r).path)).toBe(local);
      expect(r.err).toContain("could not fetch");
    });
  });

  test("with Herdr: one space.new, setup before the agent, task last, worktree label", () => {
    config({ setup: "pnpm install", mainSession: true, lang: "ko" });
    const r = hwt(["new", "feat/y", "--title", "Y 작업", "--task", "do 'it'", "--name", "old", "--detach"]);
    expect(r.code).toBe(0);
    const o = json(r);
    expect(o).toMatchObject({ terminal: "t100", name: "feat-y", parent: null, setup: "in-space" });
    const call = fake().calls.find((c) => c.cmd === "space.new")!;
    expect(call.arg).toMatchObject({ folder: o.path, name: "Y 작업", tab: "feat-y", focus: false });
    const argv = call.arg.argv as string[];
    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(argv[2]).toContain("pnpm install");
    expect(argv[2]).toEndWith('exec "$@"');
    expect(argv[4]).toBe("claude");
    expect(argv[5]).toBe("--session-id");
    expect(argv[6]).toBe(o.session);
    expect(argv.at(-1)).toStartWith("do 'it'\n\n[hwt] 메인 세션에 진행 상황");
    expect(fake().terminals[0]!.labels["hwt.worktree"]).toBe("feat-y");
    expect(ledger().worktrees["feat/y"]).toMatchObject({ terminal: "t100", name: "feat-y", agent: "claude", title: "Y 작업" });
  });

  test("agent none without setup: no argv, Herdr opens the person's shell", () => {
    const r = hwt(["new", "feat/sh", "--agent", "none"]);
    expect(r.code).toBe(0);
    expect(fake().calls[0]!.arg.argv).toBeUndefined();
  });

  test("codex gets its worktree flags", () => {
    hwt(["new", "feat/cx", "--agent", "codex --model o5"]);
    const argv = fake().calls[0]!.arg.argv as string[];
    expect(argv[0]).toBe("codex");
    expect(argv).toContain("--no-daemon");
    expect(argv.slice(argv.indexOf("-C"), argv.indexOf("-C") + 2)[1]).toEndWith("/feat-cx");
    expect(argv).toContain("danger-full-access");
    expect(argv.slice(-2)).toEqual(["--model", "o5"]);
  });

  test("refuses when Herdr is down, unless --no-space", () => {
    const r = hwt(["new", "feat/z"], { env: { HWT_FAKE_DOWN: "1" } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Herdr is not running");
    expect(existsSync(join(dir, "wts", "repo", "feat-z"))).toBe(false);
  });

  test("mainSession: new/rm only from the main checkout", () => {
    config({ mainSession: true });
    const wt = json(hwt(["new", "feat/a", "--no-space"])).path;
    const r = hwt(["new", "feat/b", "--no-space"], { cwd: wt });
    expect(r.code).toBe(1);
    expect(r.err).toContain("main session");
    expect(hwt(["new", "feat/b", "--no-space"], { cwd: wt, env: { HWT_ANYWHERE: "1" } }).code).toBe(0);
  });

  test("rm refuses while an agent is live in the checkout", () => {
    const o = json(hwt(["new", "feat/live"]));
    const r = hwt(["rm", "feat/live"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("agent terminals are live");
    const ok = hwt(["rm", "feat/live", "--kill-agents"]);
    expect(json(ok)).toMatchObject({ spaces_closed: 1, terminals_killed: 1 });
    expect(existsSync(o.path)).toBe(false);
  });

  test("maxActive: new refuses past the repo's limit unless --over-limit; reopening doesn't count", () => {
    config({ maxActive: 2 });
    hwt(["new", "feat/m1", "--no-space"]);
    hwt(["new", "feat/m2", "--no-space"]);
    const r = hwt(["new", "feat/m3", "--no-space"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("maxActive");
    expect(r.err).toContain("feat/m1");
    expect(existsSync(join(dir, "wts", "repo", "feat-m3"))).toBe(false);
    expect(hwt(["new", "feat/m1", "--no-space"]).code).toBe(0);
    expect(hwt(["new", "feat/m3", "--no-space", "--over-limit"]).code).toBe(0);
    hwt(["rm", "feat/m3"]);
    hwt(["rm", "feat/m2"]);
    expect(hwt(["new", "feat/m4", "--no-space"]).code).toBe(0);
  });

  test("maxActive { code, light }: light worktrees count apart; a plain number counts them too", () => {
    config({ maxActive: { code: 1, light: 2 } });
    expect(hwt(["new", "feat/c1", "--no-space"]).code).toBe(0);
    const r = hwt(["new", "feat/c2", "--no-space"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("maxActive.code");
    expect(r.err).toContain("--light");
    expect(r.err).toContain("--over-limit");
    const o = json(hwt(["new", "docs/r1", "--no-space", "--light"]));
    expect(o.light).toBe(true);
    expect(ledger().worktrees["docs/r1"].light).toBe(true);
    expect(hwt(["new", "docs/r2", "--no-space", "--light"]).code).toBe(0);
    const r3 = hwt(["new", "docs/r3", "--no-space", "--light"]);
    expect(r3.code).toBe(1);
    expect(r3.err).toContain("maxActive.light");
    expect(r3.err).toContain("docs/r1");
    expect(r3.err).not.toContain("feat/c1");
    expect(hwt(["new", "docs/r3", "--no-space", "--light", "--over-limit"]).code).toBe(0);
    // An existing worktree changes kind: back to code is held to maxActive.code; to light frees a code place.
    const off = hwt(["light", "docs/r1", "--off"]);
    expect(off.code).toBe(1);
    expect(off.err).toContain("maxActive.code");
    expect(hwt(["light", "feat/c1"]).err).toContain("maxActive.light");
    hwt(["rm", "docs/r3"]);
    hwt(["rm", "docs/r2"]);
    expect(json(hwt(["light", "feat/c1"]))).toMatchObject({ branch: "feat/c1", light: true });
    expect(hwt(["new", "feat/c2", "--no-space"]).code).toBe(0);
    expect(json(hwt(["light", "docs/r1", "--off", "--over-limit"])).light).toBe(false);
    expect(ledger().worktrees["docs/r1"].light).toBeUndefined();
    // A plain number keeps counting every worktree, light ones too.
    config({ maxActive: 3 });
    const n = hwt(["new", "docs/r4", "--no-space", "--light"]);
    expect(n.code).toBe(1);
    expect(n.err).toContain('"maxActive": { "code": N, "light": M }');
  });

  test("hold: rm refuses a held worktree until it is released", () => {
    config({ mainSession: true });
    const o = json(hwt(["new", "docs/guide", "--no-space", "--hold", "the person reads the guide first"]));
    expect(ledger().worktrees["docs/guide"].hold).toBe("the person reads the guide first");
    const r = hwt(["rm", "docs/guide"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("on hold");
    expect(existsSync(o.path)).toBe(true);
    expect(json(hwt(["hold", "--release", "docs/guide"])).hold).toBeNull();
    expect(hwt(["rm", "docs/guide"]).code).toBe(0);
    const p = json(hwt(["new", "docs/two", "--no-space"])).path;
    hwt(["hold", "docs-two", "keep for review"]);
    expect(hwt(["rm", "docs/two"]).code).toBe(1);
    expect(hwt(["rm", "docs/two", "--release-hold"]).code).toBe(0);
    expect(existsSync(p)).toBe(false);
    expect(hwt(["hold", "docs/none", "x"]).code).toBe(1);
    const wt = json(hwt(["new", "feat/h", "--no-space"])).path;
    expect(hwt(["hold", "feat/h", "mine"], { cwd: wt }).code).toBe(1);
  });

  test("send retries a failed hc send; a send that never went through says to check before resending", () => {
    const o = json(hwt(["new", "feat/snd"]));
    const ok = hwt(["send", "feat/snd", "hello"], { env: { HWT_FAKE_SEND_FAILS: "2", HWT_SEND_RETRY_MS: "1" } });
    expect(ok.code).toBe(0);
    expect(fake().sent.map((x) => x.text)).toEqual(["hello"]);
    const st = fake();
    st.sendFailures = 0;
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(st));
    const bad = hwt(["send", "feat/snd", "again"], { env: { HWT_FAKE_SEND_FAILS: "5", HWT_SEND_RETRY_MS: "1" } });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain(`hwt peek ${o.terminal}`);
  });

  const exitAgents = () => {
    const st = fake();
    for (const t of st.terminals) t.state = "exited";
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(st));
  };

  test("mq add --pr names the space pr-<n> <title>; title and a reopen keep it", () => {
    config({ mainSession: true });
    const o = json(hwt(["new", "feat/p", "--title", "P work", "--task", "do p"]));
    const name = () => fake().spaces.find((x) => x.folder === o.path)?.name;
    expect(name()).toBe("P work");
    expect(hwt(["mq", "add", "--pr", "7"], { cwd: o.path }).code).toBe(0);
    expect(name()).toBe("pr-7 P work");
    expect(ledger().worktrees["feat/p"].pr).toBe(7);
    hwt(["title", "feat/p", "P2"]);
    expect(name()).toBe("pr-7 P2");
    expect(ledger().worktrees["feat/p"].title).toBe("P2");
    exitAgents();
    hwt(["new", "feat/p", "--resume-from", o.session]);
    expect(ledger().worktrees["feat/p"].pr).toBe(7);
    expect(fake().spaces.filter((x) => x.folder === o.path).map((x) => x.name)).toEqual(["pr-7 P2"]);
  });

  test("new --resume-from with its space still open but no live agent: the space is opened again with the agent", () => {
    config({ mainSession: true });
    const o = json(hwt(["new", "feat/r", "--title", "R work", "--task", "do r"]));
    const live = hwt(["new", "feat/r", "--resume-from", o.session]);
    expect(json(live)).toMatchObject({ reused_space: true, space: o.space });
    exitAgents(); // a restart: Herdr brings the space back, the agent is gone
    const missing = hwt(["new", "feat/r", "--resume-from", "no-such-session"]);
    expect(missing.code).toBe(1);
    expect(fake().spaces.map((x) => x.id)).toEqual([o.space]); // nothing closed when the agent can't start
    mkdirSync(join(dir, ".claude", "projects", "p"), { recursive: true });
    writeFileSync(join(dir, ".claude", "projects", "p", `${o.session}.jsonl`), "");
    const r = hwt(["new", "feat/r", "--resume-from", o.session]);
    expect(r.code).toBe(0);
    const re = json(r);
    expect(re.reused_space).toBeUndefined();
    expect(re.space).not.toBe(o.space);
    expect(fake().spaces.map((x) => x.id)).toEqual([re.space]);
    const argv = fake().calls.filter((c) => c.cmd === "space.new").at(-1)!.arg.argv as string[];
    expect(argv).toContain("--resume");
    expect(argv).toContain(o.session);
    expect(fake().calls.filter((c) => c.cmd === "space.new").at(-1)!.arg.name).toBe("R work");
    expect(ledger().worktrees["feat/r"]).toMatchObject({ title: "R work", created: ledger().worktrees["feat/r"].created, terminal: re.terminal });
    expect(ledger().worktrees["feat/r"].task).toStartWith("do r");
  });

  test("--agent none with an open space just switches to it", () => {
    const o = json(hwt(["new", "feat/n", "--agent", "none"]));
    exitAgents();
    expect(json(hwt(["new", "feat/n", "--agent", "none"]))).toMatchObject({ reused_space: true, space: o.space });
  });

  test("rm of a worktree deleted by hand clears git's and the ledger's records", () => {
    const o = json(hwt(["new", "feat/gone"]));
    exitAgents();
    rmSync(o.path, { recursive: true, force: true });
    const r = hwt(["rm", "feat/gone", "-D"]);
    expect(r.code).toBe(0);
    expect(json(r)).toMatchObject({ already_gone: true, branch_deleted: true, spaces_closed: 1 });
    expect(ledger().worktrees["feat/gone"].state).toBe("removed");
    expect(sh(["git", "worktree", "list"]).out).not.toContain("feat-gone");
    expect(json(hwt(["status"])).worktrees ?? []).toEqual([]);
    expect(hwt(["rm", "feat/never"]).code).toBe(1);
  });

  test("rm finds a worktree by the branch its session switched to; status keeps its record", () => {
    config({ mainSession: true });
    const o = json(hwt(["new", "feat/old", "--no-space", "--title", "Old"]));
    sh(["git", "switch", "-q", "-c", "feat/new"], o.path);
    const st = json(hwt(["status"]));
    expect(st.ledger_only).toEqual([]);
    expect(st.worktrees.find((w: { branch: string }) => w.branch === "feat/new")).toMatchObject({ title: "Old" });
    const r = hwt(["rm", "feat/new", "-D"]);
    expect(r.code).toBe(0);
    expect(json(r)).toMatchObject({ branch: "feat/new", branch_deleted: true });
    expect(existsSync(o.path)).toBe(false);
    expect(ledger().worktrees["feat/old"].state).toBe("removed");
  });

  test("rm when something keeps writing into the checkout: stops it and removes; a failure says not to delete by hand", () => {
    writeFileSync(join(repo, ".gitignore"), "out/\n");
    sh(["git", "add", ".gitignore"]);
    sh(["git", "commit", "-qm", "ignore"]);
    const o = json(hwt(["new", "feat/busy", "--no-space"]));
    const writer = Bun.spawn(["sh", "-c", "while :; do mkdir -p out && touch out/$$.$RANDOM 2>/dev/null; done"], { cwd: o.path, stderr: "ignore" });
    try {
      const r = hwt(["rm", "feat/busy"]);
      expect(r.code).toBe(0);
      expect(existsSync(o.path)).toBe(false);
      expect(ledger().worktrees["feat/busy"].state).toBe("removed");
      const stopped = json(r).processes_stopped as number[] | undefined;
      if (stopped) expect(stopped).toContain(writer.pid);
    } finally {
      writer.kill();
    }

    const p = json(hwt(["new", "feat/stuck", "--no-space"])).path;
    mkdirSync(join(p, "out"));
    writeFileSync(join(p, "out", "f"), "x");
    chmodSync(join(p, "out"), 0o555);
    try {
      const r = hwt(["rm", "feat/stuck"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("don't delete the folder by hand");
      expect(ledger().worktrees["feat/stuck"].state).toBe("active");
    } finally {
      chmodSync(join(p, "out"), 0o755);
    }
    expect(hwt(["rm", "feat/stuck"]).code).toBe(0);
  });
});

describe("main-session workflow", () => {
  test("tasks: add, decide, run via new --task-id, done", () => {
    config({ mainSession: true });
    const id = json(hwt(["task", "add", "T1", "first", "--touches", "src/"])).task;
    expect(hwt(["task", "decide", id, "now", "--why", "free"]).code).toBe(0);
    hwt(["new", "feat/t1", "--no-space", "--task-id", id, "--task", "go"]);
    const t = json(hwt(["task", "ls"]))[0];
    expect(t).toMatchObject({ id, title: "T1 first", state: "running", branch: "feat/t1", decision: "now" });
    expect(ledger().worktrees["feat/t1"].title).toBe("T1 first");
    expect(hwt(["task", "done", id]).code).toBe(0);
    expect(json(hwt(["task", "ls"]))).toEqual([]);
    expect(hwt(["task", "done", "T0"]).code).toBe(1);
  });

  const terminal = (address: string, cwd: string, created_ms = 1) => {
    const s = fake();
    s.terminals.push({ address, name: null, agent: "claude-code", status: "done", state: "live", cwd, labels: {}, parent: null, created_ms });
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  };
  const as = (t: string) => ({ env: { HC_TERMINAL_ID: t } });

  test("a worktree switched to another branch keeps its owner: tell moves its record to the new branch", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    hwt(["claim"], as("t1"));
    terminal("t2", repo);
    hwt(["claim"], as("t2"));
    const wt = json(hwt(["new", "feat/s", "--no-space"], as("t1"))).path;
    sh(["git", "switch", "-q", "-c", "feat/s-2"], wt);
    hwt(["tell", "[merge request]", "x"], { cwd: wt });
    expect(ledger().worktrees["feat/s"]).toBeUndefined();
    expect(ledger().worktrees["feat/s-2"].owner).toBe("t1");
    expect(fake().sent.map((m) => m.to)).toEqual(["t1"]);
  });

  test("tell from a worktree: inbox first, then the main that made it; ack", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    expect(json(hwt(["claim"], as("t1")))).toMatchObject({ id: "t1", terminal: "t1", path: repo, promoted_from: null });
    const wt = json(hwt(["new", "feat/w", "--no-space"], as("t1"))).path;
    expect(ledger().worktrees["feat/w"].owner).toBe("t1");
    const r = json(hwt(["tell", "[merge request]", "please"], { cwd: wt, env: { CLAUDE_CODE_SESSION_ID: "abc" } }));
    expect(r).toMatchObject({ main: "t1", owner: "t1", delivered: true, inbox: true });
    expect(fake().sent[0]!.text).toBe(`[merge request] please — feat-w (hwt inbox ${r.id})`);
    expect(ledger().worktrees["feat/w"].session).toBe("abc");
    expect(hwt(["inbox"], as("t1")).out.trim().split("\n")).toHaveLength(1);
    hwt(["ack", "--all"], as("t1"));
    expect(hwt(["inbox"], as("t1")).out).toBe("");
    expect(hwt(["inbox", "--all"], as("t1")).out.trim().split("\n")).toHaveLength(1);
  });

  test("done: a worktree's work ends without a PR; the main hears what is left in it and asks the person", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    hwt(["claim"], as("t1"));
    const wt = json(hwt(["new", "feat/d", "--no-space", "--title", "Bundle prep"], as("t1"))).path;
    // Clean, nothing beyond the base: it wakes the main (inbox, not the log) and records itself.
    const r = json(hwt(["done", "bundle", "ready"], { cwd: wt }));
    expect(r).toMatchObject({ main: "t1", delivered: true, reported: true, state: { dirty: 0, ahead: 0, base: "main", hold: null } });
    let sent = fake().sent.at(-1)!.text;
    expect(sent).toStartWith("[done] bundle ready — feat-d: Bundle prep — nothing left in it");
    expect(sent).toContain("Ask the person whether feat-d and its session can go; only on their yes: hwt rm -D --kill-agents feat-d");
    expect(hwt(["inbox"], as("t1")).out).toContain("Ask the person");
    expect(ledger().worktrees["feat/d"].done).toMatchObject({ summary: "bundle ready", inbox: r.id });
    expect(json(hwt(["status"], as("t1"))).worktrees[0].ledger.done.summary).toBe("bundle ready");
    // A commit never pushed and an uncommitted file: both are named, and what rm would drop with them.
    writeFileSync(join(wt, "a.txt"), "a");
    sh(["git", "add", "a.txt"], wt);
    sh(["git", "commit", "-qm", "a"], wt);
    writeFileSync(join(wt, "b.txt"), "b");
    expect(json(hwt(["tell", "[done]", "looked into it"], { cwd: wt }))).toMatchObject({ reported: true, state: { dirty: 1, unpushed: null, ahead: 1 } });
    sent = fake().sent.at(-1)!.text;
    expect(sent).toContain("left in it: 1 uncommitted file(s), never pushed, 1 commit(s) not in main.");
    expect(sent).toContain("-f drops the uncommitted files, -D the commits not in main");
    expect(sent).toContain("hwt rm -f -D --kill-agents feat-d");
    // Held: the hold's rule comes first.
    hwt(["hold", "feat-d", "the person reads the notes"], as("t1"));
    hwt(["done"], { cwd: wt });
    sent = fake().sent.at(-1)!.text;
    expect(sent).toContain("It is held (the person reads the notes): the hold comes first");
    expect(sent).toContain('hwt rm --release-hold --person-said-done "<…>" -f -D --kill-agents feat-d');
    // In the merge queue: nothing to report, the queue cleans it up.
    const n = fake().sent.length;
    const l = ledger();
    l.merges = [{ id: "M1", branch: "feat/d", pr: 3, path: wt, from: "", note: "", requested: "", state: "queued", why: null }];
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const q = hwt(["done"], { cwd: wt });
    expect(q.code).toBe(1);
    expect(json(q)).toMatchObject({ reported: false });
    expect(json(q).why).toContain("hwt line drop M1");
    expect(fake().sent.length).toBe(n);
  });

  test("done in Korean", () => {
    config({ mainSession: true, lang: "ko" });
    terminal("t1", repo);
    hwt(["claim"], as("t1"));
    const wt = json(hwt(["new", "feat/k", "--no-space"], as("t1"))).path;
    hwt(["tell", "[완료] 조사 끝"], { cwd: wt });
    const sent = fake().sent.at(-1)!.text;
    expect(sent).toStartWith("[완료] 조사 끝 — feat-k — 남은 것 없음");
    expect(sent).toContain("사용자에게 feat-k 와 그 세션을 지워도 되는지 묻는다. 그러라고 할 때만: hwt rm -D --kill-agents feat-k");
  });

  test("several mains: each keeps its label, gets only its own worktrees' mail, tasks and merges", () => {
    config({ mainSession: true });
    terminal("t1", repo, 1);
    terminal("t2", repo, 2);
    const label = (t: string) => fake().terminals.find((x) => x.address === t)!.labels["hwt.main"];
    hwt(["claim"], as("t1"));
    hwt(["claim"], as("t2"));
    expect([label("t1"), label("t2")]).toEqual(["repo", "repo"]);
    const w1 = json(hwt(["new", "feat/a", "--no-space"], as("t1"))).path;
    const w2 = json(hwt(["new", "feat/b", "--no-space"], as("t2"))).path;
    hwt(["tell", "[decision] a"], { cwd: w1 });
    hwt(["tell", "[decision] b"], { cwd: w2 });
    expect(fake().sent.map((m) => [m.to, m.text.split(" —")[0]])).toEqual([["t1", "[decision] a"], ["t2", "[decision] b"]]);
    const inbox = (t: string) => hwt(["inbox"], as(t)).out.trim().split("\n").map((l) => JSON.parse(l).text);
    expect(inbox("t1")).toEqual(["[decision] a"]);
    expect(inbox("t2")).toEqual(["[decision] b"]);
    // ack --all acks only one's own mail.
    hwt(["ack", "--all"], as("t1"));
    expect(inbox("t2")).toEqual(["[decision] b"]);
    // Tasks: a main's, and a worktree's proposal, belong to that main; --every-main shows the others'.
    hwt(["task", "add", "mine"], as("t1"));
    hwt(["task", "add", "proposal"], { cwd: w2 });
    const titles = (args: string[], t: string) => json(hwt(["task", "ls", ...args], as(t))).map((x: { title: string }) => x.title);
    expect(titles([], "t1")).toEqual(["mine"]);
    expect(titles([], "t2")).toEqual(["proposal"]);
    expect(titles(["--every-main"], "t1")).toEqual(["mine", "proposal"]);
    // One merge queue: t2's merge in flight blocks t1, and t1 never picks t2's item.
    for (const w of [w1, w2]) {
      writeFileSync(join(w, "f"), w);
      sh(["git", "add", "."], w);
      sh(["git", "commit", "-qm", "f"], w);
    }
    const a1 = json(hwt(["mq", "add"], { cwd: w1 }));
    expect(a1.next).toStartWith("end your turn");
    const m1 = a1.merge;
    const m2 = json(hwt(["mq", "add"], { cwd: w2 })).merge;
    expect(json(hwt(["mq", "next"], as("t2"))).next.id).toBe(m2);
    expect(json(hwt(["mq", "next"], as("t1"))).next.id).toBe(m1);
    hwt(["mq", "set", m2, "merging"], as("t2"));
    expect(json(hwt(["mq", "next"], as("t1"))).busy.id).toBe(m2);
    const st = json(hwt(["status"], as("t1")));
    expect(st.mains.map((x: { id: string; me: boolean }) => [x.id, x.me])).toEqual([["t1", true], ["t2", false]]);
    expect(st.worktrees.map((x: { branch: string; mine: boolean }) => [x.branch, x.mine])).toEqual([["feat/a", true], ["feat/b", false]]);
  });

  test("a main is found by its ledger record, never by a terminal that merely started in the repo; adopt", () => {
    config({ mainSession: true });
    // t1 is a main but its terminal started elsewhere; t9 is an unrelated agent that started in the repo.
    terminal("t1", dir, 1);
    terminal("t9", repo, 2);
    hwt(["claim"], as("t1"));
    const wt = json(hwt(["new", "feat/r", "--no-space"], as("t1"))).path;
    const refused = hwt(["inbox"], { cwd: wt });
    expect(refused.err).toContain("main session now: t1");
    expect(refused.err).not.toContain("t9");
    // The label is gone (say Herdr restarted it): the ledger's live main still gets the message.
    const t = fake();
    t.terminals.find((x) => x.address === "t1")!.labels = {};
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(t));
    expect(json(hwt(["tell", "[decision] a"], { cwd: wt }))).toMatchObject({ main: "t1", delivered: true });
    // The main is gone: the message stays in the inbox instead of going to t9.
    const u = fake();
    u.terminals.find((x) => x.address === "t1")!.state = "exited";
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(u));
    expect(json(hwt(["tell", "[decision] b"], { cwd: wt }))).toMatchObject({ main: null, owner: "t1", delivered: false, inbox: true });
    expect(fake().sent.map((m) => m.to)).toEqual(["t1"]);
    // Another main takes the worktree over, with its unread mail.
    terminal("t2", repo, 3);
    hwt(["claim"], as("t2"));
    expect(hwt(["inbox"], as("t2")).out).toBe("");
    expect(json(hwt(["adopt", "feat-r"], as("t2")))).toMatchObject({ owner: "t2", adopted: [{ branch: "feat/r", from: "t1" }] });
    expect(hwt(["inbox"], as("t2")).out.trim().split("\n")).toHaveLength(2);
    expect(json(hwt(["tell", "[decision] c"], { cwd: wt }))).toMatchObject({ main: "t2", delivered: true });
    expect(hwt(["adopt", "nope"], as("t2")).code).toBe(1);
  });

  test("a new agent session in a main's terminal takes over its worktrees", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    hwt(["claim"], { env: { HC_TERMINAL_ID: "t1", CLAUDE_CODE_SESSION_ID: "s1" } });
    hwt(["new", "feat/k", "--no-space"], { env: { HC_TERMINAL_ID: "t1", CLAUDE_CODE_SESSION_ID: "s1" } });
    expect(ledger().worktrees["feat/k"].owner).toBe("s1");
    const c = json(hwt(["claim"], { env: { HC_TERMINAL_ID: "t1", CLAUDE_CODE_SESSION_ID: "s2" } }));
    expect(c).toMatchObject({ id: "s2", took_over: ["s1"] });
    expect(Object.keys(ledger().mains)).toEqual(["s2"]);
    expect(ledger().worktrees["feat/k"].owner).toBe("s2");
  });

  test("a working session becomes a main of its own with claim in its worktree", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    hwt(["claim"], as("t1"));
    const wt = json(hwt(["new", "feat/p", "--no-space"], as("t1"))).path;
    terminal("w1", wt, 2);
    // Before the claim it is a working session: no worktrees of its own.
    expect(hwt(["new", "feat/p-sub", "--no-space"], { cwd: wt, ...as("w1") }).code).toBe(1);
    expect(json(hwt(["claim"], { cwd: wt, ...as("w1") }))).toMatchObject({ id: "w1", path: wt, promoted_from: "t1" });
    expect(ledger().worktrees["feat/p"].owner).toBe("w1");
    // Its old main is told, marked as needing nothing: there is nothing for it to decide.
    const told = fake().sent.filter((m) => m.to === "t1");
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toMatch(/^\[now a main\] .*\(FYI, nothing to do and no ack: hwt inbox --log \S+\)$/);
    expect(hwt(["inbox"], as("t1")).out).toBe("");
    expect(hwt(["inbox"], as("t1")).out).toBe("");
    expect(hwt(["inbox", "--log"], as("t1")).out).toContain("[now a main] feat-p (feat/p)");
    // Now it makes worktrees of its own, off its branch, and their mail comes to it.
    const sub = json(hwt(["new", "feat/p-sub", "--no-space"], { cwd: wt, ...as("w1") }));
    expect(sub.owner).toBe("w1");
    expect(json(hwt(["tell", "[decision] x"], { cwd: sub.path }))).toMatchObject({ main: "w1", delivered: true });
    expect(hwt(["inbox"], { cwd: wt, ...as("w1") }).out).toContain("[decision] x");
    expect(hwt(["inbox"], as("t1")).out).not.toContain("[decision] x");
    // Its own merge request is its own, not t1's.
    writeFileSync(join(wt, "g"), "g");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "g"], wt);
    hwt(["mq", "add"], { cwd: wt, ...as("w1") });
    expect(json(hwt(["mq", "next"], as("t1"))).next).toBeNull();
    expect(json(hwt(["mq", "next"], { cwd: wt, ...as("w1") })).next.branch).toBe("feat/p");
  });

  test("mains prune: forgets gone mains, keeps ones that own worktrees unless --release", () => {
    config({ mainSession: true });
    terminal("t1", repo, 1);
    terminal("t2", repo, 2);
    terminal("t3", repo, 3);
    for (const t of ["t1", "t2", "t3"]) hwt(["claim"], as(t));
    hwt(["new", "feat/o", "--no-space"], as("t2"));
    hwt(["note", "t2's note"], as("t2"));
    const s = fake();
    for (const t of s.terminals) if (t.address !== "t1") t.state = "exited";
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
    expect(json(hwt(["mains"], as("t1"))).map((m: { id: string; live: boolean; owns: string[] }) => [m.id, m.live, m.owns])).toEqual([
      ["t1", true, []], ["t2", false, ["feat/o"]], ["t3", false, []],
    ]);
    expect(json(hwt(["mains", "prune", "--dry-run"], as("t1")))).toMatchObject({ pruned: ["t3"], dry_run: true });
    expect(Object.keys(ledger().mains)).toEqual(["t1", "t2", "t3"]);
    expect(json(hwt(["mains", "prune"], as("t1")))).toMatchObject({ pruned: ["t3"], kept_owning_worktrees: [{ id: "t2", owns: ["feat/o"] }] });
    expect(Object.keys(ledger().mains)).toEqual(["t1", "t2"]);
    expect(json(hwt(["mains", "prune", "--release"], as("t1")))).toMatchObject({ pruned: ["t2"], released: ["feat/o"] });
    expect(Object.keys(ledger().mains)).toEqual(["t1"]);
    expect(ledger().worktrees["feat/o"].owner).toBeNull();
    // Unowned now: t1 sees its note and its worktree.
    expect(json(hwt(["status"], as("t1"))).notes.map((n: { text: string }) => n.text)).toEqual(["t2's note"]);
    expect(hwt(["mains", "bogus"]).code).toBe(1);
  });

  test("merge queue: add from the worktree, approval paths, approve, set", () => {
    config({ mainSession: true, mergeApproval: { paths: ["db/**", "AGENTS.md"] } });
    const wt = json(hwt(["new", "feat/m", "--no-space"])).path;
    sh(["mkdir", "-p", "db"], wt);
    writeFileSync(join(wt, "db", "schema.sql"), "x\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "schema"], wt);
    const add = json(hwt(["mq", "add", "schema", "change"], { cwd: wt }));
    expect(add).toMatchObject({ branch: "feat/m", state: "queued" });
    let n = json(hwt(["mq", "next"])).next;
    expect(n.checks).toMatchObject({ approval: "user", approval_why: ["db/**: db/schema.sql"], ahead: 1, behind: 0, conflict: false, ready: true });
    expect(n.may_merge).toBe(false);
    hwt(["mq", "set", add.merge, "waiting_user", "--why", "schema"]);
    expect(json(hwt(["mq", "next"])).waiting_user[0]).toMatchObject({ id: add.merge });
    hwt(["mq", "approve", add.merge]);
    n = json(hwt(["mq", "next"])).next;
    expect(n.may_merge).toBe(true);
    hwt(["mq", "set", add.merge, "merging"]);
    expect(json(hwt(["mq", "next"])).busy.id).toBe(add.merge);
    expect(hwt(["mq", "set", add.merge, "bogus"]).code).toBe(1);
  });

  test("inbox, ack and wait are the main's: refused in a working worktree", () => {
    config({ mainSession: true, lang: "ko" });
    const wt = json(hwt(["new", "feat/q", "--no-space"])).path;
    for (const cmd of [["inbox"], ["ack", "--all"], ["wait", "--timeout", "1"]]) {
      const r = hwt(cmd, { cwd: wt });
      expect(r.code).toBe(1);
      expect(r.err).toContain("hwt tell");
      expect(r.err).toContain("턴을 끝낸다");
      expect(r.err).not.toContain("gh pr view");
    }
    expect(hwt(["inbox"]).code).toBe(0);
  });

  test("worker instructions say to end the turn, not wait for the merge", () => {
    config({ mainSession: true });
    hwt(["new", "feat/i", "--task", "go", "--verify", "signup works"]);
    const task = (fake().calls[0]!.arg.argv as string[]).at(-1)!;
    expect(task).toContain("these must hold in production");
    expect(task).toContain("- signup works");
    expect(task).toContain("--post-deploy");
    expect(task).toContain("end your turn");
    expect(task).toContain("don't wait for CI");
    expect(task).not.toContain("--json state");
    expect(task).toContain("[rebase request]");
    // A commit after mq add: in the PR only if pushed before the merge.
    expect(task).toContain("in the PR only if it was pushed before the merge");
    expect(task).toContain("[after merge]");
  });

  test("--help prints usage and adds nothing", () => {
    const r = hwt(["task", "add", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("usage: hwt task add");
    expect(json(hwt(["task", "ls", "--all"]))).toEqual([]);
    for (const cmd of [["task", "add", "--help"], ["mq", "add", "-h"], ["new", "--help"]]) {
      const out = hwt(cmd, { cwd: dir }); // outside any git repo (what brew test does)
      expect(out.code).toBe(0);
      expect(out.out).toStartWith("usage:");
    }
  });

  test("note: --help and stray options write nothing; --drop removes a wrong note", () => {
    config({ mainSession: true });
    for (const cmd of [["note", "--help"], ["note", "-h"], ["task", "--help"], ["mq", "-h"]]) {
      const r = hwt(cmd);
      expect(r.code).toBe(0);
      expect(r.out).toStartWith("usage: hwt");
    }
    expect(hwt(["note", "--bogus", "x"]).code).toBe(1);
    expect(existsSync(join(repo, ".git", "hwt", "ledger.json")) ? ledger().notes : []).toEqual([]);
    hwt(["note", "keep"]);
    hwt(["note", "typo"]);
    hwt(["note", "also keep"]);
    expect(hwt(["note", "--drop", "9"]).code).toBe(1);
    expect(json(hwt(["note", "--drop", "2"]))).toMatchObject({ dropped: { text: "typo" } });
    expect(ledger().notes.map((n: { text: string }) => n.text)).toEqual(["keep", "also keep"]);
  });

  test("note is the main's: a working session reports decisions with tell instead", () => {
    config({ mainSession: true });
    const wt = json(hwt(["new", "feat/nt", "--no-space"])).path;
    const r = hwt(["note", "the person said ship it"], { cwd: wt });
    expect(r.code).toBe(1);
    expect(r.err).toContain("hwt tell");
    expect(hwt(["note", "--drop", "1"], { cwd: wt }).code).toBe(1);
    expect(ledger().notes ?? []).toEqual([]);
  });

  test("ack --all takes only messages hwt has shown; the rest come back to be read", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    hwt(["claim"], as("t1"));
    const wt = json(hwt(["new", "feat/ak", "--no-space"], as("t1"))).path;
    const first = json(hwt(["tell", "[decision] one"], { cwd: wt })).id;
    hwt(["inbox"], as("t1"));
    const second = json(hwt(["tell", "[decision] two"], { cwd: wt })).id;
    const r = json(hwt(["ack", "--all"], as("t1")));
    expect(r.acked).toEqual([first]);
    expect(r.not_acked_unread.map((m: { id: string }) => m.id)).toEqual([second]);
    expect(json(hwt(["ack", "--all"], as("t1"))).acked).toEqual([second]);
    expect(hwt(["inbox"], as("t1")).out).toBe("");
    const third = json(hwt(["tell", "[decision] three"], { cwd: wt })).id;
    expect(json(hwt(["status"], as("t1"))).inbox_unacked.map((m: { id: string }) => m.id)).toEqual([third]);
    expect(json(hwt(["ack", "--all"], as("t1"))).acked).toEqual([third]);
  });

  test("status leaves out notes on finished branches and cuts long tasks; --full shows all; n is what --drop takes", () => {
    config({ mainSession: true });
    hwt(["new", "feat/done", "--no-space"]);
    hwt(["new", "feat/open", "--no-space", "--task", "x".repeat(500)]);
    hwt(["note", "general rule"]);
    hwt(["note", "--branch", "feat/done", "merge when green"]);
    hwt(["note", "--branch", "feat/open", "ask before merging"]);
    hwt(["rm", "feat/done"]);
    const st = json(hwt(["status"]));
    expect(st.notes.map((n: { n: number; text: string }) => [n.n, n.text])).toEqual([[1, "general rule"], [3, "ask before merging"]]);
    expect(st.notes_hidden).toBe(1);
    expect(st.worktrees[0].ledger.task.length).toBeLessThan(260);
    const full = json(hwt(["status", "--full"]));
    expect(full.notes).toHaveLength(3);
    expect(full.notes_hidden).toBeUndefined();
    expect(full.worktrees[0].ledger.task).toHaveLength(500);
    expect(json(hwt(["note", "--drop", "3"])).dropped.text).toBe("ask before merging");
  });

  test("note and status", () => {
    config({ mainSession: true });
    hwt(["new", "feat/s", "--no-space", "--title", "S"]);
    hwt(["note", "--branch", "feat/s", "merge it when green"]);
    const st = json(hwt(["status"]));
    expect(st.notes[0]).toMatchObject({ branch: "feat/s", text: "merge it when green" });
    expect(st.worktrees[0]).toMatchObject({ worktree: "feat-s", label: "feat-s (S)", branch: "feat/s" });
  });

  test("status hides notes whose PRs and branches are over, and old ones; --keep and a live --ask-merge stay; note ls --all shows all", () => {
    config({ mainSession: true, notes: { hideAfterDays: 14 } });
    hwt(["new", "feat/live", "--no-space"]);
    hwt(["note", "old general"]);
    hwt(["note", "--keep", "standing rule"]);
    hwt(["note", "the person approved PR #7 merge"]);
    hwt(["note", "feat/gone waits for the API"]);
    hwt(["note", "#7 and #8 go together"]);
    hwt(["note", "--branch", "feat/live", "--ask-merge", "ask me"]);
    hwt(["note", "--branch", "feat/live", "fyi"]);
    hwt(["note", "fresh"]);
    const l = ledger();
    // Everything but the last note is a month old; PR #7 (feat/gone) was merged by the queue.
    for (const n of l.notes.slice(0, -1)) n.at = "2026-01-01T10:00:00+0900";
    l.merges = [{ id: "M1", seq: 1, branch: "feat/gone", pr: 7, path: "/x", state: "done", requested: "2026-01-01T10:00:00+0900", history: [] }];
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const st = json(hwt(["status"]));
    expect(st.notes.map((n: { n: number; text: string }) => [n.n, n.text])).toEqual([[2, "standing rule"], [6, "ask me"], [8, "fresh"]]);
    expect(st.notes.find((n: { n: number }) => n.n === 6).asks_merge).toBe(true);
    expect(st.notes_hidden).toBe(5);
    expect(st.notes_hidden_by).toEqual({ done: 2, old: 3, replaced: 0 });
    expect(json(hwt(["note", "ls"])).notes).toHaveLength(3);
    expect(json(hwt(["note", "ls", "--all"])).notes).toHaveLength(8);
    expect(json(hwt(["status", "--full"])).notes).toHaveLength(8);
    // Nothing is deleted; 0 days hides nothing for age.
    expect(ledger().notes).toHaveLength(8);
    config({ mainSession: true, notes: { hideAfterDays: 0 } });
    expect(json(hwt(["status"])).notes_hidden_by).toEqual({ done: 2, old: 0, replaced: 0 });
  });

  test("note: an approval-like text warns toward mq approve; --ask-merge needs --branch; branch notes say whether they hold", () => {
    config({ mainSession: true });
    const w = json(hwt(["note", "사용자 승인 PR #12 머지"]));
    expect(w.warning).toContain("line approve");
    const b = json(hwt(["note", "--branch", "feat/x", "사용자가 머지를 직접 승인한다"]));
    expect(b.warning).toContain("--ask-merge");
    expect(b.noted).toMatchObject({ branch: "feat/x", ask_merge: false });
    const k = json(hwt(["note", "--branch", "feat/x", "--ask-merge", "사용자가 머지를 직접 승인한다"]));
    expect(k.warning).toBeUndefined();
    expect(k.noted.ask_merge).toBe(true);
    expect(json(hwt(["note", "plain decision"])).warning).toBeUndefined();
    expect(hwt(["note", "--ask-merge", "x"]).code).toBe(1);
    expect(ledger().notes.map((n: { ask_merge?: boolean }) => n.ask_merge)).toEqual([undefined, false, true, undefined]);
  });
});

describe("ledger safety", () => {
  const file = () => join(repo, ".git", "hwt", "ledger.json");

  test("each write keeps the ledger it replaced as ledger.json.bak", () => {
    config({ mainSession: true });
    hwt(["note", "first"]);
    hwt(["note", "second"]);
    const bak = JSON.parse(readFileSync(file() + ".bak", "utf8"));
    expect(bak.notes.map((n: { text: string }) => n.text)).toEqual(["first"]);
    expect(ledger().notes.map((n: { text: string }) => n.text)).toEqual(["first", "second"]);
  });

  test("a ledger that can't be read stops reads and writes and is left as it is", () => {
    config({ mainSession: true });
    hwt(["note", "keep me"]);
    hwt(["note", "and me"]);
    for (const broken of ['{"notes": [', "", "null", "[]"]) {
      writeFileSync(file(), broken);
      const w = hwt(["note", "would wipe the rest"]);
      expect(w.code).toBe(1);
      expect(w.err).toContain("can't read");
      expect(w.err).toContain("ledger.json.bak");
      expect(readFileSync(file(), "utf8")).toBe(broken);
      expect(hwt(["status"]).code).toBe(1);
    }
    writeFileSync(file(), readFileSync(file() + ".bak"));
    expect(ledger().notes.map((n: { text: string }) => n.text)).toEqual(["keep me"]);
  });

  test("a held lock stops the write instead of writing without it; a stale one is taken over", () => {
    config({ mainSession: true });
    hwt(["note", "one"]);
    const lock = join(repo, ".git", "hwt", "lock");
    mkdirSync(lock);
    const r = hwt(["note", "two"], { env: { HWT_LOCK_WAIT_MS: "300" } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("locked");
    expect(ledger().notes).toHaveLength(1);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(hwt(["note", "two"], { env: { HWT_LOCK_WAIT_MS: "300" } }).code).toBe(0);
    expect(ledger().notes).toHaveLength(2);
    expect(existsSync(lock)).toBe(false);
  });
});

describe("merge queue runner", () => {
  let origin: string;
  const t1 = { env: { HC_TERMINAL_ID: "t1" } };
  const setFake = (f: (s: FakeState) => void) => {
    const s = fake();
    f(s);
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  };
  const pr = (n: number, head: string, checks: FakePr["checks"] = "pass") =>
    setFake((s) => {
      s.prs = { ...s.prs, [n]: { head, base: "main", state: "OPEN", checks } };
    });
  const checks = (n: number, c: FakePr["checks"]) => setFake((s) => void (s.prs![n]!.checks = c));
  /** A worktree owned by t1 with one pushed commit and a PR. */
  const work = (branch: string, n: number, file = branch.replace("/", "-"), body = "x\n") => {
    const wt = json(hwt(["new", branch, "--no-space"], t1)).path;
    writeFileSync(join(wt, file), body);
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", branch], wt);
    sh(["git", "push", "-q", "-u", "origin", branch], wt);
    pr(n, branch);
    expect(hwt(["mq", "add", "--pr", String(n)], { cwd: wt }).code).toBe(0);
    return wt;
  };
  const originMain = (f: string) => sh(["git", "-C", origin, "show", `main:${f}`]);
  const originBranch = (branch: string) => sh(["git", "-C", origin, "rev-parse", "--verify", "-q", branch]);
  const run = (...a: string[]) => json(hwt(["mq", "run", ...a], t1));
  const item = (branch: string) => ledger().merges.filter((m: { branch: string; state: string }) => m.branch === branch && m.state !== "dropped").at(-1);
  const completeNativeMerge = (n: number, branch: string) => {
    const sha = originBranch(branch).out.trim();
    const base = fake().prs![n]!.base;
    expect(sh(["git", "-C", origin, "update-ref", `refs/heads/${base}`, sha]).code).toBe(0);
    setFake((s) => Object.assign(s.prs![n]!, { state: "MERGED", sha }));
    return sha;
  };

  beforeEach(() => {
    origin = join(dir, "origin.git");
    sh(["git", "init", "-q", "--bare", "-b", "main", origin], dir);
    sh(["git", "remote", "add", "origin", origin]);
    sh(["git", "push", "-q", "-u", "origin", "main"]);
    sh(["git", "remote", "set-head", "origin", "main"]);
    env.HWT_FAKE_ORIGIN = origin;
    config({ mainSession: true, mergeApproval: { paths: ["db/**"] } });
    sh(["git", "push", "-q", "origin", "main"]);
    setFake((s) => s.terminals.push({ address: "t1", name: null, agent: "claude-code", status: "done", state: "live", cwd: repo, labels: {}, parent: null, created_ms: 1 }));
    hwt(["claim"], t1);
  });

  test("a merge approval request and mq approve bring the notes about the branch, its task and its PR", () => {
    const id = json(hwt(["task", "add", "notify cards"], t1)).task;
    work("feat/n", 2);
    hwt(["note", "--branch", "feat/n", "--ask-merge", "the person approves this one"], t1);
    hwt(["note", `${id}: cards go out after 9am`], t1);
    hwt(["note", "PR #2 ships with the docs change"], t1);
    hwt(["note", "unrelated rule"], t1);
    const l = ledger();
    l.tasks.find((t: { id: string }) => t.id === id).branch = "feat/n";
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    run();
    const ask = hwt(["inbox"], t1).out;
    expect(ask).toContain("[merge approval]");
    expect(ask).toContain("notes about it: [1] the person approves this one | [2]");
    expect(ask).toContain("[3] PR #2 ships with the docs change");
    expect(ask).not.toContain("unrelated rule");
    const r = json(hwt(["mq", "approve", item("feat/n").id], t1));
    expect(r.results[0].related_notes.map((x: { n: number }) => x.n)).toEqual([1, 2, 3]);
  });

  describe("delegated approvals (hwt mq policy)", () => {
    const lines = () => {
      config({ mainSession: true, mergeApproval: { paths: ["db/**"], maxLines: 2 } });
      sh(["git", "push", "-q", "origin", "main"]);
    };
    /** The [merge approval] texts in t1's inbox, newest last. */
    const asks = () => hwt(["inbox"], t1).out.trim().split("\n").filter(Boolean).map((x) => JSON.parse(x).text as string);

    test("a delegation for one branch lets the main say yes past mergeApproval; it is spent once that branch merges", () => {
      lines();
      // No scope given: refused, "merge it when the request comes" is mostly about one PR.
      expect(hwt(["mq", "policy", "add", "merge it when it comes"], t1).code).toBe(1);
      work("feat/big", 2, "big", "a\nb\nc\n");
      const p = json(hwt(["mq", "policy", "add", "--pr", "2", "승인 요청 오면 바로 머지해"], t1));
      expect(p).toMatchObject({ branch: "feat/big", pr: 2 });
      work("feat/other", 3, "other", "a\nb\nc\n");
      run();
      const ask = asks();
      const big = ask.find((x) => x.includes("feat/big"))!;
      expect(big).toContain("why it asks: mergeApproval.maxLines (3 lines > 2)");
      expect(big).toContain(`delegated: delegation ${p.delegation} (for feat/big: "승인 요청 오면 바로 머지해")`);
      expect(big).toContain(`hwt line approve ${item("feat/big").id} now`);
      // The other branch isn't covered: the delegation was for PR #2.
      expect(ask.find((x) => x.includes("feat/other"))).toContain("no delegation: ask the person");
      expect(item("feat/big")).toMatchObject({ state: "waiting_user", delegated: p.delegation, ask_reasons: [{ kind: "lines" }] });
      expect(json(hwt(["status"], t1)).delegations).toEqual([`${p.delegation} feat/big (PR #2): "승인 요청 오면 바로 머지해"`]);
      hwt(["mq", "approve", item("feat/big").id], t1);
      expect(item("feat/big").approved_why).toBe(`delegated ${p.delegation}: "승인 요청 오면 바로 머지해"`);
      expect(run().merged).toEqual(["feat/big"]);
      expect(json(hwt(["mq", "policy", "ls"], t1))).toEqual([]);
      expect(json(hwt(["mq", "policy", "ls", "--all"], t1))[0].over).toContain("feat/big merged");
      expect(json(hwt(["status"], t1)).delegations).toBeUndefined();
    });

    test("a --ask-merge note and branch protection stay the person's; a delegation given after the ask covers what waits", () => {
      lines();
      work("feat/look", 2, "look");
      hwt(["note", "--branch", "feat/look", "--ask-merge", "내가 볼게"], t1);
      work("feat/wait", 3, "wait", "a\nb\nc\n");
      run();
      expect(asks().join("\n")).toContain("no delegation: ask the person");
      const p = json(hwt(["mq", "policy", "add", "--all", "--until", "3d", "앞으로 승인 요청은 바로 머지해"], t1));
      // What already waits and is now covered: approve it now. The note's branch is not.
      expect(p.now_covered.map((x: { branch: string }) => x.branch)).toEqual(["feat/wait"]);
      expect(p.ask_merge_notes).toEqual([{ branch: "feat/look", text: "내가 볼게" }]);
      const l = ledger();
      for (const x of l.merges) if (x.state === "waiting_user") x.state = "queued";
      writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
      run();
      const ask = asks().join("\n");
      expect(ask).toContain("why it asks: --ask-merge note (내가 볼게)");
      expect(ask).toContain(`delegation ${p.delegation} (every PR: "앞으로 승인 요청은 바로 머지해") doesn't cover it: a --ask-merge note`);
      expect(item("feat/wait").delegated).toBe(p.delegation);
      expect(item("feat/look").delegated).toBeUndefined();
      // Dropped: no longer in force.
      hwt(["mq", "policy", "drop", p.delegation, "--why", "the person took it back"], t1);
      expect(json(hwt(["mq", "policy", "ls"], t1))).toEqual([]);
    });

    test("verdict: protection isn't delegated; an --until in the past is over; old items read their why", async () => {
      const { verdict, delegationOver, reasonsOf } = await import("../src/delegation.ts");
      const d = { id: "D1", at: "2026-12-01T10:00:00+0900", branch: null, words: "go" };
      expect(verdict([{ kind: "path", text: "db/**: db/a" }], [d])).toMatchObject({ delegated: true });
      expect(verdict([{ kind: "protection", text: "x" }], [d])).toMatchObject({ delegated: false, why: "protection" });
      expect(verdict([{ kind: "lines", text: "x" }], [])).toMatchObject({ delegated: false, by: null });
      expect(delegationOver({ merges: [] }, { ...d, until: "2026-01-01" })).toBe("until 2026-01-01");
      expect(delegationOver({ merges: [] }, { ...d, until: "2999-01-01" })).toBeNull();
      expect(reasonsOf({ why: "db/**: db/a; note: ask me" }).map((r) => r.kind)).toEqual(["note"]);
      expect(reasonsOf({ why: "branch protection blocks the merge (review?)" }).map((r) => r.kind)).toEqual(["protection"]);
    });
  });

  test("a merge approval request and mq approve bring what the working session recorded with hwt fact", () => {
    const wt = work("feat/f", 3);
    hwt(["note", "--branch", "feat/f", "--ask-merge", "the person approves this one"], t1);
    expect(hwt(["fact", "ran the backfill on production (412 rows)"], { cwd: wt }).code).toBe(0);
    run();
    const ask = hwt(["inbox"], t1).out;
    expect(ask).toContain("[merge approval]");
    expect(ask).toMatch(/facts: \d\d-\d\d \d\d:\d\d feat-f: ran the backfill on production \(412 rows\)/);
    const r = json(hwt(["mq", "approve", item("feat/f").id], t1));
    expect(r.results[0].related_facts[0]).toContain("ran the backfill");
  });

  test("daemon: one process, started anywhere, drains every repo hwt has seen", () => {
    const stateHome = join(dir, ".local", "state", "hwt");
    expect(JSON.parse(readFileSync(join(stateHome, "repos.json"), "utf8"))).toEqual([repo]);
    const wt = work("feat/d", 1);
    // A repo that is gone is forgotten; one that isn't listed yet is found from its worktrees.
    writeFileSync(join(stateHome, "repos.json"), JSON.stringify([join(dir, "gone")]));
    expect(json(hwt(["mq", "daemon", "status"], { cwd: dir }))).toMatchObject({ running: false, repos: [{ gone: true }] });
    const r = hwt(["mq", "daemon", "--once"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.err).toContain("feat/d merging → verifying");
    expect(item("feat/d")).toMatchObject({ state: "done" });
    // The owning main hears it (awake), so it never waits or polls for a merge.
    expect(fake().sent.filter((x) => x.to === "t1" && x.text.startsWith("[merged]") && x.text.includes("feat/d PR #1"))).toHaveLength(1);
    expect(item("feat/d").history.at(-1).by).toStartWith("daemon@");
    expect(existsSync(wt)).toBe(false);
    expect(originMain("feat-d").out).toBe("x\n");
    expect(JSON.parse(readFileSync(join(stateHome, "repos.json"), "utf8"))).toEqual([repo]);
    expect(existsSync(join(stateHome, "mq-daemon.json"))).toBe(false);
    expect(ledger().mq.lease).toBeNull();
  });

  test("daemon: a state file left by a daemon that died is taken over, not read as another daemon", () => {
    work("feat/dead", 1);
    const dead = Bun.spawnSync(["true"]).pid;
    const f = join(dir, ".local", "state", "hwt", "mq-daemon.json");
    writeFileSync(f, JSON.stringify({ pid: dead, host: require("node:os").hostname(), since: "then", beat: Date.now(), interval: 60 }));
    const r = hwt(["mq", "daemon", "--once"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("took over");
    expect(r.err).toContain("merge-line daemon up");
    expect(item("feat/dead")).toMatchObject({ state: "done" });
    expect(existsSync(f)).toBe(false);
  });

  test("daemon: logs why each item waits, only when the reason changes", () => {
    work("feat/w", 1);
    checks(1, "pending");
    const first = hwt(["mq", "daemon", "--once"], { cwd: dir });
    expect(first.err).toMatch(/feat\/w queued waits: CI running/);
    expect(hwt(["mq", "daemon", "--once"], { cwd: dir }).err).not.toContain("waits:");
    setFake((s) => Object.assign(s.prs![1]!, { checks: "pass", unknownViews: 50 }));
    expect(hwt(["mq", "daemon", "--once"], { cwd: dir }).err).toContain("feat/w queued waits: GitHub is still computing whether it can merge");
  });

  test("daemon: leaves a queue a live runner holds and items that wait for a person; one daemon only", () => {
    work("feat/e", 1);
    const l = ledger();
    l.mq = { ...(l.mq ?? {}), lease: { holder: "t1", pid: process.pid, host: require("node:os").hostname(), since: "now", beat: Date.now() } };
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    expect(hwt(["mq", "daemon", "--once"], { cwd: dir }).code).toBe(0);
    expect(item("feat/e")).toMatchObject({ state: "queued" });
    l.mq.lease = null;
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    // Another daemon is up: this one exits without touching anything.
    const f = join(dir, ".local", "state", "hwt", "mq-daemon.json");
    writeFileSync(f, JSON.stringify({ pid: process.pid, host: require("node:os").hostname(), since: "now", beat: Date.now(), interval: 60 }));
    const second = hwt(["mq", "daemon", "--once"], { cwd: dir });
    expect(second.code).toBe(0);
    expect(second.err).toContain("another merge-line daemon is running");
    expect(item("feat/e")).toMatchObject({ state: "queued" });
    expect(json(hwt(["mq", "daemon", "status"]))).toMatchObject({ running: true, pid: process.pid });
    expect(json(hwt(["status"], t1)).mq_daemon).toBe("running");
    rmSync(f);
    expect(json(hwt(["status"], t1)).mq_daemon).toBe("off");
    // An item that needs a person's approval waits; approved, the daemon merges it.
    sh(["mkdir", "-p", "db"]);
    const wt = json(hwt(["new", "feat/db", "--no-space"], t1)).path;
    mkdirSync(join(wt, "db"), { recursive: true });
    writeFileSync(join(wt, "db", "m.sql"), "x\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "db"], wt);
    sh(["git", "push", "-q", "-u", "origin", "feat/db"], wt);
    pr(2, "feat/db");
    hwt(["mq", "add", "--pr", "2"], { cwd: wt });
    hwt(["mq", "daemon", "--once"], { cwd: dir });
    expect(item("feat/e")).toMatchObject({ state: "done" });
    // Behind the base after feat/e, CI passed on its own head: the person is asked about the change as it is.
    expect(item("feat/db")).toMatchObject({ state: "waiting_user" });
    expect(item("feat/db").updates ?? 0).toBe(0);
    hwt(["mq", "daemon", "--once"], { cwd: dir });
    expect(item("feat/db")).toMatchObject({ state: "waiting_user" });
    const ok = json(hwt(["mq", "approve", item("feat/db").id], t1));
    expect(ok).toMatchObject({ branch: "feat/db", state: "queued", results: [{ id: item("feat/db").id, approved: true }] });
    expect(ok.runner).toStartWith("none");
    expect(ok.next).toContain("don't wait");
    // Its turn: updated once, CI again, merged; the approval holds for the change.
    hwt(["mq", "daemon", "--once"], { cwd: dir });
    expect(item("feat/db")).toMatchObject({ state: "updating", updates: 1 });
    checks(2, "pass");
    hwt(["mq", "daemon", "--once"], { cwd: dir });
    expect(item("feat/db")).toMatchObject({ state: "done" });
  });

  test("daemon: one repo's long deploy check doesn't hold another repo's queue; status shows the check", async () => {
    const until = async (what: string, f: () => boolean, ms = 30_000) => {
      const end = Date.now() + ms;
      while (!f()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(200);
      }
    };
    // This repo's deploy check runs until the test lets it go (uncommitted config: only this checkout has it).
    writeFileSync(join(repo, ".hwt.json"), JSON.stringify({ mainSession: true, mergeQueue: { verify: 'while [ ! -f "$HOME/go" ]; do sleep 0.2; done' } }));
    // A second repo, its own main and queue.
    const repo2 = join(dir, "repo2");
    sh(["git", "clone", "-q", origin, repo2], dir);
    setFake((s) => {
      s.behindAllowed = true;
      s.terminals.push({ address: "t2", name: null, agent: "claude-code", status: "done", state: "live", cwd: repo2, labels: {}, parent: null, created_ms: 2 });
    });
    const t2 = { cwd: repo2, env: { HC_TERMINAL_ID: "t2" } };
    expect(hwt(["claim"], t2).code).toBe(0);
    work("feat/slow", 1);
    const daemon = Bun.spawn({
      cmd: [process.execPath, CLI, "mq", "daemon", "--interval", "5"], cwd: dir, env, stdout: "ignore", stderr: "pipe",
    });
    try {
      await until("the slow check", () => !!item("feat/slow")?.deploy_check);
      expect(item("feat/slow")).toMatchObject({ state: "verifying", deploy_check: { kind: "script", timeout: 1800 } });
      // Meanwhile the other repo's PR goes in line and merges.
      const wt2 = json(hwt(["new", "feat/quick", "--no-space"], t2)).path;
      writeFileSync(join(wt2, "quick"), "q\n");
      sh(["git", "add", "."], wt2);
      sh(["git", "commit", "-qm", "quick"], wt2);
      sh(["git", "push", "-q", "-u", "origin", "feat/quick"], wt2);
      pr(2, "feat/quick");
      expect(hwt(["mq", "add", "--pr", "2"], { cwd: wt2 }).code).toBe(0);
      const ledger2 = () => JSON.parse(readFileSync(join(repo2, ".git", "hwt", "ledger.json"), "utf8"));
      await until("the other repo's merge", () => ledger2().merges.at(-1).state === "done");
      expect(item("feat/slow")).toMatchObject({ state: "verifying" });
      const st = json(hwt(["mq", "daemon", "status"], { cwd: dir }));
      expect(st.running).toBe(true);
      const mine = st.repos.find((r: { repo: string }) => r.repo === repo);
      expect(mine.worker.pid).toBeNumber();
      expect(mine.deploy_checks).toMatchObject([{ branch: "feat/slow", pr: 1, kind: "script", timeout_s: 1800 }]);
      expect(mine.deploy_checks[0].running_s).toBeNumber();
      expect(st.repos.find((r: { repo: string }) => r.repo === repo2).deploy_checks).toEqual([]);
      writeFileSync(join(dir, "go"), "");
      await until("the slow merge", () => item("feat/slow").state === "done");
      expect(item("feat/slow").deploy_check).toBeUndefined();
    } finally {
      daemon.kill();
      await daemon.exited;
    }
  }, 90_000);

  test("verifyTimeout ends the deploy check's own children too, not only its shell", () => {
    writeFileSync(join(repo, ".gitignore"), "child\nlate\n");
    config({ mainSession: true, mergeQueue: { verifyTimeout: 1, verify: '(sleep 1.5; touch "$HOME/late") & echo $! > child; wait' } });
    sh(["git", "push", "-q", "origin", "main"]);
    work("feat/t", 1);
    run();
    expect(item("feat/t")).toMatchObject({ state: "failed", why: "deploy check didn't finish in 1s (mergeLine.verifyTimeout)" });
    expect(item("feat/t").deploy_check).toBeUndefined();
    Bun.sleepSync(2000);
    expect(existsSync(join(dir, "late"))).toBe(false);
  });

  test("a .hwt.json with only the old mergeQueue key works as mergeLine", () => {
    config({ mainSession: true, mergeQueue: { verify: "exit 7" } });
    sh(["git", "push", "-q", "origin", "main"]);
    work("feat/old", 1);
    run();
    expect(item("feat/old")).toMatchObject({ state: "failed" });
    expect(item("feat/old").why).toBe("deploy check failed (exit 7)");
  });

  test("mergeLine wins over mergeQueue when both are set; doctor says so", () => {
    config({ mainSession: true, mergeLine: { verify: "exit 9" }, mergeQueue: { verify: "exit 7" } });
    sh(["git", "push", "-q", "origin", "main"]);
    work("feat/both", 1);
    run();
    expect(item("feat/both")).toMatchObject({ state: "failed" });
    expect(item("feat/both").why).toBe("deploy check failed (exit 9)");
    const rc = json(hwt(["doctor"], t1)).checks.find((c: { name: string }) => c.name === "repo config");
    expect(rc.ok).toBe(false);
    expect(rc.detail).toContain('"mergeQueue" (the old name) is ignored');
  });

  test("hwt line is the name, hwt mq an alias of it", () => {
    work("feat/l", 1);
    const viaLine = json(hwt(["line", "ls"], t1));
    expect(viaLine).toEqual(json(hwt(["mq", "ls"], t1)));
    expect(JSON.stringify(viaLine)).toContain("feat/l");
    const help = hwt(["line", "--help"], t1).out;
    expect(help).toContain("hwt line add");
    expect(help).toContain("hwt mq ... is the old name");
  });

  test.if(process.platform === "darwin")("daemon install: a launchd agent that runs this hwt; uninstall removes it", () => {
    const r = json(hwt(["mq", "daemon", "install", "--interval", "45"], { cwd: dir }));
    const plist = readFileSync(r.plist, "utf8");
    expect(r.plist).toBe(join(dir, "Library", "LaunchAgents", "dev.hwt.mq-daemon.plist"));
    expect(plist).toContain("<string>mq</string>\n    <string>daemon</string>\n    <string>--interval</string>\n    <string>45</string>");
    expect(plist).toMatch(/<array>\n    <string>\/[^<]+<\/string>/); // an absolute program path
    expect(readFileSync(join(dir, "launchctl.calls"), "utf8")).toContain("bootstrap gui/");
    expect(json(hwt(["mq", "daemon", "status"], { cwd: dir })).service).toBe(true);
    expect(json(hwt(["mq", "daemon", "uninstall"], { cwd: dir }))).toMatchObject({ removed: true });
    expect(existsSync(r.plist)).toBe(false);
  });

  test("merges, verifies and cleans up; the main checkout follows the base; the task is done", () => {
    config({ mainSession: true, mergeQueue: { verify: "test -n \"$HWT_MQ_SHA\"", gc: "touch gc-ran" } });
    sh(["git", "push", "-q", "origin", "main"]);
    const task = json(hwt(["task", "add", "A"], t1)).task;
    const wt = json(hwt(["new", "feat/a", "--no-space", "--task-id", task], t1)).path;
    writeFileSync(join(wt, "a"), "a\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "a"], wt);
    sh(["git", "push", "-q", "-u", "origin", "feat/a"], wt);
    pr(1, "feat/a");
    hwt(["mq", "add", "--pr", "1"], { cwd: wt });
    const r = run();
    expect(r.merged).toEqual(["feat/a"]);
    expect(r.events.map((e: { to: string }) => e.to)).toEqual(["merging", "verifying", "cleaning", "done"]);
    expect(originMain("a").out).toBe("a\n");
    expect(existsSync(wt)).toBe(false);
    expect(sh(["git", "-C", origin, "rev-parse", "--verify", "-q", "feat/a"]).code).not.toBe(0);
    expect(existsSync(join(repo, "gc-ran"))).toBe(true);
    expect(readFileSync(join(repo, "a"), "utf8")).toBe("a\n"); // fast-forwarded
    expect(json(hwt(["task", "ls", "--all"], t1))[0].state).toBe("done");
    expect(json(hwt(["mq", "log", item("feat/a").id])).history.map((h: { to: string }) => h.to)).toEqual(["queued", "merging", "verifying", "cleaning", "done"]);
    expect(ledger().mq.lease).toBeNull();
    // A main that ran the runner itself isn't told again; a daemon run tells the owner (see the daemon tests).
    expect(fake().sent.filter((x) => x.text.startsWith("[merged]"))).toHaveLength(0);
  });

  test("batch: ready PRs merge together, one deploy check for them all, then cleanup", () => {
    writeFileSync(join(repo, ".gitignore"), "verify.log\n");
    config({ mainSession: true, mergeQueue: { batch: 2, verify: 'echo "$HWT_MQ_SHA|$HWT_MQ_SHAS|$HWT_MQ_BRANCHES|$HWT_MQ_PRS" >> verify.log' } });
    sh(["git", "push", "-q", "origin", "main"]);
    setFake((s) => void (s.behindAllowed = true));
    const wa = work("feat/a", 1);
    const wb = work("feat/b", 2);
    work("feat/c", 3);
    const r = run();
    expect(r.merged).toEqual(["feat/a", "feat/b", "feat/c"]);
    // b was behind once a merged: merged as it was, no update.
    expect(item("feat/b")).toMatchObject({ state: "done", updates: 0 });
    const log = readFileSync(join(repo, "verify.log"), "utf8").trim().split("\n").map((x) => x.split("|"));
    // Two checks: a+b (batch of 2), then c.
    expect(log).toHaveLength(2);
    expect(log[0]!.slice(2)).toEqual(["feat/a feat/b", "1 2"]);
    expect(log[0]![1]).toBe(`${item("feat/a").sha} ${item("feat/b").sha}`);
    expect(log[0]![0]).toBe(item("feat/b").sha);
    expect(log[1]!.slice(2)).toEqual(["feat/c", "3"]);
    expect(existsSync(wa) || existsSync(wb)).toBe(false);
    expect(item("feat/a").history.map((h: { to: string }) => h.to)).toEqual(["queued", "merging", "verifying", "cleaning", "done"]);
  });

  test("batch: a failed check fails every PR in it and wakes the owning main once", () => {
    config({ mainSession: true, mergeQueue: { batch: true, verify: "echo broken; exit 1" } });
    sh(["git", "push", "-q", "origin", "main"]);
    setFake((s) => void (s.behindAllowed = true));
    const wa = work("feat/a", 1);
    const wb = work("feat/b", 2);
    const r = run();
    expect(r.merged).toEqual(["feat/a", "feat/b"]);
    for (const b of ["feat/a", "feat/b"]) {
      expect(item(b)).toMatchObject({ state: "failed" });
      expect(item(b).why).toContain("for 2 merged together: feat/a, feat/b");
    }
    expect(existsSync(wa) && existsSync(wb)).toBe(true);
    const inbox = readFileSync(join(repo, ".git", "hwt", "inbox.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
    expect(inbox.filter((x: { text: string }) => x.text.includes("merged together"))).toHaveLength(1);
  });

  test("batch: a PR GitHub requires up to date is still updated first", () => {
    config({ mainSession: true, mergeQueue: { batch: true, verify: "true" } });
    sh(["git", "push", "-q", "origin", "main"]);
    work("feat/a", 1);
    work("feat/b", 2);
    const r = run();
    expect(r.merged).toEqual(["feat/a"]);
    expect(item("feat/b")).toMatchObject({ state: "updating", updates: 1 });
  });

  describe("built-in deploy check", () => {
    const deployEnv = { env: { HWT_CHILD: "", HC_TERMINAL_ID: "t1", HWT_DEPLOY_POLL_MS: "50", HWT_DEPLOY_APPEAR_MS: "400" } };
    const runDeploy = () => json(hwt(["mq", "run"], deployEnv));
    /** Runs for merge commits (known only after the merge), finishing after `after` polls. */
    const runsFor = (shas: Record<string, { conclusion: "success" | "failure" | "cancelled"; after?: number }>) =>
      setFake((s) => {
        s.runs = Object.entries(shas).map(([sha, r], i) => ({
          databaseId: 100 + i, workflow: "deploy.yml", sha, status: "in_progress", conclusion: "", completeAfter: r.after ?? 1, then: r.conclusion,
        }));
      });

    test("waits for the deploy run on the merge commit", () => {
      config({ mainSession: true, mergeQueue: { deploy: { workflows: ["deploy.yml"] } } });
      sh(["git", "push", "-q", "origin", "main"]);
      work("feat/a", 1);
      // No run yet for the merge commit: the check waits, then gives up (appear timeout).
      const r = runDeploy();
      expect(r.merged).toEqual(["feat/a"]);
      expect(item("feat/a")).toMatchObject({ state: "failed" });
      expect(item("feat/a").why).toContain("no deploy run appeared: deploy.yml for feat/a");
      // The run shows up and succeeds after a few polls: done, cleaned up.
      runsFor({ [item("feat/a").sha]: { conclusion: "success", after: 3 } });
      const l = ledger();
      for (const m of l.merges) if (m.branch === "feat/a") Object.assign(m, { state: "verifying" });
      writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
      runDeploy();
      expect(item("feat/a")).toMatchObject({ state: "done" });
    });

    test("no workflows listed: every push run on the commit, and a commit with none deployed nothing", () => {
      config({ mainSession: true, mergeQueue: { deploy: {} } });
      sh(["git", "push", "-q", "origin", "main"]);
      work("feat/a", 1);
      // No runs at all: nothing to deploy, done.
      runDeploy();
      expect(item("feat/a")).toMatchObject({ state: "done" });
      work("feat/b", 2);
      runDeploy();
      const b = item("feat/b");
      // Two workflows ran on b's merge commit; one failed: the check fails on it.
      setFake((s) => {
        s.runs = [
          { databaseId: 1, workflow: "deploy-web", sha: b.sha, status: "in_progress", conclusion: "", completeAfter: 2, then: "success" },
          { databaseId: 2, workflow: "deploy-api", sha: b.sha, status: "in_progress", conclusion: "", completeAfter: 2, then: "failure" },
        ];
      });
      const l = ledger();
      for (const m of l.merges) if (m.branch === "feat/b") Object.assign(m, { state: "verifying" });
      writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
      runDeploy();
      expect(item("feat/b")).toMatchObject({ state: "failed" });
      expect(item("feat/b").why).toContain("deploy failure: deploy-api for feat/b");
    });

    test("batch: every merged commit's run must succeed; a cancelled one in the middle fails unless cancelledOk", () => {
      config({ mainSession: true, mergeQueue: { batch: true, deploy: { workflows: ["deploy.yml"] } } });
      sh(["git", "push", "-q", "origin", "main"]);
      setFake((s) => void (s.behindAllowed = true));
      // Merge commits are known only after merging: merge with no runs (the check fails), then add the runs and
      // check again from verifying.
      work("feat/a", 1);
      work("feat/b", 2);
      runDeploy();
      const [a, b] = [item("feat/a"), item("feat/b")];
      expect([a.state, b.state]).toEqual(["failed", "failed"]);
      // a's run cancelled by b's push, b's succeeded.
      for (const [cancelledOk, expected] of [[false, "failed"], [true, "done"]] as const) {
        runsFor({ [a.sha]: { conclusion: "cancelled" }, [b.sha]: { conclusion: "success" } });
        config({ mainSession: true, mergeQueue: { batch: true, deploy: { workflows: ["deploy.yml"], cancelledOk } } });
        const l = ledger();
        for (const m of l.merges) if (m.state === "failed") Object.assign(m, { state: "verifying" });
        writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
        runDeploy();
        expect([item("feat/a").state, item("feat/b").state]).toEqual([expected, expected]);
        if (!cancelledOk) expect(item("feat/a").why).toContain("the deploy of feat/a was cancelled by a later push");
      }
    });

    test("a failed run fails with its log command", () => {
      config({ mainSession: true, mergeQueue: { deploy: { workflows: ["deploy.yml"] } } });
      sh(["git", "push", "-q", "origin", "main"]);
      work("feat/a", 1);
      runDeploy();
      runsFor({ [item("feat/a").sha]: { conclusion: "failure", after: 2 } });
      const l = ledger();
      for (const m of l.merges) if (m.branch === "feat/a") Object.assign(m, { state: "verifying" });
      writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
      runDeploy();
      expect(item("feat/a")).toMatchObject({ state: "failed" });
      expect(item("feat/a").why).toContain("deploy failure: deploy.yml for feat/a");
      expect(item("feat/a").history.at(-1).why).toContain("deploy failure");
    });
  });

  describe("mq show: one word for where a merge stands", () => {
    const show = (ref: string) => hwt(["mq", "show", ref], t1);

    test("in line, merged, finished: by id, PR number or branch, with the merge commit", () => {
      work("feat/a", 1);
      const id = item("feat/a").id;
      for (const ref of [id, "1", "#1", "feat/a"]) {
        expect(json(show(ref))).toMatchObject({ state: "queued", merged: false, id, branch: "feat/a", pr: 1, place: 1 });
      }
      expect(json(show("1")).line).toStartWith("not merged: in line (place 1); next: merges on the runner's next pass");
      run();
      const done = json(show("1"));
      expect(done).toMatchObject({ state: "done", merged: true, sha: item("feat/a").sha, deploy: { result: "none" } });
      expect(done.line).toBe(`merged (${item("feat/a").sha.slice(0, 7)}) and finished; no deploy runs on it`);
    });

    test("waiting for the person, and a deploy still running", () => {
      config({ mainSession: true, mergeApproval: { paths: ["db/**"] }, mergeQueue: { deploy: { workflows: ["deploy.yml"] } } });
      sh(["git", "push", "-q", "origin", "main"]);
      work("db/x", 3, "m.sql");
      const wt = json(hwt(["new", "feat/db", "--no-space"], t1)).path;
      mkdirSync(join(wt, "db"), { recursive: true });
      writeFileSync(join(wt, "db", "m.sql"), "x\n");
      sh(["git", "add", "."], wt);
      sh(["git", "commit", "-qm", "db"], wt);
      sh(["git", "push", "-q", "-u", "origin", "feat/db"], wt);
      pr(2, "feat/db");
      hwt(["mq", "add", "--pr", "2"], { cwd: wt });
      json(hwt(["mq", "run"], { env: { HC_TERMINAL_ID: "t1", HWT_DEPLOY_POLL_MS: "50", HWT_DEPLOY_APPEAR_MS: "100" } }));
      const ask = json(show("2"));
      expect(ask).toMatchObject({ state: "waiting_user", merged: false });
      expect(ask.line).toContain(`waits for the person's approval (hwt line approve ${item("feat/db").id})`);
      // db/x merged; its deploy run is still going (the ledger put back in verifying, as a runner would leave it).
      const sha = item("db/x").sha;
      setFake((s) => void (s.runs = [{ databaseId: 9, workflow: "deploy.yml", sha, status: "in_progress", conclusion: "", completeAfter: 99, then: "success" }]));
      const l = ledger();
      for (const m of l.merges) if (m.branch === "db/x") m.state = "verifying";
      writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
      const v = json(show("db/x"));
      expect(v).toMatchObject({ state: "verifying", merged: true, sha, deploy: { result: "running" } });
      expect(v.line).toBe(`merged (${sha.slice(0, 7)}); deploy check running: deploy running (deploy.yml in_progress)`);
    });

    test("GitHub over the ledger: merged before the queue saw it, merged outside it, open, unknown", () => {
      work("feat/a", 1);
      completeNativeMerge(1, "feat/a");
      const lag = json(show("1"));
      expect(lag).toMatchObject({ state: "merged", merged: true, ledger_state: "queued", id: item("feat/a").id });
      expect(lag.line).toContain("the line records it on its next pass");
      // A PR the ledger never had.
      setFake((s) => void (s.prs![7] = { head: "feat/out", base: "main", state: "MERGED", checks: "pass", sha: "abcdef1234" }));
      for (const ref of ["7", "feat/out"]) {
        const out = json(show(ref));
        expect(out).toMatchObject({ state: "merged", merged: true, id: null, pr: 7, branch: "feat/out", sha: "abcdef1234" });
        expect(out.line).toStartWith("merged outside the merge line (abcdef1)");
      }
      setFake((s) => void (s.prs![8] = { head: "feat/open", base: "main", state: "OPEN", checks: "pass" }));
      expect(json(show("8"))).toMatchObject({ state: "open", merged: false });
      const none = show("feat/nothing");
      expect(none.code).not.toBe(0);
      expect(none.err).toContain("no merge request or PR for feat/nothing");
    });
  });

  describe("post-deploy check", () => {
    const inboxTexts = () => readFileSync(join(repo, ".git", "hwt", "inbox.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x)).filter((x) => x.wake !== false).map((x) => x.text as string);
    /** A worktree made with the main's --verify, queued with the working session's --post-deploy. */
    const checked = (branch: string, n: number, verify: string[], post: string[]) => {
      const wt = json(hwt(["new", branch, "--no-space", ...verify.flatMap((v) => ["--verify", v])], t1)).path;
      writeFileSync(join(wt, branch.replace("/", "-")), "x\n");
      sh(["git", "add", "."], wt);
      sh(["git", "commit", "-qm", branch], wt);
      sh(["git", "push", "-q", "-u", "origin", branch], wt);
      pr(n, branch);
      const add = json(hwt(["mq", "add", "--pr", String(n), ...post.flatMap((v) => ["--post-deploy", v])], { cwd: wt }));
      expect(add.code ?? 0).toBe(0);
      return { wt, add };
    };

    test("waits for the working session's release, without holding up the queue", () => {
      config({ mainSession: true });
      sh(["git", "push", "-q", "origin", "main"]);
      const a = checked("feat/a", 1, ["login works", "old data shows"], ["migration ran"]);
      expect(a.add.after_deploy).toBe("verify: login works | old data shows; post-deploy: migration ran");
      expect(item("feat/a")).toMatchObject({ verify: ["login works", "old data shows"], post_deploy: ["migration ran"] });
      work("feat/b", 2);
      expect(run().merged).toEqual(["feat/a"]);
      expect(item("feat/a")).toMatchObject({ state: "checking" });
      // a's check doesn't hold up b: it is brought up to date and merged while a is still being checked.
      expect(item("feat/b")).toMatchObject({ state: "updating" });
      setFake((s) => void (s.prs![2]!.checks = "pass"));
      run();
      expect(item("feat/b")).toMatchObject({ state: "done" });
      expect(item("feat/a")).toMatchObject({ state: "checking" });
      expect(existsSync(a.wt)).toBe(true);
      // The main checkout is on the merged base already.
      expect(existsSync(join(repo, "feat-a"))).toBe(true);
      // No live working session here (--no-space): the main hears it right away.
      expect(inboxTexts().some((t) => t.startsWith("[check overdue]") && t.includes("no live working session"))).toBe(true);
      // A working session can't queue the branch again while it is checked, nor change the main's criteria.
      expect(hwt(["mq", "add", "--pr", "1"], { cwd: a.wt }).err).toContain("post-deploy check");
      expect(hwt(["mq", "edit", item("feat/a").id, "--verify", "nothing"], { cwd: a.wt }).code).toBe(1);
      // Released: the next run cleans it up and the main hears [merged].
      expect(json(hwt(["mq", "release", "--result", "all three fine"], { cwd: a.wt })).released).toBe(item("feat/a").id);
      run();
      expect(item("feat/a")).toMatchObject({ state: "done", check_result: "all three fine" });
      expect(existsSync(a.wt)).toBe(false);
    });

    test("release --defer: what can't be seen yet goes to the main as tasks, and the worktree is still cleaned up", () => {
      config({ mainSession: true });
      sh(["git", "push", "-q", "origin", "main"]);
      const a = checked("feat/a", 1, ["page loads", "nightly record at 23:59"], ["works in the next app build"]);
      run();
      expect(item("feat/a")).toMatchObject({ state: "checking" });
      // problem takes no --defer
      expect(hwt(["mq", "problem", "x", "--defer", "y"], { cwd: a.wt }).code).toBe(1);
      const r = json(hwt(["mq", "release", "--result", "page loads", "--defer", "nightly record at 23:59", "--defer", "works in the next app build"], { cwd: a.wt }));
      expect(r.released).toBe(item("feat/a").id);
      expect(r.deferred.map((d: { check: string }) => d.check)).toEqual(["nightly record at 23:59", "works in the next app build"]);
      const tasks = ledger().tasks.filter((t: { id: string }) => r.deferred.some((d: { task: string }) => d.task === t.id));
      expect(tasks).toHaveLength(2);
      const owner = ledger().worktrees["feat/a"].owner;
      expect(owner).toBeTruthy();
      for (const t of tasks) expect(t).toMatchObject({ state: "queued", owner, branch: null });
      expect(tasks[0].title).toContain("nightly record at 23:59");
      expect(tasks[0].title).toContain("PR #1");
      // Another runner (the daemon, say): the owning main hears [merged] with the deferred checks.
      const report = json(hwt(["mq", "run"], { env: { HC_TERMINAL_ID: "t9" } }));
      expect(report.deferred_tasks.map((d: { id: string }) => d.id)).toEqual(r.deferred.map((d: { task: string }) => d.task));
      expect(item("feat/a")).toMatchObject({ state: "done", check_result: "page loads" });
      expect(item("feat/a").deferred).toHaveLength(2);
      expect(existsSync(a.wt)).toBe(false);
      // Cleanup closes the branch's own task, not the deferred ones.
      expect(ledger().tasks.filter((t: { id: string; state: string }) => r.deferred.some((d: { task: string }) => d.task === t.id) && t.state === "queued")).toHaveLength(2);
      const merged = inboxTexts().find((t) => t.startsWith("[merged]") && t.includes("feat/a"));
      expect(merged).toContain(`${r.deferred[0].task}: nightly record at 23:59`);
      expect(merged).toContain(`${r.deferred[1].task}: works in the next app build`);
    });

    test("a problem fails it, keeps the worktree and wakes the main; an overdue check tells the main once", () => {
      config({ mainSession: true, mergeQueue: { checkTimeout: 0 } });
      sh(["git", "push", "-q", "origin", "main"]);
      const a = checked("feat/a", 1, [], ["push still sends"]);
      run();
      expect(item("feat/a")).toMatchObject({ state: "checking" });
      const p = json(hwt(["mq", "problem", "no push arrives on Android"], { cwd: a.wt }));
      expect(p.state).toBe("failed");
      expect(item("feat/a")).toMatchObject({ state: "failed", check_result: "no push arrives on Android" });
      expect(inboxTexts().some((t) => t.startsWith("[post-deploy problem]") && t.includes("no push arrives on Android"))).toBe(true);
      run();
      expect(existsSync(a.wt)).toBe(true);
      // The main may change the checks (say while approving): the lists are replaced.
      const e = json(hwt(["mq", "edit", item("feat/a").id, "--post-deploy", "x", "--post-deploy", "y"], t1));
      expect(e.post_deploy).toEqual(["x", "y"]);
    });

    test("a commit whose deploy runs were all skipped deployed nothing: no check", () => {
      config({ mainSession: true, mergeQueue: { deploy: { workflows: ["deploy.yml"] } } });
      const env = { env: { HWT_CHILD: "", HC_TERMINAL_ID: "t1", HWT_DEPLOY_POLL_MS: "50", HWT_DEPLOY_APPEAR_MS: "400" } };
      sh(["git", "push", "-q", "origin", "main"]);
      checked("feat/a", 1, ["page loads"], []);
      json(hwt(["mq", "run"], env));
      expect(item("feat/a")).toMatchObject({ state: "failed" }); // no run appeared yet
      setFake((s) => {
        s.runs = [{ databaseId: 1, workflow: "deploy.yml", sha: item("feat/a").sha, status: "completed", conclusion: "skipped", completeAfter: 0, then: "skipped" }];
      });
      const l = ledger();
      for (const m of l.merges) if (m.branch === "feat/a") Object.assign(m, { state: "verifying" });
      writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
      json(hwt(["mq", "run"], env));
      expect(item("feat/a")).toMatchObject({ state: "done" });
    });
  });

  test("cleanup leaves a worktree on hold and says so", () => {
    config({ mainSession: true });
    sh(["git", "push", "-q", "origin", "main"]);
    const wt = json(hwt(["new", "docs/g", "--no-space", "--hold", "person reviews it"], t1)).path;
    writeFileSync(join(wt, "g"), "g\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "g"], wt);
    sh(["git", "push", "-q", "-u", "origin", "docs/g"], wt);
    pr(1, "docs/g");
    hwt(["mq", "add", "--pr", "1"], { cwd: wt });
    expect(run().merged).toEqual(["docs/g"]);
    expect(existsSync(wt)).toBe(true);
    expect(ledger().worktrees["docs/g"].state).toBe("active");
    expect(item("docs/g").why).toContain("on hold");
  });

  describe("cleanup and a session the person still talks with", () => {
    /** A worktree with its agent terminal tw (status, turn) that queues its PR from that terminal. */
    const talking = (branch: string, n: number, status: string, turn?: number) => {
      const wt = json(hwt(["new", branch, "--no-space"], t1)).path;
      writeFileSync(join(wt, "f"), "f\n");
      sh(["git", "add", "."], wt);
      sh(["git", "commit", "-qm", branch], wt);
      sh(["git", "push", "-q", "-u", "origin", branch], wt);
      pr(n, branch);
      setFake((s) => s.terminals.push({ address: "tw", name: null, agent: "claude-code", status, state: "live", cwd: wt, labels: {}, parent: null, created_ms: 2, ...(turn === undefined ? {} : { turn }) }));
      expect(hwt(["mq", "add", "--pr", String(n)], { cwd: wt, env: { HC_TERMINAL_ID: "tw" } }).code).toBe(0);
      return wt;
    };
    const tw = (status: string, turn: number) => setFake((s) => Object.assign(s.terminals.find((t) => t.address === "tw")!, { status, turn }));
    const twState = () => fake().terminals.find((t) => t.address === "tw")!.state;
    const held = () => readFileSync(join(repo, ".git", "hwt", "inbox.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x)).filter((x) => x.text.startsWith("[cleanup held]"));

    test("the turn it queued in ended and nothing more: cleaned up", () => {
      const wt = talking("feat/t", 1, "working", 3);
      expect(item("feat/t").talk).toEqual({ terminal: "tw", turn: 4 });
      tw("done", 4);
      expect(run().merged).toEqual(["feat/t"]);
      expect(existsSync(wt)).toBe(false);
      expect(twState()).toBe("exited");
      expect(held()).toEqual([]);
    });

    test("more turns since: merged and closed out, but the worktree and its session stay on hold; the main is woken", () => {
      const wt = talking("feat/t", 1, "working", 3);
      // Queued again while in line: the mark stays where it was.
      tw("working", 5);
      expect(json(hwt(["mq", "add", "--pr", "1"], { cwd: wt, env: { HC_TERMINAL_ID: "tw" } })).already_in_line).toBe(true);
      expect(item("feat/t").talk).toEqual({ terminal: "tw", turn: 4 });
      tw("done", 6);
      expect(run().merged).toEqual(["feat/t"]);
      expect(item("feat/t").state).toBe("done");
      expect(item("feat/t").why).toContain("still talking after the merge (turn 4→6)");
      expect(existsSync(wt)).toBe(true);
      expect(twState()).toBe("live");
      expect(ledger().worktrees["feat/t"]).toMatchObject({ state: "active", hold: "still talking after the merge (turn 4→6)" });
      expect(originBranch("feat/t").code).not.toBe(0);
      const h = held();
      expect(h).toHaveLength(1);
      expect(h[0].wake).toBe(true);
      expect(h[0].text).toContain("PR #1");
      expect(h[0].text).toContain("hwt hold --release feat-t --person-said-done");
      // Once the person says the talk is over: released and removed as usual.
      expect(hwt(["rm", "feat/t", "-D", "--kill-agents", "--release-hold"], t1).code).toBe(0);
      expect(existsSync(wt)).toBe(false);
    });

    test("working past the turn it queued in: kept", () => {
      const wt = talking("feat/w", 1, "done", 4);
      expect(item("feat/w").talk).toEqual({ terminal: "tw", turn: 4 });
      tw("working", 4);
      expect(run().merged).toEqual(["feat/w"]);
      expect(existsSync(wt)).toBe(true);
      expect(ledger().worktrees["feat/w"].hold).toContain("working, turn 4");
    });

    test("still ending the turn it queued in: not a talk, cleaned up", () => {
      const wt = talking("feat/x", 1, "working", 7);
      expect(run().merged).toEqual(["feat/x"]);
      expect(existsSync(wt)).toBe(false);
    });

    test("no turn to read: cleaned up as before", () => {
      const wt = talking("feat/n", 1, "working");
      expect(item("feat/n").talk).toBeUndefined();
      expect(run().merged).toEqual(["feat/n"]);
      expect(existsSync(wt)).toBe(false);
    });

    test("a turn from the main's own hwt send is not a talk", () => {
      const wt = talking("feat/s", 1, "working", 3);
      expect(json(hwt(["send", "feat-s", "one more thing"], t1)).sent).toBe(true);
      expect(item("feat/s").talk).toEqual({ terminal: "tw", turn: 4, sent: 1 });
      tw("done", 5);
      expect(run().merged).toEqual(["feat/s"]);
      expect(existsSync(wt)).toBe(false);
    });

    /** Merged and held as "still talking" at turn 6, idle. */
    const heldTalking = (branch: string) => {
      const wt = talking(branch, 1, "working", 3);
      tw("done", 6);
      expect(run().merged).toEqual([branch]);
      expect(ledger().worktrees[branch]).toMatchObject({ hold: "still talking after the merge (turn 4→6)", hold_talk: { terminal: "tw", turn: 6, working: false } });
      return wt;
    };

    test("the person talked since the hold: release and rm refuse until --person-said-done carries their words", () => {
      const wt = heldTalking("feat/h");
      tw("done", 7);
      const r = hwt(["hold", "--release", "feat-h"], t1);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("turn 6→7");
      expect(r.err).toContain("--person-said-done");
      const rm = hwt(["rm", "feat/h", "-D", "--kill-agents", "--release-hold"], t1);
      expect(rm.code).not.toBe(0);
      expect(rm.err).toContain("Ask the person");
      // A new reason doesn't make it an ordinary hold.
      expect(hwt(["hold", "feat-h", "something else"], t1).code).toBe(0);
      expect(hwt(["hold", "--release", "feat-h"], t1).code).not.toBe(0);
      expect(hwt(["hold", "--release", "feat-h", "--person-said-done", " "], t1).code).not.toBe(0);
      expect(existsSync(wt)).toBe(true);
      expect(ledger().worktrees["feat/h"].hold).toBe("something else");

      expect(hwt(["rm", "feat/h", "-D", "--kill-agents", "--person-said-done", "다 끝났어, 지워도 돼"], t1).code).toBe(0);
      expect(existsSync(wt)).toBe(false);
      const w = ledger().worktrees["feat/h"];
      expect(w.state).toBe("removed");
      expect(w.hold).toBeUndefined();
      expect(w.hold_released).toEqual([expect.objectContaining({ hold: "something else", person_said: "다 끝났어, 지워도 돼" })]);
    });

    test("working now: hold --release refuses; with the person's words it releases and records them", () => {
      heldTalking("feat/k");
      tw("working", 6);
      const r = hwt(["hold", "--release", "feat-k"], t1);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("working now");
      const ok = json(hwt(["hold", "--release", "feat-k", "--person-said-done", "그 세션은 이제 됐어"], t1));
      expect(ok.released.person_said).toBe("그 세션은 이제 됐어");
      const w = ledger().worktrees["feat/k"];
      expect(w.hold).toBeUndefined();
      expect(w.hold_talk).toBeUndefined();
      expect(w.hold_released[0]).toMatchObject({ hold: "still talking after the merge (turn 4→6)", person_said: "그 세션은 이제 됐어" });
    });

    test("only the main's own hwt sends since the hold: released without the person's words", () => {
      const wt = heldTalking("feat/m");
      expect(hwt(["send", "feat-m", "wrap up"], t1).code).toBe(0);
      expect(ledger().worktrees["feat/m"].hold_talk.sent).toBe(1);
      tw("working", 6);
      expect(hwt(["hold", "--release", "feat-m"], t1).code).toBe(0); // working on the send
      expect(ledger().worktrees["feat/m"].hold_released[0].talk).toBe("no talk since the hold");
      expect(hwt(["rm", "feat/m", "-D", "--kill-agents"], t1).code).toBe(0);
      expect(existsSync(wt)).toBe(false);
    });

    test("a turn past the main's sends is the person's", () => {
      heldTalking("feat/p");
      hwt(["send", "feat-p", "wrap up"], t1);
      tw("done", 8);
      const r = hwt(["hold", "--release", "feat-p"], t1);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("turn 6→8, 1 from hwt send");
    });

    test("terminals can't be read, or the session was restarted: refused without the person's words", () => {
      heldTalking("feat/d");
      const r = hwt(["hold", "--release", "feat-d"], { env: { HC_TERMINAL_ID: "t1", HWT_FAKE_HC_DOWN: "1" } });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("can't be read");
      setFake((s) => void (s.terminals.find((t) => t.address === "tw")!.address = "tw2"));
      expect(hwt(["hold", "--release", "feat-d"], t1).err).toContain("restarted (tw → tw2)");
      // No live session in it any more: nobody to talk with.
      setFake((s) => void (s.terminals.find((t) => t.address === "tw2")!.state = "exited"));
      expect(hwt(["hold", "--release", "feat-d"], t1).code).toBe(0);
    });

    test("a hold from before hold_talk (only its reason) counts as still talking while its session is live", () => {
      heldTalking("feat/o");
      const l = ledger();
      delete l.worktrees["feat/o"].hold_talk;
      l.worktrees["feat/o"].hold = "머지 뒤에도 대화 중이라 남김 (turn 4→6)";
      writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
      expect(hwt(["hold", "--release", "feat-o"], t1).err).toContain("held before hwt recorded");
      expect(hwt(["hold", "--release", "feat-o", "--person-said-done", "ok"], t1).code).toBe(0);
    });
  });

  test("an accepted GitHub merge queue entry preserves the worktree until the PR merges", () => {
    const wt = work("feat/native", 1);
    setFake((s) => void (s.prs![1]!.mergeQueue = "required"));

    const pending = run();
    expect(pending.merged).toEqual([]);
    expect(pending.waiting).toEqual([
      { id: item("feat/native").id, branch: "feat/native", state: "merging", step: expect.objectContaining({ act: "wait" }) },
    ]);
    expect(item("feat/native").state).toBe("merging");
    expect(existsSync(wt)).toBe(true);
    expect(originBranch("feat/native").code).toBe(0);
    expect(originMain("feat-native").code).not.toBe(0);

    expect(run().merged).toEqual([]);
    expect(fake().calls.filter((c) => c.cmd === "gh pr merge")).toHaveLength(1);

    const sha = completeNativeMerge(1, "feat/native");
    expect(run().merged).toEqual(["feat/native"]);
    expect(item("feat/native")).toMatchObject({ state: "done", sha });
    expect(existsSync(wt)).toBe(false);
  });

  test("admits independent PRs up to the native GitHub queue's build capacity", () => {
    const first = work("feat/first", 1);
    setFake((s) => { s.nativeQueues = { main: 3 }; });
    expect(run().merged).toEqual([]);
    const second = work("feat/second", 2);
    const third = work("feat/third", 3);
    work("feat/fourth", 4);

    expect(run("--dry-run").waiting.map((x: { branch: string; step: { act: string } }) => [x.branch, x.step.act]))
      .toEqual([["feat/first", "wait"], ["feat/second", "enqueue"], ["feat/third", "enqueue"], ["feat/fourth", "wait"]]);
    expect(json(hwt(["mq", "next"], t1))).toMatchObject({
      busy: { branch: "feat/first" },
      next: { branch: "feat/second", plan: { act: "enqueue" } },
    });
    expect(item("feat/second").state).toBe("queued");
    expect(fake().calls.filter((c) => c.cmd === "gh enqueuePullRequest")).toEqual([]);

    expect(run().merged).toEqual([]);
    expect(run().waiting.map((x: { state: string }) => x.state)).toEqual(["merging", "merging", "merging", "queued"]);
    expect(fake().calls.filter((c) => c.cmd === "gh pr merge")).toHaveLength(1);
    expect(fake().calls.filter((c) => c.cmd === "gh enqueuePullRequest").map((c) => c.arg)).toEqual([
      { n: "2", head: originBranch("feat/second").out.trim() },
      { n: "3", head: originBranch("feat/third").out.trim() },
    ]);
    expect([first, second, third].every(existsSync)).toBe(true);
  });

  test("dry-run reserves capacity for the initial native queue submission", () => {
    work("feat/first", 1);
    work("feat/second", 2);
    setFake((s) => { s.nativeQueues = { main: 1 }; });

    expect(run("--dry-run").waiting.map((x: { step: { act: string } }) => x.step.act)).toEqual(["merge", "wait"]);
    expect(fake().calls.filter((c) => c.cmd === "gh pr merge" || c.cmd === "gh enqueuePullRequest")).toEqual([]);
    expect(run().waiting.map((x: { state: string }) => x.state)).toEqual(["merging", "queued"]);
  });

  test("checks later native queues while the first GitHub entry is pending", () => {
    expect(sh(["git", "push", "-q", "origin", "main:release"]).code).toBe(0);
    const first = work("feat/first", 1);
    const second = work("feat/release", 2);
    setFake((s) => {
      s.nativeQueues = { main: 1, release: 1 };
      s.prs![2]!.base = "release";
    });

    expect(run().waiting.map((x: { state: string }) => x.state)).toEqual(["merging", "merging"]);
    const sha = completeNativeMerge(2, "feat/release");
    const settled = run();
    expect(settled.merged).toEqual(["feat/release"]);
    expect(item("feat/release")).toMatchObject({ state: "done", sha });
    expect(settled.waiting).toMatchObject([{ branch: "feat/first", state: "merging", step: { act: "wait" } }]);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(false);
  });

  test("handles approvals and CI failures during a GitHub wait while keeping current dependencies", () => {
    work("feat/root", 1);
    expect(run().merged).toEqual(["feat/root"]);
    work("feat/root", 2, "root-next");
    const dependent = work("feat/dependent", 3);
    expect(hwt(["mq", "add", "--pr", "3", "--after", "feat/root"], { cwd: dependent }).code).toBe(0);
    work("feat/approval", 4);
    hwt(["note", "--branch", "feat/approval", "--ask-merge", "review first"], t1);
    const failing = work("feat/failing", 5);
    setFake((s) => { s.nativeQueues = { main: 5 }; });
    checks(5, "fail");

    const result = run();
    expect(result.merged).toEqual([]);
    expect(result.waiting.find((x: { branch: string }) => x.branch === "feat/dependent"))
      .toMatchObject({ state: "queued", step: { act: "blocked", why: "after feat/root" } });
    expect(item("feat/root").state).toBe("merging");
    expect(item("feat/approval")).toMatchObject({ state: "waiting_user", why: "note: review first" });
    expect(hwt(["inbox"], t1).out).toContain("[merge approval]");
    expect(item("feat/failing")).toMatchObject({ state: "returned", why: "CI failed: ci" });
    expect(existsSync(failing)).toBe(true);
    expect(fake().calls.filter((c) => c.cmd === "gh enqueuePullRequest")).toEqual([]);
  });

  test("holds back additional queue admissions when hooks, uncertain status, or changed heads require a wait", () => {
    work("feat/first", 1);
    work("feat/second", 2);
    setFake((s) => { s.nativeQueues = { main: 2 }; });
    const configPath = join(repo, ".hwt.json");
    const original = readFileSync(configPath, "utf8");
    const expectSecondWaits = () => {
      expect(run().waiting.find((x: { branch: string }) => x.branch === "feat/second"))
        .toMatchObject({ state: "queued", step: { act: "wait" } });
      expect(fake().calls.filter((c) => c.cmd === "gh enqueuePullRequest")).toEqual([]);
    };

    writeFileSync(configPath, JSON.stringify({ mainSession: true, mergeQueue: { verify: "true" } }));
    expectSecondWaits();
    writeFileSync(configPath, JSON.stringify({ mainSession: true, mergeQueue: { gc: "true" } }));
    expectSecondWaits();
    writeFileSync(configPath, original);
    setFake((s) => { s.prs![1]!.queueReadError = true; });
    expectSecondWaits();
    setFake((s) => {
      delete s.prs![1]!.mergeQueue;
      delete s.prs![1]!.queueReadError;
      s.prs![1]!.autoMerge = true;
    });
    expectSecondWaits();
    setFake((s) => {
      delete s.prs![1]!.autoMerge;
      s.prs![1]!.mergeQueue = "queued";
      s.prs![2]!.head = "feat/first";
    });
    expectSecondWaits();

    setFake((s) => { s.prs![2]!.head = "feat/second"; });
    expect(run().waiting.map((x: { state: string }) => x.state)).toEqual(["merging", "merging"]);
    expect(fake().calls.filter((c) => c.cmd === "gh enqueuePullRequest")).toHaveLength(1);
  });

  test("a merge request keeps a unique ID when the generated ID collides", () => {
    const wt = work("feat/collision", 1);
    const fixedId = join(dir, "fixed-id.ts");
    writeFileSync(fixedId, "Date.now = () => 1000000; Math.random = () => 0.5;\n");
    const enqueue = () => json(sh([process.execPath, "--preload", fixedId, CLI, "mq", "add", "--pr", "1"], wt)).merge;
    // Queued again after a return: each time a new request.
    const giveBack = (id: string) => expect(hwt(["mq", "set", id, "returned"], t1).code).toBe(0);
    giveBack(item("feat/collision").id);
    const replaced = enqueue();
    giveBack(replaced);
    const current = enqueue();
    expect(current).not.toBe(replaced);
    expect(json(hwt(["mq", "log", current])).state).toBe("queued");
  });

  test("watch polls and finishes when the only item is in the GitHub queue", () => {
    const wt = work("feat/native", 1);
    setFake((s) => Object.assign(s.prs![1]!, { mergeQueue: "required", mergeAfterPolls: 2 }));

    expect(run("--watch", "--interval", "0", "--timeout", "10").merged).toEqual(["feat/native"]);
    expect(originMain("feat-native").code).toBe(0);
    expect(existsSync(wt)).toBe(false);
    expect(fake().calls.filter((c) => c.cmd === "gh pr merge")).toHaveLength(1);
  });

  test("resumes auto-merge, keeps the item on a read failure, and returns it after removal", () => {
    const wt = work("feat/native", 1);
    setFake((s) => void (s.prs![1]!.mergeQueue = "required"));
    expect(run().merged).toEqual([]);

    setFake((s) => {
      delete s.prs![1]!.mergeQueue;
      s.prs![1]!.autoMerge = true;
    });
    expect(run().waiting[0]).toMatchObject({ state: "merging", step: { act: "wait" } });
    setFake((s) => void (s.prs![1]!.queueReadError = true));
    expect(run().waiting[0]).toMatchObject({ state: "merging", step: { act: "wait" } });
    expect(fake().calls.filter((c) => c.cmd === "gh pr merge")).toHaveLength(1);

    setFake((s) => Object.assign(s.prs![1]!, { autoMerge: false, queueReadError: false }));
    expect(run().merged).toEqual([]);
    expect(item("feat/native").state).toBe("returned");
    expect(existsSync(wt)).toBe(true);
    expect(originBranch("feat/native").code).toBe(0);
  });

  describe("work on a branch after its merge", () => {
    /** A PR in a GitHub merge queue, merged there at its head; its session's agent terminal is tw. */
    const mergedThere = (branch: string, n: number) => {
      const wt = work(branch, n);
      setFake((s) => {
        s.prs![n]!.mergeQueue = "required";
        s.terminals.push({ address: "tw", name: null, agent: "claude-code", status: "done", state: "live", cwd: wt, labels: {}, parent: null, created_ms: 2 });
      });
      expect(run().merged).toEqual([]);
      const head = completeNativeMerge(n, branch);
      setFake((s) => void (s.prs![n]!.mergedHead = head));
      return { wt, head };
    };
    const commit = (wt: string, file: string, push = true) => {
      writeFileSync(join(wt, file), `${file}\n`);
      sh(["git", "add", "."], wt);
      sh(["git", "commit", "-qm", file], wt);
      if (push) sh(["git", "push", "-q", "origin", "HEAD"], wt);
    };
    const toTw = () => fake().sent.filter((x) => x.to === "tw" && x.text.startsWith("[after merge]"));
    const drift = () => (json(hwt(["status"], t1)).ledger_drift ?? []).map((d: { kind: string; branch: string; commits?: number }) => [d.kind, d.branch, d.commits]);

    test("a push after the merge: the branch and worktree stay, the session hears how to make a new PR, the main sees it; a new PR from there clears it", () => {
      const { wt, head } = mergedThere("feat/late", 1);
      commit(wt, "late");
      expect(run().merged).toEqual(["feat/late"]);
      const x = item("feat/late");
      expect(x).toMatchObject({ state: "done", merged_head: head, after_merge: { merged_head: head, commits: 1, pushed: true, dirty: false } });
      expect(x.why).toContain("not in the merge: 1 commit(s) after the merged head");
      expect(x.why).not.toContain("hwt rm failed");
      // Nothing is lost: the worktree, its branch and origin's branch stay.
      expect(existsSync(wt)).toBe(true);
      expect(originBranch("feat/late").code).toBe(0);
      expect(toTw()).toHaveLength(1);
      expect(toTw()[0]!.text).toContain(`git rebase --onto origin/main ${head.slice(0, 7)}`);
      expect(toTw()[0]!.text).toContain("Don't say they are in PR #1");
      expect(drift()).toEqual([["commits_after_merge", "feat/late", 1]]);
      // Seen again: nothing new, nothing said again.
      expect(json(hwt(["sync"], t1)).after_merge).toEqual([{ branch: "feat/late", pr: 1, commits: 1, pushed: true, dirty: false }]);
      expect(toTw()).toHaveLength(1);
      // The session puts it in a new PR from the same worktree: no longer drift.
      sh(["git", "switch", "-qc", "feat/late-2"], wt);
      sh(["git", "rebase", "-q", "--onto", "origin/main", head], wt);
      sh(["git", "push", "-q", "-u", "origin", "feat/late-2"], wt);
      pr(2, "feat/late-2");
      expect(hwt(["mq", "add", "--pr", "2"], { cwd: wt }).code).toBe(0);
      expect(json(hwt(["sync"], t1)).after_merge).toEqual([]);
      expect(item("feat/late").after_merge).toBeUndefined();
      expect(drift()).toEqual([]);
    });

    test("uncommitted changes after the merge: kept without an rm failure; a later push to the deleted branch is found by sync", () => {
      const { wt } = mergedThere("feat/edit", 1);
      writeFileSync(join(wt, "more"), "more\n");
      expect(run().merged).toEqual(["feat/edit"]);
      const x = item("feat/edit");
      expect(x.after_merge).toMatchObject({ commits: 0, dirty: true });
      expect(x.why).toContain("uncommitted changes in the worktree");
      expect(x.why).not.toContain("hwt rm failed");
      expect(existsSync(wt)).toBe(true);
      // Nothing was pushed after the merge: origin's branch goes as usual.
      expect(originBranch("feat/edit").code).not.toBe(0);
      expect(toTw()).toHaveLength(1);
      expect(drift()).toEqual([["dirty_after_merge", "feat/edit", undefined]]);
      // The session commits and pushes it to the same branch: origin has the branch again, with work not in PR #1.
      commit(wt, "more");
      const r = json(hwt(["sync"], t1));
      expect(r.after_merge).toEqual([{ branch: "feat/edit", pr: 1, commits: 1, pushed: true, dirty: false }]);
      expect(toTw()).toHaveLength(2);
      const inbox = readFileSync(join(repo, ".git", "hwt", "inbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(inbox.filter((e) => e.to === "t1" && !e.wake && e.text.startsWith("[after merge] feat/edit PR #1: 1 commit(s) (pushed) after the merge not in it"))).toHaveLength(1);
      expect(drift()).toEqual([["commits_after_merge", "feat/edit", 1]]);
    });

    test("a merge with nothing after it records the merged head and nothing else", () => {
      const { wt, head } = mergedThere("feat/clean", 1);
      expect(run().merged).toEqual(["feat/clean"]);
      expect(item("feat/clean").merged_head).toBe(head);
      expect(item("feat/clean").after_merge).toBeUndefined();
      expect(existsSync(wt)).toBe(false);
      expect(json(hwt(["sync"], t1)).after_merge).toEqual([]);
      expect(toTw()).toEqual([]);
      // The branch name taken again by a new worktree: its commits are new work, not left over from PR #1.
      const again = json(hwt(["new", "feat/clean", "--no-space"], t1)).path;
      // Stamps are in seconds: even made in the second the merge was requested, the new worktree is told apart.
      const l = ledger();
      // Its own worktree too may have been made in that second: the created stamps alike, still told apart.
      for (const m of l.merges) if (m.branch === "feat/clean") m.requested = m.wt_created = l.worktrees["feat/clean"].created;
      writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
      commit(again, "new-work");
      expect(json(hwt(["sync"], t1)).after_merge).toEqual([]);
    });
  });

  test("rechecks legacy cleanup before removing a worktree or trusting deployment verification", () => {
    config({ mainSession: true, mergeQueue: { verify: 'printf "%s" "$HWT_MQ_SHA" > verified-sha' } });
    sh(["git", "push", "-q", "origin", "main"]);
    const open = work("feat/open", 1);
    const merged = work("feat/merged", 2);
    for (const branch of ["feat/open", "feat/merged"]) {
      expect(hwt(["mq", "set", item(branch).id, "cleaning", "--force"], t1).code).toBe(0);
    }
    const sha = completeNativeMerge(2, "feat/merged");

    run();
    expect(item("feat/open").state).toBe("returned");
    expect(existsSync(open)).toBe(true);
    expect(originBranch("feat/open").code).toBe(0);
    expect(item("feat/merged")).toMatchObject({ state: "done", sha });
    expect(existsSync(merged)).toBe(false);
    expect(readFileSync(join(repo, "verified-sha"), "utf8")).toBe(sha);
  });

  test("one run merges every ready PR while GitHub recomputes mergeability after each merge", () => {
    setFake((s) => Object.assign(s, { behindAllowed: true, unknownAfterMerge: 2 }));
    work("feat/a", 1);
    work("feat/b", 2);
    work("feat/c", 3);
    const settle = { env: { HC_TERMINAL_ID: "t1", HWT_MQ_SETTLE_MS: "20" } };
    const r = json(hwt(["mq", "run"], settle));
    expect(r.merged).toEqual(["feat/a", "feat/b", "feat/c"]);
    expect(r.waiting).toEqual([]);
    // Computing without a merge in the run: the wait says so, and the run doesn't linger on it.
    work("feat/d", 4);
    setFake((s) => void (s.prs![4]!.unknownViews = 50));
    const r2 = json(hwt(["mq", "run"], settle));
    expect(r2.merged).toEqual([]);
    expect(r2.waiting).toMatchObject([{ branch: "feat/d", step: { act: "wait", why: "GitHub is still computing whether it can merge" } }]);
    expect(fake().prs![4]!.unknownViews).toBe(48);
  });

  test("a merge GitHub hasn't confirmed yet is looked at again in the same run; the line goes on after it", () => {
    setFake((s) => void (s.behindAllowed = true));
    work("feat/a", 1);
    work("feat/b", 2);
    setFake((s) => void (s.prs![1]!.confirmAfterPolls = 2));
    const r = json(hwt(["mq", "run"], { env: { HC_TERMINAL_ID: "t1", HWT_MQ_SETTLE_MS: "20" } }));
    expect(r.merged).toEqual(["feat/a", "feat/b"]);
  });

  test("priority first; the next one is behind, gets updated, waits for CI, then merges", () => {
    const wa = work("feat/a", 1);
    const wb = work("feat/b", 2);
    hwt(["mq", "prio", item("feat/b").id, "5"]);
    const ls = json(hwt(["mq", "ls"]));
    expect(ls.map((m: { branch: string; place: number }) => [m.branch, m.place])).toEqual([["feat/b", 1], ["feat/a", 2]]);
    let r = run();
    // b merges first; a is now behind main: updated, and CI runs again, so this run ends with a waiting.
    expect(r.merged).toEqual(["feat/b"]);
    expect(item("feat/a")).toMatchObject({ state: "updating", updates: 1 });
    expect(r.waiting[0]).toMatchObject({ branch: "feat/a", step: { act: "wait", why: "CI running" } });
    expect(fake().calls.some((c) => c.cmd === "gh pr update-branch")).toBe(true);
    expect(existsSync(wa)).toBe(true);
    expect(existsSync(wb)).toBe(false);
    checks(1, "pass");
    r = run();
    expect(r.merged).toEqual(["feat/a"]);
    expect([originMain("feat-a").code, originMain("feat-b").code]).toEqual([0, 0]);
  });

  test("only the head of the line is updated; the rest wait for their turn; [base updated] is a record, not a message", () => {
    work("feat/a", 1);
    const wb = work("feat/b", 2);
    const wc = work("feat/c", 3);
    setFake((s) => s.terminals.push({ address: "t9", name: null, agent: "claude-code", status: "done", state: "live", cwd: wb, labels: {}, parent: null, created_ms: 2 }));
    let r = run();
    // a merges; b and c are behind: b, at the head, is updated; c waits for its turn.
    expect(r.merged).toEqual(["feat/a"]);
    expect(item("feat/b")).toMatchObject({ state: "updating", updates: 1 });
    expect(item("feat/c").state).toBe("queued");
    expect(item("feat/c").updates ?? 0).toBe(0);
    expect(fake().calls.filter((c) => c.cmd === "gh pr update-branch").map((c) => c.arg)).toEqual([{ n: "2" }]);
    expect(r.waiting.map((x: { branch: string; step: { why?: string } }) => [x.branch, x.step.why]))
      .toEqual([["feat/b", "CI running"], ["feat/c", "behind; updated when its turn comes"]]);
    // b's working session isn't woken; the update is in its own log, not the main's.
    expect(fake().sent.filter((x) => x.to === "t9")).toEqual([]);
    expect(hwt(["inbox", "--log"], t1).out).not.toContain("[base updated]");
    const log = hwt(["inbox", "--log"], { cwd: wb });
    expect(log.code).toBe(0);
    expect(log.out).toContain("[base updated]");
    expect(hwt(["inbox", "--log"], { cwd: wc }).out).not.toContain("[base updated]");
    expect(hwt(["inbox"], { cwd: wb }).code).toBe(1);
    // Still waiting for b's CI: c is not updated meanwhile.
    run();
    expect(item("feat/c").updates ?? 0).toBe(0);
    checks(2, "pass");
    r = run();
    // b merges; now c's turn: one update, then it merges after its CI.
    expect(r.merged).toEqual(["feat/b"]);
    expect(item("feat/c")).toMatchObject({ state: "updating", updates: 1 });
    checks(3, "pass");
    expect(run().merged).toEqual(["feat/c"]);
    expect(fake().calls.filter((c) => c.cmd === "gh pr update-branch")).toHaveLength(2);
  });

  test("a change that needs approval is asked about before it is updated; an item waiting for the person doesn't hold the turn", () => {
    work("feat/a", 1);
    const wt = json(hwt(["new", "feat/db", "--no-space"], t1)).path;
    mkdirSync(join(wt, "db"), { recursive: true });
    writeFileSync(join(wt, "db", "s.sql"), "x\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "db"], wt);
    sh(["git", "push", "-q", "-u", "origin", "feat/db"], wt);
    pr(2, "feat/db");
    hwt(["mq", "add", "--pr", "2"], { cwd: wt });
    work("feat/c", 3);
    run();
    // a merged; db is behind with CI passed: asked now, not updated. c takes the turn instead.
    expect(item("feat/db")).toMatchObject({ state: "waiting_user" });
    expect(item("feat/db").updates ?? 0).toBe(0);
    expect(item("feat/c")).toMatchObject({ state: "updating", updates: 1 });
    expect(hwt(["inbox"], t1).out).toContain("[merge approval]");
    hwt(["mq", "approve", item("feat/db").id], t1);
    // Approved while c holds the turn: db waits; c merges, then db is updated once and merges, not asked again.
    let r = run();
    expect(r.waiting.find((x: { branch: string }) => x.branch === "feat/db").step).toMatchObject({ act: "wait", why: "behind; updated when its turn comes" });
    checks(3, "pass");
    r = run();
    expect(r.merged).toEqual(["feat/c"]);
    expect(item("feat/db")).toMatchObject({ state: "updating", updates: 1 });
    checks(2, "pass");
    expect(run().merged).toEqual(["feat/db"]);
    expect(ledger().merges.find((m: { branch: string }) => m.branch === "feat/db").history.filter((h: { to: string }) => h.to === "waiting_user")).toHaveLength(1);
  });

  test("with a GitHub merge queue, as many behind PRs are updated as it builds at once", () => {
    work("feat/a", 1);
    work("feat/b", 2);
    work("feat/c", 3);
    // The base moves on outside the queue: all three are behind, nothing is in flight.
    writeFileSync(join(repo, "other"), "o\n");
    sh(["git", "add", "other"]);
    sh(["git", "commit", "-qm", "other"]);
    sh(["git", "push", "-q", "origin", "main"]);
    setFake((s) => { s.nativeQueues = { main: 2 }; });
    const r = run();
    expect([item("feat/a").updates, item("feat/b").updates, item("feat/c").updates]).toEqual([1, 1, 0]);
    expect(r.waiting.at(-1)).toMatchObject({ branch: "feat/c", step: { act: "wait", why: "behind; updated when its turn comes" } });
  });

  describe("a PR that is only behind", () => {
    const updates = () => fake().calls.filter((c) => c.cmd === "gh pr update-branch");

    test("merges without an update when GitHub doesn't require branches up to date", () => {
      setFake((s) => void (s.behindAllowed = true));
      work("feat/a", 1);
      work("feat/b", 2);
      work("feat/c", 3);
      const r = run();
      // b and c were behind once a merged: merged as they were, CI not run again.
      expect(r.merged).toEqual(["feat/a", "feat/b", "feat/c"]);
      expect(updates()).toHaveLength(0);
      expect([item("feat/b").updates ?? 0, item("feat/c").updates ?? 0]).toEqual([0, 0]);
      expect([originMain("feat-a").code, originMain("feat-b").code, originMain("feat-c").code]).toEqual([0, 0, 0]);
    });

    test("is updated when GitHub requires it (BEHIND)", () => {
      work("feat/a", 1);
      work("feat/b", 2);
      const r = run();
      expect(r.merged).toEqual(["feat/a"]);
      expect(item("feat/b")).toMatchObject({ state: "updating", updates: 1 });
      expect(updates().map((c) => c.arg)).toEqual([{ n: "2" }]);
    });

    test("mergeQueue.updateBehind: updated when its turn comes, as before", () => {
      config({ mainSession: true, mergeQueue: { updateBehind: true } });
      setFake((s) => void (s.behindAllowed = true));
      work("feat/a", 1);
      work("feat/b", 2);
      work("feat/c", 3);
      const r = run();
      expect(r.merged).toEqual(["feat/a"]);
      expect(item("feat/b")).toMatchObject({ state: "updating", updates: 1 });
      expect(r.waiting.at(-1)).toMatchObject({ branch: "feat/c", step: { act: "wait", why: "behind; updated when its turn comes" } });
      expect(updates().map((c) => c.arg)).toEqual([{ n: "2" }]);
    });

    test("a conflict with the base that moved still goes back for a rebase", () => {
      setFake((s) => void (s.behindAllowed = true));
      work("feat/a", 1, "same", "a\n");
      const wb = work("feat/b", 2, "same", "b\n");
      const r = run();
      expect(r.merged).toEqual(["feat/a"]);
      expect(item("feat/b")).toMatchObject({ state: "returned" });
      expect(item("feat/b").why).toContain("conflicts with origin/main");
      expect(updates()).toHaveLength(0);
      expect(existsSync(wb)).toBe(true);
    });
  });

  test("conflicts and failed CI go back to the worktree's main; a re-add keeps its place", () => {
    const wa = work("feat/a", 1, "same", "a\n");
    work("feat/b", 2, "same", "b\n");
    work("feat/c", 3);
    checks(3, "fail");
    const r = run();
    expect(r.merged).toEqual(["feat/a"]);
    expect(item("feat/b")).toMatchObject({ state: "returned" });
    expect(item("feat/b").why).toContain("conflicts with origin/main");
    expect(item("feat/c").why).toBe("CI failed: ci");
    // Returns are the working sessions' to fix: the main only has them in its log, not in front of it.
    const log = hwt(["inbox", "--log"], t1).out;
    expect(log).toContain("[rebase request]");
    expect(log).toContain("[merge returned]");
    expect(log).toContain("[merge request]");
    expect(log).not.toContain("[base updated]");
    expect(hwt(["inbox"], t1).out).toBe("");
    // The main knows every merge request as it comes, marked as needing nothing (no ack).
    const told = fake().sent.filter((m) => m.to === "t1");
    expect(told.map((m) => m.text.startsWith("[merge request]"))).toEqual([true, true, true]);
    expect(told.every((m) => m.text.includes("(FYI, nothing to do and no ack:"))).toBe(true);
    expect(json(hwt(["status"], t1)).log_recent.at(-1)).toContain("[merge returned]");
    expect(existsSync(wa)).toBe(false);
    // c fixes CI and queues again: it keeps its place in line.
    const seq = item("feat/c").seq;
    checks(3, "pass");
    const again = json(hwt(["mq", "add", "--pr", "3"], { cwd: ledger().worktrees["feat/c"].path }));
    expect(again.place_kept).toBe(true);
    expect(item("feat/c").seq).toBe(seq);
    // Queuing it again stays in the log: the main heard of feat/c when it first joined the line.
    expect(fake().sent.filter((m) => m.to === "t1" && m.text.startsWith("[merge request]")).length).toBe(3);
    expect(hwt(["inbox", "--log"], t1).out).toContain(`[merge request] ${again.merge} feat/c PR #3`);
    // a merged meanwhile, so c is brought up to date first and waits for CI again.
    expect(run().merged).toEqual([]);
    expect(item("feat/c").state).toBe("updating");
    checks(3, "pass");
    expect(run().merged).toEqual(["feat/c"]);
  });

  test("a merge request reaches the main when the branch first joins the line, and again after its merge is done", () => {
    const wt = work("feat/once", 1);
    const told = () => fake().sent.filter((m) => m.to === "t1" && m.text.startsWith("[merge request]")).length;
    expect(told()).toBe(1);
    // Queued again while it still waits: the same request, nothing new anywhere.
    expect(json(hwt(["mq", "add", "--pr", "1"], { cwd: wt }))).toMatchObject({ already_in_line: true });
    expect(told()).toBe(1);
    expect(hwt(["inbox", "--log"], t1).out.split("[merge request]").length - 1).toBe(1);
    // Queued again after a return: log only.
    expect(hwt(["mq", "set", item("feat/once").id, "returned"], t1).code).toBe(0);
    expect(hwt(["mq", "add", "--pr", "1"], { cwd: wt }).code).toBe(0);
    expect(told()).toBe(1);
    expect(hwt(["inbox", "--log"], t1).out.split("[merge request]").length - 1).toBe(2);
    // Its merge is done; the same branch queued anew joins the line for the first time.
    const l = ledger();
    for (const m of l.merges) if (m.branch === "feat/once" && m.state !== "dropped") m.state = "done";
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    expect(hwt(["mq", "add", "--pr", "1"], { cwd: wt }).code).toBe(0);
    expect(told()).toBe(2);
  });

  test("mq add without --pr finds the branch's open PR", () => {
    const wt = json(hwt(["new", "feat/no-number", "--no-space"], t1)).path;
    writeFileSync(join(wt, "n"), "n\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "n"], wt);
    sh(["git", "push", "-q", "-u", "origin", "feat/no-number"], wt);
    pr(71, "feat/no-number");
    expect(hwt(["mq", "add"], { cwd: wt }).code).toBe(0);
    expect(item("feat/no-number")).toMatchObject({ pr: 71, state: "queued" });
  });

  test("mq add --pr refuses a PR from another branch than the worktree's", () => {
    const wt = json(hwt(["new", "feat/tool-qa", "--no-space"], t1)).path;
    writeFileSync(join(wt, "q"), "q\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "q"], wt);
    sh(["git", "push", "-q", "-u", "origin", "feat/tool-qa"], wt);
    pr(68, "release/2026-12");
    const r = hwt(["mq", "add", "--pr", "68"], { cwd: wt });
    expect(r.code).toBe(1);
    expect(r.err).toContain("release/2026-12");
    expect(r.err).toContain("feat/tool-qa");
    expect(r.err).toContain("own PR");
    expect(ledger().merges ?? []).toEqual([]);
    pr(69, "feat/tool-qa");
    expect(hwt(["mq", "add", "--pr", "69"], { cwd: wt }).code).toBe(0);
    expect(item("feat/tool-qa")).toMatchObject({ pr: 69, state: "queued" });
  });

  describe("check runs repeated on one commit", () => {
    const run1 = (name: string, conclusion: string, startedAt: string, extra: object = {}) =>
      ({ __typename: "CheckRun", workflowName: "lint", name, conclusion, status: "COMPLETED", startedAt, ...extra });
    const rollup = (...entries: object[]) => setFake((s) => void (s.prs![1]!.rollup = entries as Record<string, unknown>[]));

    test("a later passing run replaces an earlier failed one", () => {
      work("feat/rerun", 1);
      rollup(run1("Lint", "CANCELLED", "2026-12-01T08:31:16Z"), run1("Lint", "SUCCESS", "2026-12-01T08:31:36Z"));
      expect(run().merged).toEqual(["feat/rerun"]);
    });

    test("a later passing run wins whichever order GitHub lists them in", () => {
      work("feat/order", 1);
      rollup(run1("Lint", "SUCCESS", "2026-12-01T08:31:36Z"), run1("Lint", "FAILURE", "2026-12-01T08:31:16Z"));
      expect(run().merged).toEqual(["feat/order"]);
    });

    test("a later failing run fails the PR even though an earlier one passed", () => {
      work("feat/regress", 1);
      rollup(run1("Lint", "SUCCESS", "2026-12-01T08:31:16Z"), run1("Lint", "FAILURE", "2026-12-01T08:31:36Z"));
      expect(run().merged).toEqual([]);
      expect(item("feat/regress")).toMatchObject({ state: "returned", why: "CI failed: Lint" });
    });

    test("same job name in another workflow is a different check", () => {
      work("feat/two", 1);
      rollup(run1("Lint", "FAILURE", "2026-12-01T08:31:36Z"), run1("Lint", "SUCCESS", "2026-12-01T08:31:16Z", { workflowName: "other" }));
      expect(run().merged).toEqual([]);
      expect(item("feat/two")).toMatchObject({ state: "returned" });
    });

    test("a re-run still queued waits instead of returning on the old failure", () => {
      work("feat/queued", 1);
      rollup(run1("Lint", "FAILURE", "2026-12-01T08:31:16Z"), run1("Lint", "", "0001-01-01T00:00:00Z", { status: "QUEUED" }));
      expect(run().merged).toEqual([]);
      expect(item("feat/queued")).toMatchObject({ state: "queued" });
    });

    test("a status context counts by its latest report", () => {
      work("feat/ctx", 1);
      rollup(
        { __typename: "StatusContext", context: "ci/legacy", state: "ERROR", createdAt: "2026-12-01T08:00:00Z" },
        { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS", createdAt: "2026-12-01T09:00:00Z" },
      );
      expect(run().merged).toEqual(["feat/ctx"]);
    });

    test("mergeQueue.ignoreChecks drops a bot check that never finishes", () => {
      config({ mainSession: true, mergeQueue: { ignoreChecks: ["CodeRabbit*"] } });
      work("feat/bot", 1);
      rollup(run1("Lint", "SUCCESS", "2026-12-01T08:31:36Z"), run1("CodeRabbit", "", "2026-12-01T08:31:40Z", { status: "IN_PROGRESS" }));
      expect(run().merged).toEqual(["feat/bot"]);
    });

    test("without ignoreChecks the pending bot check holds the PR", () => {
      work("feat/botwait", 1);
      rollup(run1("Lint", "SUCCESS", "2026-12-01T08:31:36Z"), run1("CodeRabbit", "", "2026-12-01T08:31:40Z", { status: "IN_PROGRESS" }));
      expect(run().merged).toEqual([]);
      expect(item("feat/botwait").state).toBe("queued");
    });

    test("ignoreChecks matches names that contain a slash", () => {
      config({ mainSession: true, mergeQueue: { ignoreChecks: ["chart-lint / *"] } });
      work("feat/slash", 1);
      rollup(run1("Lint", "SUCCESS", "2026-12-01T08:31:36Z"), run1("chart-lint / chart Lint", "", "2026-12-01T08:31:40Z", { status: "IN_PROGRESS" }));
      expect(run().merged).toEqual(["feat/slash"]);
    });

    test("when every check is ignored, a repo that requires checks keeps waiting", () => {
      config({ mainSession: true, mergeQueue: { ignoreChecks: ["*"], requireChecks: true } });
      work("feat/allign", 1);
      rollup(run1("Lint", "SUCCESS", "2026-12-01T08:31:36Z"));
      expect(run().merged).toEqual([]);
      expect(item("feat/allign").state).toBe("queued");
    });
  });

  test("a dirty or unpushed worktree waits for mergeQueue.dirtyGrace, then goes back; it never merges so", () => {
    const wt = work("feat/dirty", 1);
    writeFileSync(join(wt, "wip"), "w\n");
    // Within the grace: waits, nothing goes back, nothing merges.
    let r = run();
    expect(r.merged).toEqual([]);
    expect(r.waiting).toMatchObject([{ branch: "feat/dirty", step: { act: "wait", why: "uncommitted changes in the worktree; waiting" } }]);
    expect(item("feat/dirty")).toMatchObject({ state: "queued" });
    const since = item("feat/dirty").dirty_since;
    expect(since).toBeTruthy();
    expect(run().merged).toEqual([]);
    expect(item("feat/dirty").dirty_since).toBe(since); // counted from the first sight
    // Committed but not pushed: still waits.
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "wip"], wt);
    r = run();
    expect(r.waiting).toMatchObject([{ step: { act: "wait", why: "1 commit(s) not pushed; waiting" } }]);
    // Pushed: settled, the clock is gone, it merges.
    sh(["git", "push", "-q", "origin", "feat/dirty"], wt);
    setFake((s) => void (s.prs![1]!.head = "feat/dirty"));
    expect(run().merged).toEqual(["feat/dirty"]);
    expect(item("feat/dirty").dirty_since).toBeUndefined();

    // Past the grace: back as before.
    const w2 = work("feat/left", 2);
    writeFileSync(join(w2, "wip2"), "w\n");
    run();
    const l = ledger();
    for (const m of l.merges) if (m.branch === "feat/left" && m.state === "queued") m.dirty_since = new Date(Date.now() - 301_000).toISOString();
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    run();
    expect(item("feat/left")).toMatchObject({ state: "returned", why: "uncommitted changes in the worktree: commit and push them" });

    // dirtyGrace 0: back at once.
    config({ mainSession: true, mergeQueue: { dirtyGrace: 0 } });
    sh(["git", "push", "-q", "origin", "main"]);
    const w3 = work("feat/now", 3);
    writeFileSync(join(w3, "wip3"), "w\n");
    run();
    expect(item("feat/now")).toMatchObject({ state: "returned" });
  });

  test("mq add again while in line keeps the request: pushed commits are read, note and post-deploy change", () => {
    const wt = work("feat/again", 1);
    const first = item("feat/again");
    const told = () => fake().sent.filter((m) => m.to === "t1" && m.text.startsWith("[merge request]")).length;
    checks(1, "pending");
    run();
    // A new commit pushed while it waits: no new request needed, the runner reads the PR's new head.
    writeFileSync(join(wt, "more"), "m\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "more"], wt);
    sh(["git", "push", "-q", "origin", "feat/again"], wt);
    const r = json(hwt(["mq", "add", "--pr", "1", "--post-deploy", "check the login page", "polished"], { cwd: wt }));
    expect(r).toMatchObject({ merge: first.id, state: "queued", already_in_line: true, after_deploy: "post-deploy: check the login page" });
    expect(r.note).toContain("commit and push");
    const merges = ledger().merges.filter((m: { branch: string }) => m.branch === "feat/again");
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({ id: first.id, seq: first.seq, note: "polished", post_deploy: ["check the login page"] });
    expect(merges[0].history).toHaveLength(first.history.length);
    expect(told()).toBe(1);
    checks(1, "pass");
    expect(run().merged).toEqual(["feat/again"]);
    expect(originMain("more").out).toBe("m\n");
  });

  test("approval paths and notes wait for the person; approve lets it through", () => {
    const wt = json(hwt(["new", "feat/db", "--no-space"], t1)).path;
    sh(["mkdir", "-p", "db"], wt);
    writeFileSync(join(wt, "db", "s.sql"), "x\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "db"], wt);
    sh(["git", "push", "-q", "-u", "origin", "feat/db"], wt);
    pr(1, "feat/db");
    hwt(["mq", "add", "--pr", "1"], { cwd: wt });
    work("feat/n", 2);
    hwt(["note", "--branch", "feat/n", "--ask-merge", "hold until Friday"], t1);
    const r = run();
    expect(r.merged).toEqual([]);
    expect(item("feat/db")).toMatchObject({ state: "waiting_user" });
    expect(item("feat/n").why).toBe("note: hold until Friday");
    expect(hwt(["inbox"], t1).out).toContain("[merge approval]");
    // Asked once: a second run doesn't ask again.
    run();
    expect(hwt(["inbox"], t1).out.trim().split("\n").filter((x) => x.includes("[merge approval]"))).toHaveLength(2);
    hwt(["mq", "approve", item("feat/db").id], t1);
    expect(run().merged).toEqual(["feat/db"]);
  });

  test("an approval holds for the change it approved: re-queued unchanged it stands, changed it asks again", () => {
    const db = (wt: string, body: string, msg: string) => {
      sh(["mkdir", "-p", "db"], wt);
      writeFileSync(join(wt, "db", "s.sql"), body);
      sh(["git", "add", "."], wt);
      sh(["git", "commit", "-qm", msg], wt);
    };
    const approvals = () => hwt(["inbox"], t1).out.trim().split("\n").filter((x) => x.includes("[merge approval]"));
    const wt = json(hwt(["new", "feat/db", "--no-space"], t1)).path;
    db(wt, "x\n", "db");
    sh(["git", "push", "-q", "-u", "origin", "feat/db"], wt);
    pr(1, "feat/db", "fail");
    hwt(["mq", "add", "--pr", "1"], { cwd: wt });
    // CI fails before anyone is asked: returned, no question.
    run();
    expect(item("feat/db").state).toBe("returned");
    expect(approvals()).toHaveLength(0);
    // Fixed (same change, rewritten), CI passes: now the person is asked, about this change.
    sh(["git", "commit", "-q", "--amend", "-m", "db, fixed"], wt);
    sh(["git", "push", "-q", "-f", "origin", "feat/db"], wt);
    checks(1, "pass");
    hwt(["mq", "add", "--pr", "1"], { cwd: wt });
    run();
    expect(item("feat/db")).toMatchObject({ state: "waiting_user" });
    expect(approvals()).toHaveLength(1);
    const asked = item("feat/db").asked_patch;
    expect(asked).toBeTruthy();
    hwt(["mq", "approve", item("feat/db").id], t1);
    expect(item("feat/db").approved_patch).toBe(asked);
    // Returned anyway (CI rerun failed): the session rewrites its commits (same change) and queues again.
    checks(1, "fail");
    run();
    expect(item("feat/db").state).toBe("returned");
    const first = item("feat/db").id;
    sh(["git", "commit", "-q", "--amend", "-m", "db, reworded"], wt);
    sh(["git", "push", "-q", "-f", "origin", "feat/db"], wt);
    checks(1, "pass");
    hwt(["mq", "add", "--pr", "1"], { cwd: wt });
    expect(item("feat/db").id).not.toBe(first);
    expect(item("feat/db").approved_patch).toBe(asked);
    // The same change: no new question, it merges.
    expect(run().merged).toEqual(["feat/db"]);
    expect(approvals()).toHaveLength(1);

    // Another branch, approved ahead while CI runs (no question yet), then its change grows: asked again.
    const w2 = json(hwt(["new", "feat/db2", "--no-space"], t1)).path;
    db(w2, "y\n", "db2");
    sh(["git", "push", "-q", "-u", "origin", "feat/db2"], w2);
    pr(2, "feat/db2", "pending");
    hwt(["mq", "add", "--pr", "2"], { cwd: w2 });
    run();
    expect(item("feat/db2")).toMatchObject({ state: "queued" });
    expect(item("feat/db2").asked_patch).toBeUndefined();
    expect(approvals()).toHaveLength(1);
    hwt(["mq", "approve", item("feat/db2").id], t1);
    expect(item("feat/db2").approved_patch).toBeTruthy();
    db(w2, "y\nz\n", "db2 more");
    sh(["git", "push", "-q", "origin", "feat/db2"], w2);
    checks(2, "pass");
    expect(run().merged).toEqual([]);
    expect(item("feat/db2")).toMatchObject({ state: "waiting_user" });
    expect(item("feat/db2").why).toStartWith("changed since it was approved; ");
    expect(item("feat/db2").approved).toBeUndefined();
    expect(item("feat/db2").asked_patch).toBeTruthy();
    expect(approvals()).toHaveLength(2);
    hwt(["mq", "approve", item("feat/db2").id], t1);
    expect(item("feat/db2").approved_patch).toBe(item("feat/db2").asked_patch);
    expect(run().merged).toEqual(["feat/db2"]);

    // Approved ahead and unchanged: merges once CI passes, without a question.
    const w3 = json(hwt(["new", "feat/db3", "--no-space"], t1)).path;
    db(w3, "w\n", "db3");
    sh(["git", "push", "-q", "-u", "origin", "feat/db3"], w3);
    pr(3, "feat/db3", "pending");
    hwt(["mq", "add", "--pr", "3"], { cwd: w3 });
    hwt(["mq", "approve", item("feat/db3").id], t1);
    run();
    checks(3, "pass");
    expect(run().merged).toEqual(["feat/db3"]);
    expect(approvals()).toHaveLength(2);
  });

  test("approval is asked only after CI passes: pending waits, failing returns without asking", () => {
    const wt = json(hwt(["new", "feat/db", "--no-space"], t1)).path;
    sh(["mkdir", "-p", "db"], wt);
    writeFileSync(join(wt, "db", "s.sql"), "x\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "db"], wt);
    sh(["git", "push", "-q", "-u", "origin", "feat/db"], wt);
    pr(1, "feat/db", "pending");
    hwt(["mq", "add", "--pr", "1"], { cwd: wt });
    const r = run();
    expect(item("feat/db")).toMatchObject({ state: "queued" });
    expect(r.waiting).toMatchObject([{ branch: "feat/db", step: { act: "wait", why: "CI running" } }]);
    expect(hwt(["inbox"], t1).out).not.toContain("[merge approval]");
    checks(1, "fail");
    run();
    expect(item("feat/db")).toMatchObject({ state: "returned", why: "CI failed: ci" });
    expect(hwt(["inbox"], t1).out).not.toContain("[merge approval]");
  });

  test("a branch note holds the merge only with --ask-merge; one from before 0.4.11 (no ask_merge) still holds", () => {
    work("feat/fyi", 1);
    hwt(["note", "--branch", "feat/fyi", "uses the new API"], t1);
    expect(run().merged).toEqual(["feat/fyi"]);
    work("feat/old", 2);
    const l = ledger();
    l.notes.push({ at: "2026-01-01T10:00:00+0900", owner: null, branch: "feat/old", text: "the person merges this one" });
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    expect(run().merged).toEqual([]);
    expect(item("feat/old")).toMatchObject({ state: "waiting_user", why: "note: the person merges this one" });
  });

  test("mq approve takes several ids, or --all-waiting (mine only); one result per item", () => {
    const ask = (branch: string, n: number, as: { env: Record<string, string> }) => {
      const wt = json(hwt(["new", branch, "--no-space"], as)).path;
      writeFileSync(join(wt, `${branch.replace("/", "-")}.txt`), "x\n");
      sh(["git", "add", "."], wt);
      sh(["git", "commit", "-qm", branch], wt);
      sh(["git", "push", "-q", "-u", "origin", branch], wt);
      pr(n, branch);
      hwt(["note", "--branch", branch, "--ask-merge", "ask me"], as);
      hwt(["mq", "add", "--pr", String(n)], { cwd: wt });
    };
    const t2 = { env: { HC_TERMINAL_ID: "t2" } };
    hwt(["claim"], t2);
    ask("feat/a", 1, t1);
    ask("feat/b", 2, t1);
    ask("feat/c", 3, t1);
    ask("feat/other", 4, t2);
    run();
    for (const b of ["feat/a", "feat/b", "feat/c", "feat/other"]) expect(item(b).state).toBe("waiting_user");
    const two = hwt(["mq", "approve", item("feat/a").id, item("feat/b").id, "M0"], t1);
    expect(two.code).toBe(1);
    const o = json(two);
    expect(o.results).toMatchObject([
      { id: item("feat/a").id, branch: "feat/a", state: "queued", approved: true },
      { id: item("feat/b").id, branch: "feat/b", state: "queued", approved: true },
      { id: "M0", error: "no merge request M0" },
    ]);
    expect(o.approved_count).toBe(2);
    const all = json(hwt(["mq", "approve", "--all-waiting"], t1));
    // feat/c's --ask-merge note comes back with it.
    expect(all.results).toEqual([{ id: item("feat/c").id, branch: "feat/c", state: "queued", approved: true, related_notes: [{ n: 3, text: "ask me" }] }]);
    expect(item("feat/other")).toMatchObject({ state: "waiting_user" });
    expect(json(hwt(["mq", "approve", "--all-waiting"], t1)).results).toEqual([]);
  });

  test("mergeApproval.ignore: matching files don't count toward maxLines; paths still apply", () => {
    config({ mainSession: true, mergeApproval: { maxLines: 5, paths: ["db/**"], ignore: ["**/*.test.ts", "*.lock", "db/big.sql"] } });
    sh(["git", "push", "-q", "origin", "main"]);
    const many = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n") + "\n";
    const wt = json(hwt(["new", "feat/ign", "--no-space"], t1)).path;
    sh(["mkdir", "-p", "src/deep"], wt);
    writeFileSync(join(wt, "src", "deep", "x.test.ts"), many);
    writeFileSync(join(wt, "src", "deep", "bun.lock"), many);
    writeFileSync(join(wt, "small.ts"), "a\nb\n");
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "ign"], wt);
    const c = (branch: string) => json(hwt(["mq", "ls", "--all"], t1)).find((x: { branch: string }) => x.branch === branch).checks;
    sh(["git", "push", "-q", "-u", "origin", "feat/ign"], wt);
    pr(1, "feat/ign");
    hwt(["mq", "add", "--pr", "1"], { cwd: wt });
    expect(c("feat/ign")).toMatchObject({ lines: 2, approval: "auto" });
    // Not ignored: over maxLines.
    writeFileSync(join(wt, "big.ts"), many);
    sh(["git", "add", "."], wt);
    sh(["git", "commit", "-qm", "big"], wt);
    sh(["git", "push", "-q", "origin", "feat/ign"], wt);
    expect(c("feat/ign")).toMatchObject({ lines: 22, approval: "user", approval_why: ["22 lines > 5"] });
    // An ignored file under an approval path: no lines, but the path still asks.
    const w2 = json(hwt(["new", "feat/ign2", "--no-space"], t1)).path;
    sh(["mkdir", "-p", "db"], w2);
    writeFileSync(join(w2, "db", "big.sql"), many);
    sh(["git", "add", "."], w2);
    sh(["git", "commit", "-qm", "db"], w2);
    sh(["git", "push", "-q", "-u", "origin", "feat/ign2"], w2);
    pr(2, "feat/ign2");
    hwt(["mq", "add", "--pr", "2"], { cwd: w2 });
    expect(c("feat/ign2")).toMatchObject({ lines: 0, approval: "user", approval_why: ["db/**: db/big.sql"] });
  });

  test("a failed deploy check: failed, the worktree stays, the log goes back", () => {
    config({ mainSession: true, mergeQueue: { verify: "echo boom; exit 3" } });
    sh(["git", "push", "-q", "origin", "main"]);
    const wt = work("feat/v", 1);
    const r = run();
    expect(r.merged).toEqual(["feat/v"]);
    expect(item("feat/v")).toMatchObject({ state: "failed", why: "deploy check failed (exit 3)" });
    expect(existsSync(wt)).toBe(true);
    // The main's log has one line; the full log is for the working session.
    const log = hwt(["inbox", "--log"], t1).out;
    expect(log).toContain("[deploy failed]");
    expect(log).not.toContain("boom");
    expect(hwt(["inbox"], t1).out).toBe("");
  });

  test("after: waits for another branch; one runner at a time; moves are checked", () => {
    work("feat/a", 1);
    checks(1, "pending");
    const wb = json(hwt(["new", "feat/b", "--no-space"], t1)).path;
    writeFileSync(join(wb, "b"), "b\n");
    sh(["git", "add", "."], wb);
    sh(["git", "commit", "-qm", "b"], wb);
    sh(["git", "push", "-q", "-u", "origin", "feat/b"], wb);
    pr(2, "feat/b");
    hwt(["mq", "add", "--pr", "2", "--after", "feat/a"], { cwd: wb });
    const dry = json(hwt(["mq", "run", "--dry-run"]));
    expect(dry.waiting.map((w: { branch: string; step: { act: string } }) => [w.branch, w.step.act])).toEqual([["feat/a", "wait"], ["feat/b", "blocked"]]);
    expect(dry.events).toEqual([]);
    checks(1, "pass");
    expect(run().merged).toEqual(["feat/a"]);
    expect(item("feat/b")).toMatchObject({ state: "updating" });
    // Another merge lands while b waits: b is updated again, and that shows in its history.
    const wc = work("feat/c", 3);
    void wc;
    expect(run().merged).toEqual(["feat/c"]);
    expect(item("feat/b")).toMatchObject({ state: "updating", updates: 2 });
    expect(item("feat/b").history.filter((h: { to: string }) => h.to === "updating")).toHaveLength(2);
    checks(2, "pass");
    expect(run().merged).toEqual(["feat/b"]);
    // A live runner holds the lease: a second one refuses.
    setFake(() => {});
    const l = ledger();
    l.mq.lease = { holder: "other", pid: process.pid, host: require("node:os").hostname(), since: "now", beat: Date.now() };
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const busy = hwt(["mq", "run"], t1);
    expect(busy.code).toBe(1);
    expect(busy.err).toContain("already running (other");
    // done is final; --force is a person's override.
    const id = item("feat/a").id;
    expect(hwt(["mq", "set", id, "queued"]).err).toContain("done → queued is not allowed");
    expect(hwt(["mq", "set", id, "queued", "--force"]).code).toBe(0);
  });

  test("with CI workflows, a PR whose checks haven't shown up yet waits", () => {
    sh(["mkdir", "-p", ".github/workflows"]);
    writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "on: push\n");
    sh(["git", "add", "-A"]);
    sh(["git", "commit", "-qm", "ci"]);
    sh(["git", "push", "-q", "origin", "main"]);
    work("feat/n", 1);
    checks(1, "none");
    const r = run();
    expect(r.merged).toEqual([]);
    expect(r.waiting[0]).toMatchObject({ branch: "feat/n", step: { act: "wait", why: "no CI checks reported yet" } });
    // Once CI shows up and passes, it merges.
    checks(1, "pass");
    expect(run().merged).toEqual(["feat/n"]);
  });

  test("a working session can't run the queue", () => {
    const wt = work("feat/w", 1);
    expect(hwt(["mq", "run"], { cwd: wt }).err).toContain("main session's");
  });
});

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

describe("peek: another session's screen without its input box", () => {
  const screen = (name: string) => readFileSync(join(import.meta.dir, "fixtures", "screens", `${name}.txt`), "utf8");
  const peek = (name: string, agent: string | null = "claude-code", max = 40) => {
    const p = peekScreen(screen(name), agent, max);
    if (!p.ok) throw new Error(p.reason);
    return p;
  };
  const noDraft = (lines: string[]) => {
    const all = lines.join("\n");
    expect(all).not.toContain("placeholder");
    expect(all).not.toMatch(/^─{20,}$/m);
  };

  test("a multi-line draft is cut with the box, the status line and the hint above it", () => {
    const p = peek("claude-draft");
    expect(p.cut).toBe("input-box");
    noDraft(p.lines);
    expect(p.lines.at(-1)).toContain("Sautéed for 2s");
    expect(p.lines.join("\n")).toContain("4. The water collects");
    expect(p.lines.join("\n")).not.toContain("ctrl+g to edit in Vim");
    expect(p.lines.join("\n")).not.toContain("auto mode on");
    // blank lines squeezed: no two in a row
    expect(p.lines.join("\n")).not.toContain("\n\n\n");
  });

  test("an empty box: only the screen above it", () => {
    const p = peek("claude-empty");
    expect(p.cut).toBe("input-box");
    expect(p.lines.join("\n")).not.toContain("Try ");
    expect(p.lines.at(-1)).toContain("/tmp/demo");
  });

  test("a permission prompt or a question: the dialog goes, with what was typed in it", () => {
    const perm = peek("claude-permission");
    expect(perm.cut).toBe("dialog");
    expect(perm.lines.join("\n")).not.toContain("Do you want to proceed");
    expect(perm.lines.at(-1)).toContain("touch made-up-file.txt");
    const q = peek("claude-question");
    expect(q.cut).toBe("dialog");
    noDraft(q.lines);
    expect(q.lines.at(-1)).toContain("AskUserQuestion");
    const trust = peek("claude-trust");
    expect(trust.cut).toBe("dialog");
    expect(trust.lines).toEqual([]);
  });

  test("scrolled history: the last N lines above the box, old prompts kept", () => {
    const p = peek("claude-scrolled-draft", "claude-code", 10);
    expect(p.lines).toHaveLength(10);
    noDraft(p.lines);
    expect(p.lines.join("\n")).toContain("Declined to answer");
    const all = peek("claude-scrolled-draft", "claude-code", 500).lines.join("\n");
    expect(all).toContain("1 Zorplum");
    expect(all).toContain("Print the numbers 1 to 160");
    noDraft(all.split("\n"));
  });

  test("bash mode's ! box and codex's › prompt are cut too", () => {
    const b = peek("claude-bash-mode");
    expect(b.cut).toBe("input-box");
    noDraft(b.lines);
    expect(b.lines.at(-1)).toBe("✻ Baked for 3s");
    const c = peek("codex-draft", "codex");
    expect(c.cut).toBe("prompt");
    noDraft(c.lines);
    expect(c.lines.join("\n")).toContain("Worked for 12s");
    expect(c.lines.join("\n")).toContain("Explain what the build script does");
  });

  test("an agent screen with no box it can find shows nothing; a shell shows everything", () => {
    const text = "some output\nplaceholder typed text with no box\n";
    const p = peekScreen(text, "claude-code");
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.reason).toContain("nothing is shown");
    expect(peekScreen(text, null)).toMatchObject({ ok: true, cut: "none", lines: ["some output", "placeholder typed text with no box"] });
  });

  test("hc read in command position is found, wherever it hides; mentions of it are not", () => {
    const t = (c: string) => hcReads(c).map((r) => r.target);
    expect(t("timeout 30 hc read t17q | tail -30")).toEqual(["t17q"]);
    expect(t("hc read --lines 50 t3")).toEqual(["t3"]);
    expect(t("hc --json read t3 && echo ok")).toEqual(["t3"]);
    expect(t("/opt/bin/hc read worker-1")).toEqual(["worker-1"]);
    expect(t('bash -c "hc read t9"')).toEqual(["t9"]);
    expect(t("echo $(hc read t8 | head)")).toEqual(["t8"]);
    expect(t("for x in a; do hc read $x; done")).toEqual([null]);
    expect(t("hc ls | xargs hc read")).toEqual([null]);
    expect(t("hc read")).toEqual([null]);
    expect(t('grep -n "hc read" src')).toEqual([]);
    expect(t("hc read --help")).toEqual([]);
    expect(t("hwt peek t17q")).toEqual([]);
    expect(t("git commit -m 'use hwt peek, not hc read t1'")).toEqual([]);
  });

  const addTerminal = (address: string, agent: string | null, screenName: string | null, extra: object = {}) => {
    const s = fake();
    s.terminals.push({
      // Like the real hc: agent is the program's name for every terminal, status only for coding agents.
      address, name: null, agent, status: /claude|codex/.test(agent ?? "") ? "done" : (null as unknown as string), state: "live", cwd: repo, labels: {}, parent: null, created_ms: 1,
      screen: screenName ? screen(screenName) : undefined, ...extra,
    });
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  };

  test("hwt peek <terminal|worktree>: text without the box, --json, refuses an unreadable box", () => {
    addTerminal("t5", "claude-code", "claude-draft");
    const r = hwt(["peek", "t5", "--lines", "3"]);
    expect(r.code).toBe(0);
    expect(r.out.trimEnd().split("\n")).toHaveLength(3);
    expect(r.out).toContain("Sautéed");
    expect(r.out).not.toContain("placeholder");
    expect(r.err).toContain("input box and below hidden");
    expect(fake().calls.find((c) => c.cmd === "hc read")?.arg).toMatchObject({ terminal: "t5", lines: "3" });
    const j = json(hwt(["peek", "t5", "--json"]));
    expect(j).toMatchObject({ terminal: "t5", agent: "claude-code", cut: "input-box" });
    expect(JSON.stringify(j)).not.toContain("placeholder");
    // by worktree: its live agent
    expect(hwt(["new", "feat/p", "--no-space"]).code).toBe(0);
    const s = fake();
    s.terminals.push({ address: "t6", name: null, agent: "claude-code", status: "working", state: "live", cwd: join(dir, "wts", "repo", "feat-p"), labels: {}, parent: null, created_ms: 1, screen: screen("claude-permission") });
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
    const w = hwt(["peek", "feat-p"]);
    expect(w.code).toBe(0);
    expect(w.err).toContain("t6 (feat-p)");
    expect(w.err).toContain("a dialog is open");
    expect(w.out).not.toContain("Do you want to proceed");
    addTerminal("t7", "claude-code", null, { screen: "output\nplaceholder draft, no box\n" });
    const bad = hwt(["peek", "t7"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toBe("");
    expect(bad.err).toContain("nothing is shown");
    expect(hwt(["peek", "nope"]).code).toBe(1);
    // a shell terminal is shown whole
    addTerminal("t9", "zsh", null, { screen: "$ bun test\n 12 pass\n" });
    const sh9 = hwt(["peek", "t9"]);
    expect(sh9.out).toBe("$ bun test\n 12 pass\n");
    expect(sh9.err).toContain("not an agent");
  });

  test("hook pre-tool-use: denies hc read of an agent terminal (another's or its own), allows a shell's", () => {
    addTerminal("t5", "claude-code", "claude-draft");
    addTerminal("t6", "zsh", null, { name: "dev-server" });
    addTerminal("t8", "claude", null, { state: "finished" });
    const hook = (command: string, tool = "Bash", e: Record<string, string> = {}) =>
      hwt(["hook", "pre-tool-use"], { stdin: JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: repo }), env: e });
    const deny = (r: { out: string; code: number | null }) => {
      expect(r.code).toBe(0);
      const v = JSON.parse(r.out).hookSpecificOutput;
      expect(v).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
      return v.permissionDecisionReason as string;
    };
    expect(deny(hook("timeout 30 hc read t5 | tail -30"))).toContain("hwt peek t5");
    expect(deny(hook("hc read t5", "Bash", { HC_TERMINAL_ID: "t5" }))).toContain("this session's own terminal");
    expect(deny(hook("hc read $T"))).toContain("hwt peek <worktree|terminal>");
    expect(deny(hook("hc read t99"))).toContain("can't tell whether t99");
    expect(deny(hook("hc read t8"))).toContain("t8 runs claude"); // a finished agent: no status, still its name
    expect(deny(hook("hc read dev-server; hc read t5"))).toContain("t5 runs claude-code");
    for (const ok of [hook("hc read dev-server --lines 20"), hook("hc read t6"), hook('grep "hc read t5" notes'), hook("hc read t5", "Read"), hook("hwt peek t5")]) {
      expect(ok.code).toBe(0);
      expect(ok.out).toBe("");
    }
    // Broken input or no hc: let it through.
    expect(hwt(["hook", "pre-tool-use"], { stdin: "{ not json" })).toMatchObject({ code: 0, out: "" });
    const noHc = hwt(["hook", "pre-tool-use"], {
      stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "hc read t5" } }),
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(noHc).toMatchObject({ out: "" });
  });
});

describe("ledger stays true", () => {
  const status = () => json(hwt(["status"]));
  const briefOf = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);
  const setFakePrs = (prs: Record<string, FakePr>) => {
    const s = fake();
    s.prs = prs;
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  };
  /** A running task on a new worktree. */
  const started = (branch: string, title = branch) => {
    const id = json(hwt(["task", "add", title])).task;
    const wt = json(hwt(["new", branch, "--no-space", "--task-id", id])).path;
    return { id, wt };
  };

  test("rm without --task leaves the task running and says so; status and the briefing list it in ledger_drift", () => {
    config({ mainSession: true });
    const { id } = started("chore/header");
    const r = json(hwt(["rm", "chore/header", "-D"]));
    expect(r.tasks_running).toEqual([id]);
    expect(r.hint).toContain(`hwt task done|drop ${id}`);
    const d = status().ledger_drift;
    expect(d).toEqual([expect.objectContaining({ kind: "task_without_worktree", task: id, branch: "chore/header" })]);
    expect(d[0].fix).toContain(`hwt task drop ${id}`);
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    const b = briefOf(out);
    expect(b.ledger_drift[0].task).toBe(id);
    expect(Object.keys(b).indexOf("ledger_drift")).toBeLessThan(Object.keys(b).indexOf("tasks"));
    hwt(["task", "done", id, "--why", "merged by hand"]);
    expect(status().ledger_drift).toBeUndefined();
  });

  test("rm --task done|drop closes the branch's task; a worktree deleted by hand is drift until hwt rm", () => {
    config({ mainSession: true });
    const a = started("feat/a");
    const b = started("feat/b");
    expect(json(hwt(["rm", "feat/a", "-D", "--task", "drop"])).tasks_closed).toEqual([a.id]);
    expect(hwt(["rm", "feat/b", "--task", "maybe"]).code).toBe(1);
    const task = (id: string) => ledger().tasks.find((t: { id: string }) => t.id === id);
    expect(task(a.id).state).toBe("dropped");
    rmSync(b.wt, { recursive: true, force: true });
    expect(status().ledger_drift).toEqual([expect.objectContaining({ kind: "worktree_gone", branch: "feat/b" })]);
    expect(json(hwt(["rm", "feat/b", "--task", "done"])).tasks_closed).toEqual([b.id]);
    expect(task(b.id).state).toBe("done");
    expect(status().ledger_drift).toBeUndefined();
  });

  test("holdOver: --until merged, reviewed or a date ends a hold; a hold with no date comes up after the days", () => {
    const now = Date.parse("2026-12-12T12:00:00+0900");
    const w = (x: object) => ({ path: "/w", terminal: null, name: null, session: null, created: "2026-12-01T10:00:00+0900", state: "active" as const, hold: "the person reads it", hold_at: "2026-12-10T10:00:00+0900", ...x });
    const l = { mains: {}, notes: [], worktrees: {}, merges: [] as any[] };
    const c = { ledger: l, days: 7, now };
    expect(holdOver("b", w({}), c)).toBeNull();
    expect(holdOver("b", w({ hold_at: undefined }), c)).toContain("held 11 days (since 2026-12-01, no --until)");
    expect(holdOver("b", w({ hold_at: "2026-12-01T10:00:00+0900" }), { ...c, days: 0 })).toBeNull();
    expect(holdOver("b", w({ hold_until: "merged" }), c)).toBeNull();
    l.merges.push({ branch: "b", pr: 7, state: "cleaning" });
    expect(holdOver("b", w({ hold_until: "merged" }), c)).toBe("held until merged, and PR #7 merged");
    expect(holdOver("x", w({ hold_until: "merged", pr_merged: 9 }), c)).toBe("held until merged, and PR #9 merged");
    expect(holdOver("b", w({ hold_until: "reviewed" }), { ...c, reviewed: () => false })).toBeNull();
    expect(holdOver("b", w({ hold_until: "reviewed" }), { ...c, reviewed: (_b, since) => since === "2026-12-10T10:00:00+0900" })).toContain("reviewed");
    expect(holdOver("b", w({ hold_until: "2026-12-12" }), c)).toBe("held until 2026-12-12");
    // A date outlasts the default days.
    expect(holdOver("b", w({ hold_until: "2026-12-31", hold_at: "2026-11-01T10:00:00+0900" }), c)).toBeNull();
    // Merged or reviewed not met: still asked after the days.
    expect(holdOver("b", w({ hold_until: "reviewed", hold_at: "2026-12-01T10:00:00+0900" }), c)).toContain("until reviewed");
    expect(parseUntil(" merged ")).toBe("merged");
    expect(parseUntil("3d", new Date(now))).toBe("2026-12-15");
    expect(parseUntil("2027-01-05")).toBe("2027-01-05");
  });

  test("hold --until: an over hold is hold_over in status and the briefing, with a one-line question for the person", () => {
    config({ mainSession: true });
    const wt = json(hwt(["new", "docs/r", "--no-space", "--hold", "the person reads the research", "--until", "reviewed"])).path;
    expect(ledger().worktrees["docs/r"]).toMatchObject({ hold: "the person reads the research", hold_until: "reviewed", hold_at: expect.any(String) });
    expect(hwt(["new", "docs/x", "--no-space", "--until", "merged"]).code).toBe(1);
    expect(hwt(["hold", "docs-r", "x", "--until", "someday"]).err).toContain("--until takes");
    expect(hwt(["hold", "--release", "docs-r", "--until", "merged"]).code).toBe(1);
    expect(status().ledger_drift).toBeUndefined();
    expect(status().worktrees.find((w: { branch: string }) => w.branch === "docs/r").ledger).toMatchObject({ hold_until: "reviewed" });
    // Its session reports; once the main handled it, the hold is over.
    const id = json(hwt(["tell", "[done] research written up"], { cwd: wt })).id;
    expect(status().ledger_drift).toBeUndefined();
    hwt(["ack", id]);
    const d = status().ledger_drift;
    expect(d).toEqual([expect.objectContaining({ kind: "hold_over", branch: "docs/r", hold: "the person reads the research" })]);
    expect(d[0].fix).toContain("ask the person in one line whether docs-r can go");
    expect(d[0].fix).toContain("hwt rm --release-hold -D --kill-agents docs-r");
    const b = briefOf(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.ledger_drift[0]).toMatchObject({ kind: "hold_over", branch: "docs/r" });
    // The person wants it a while longer: holding again starts anew.
    const h = json(hwt(["hold", "docs-r", "until the demo", "--until", "2099-01-01"]));
    expect(h).toMatchObject({ until: "2099-01-01" });
    expect(h.hint).toBeUndefined();
    expect(status().ledger_drift).toBeUndefined();
    expect(json(hwt(["hold", "docs-r", "no end"])).hint).toContain("after 7 days");
    expect(ledger().worktrees["docs/r"].hold_until).toBeUndefined();
    // A past date, or no date and older than holds.askAfterDays.
    hwt(["hold", "docs-r", "until then", "--until", "2020-01-01"]);
    expect(status().ledger_drift[0].why).toBe("held until 2020-01-01");
    hwt(["hold", "docs-r", "kept"]);
    const l = ledger();
    l.worktrees["docs/r"].hold_at = "2020-01-01T00:00:00+0900";
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    expect(status().ledger_drift[0].why).toContain("no --until");
    config({ mainSession: true, holds: { askAfterDays: 0 } });
    expect(status().ledger_drift).toBeUndefined();
    const r = json(hwt(["hold", "--release", "docs-r"]));
    expect(r.released).toMatchObject({ hold: "kept" });
    expect(ledger().worktrees["docs/r"].hold_at).toBeUndefined();
  });

  test("a still-talking hold: only a date fits; when over, the fix asks for the person's words", () => {
    config({ mainSession: true });
    json(hwt(["new", "feat/st", "--no-space"]));
    const l = ledger();
    Object.assign(l.worktrees["feat/st"], { hold: "still talking after the merge (turn 4→6)", hold_talk: { terminal: "tw", turn: 6, working: false, at: "2020-01-01T00:00:00+0900" } });
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const d = status().ledger_drift;
    expect(d).toEqual([expect.objectContaining({ kind: "hold_over", branch: "feat/st" })]);
    expect(d[0].fix).toContain('hwt rm --release-hold --person-said-done "<their words>" -D --kill-agents feat-st');
    expect(hwt(["hold", "feat-st", "still talking", "--until", "merged"]).err).toContain("Give a date");
    expect(hwt(["hold", "feat-st", "still talking after the merge (turn 4→6)", "--until", "2099-01-01"]).code).toBe(0);
    expect(ledger().worktrees["feat/st"]).toMatchObject({ hold_until: "2099-01-01", hold_talk: { terminal: "tw" } });
    expect(status().ledger_drift).toBeUndefined();
  });

  test("hwt sync: a PR merged outside the queue closes its task and marks its open worktree; a closed PR is drift", () => {
    config({ mainSession: true });
    const m = started("feat/merged");
    const c = started("feat/closed");
    const o = started("feat/open");
    setFakePrs({
      "5": { head: "feat/merged", base: "main", state: "MERGED", checks: "pass" },
      "6": { head: "feat/closed", base: "main", state: "CLOSED", checks: "pass" },
      "7": { head: "feat/open", base: "main", state: "OPEN", checks: "pass" },
    });
    const r = json(hwt(["sync"]));
    expect(r.tasks_done).toEqual([{ id: m.id, branch: "feat/merged", pr: 5 }]);
    expect(r.prs_closed).toEqual([{ id: c.id, branch: "feat/closed", pr: 6 }]);
    expect(r.worktrees_merged).toEqual([{ branch: "feat/merged", pr: 5 }]);
    const task = (id: string) => ledger().tasks.find((t: { id: string }) => t.id === id);
    expect(task(m.id)).toMatchObject({ state: "done", why: "PR #5 merged outside the line (hwt sync)" });
    expect(task(o.id).state).toBe("running");
    const kinds = status().ledger_drift.map((d: { kind: string; branch: string }) => [d.kind, d.branch]);
    expect(kinds).toEqual([["task_pr_closed", "feat/closed"], ["worktree_merged", "feat/merged"]]);
    expect(ledger().synced).toBeString();
    // It never removes a worktree or drops a task by itself.
    expect(existsSync(m.wt)).toBe(true);
    expect(task(c.id).state).toBe("running");
  });

  test("notes that name a task id or a worktree folder are over when those are; a --keep note stays and is drift", () => {
    config({ mainSession: true, notes: { hideAfterDays: 14 } });
    const t = started("research/global-market");
    hwt(["note", "--keep", `order: ${t.id} goes first`]);
    hwt(["note", "the person reads research-global-market before deciding"]);
    hwt(["note", "standing rule with no refs"]);
    hwt(["note", "--keep", "--branch", "research/global-market", "a rule that came from this branch"]);
    expect(status().notes).toHaveLength(4);
    hwt(["rm", "research/global-market", "-D", "--task", "done"]);
    // A month later: --keep notes are never hidden for being over or old.
    const l = ledger();
    for (const n of l.notes) n.at = "2026-01-01T10:00:00+0900";
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const st = status();
    expect(st.notes.map((n: { text: string }) => n.text)).toEqual([`order: ${t.id} goes first`, "a rule that came from this branch"]);
    expect(st.notes_hidden_by).toEqual({ done: 1, old: 1, replaced: 0 });
    // They still go to every start, flagged so the main asks whether they hold.
    const d = st.ledger_drift.filter((x: { kind: string }) => x.kind === "keep_note_over");
    expect(d.map((x: { note: number }) => x.note)).toEqual([1, 4]);
    expect(d[0].fix).toContain("hwt note --drop 1");
    const b = briefOf(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.notes).toEqual([`order: ${t.id} goes first`, "a rule that came from this branch"]);
    // Only --replaces or --drop takes a --keep note out.
    hwt(["note", "--replaces", "1", "--keep", "new order"]);
    expect(status().notes.map((n: { text: string }) => n.text)).toEqual(["a rule that came from this branch", "new order"]);
  });

  test("every --keep note goes into the briefing, whatever else has to give; too many warns at hwt note --keep", () => {
    config({ mainSession: true });
    hwt(["note", "seed"]);
    const l = ledger();
    const now = Date.now();
    l.notes = [
      ...Array.from({ length: 300 }, (_, i) => ({ at: new Date(now - (400 - i) * 60_000).toISOString(), owner: null, branch: null, text: `plain ${i} ${"p".repeat(80)}` })),
      ...Array.from({ length: 12 }, (_, i) => ({ at: new Date(now - (900 - i) * 60_000).toISOString(), owner: null, branch: null, text: `rule ${i} ${"k".repeat(380)}`, keep: true })),
    ];
    l.tasks = Array.from({ length: 80 }, (_, i) => ({
      id: `T${i}`, title: `task ${i} ${"z".repeat(80)}`, detail: "", touches: [], from: "user", owner: null,
      added: new Date().toISOString(), state: "queued", decision: null, why: null, branch: null,
    }));
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    expect(out.length).toBeLessThanOrEqual(9000);
    const b = briefOf(out);
    // All twelve, whole (none cut).
    expect(b.notes.filter((t: string) => t.startsWith("rule "))).toEqual(Array.from({ length: 12 }, (_, i) => `rule ${i} ${"k".repeat(380)}`));
    expect(b.tasks_omitted).toBeGreaterThan(0);
    expect(b.notes_omitted).toBeGreaterThan(0);
    const w = json(hwt(["note", "--keep", `rule 12 ${"k".repeat(1200)}`]));
    expect(w.warning).toContain("--keep notes");
    expect(json(hwt(["note", "plain one more"])).warning).toBeUndefined();
  });

  test("note --replaces hides the old note (not deleted); a note like an earlier one lists it as similar", () => {
    config({ mainSession: true });
    hwt(["note", "사용자 결정(12-05): 하단 탭 순서 = 홈 · 포트폴리오 · 리밸런싱 · 계좌"]);
    hwt(["note", "사용자 결정(12-05): 배포는 금요일에 하지 않는다"]);
    const like = json(hwt(["note", "사용자 결정(12-09): 하단 탭 순서 = 홈 · 자산 · 포트폴리오 · 리밸런싱"]));
    expect(like.similar.map((x: { n: number }) => x.n)).toEqual([1]);
    expect(like.hint).toContain("--replaces");
    expect(json(hwt(["note", "사용자 결정(12-09): iOS 최소 버전은 16.2"])).similar).toBeUndefined();
    const r = json(hwt(["note", "--replaces", "2", "사용자 결정(12-09): 배포는 금요일에도 한다"]));
    expect(r.replaced.text).toContain("금요일에 하지 않는다");
    const st = status();
    expect(st.notes.map((n: { n: number }) => n.n)).toEqual([1, 3, 4, 5]);
    expect(st.notes_hidden_by.replaced).toBe(1);
    expect(json(hwt(["note", "ls", "--all"])).notes).toHaveLength(5);
    expect(ledger().notes[1].replaced).toBe(ledger().notes[4].at);
    expect(hwt(["note", "--replaces", "9", "x"]).code).toBe(1);
  });

  test("hwt new and task decide bring the notes about the branch and task; note ls --grep finds the rest", () => {
    config({ mainSession: true });
    const id = json(hwt(["task", "add", "rebalancing cards"])).task;
    hwt(["note", `${id} waits for the design review`]);
    hwt(["note", "feat/cards uses the SEED card"]);
    hwt(["note", "deploys never on Friday"]);
    const d = json(hwt(["task", "decide", id, "after:feat/cards", "--why", "same screen"]));
    expect(d.related_notes.map((x: { n: number }) => x.n)).toEqual([1, 2]);
    const n = json(hwt(["new", "feat/cards", "--no-space", "--task-id", id]));
    expect(n.related_notes.map((x: { text: string }) => x.text)).toEqual([`${id} waits for the design review`, "feat/cards uses the SEED card"]);
    expect(json(hwt(["new", "feat/other", "--no-space"])).related_notes).toBeUndefined();
    expect(json(hwt(["note", "ls", "--grep", "friday"])).notes.map((x: { n: number }) => x.n)).toEqual([3]);
  });

  test("the briefing asks for a review when more than 30 notes show", () => {
    config({ mainSession: true });
    hwt(["note", "seed"]);
    const l = ledger();
    l.notes = Array.from({ length: 31 }, (_, i) => ({ at: new Date().toISOString(), owner: null, branch: null, text: `n${i}` }));
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const b = briefOf(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.notes_hint).toContain("--replaces");
    // Only the five newest: the rest are read when needed.
    expect(b.notes).toEqual(["n30", "n29", "n28", "n27", "n26"]);
    expect(b.notes_omitted).toBe(26);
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

describe("facts: what a working session did outside its branch, or settled with the person", () => {
  const terminal = (address: string, cwd: string) => {
    const s = fake();
    s.terminals.push({ address, name: null, agent: "claude-code", status: "done", state: "live", cwd, labels: {}, parent: null, created_ms: 1 });
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  };
  const as = (t: string) => ({ env: { HC_TERMINAL_ID: t } });
  const ls = (...a: string[]) => json(hwt(["fact", "ls", ...a])).facts;
  const briefOf = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);

  test("a working session writes one without waking anyone; it stays after the worktree is merged and removed", () => {
    config({ mainSession: true });
    const id = json(hwt(["task", "add", "google login"])).task;
    const wt = json(hwt(["new", "feat/oauth", "--no-space", "--task-id", id])).path;
    const r = hwt(["fact", "made Google OAuth clients (web, android, ios); ids in 1Password 'seedbook google'"], { cwd: wt });
    expect(r.code).toBe(0);
    expect(json(r).fact).toMatchObject({ branch: "feat/oauth", worktree: "feat-oauth", task: id, by: "worktree" });
    // Not a report: no message, nothing in the inbox.
    expect(fake().sent).toEqual([]);
    expect(hwt(["inbox"]).out).toBe("");
    expect(ls()).toHaveLength(1);
    expect(ls("--grep", "oauth")[0]).toMatchObject({ worktree: "feat-oauth", task: id, by: "worktree" });
    expect(ls("--grep", "SHA-1")).toEqual([]);
    // A working session writes only about its own worktree; a main has to say which.
    hwt(["new", "feat/other", "--no-space"]);
    expect(hwt(["fact", "--worktree", "feat/other", "x"], { cwd: wt }).code).toBe(1);
    expect(hwt(["fact", "something"]).err).toContain("--worktree");
    expect(hwt(["rm", "feat/oauth", "-D", "--task", "done"]).code).toBe(0);
    // Gone from the disk, still answerable; a main can still add to it.
    expect(ls("--worktree", "feat-oauth")).toHaveLength(1);
    const m = json(hwt(["fact", "--worktree", "feat-oauth", "the person says the SHA-1 was registered yesterday"]));
    expect(m.fact).toMatchObject({ branch: "feat/oauth", by: "main" });
    expect(ls("--worktree", "feat/oauth").map((f: { by: string }) => f.by)).toEqual(["worktree", "main"]);
    expect(ls("--grep", "sha-1")).toHaveLength(1);
    expect(hwt(["fact", "--worktree", "feat/nope", "x"]).code).toBe(1);
  });

  test("each main sees its worktrees' facts; --all every main's", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    terminal("t2", repo);
    hwt(["claim"], as("t1"));
    hwt(["claim"], as("t2"));
    const a = json(hwt(["new", "feat/a", "--no-space"], as("t1"))).path;
    const b = json(hwt(["new", "feat/b", "--no-space"], as("t2"))).path;
    hwt(["fact", "a did it"], { cwd: a });
    hwt(["fact", "b did it"], { cwd: b });
    const mine = json(hwt(["fact", "ls"], as("t1")));
    expect(mine.facts.map((f: { text: string }) => f.text)).toEqual(["a did it"]);
    expect(json(hwt(["fact", "ls", "--all"], as("t1"))).facts).toHaveLength(2);
    const none = json(hwt(["fact", "ls", "--grep", "b did"], as("t1")));
    expect(none.facts).toEqual([]);
    expect(none.hint).toContain("--all");
    // A working session reads its main's.
    expect(json(hwt(["fact", "ls"], { cwd: a })).facts.map((f: { text: string }) => f.text)).toEqual(["a did it"]);
  });

  test("status and the session-start briefing carry the newest; the briefing stays under the cap", () => {
    config({ mainSession: true });
    const wt = json(hwt(["new", "feat/x", "--no-space"])).path;
    hwt(["fact", "one"], { cwd: wt });
    let st = json(hwt(["status"]));
    expect(st.facts_recent).toHaveLength(1);
    expect(st.facts_recent[0]).toMatch(/feat-x: one$/);
    expect(st.facts_total).toBeUndefined();
    const lines = Array.from({ length: 300 }, (_, i) => JSON.stringify({
      id: `f${i}`, at: new Date().toISOString(), branch: "feat/x", worktree: "feat-x", task: null, owner: null, by: "worktree",
      session: null, terminal: null, text: `fact ${i} ${"y".repeat(400)}`,
    })).join("\n");
    writeFileSync(join(repo, ".git", "hwt", "facts.jsonl"), readFileSync(join(repo, ".git", "hwt", "facts.jsonl"), "utf8") + lines + "\n");
    st = json(hwt(["status"]));
    expect(st.facts_recent).toHaveLength(10);
    expect(st.facts_total).toBe(301);
    expect(st.facts_recent.at(-1)).toContain("fact 299");
    expect(st.facts_recent[0].length).toBeLessThan(260);
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    expect(out.length).toBeLessThanOrEqual(9000);
    expect(out).toContain("hwt fact ls --grep");
    const b = briefOf(out);
    expect(b.facts_recent).toHaveLength(5);
    expect(b.facts_recent.at(-1)).toContain("fact 299");
    expect(b.facts_total).toBe(301);
    expect(Object.keys(b).at(-1)).toBe("notes");
  });

  test("hwt new and task decide bring the facts about the branch and its task", () => {
    config({ mainSession: true });
    const id = json(hwt(["task", "add", "android release"])).task;
    const wt = json(hwt(["new", "feat/aab", "--no-space", "--task-id", id])).path;
    hwt(["fact", "SHA-1 of the upload key registered in the Google console"], { cwd: wt });
    hwt(["rm", "feat/aab", "-D"]);
    const d = json(hwt(["task", "decide", id, "now", "--why", "again"]));
    expect(d.related_facts[0]).toContain("SHA-1");
    expect(d.related_notes).toBeUndefined();
    const n = json(hwt(["new", "feat/aab", "--no-space", "--task-id", id]));
    expect(n.related_facts[0]).toContain("feat-aab: SHA-1");
    expect(json(hwt(["new", "feat/unrelated", "--no-space"])).related_facts).toBeUndefined();
  });

  test("hwt note --from: a decision a working session relayed keeps where it came from", () => {
    config({ mainSession: true });
    hwt(["new", "feat/scope", "--no-space"]);
    const r = json(hwt(["note", "--from", "feat-scope", "the person gave feat/scope the store listing too"]));
    expect(r.noted.from_worktree).toBe("feat-scope");
    expect(r.from_hint).toContain("ask the person here");
    expect(json(hwt(["status"])).notes[0].from_worktree).toBe("feat-scope");
    const b = briefOf(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.notes[0]).toStartWith("(via feat-scope) ");
    expect(hwt(["note", "--from", "feat-nope", "x"]).code).toBe(1);
  });
});

describe("peek: the conversation from the transcript", () => {
  const fixture = () => readFileSync(join(import.meta.dir, "fixtures", "transcripts", "claude-session.jsonl"), "utf8");
  const userFrom = (es: Entry[]) => es.flatMap((e) => (e.kind === "user" ? [[e.from, e.sender ?? null]] : []));

  test("parse: messages to it and its answers; who sent each; sidechains, meta and notifications left out", () => {
    const es = parseTranscript(fixture());
    expect(userFrom(es)).toEqual([["task", null], ["hwt", null], ["letter", "t3"], ["command", null], ["person", null]]);
    const text = es.map((e) => ("text" in e ? e.text : "")).join("\n");
    expect(text).not.toContain("SIDECHAIN");
    expect(text).not.toContain("system-reminder");
    expect(text).not.toContain("task-notification");
    expect(es.find((e) => e.kind === "user" && e.from === "letter")).toMatchObject({ text: "[decision] the person wants the old URL kept" });
    expect(es.find((e) => e.kind === "user" && e.from === "command")).toMatchObject({ text: "/compact" });
    expect(es.filter((e) => e.kind === "compacted")).toHaveLength(1);
    const tools = es.filter((e) => e.kind === "tool");
    expect(tools).toEqual([
      expect.objectContaining({ name: "Bash", input: "grep -rn redirect src", result: "2 lines", error: false }),
      expect.objectContaining({ name: "Read", input: "/w/src/missing.ts", result: "error: File does not exist.", error: true }),
    ]);
    expect(es.find((e) => e.kind === "thinking")).toMatchObject({ text: "The redirect is probably in auth.ts." });
  });

  test("select: messages only by default; --tools and --thinking add them; turns, since, clipping, budget", () => {
    const es = parseTranscript(fixture());
    const plain = select(es, { chars: 800, budget: 0 });
    expect(plain.entries.some((e) => e.kind === "tool" || e.kind === "thinking")).toBe(false);
    expect(plain.turnsTotal).toBe(5);
    const out = render(plain.entries, "claude");
    expect(out).toContain("── task (first prompt)");
    expect(out).toContain("── hwt");
    expect(out).toContain("── letter from t3");
    expect(out).toContain("── person ran");
    expect(out).toContain("── claude");
    expect(out).toContain("context compacted");
    expect(out).not.toContain("⚙");
    const full = render(select(es, { chars: 800, budget: 0, tools: true, thinking: true }).entries);
    expect(full).toContain("⚙ Bash: grep -rn redirect src  → 2 lines");
    expect(full).toContain("(thinking) The redirect is probably");
    const last2 = select(es, { turns: 2, chars: 800, budget: 0 });
    expect(userFrom(last2.entries).map((x) => x[0])).toEqual(["command", "person"]);
    const since = select(es, { since: Date.parse("2026-12-11T11:30:00Z"), chars: 800, budget: 0 });
    expect(userFrom(since.entries).map((x) => x[0])).toEqual(["letter", "command", "person"]);
    const clipped = select(es, { turns: 1, chars: 100, budget: 0 });
    const q = clipped.entries.find((e) => e.kind === "user")!;
    expect(clipped.cut).toBe(1);
    if (q.kind === "user") {
      expect(q.text).toStartWith("Why did you keep the alias?");
      expect(q.text).toEndWith("LONGEND");
      expect(q.text).toContain("chars left out");
    }
    // A budget drops the oldest turns first and always keeps the last one.
    const small = select(es, { chars: 800, budget: 300 });
    expect(small.dropped).toBeGreaterThan(0);
    expect(small.turnsShown).toBeGreaterThanOrEqual(1);
    expect(userFrom(small.entries).at(-1)![0]).toBe("person");
    expect(parseSince("2h", 10 * 3600_000)).toBe(8 * 3600_000);
    expect(parseSince("nope")).toBeNull();
  });

  const transcriptOf = (cwd: string, session: string, text: string) => {
    const d = join(dir, ".claude", "projects", projectDirName(cwd));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `${session}.jsonl`), text);
    return join(d, `${session}.jsonl`);
  };

  test("hwt peek <worktree>: the conversation by default, the screen with --screen, followed after /clear", () => {
    const o = json(hwt(["new", "feat/c", "--task", "fix it"]));
    expect(o.session).toBeTruthy();
    const s = fake();
    s.terminals.find((t) => t.address === o.terminal)!.screen = readFileSync(join(import.meta.dir, "fixtures", "screens", "claude-draft.txt"), "utf8");
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
    // No transcript yet: the screen, saying why.
    const before = hwt(["peek", "feat-c"]);
    expect(before.code).toBe(0);
    expect(before.err).toContain(`no transcript for session ${o.session}`);
    expect(before.err).toContain("input box and below hidden");
    expect(before.out).not.toContain("placeholder");

    const p = transcriptOf(o.path, o.session, fixture());
    utimesSync(p, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const r = hwt(["peek", "feat-c"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("conversation");
    expect(r.err).toContain("messages only");
    expect(r.out).toContain("── letter from t3");
    expect(r.out).toContain("Kept the old URL as an alias.");
    expect(r.out).not.toContain("⚙");
    expect(r.out).not.toContain("Sautéed"); // not the screen
    expect(fake().calls.some((c) => c.cmd === "hc read")).toBe(true); // only the earlier fallback read it
    const callsBefore = fake().calls.filter((c) => c.cmd === "hc read").length;
    expect(hwt(["peek", o.terminal, "--tools"]).out).toContain("⚙ Bash");
    expect(fake().calls.filter((c) => c.cmd === "hc read").length).toBe(callsBefore);
    const j = json(hwt(["peek", "feat-c", "--turns", "1", "--json"]));
    expect(j).toMatchObject({ source: "transcript", session: o.session, followed: false, turns_total: 5, turns_shown: 1 });
    // --screen: the screen, as before.
    const sc = hwt(["peek", "feat-c", "--screen", "--lines", "3"]);
    expect(sc.out).toContain("Sautéed");
    expect(sc.err).toContain("screen, input box and below hidden");
    expect(hwt(["peek", "feat-c", "--screen", "--tools"]).code).toBe(1);
    // /clear (or a fork) started a new transcript in the same worktree: peek follows it.
    transcriptOf(o.path, "S2", '{"type":"user","message":{"role":"user","content":"start over please"},"origin":{"kind":"human"},"timestamp":"2026-12-12T09:00:00Z"}\n');
    const moved = hwt(["peek", "feat-c"]);
    expect(moved.out).toContain("start over please");
    expect(moved.err).toContain(`session S2 (moved on from ${o.session})`);
  });

  test("hwt peek: an agent hwt can't read the transcript of shows the screen", () => {
    expect(hwt(["new", "feat/x", "--agent", "codex", "--task", "go"]).code).toBe(0);
    const s = fake();
    const t = s.terminals.at(-1)!;
    t.agent = "codex";
    t.screen = readFileSync(join(import.meta.dir, "fixtures", "screens", "codex-draft.txt"), "utf8");
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
    const r = hwt(["peek", "feat-x"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("no transcript hwt can read for codex");
    expect(r.out).toContain("Worked for 12s");
  });

  test("hook: a here-document's text is not a read, unless a shell reads it", () => {
    const R = "hc " + "read";
    const t = (c: string) => hcReads(c).map((r) => r.target);
    expect(t(`hwt new feat/x --task "$(cat <<'EOF'\nsee 1) first\n${R} t5\nEOF\n)"`)).toEqual([]);
    expect(t(`cat > f <<EOF\n${R} t5\nEOF\n${R} t6`)).toEqual(["t6"]);
    expect(t(`cat <<-"END" | wc\n\t${R} t5\n\tEND\necho; ${R} t8`)).toEqual(["t8"]);
    expect(t(`cat <<EOF\nnow $(${R} t7)\nEOF`)).toEqual(["t7"]);
    expect(t(`bash <<EOF\n${R} t9\nEOF`)).toEqual(["t9"]);
    expect(t(`cat <<< "${R} t5"`)).toEqual([]);
  });
});
