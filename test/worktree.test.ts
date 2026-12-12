// End-to-end tests of hwt new, rm, hold, send, title.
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
    // --kill-agents asks the live session first ([cleanup check]) and stops; --no-ask removes it now.
    expect(json(hwt(["rm", "feat/live", "--kill-agents"]))).toMatchObject({ removed: null, asked: true });
    expect(existsSync(o.path)).toBe(true);
    const ok = hwt(["rm", "feat/live", "--kill-agents", "--no-ask"]);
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
