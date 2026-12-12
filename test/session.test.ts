// End-to-end tests of the main-session workflow: mains, tasks, notes, inbox; the ledger's own safety.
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
