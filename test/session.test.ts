// End-to-end tests of the main-session workflow: mains, tasks, notes, inbox; the ledger's own safety.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dir, repo, env, sh, hwt, json, fake, ledger, config, sandbox } from "./helpers.ts";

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
    expect(json(hwt(["claim"], as("t1")))).toMatchObject({ id: "t1", terminal: "t1", path: repo });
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

  test("tell from a main checkout is refused: no inbox entry, nothing sent to another main", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    hwt(["claim"], as("t1"));
    terminal("t6k", repo, 2);
    hwt(["claim"], as("t6k"));
    hwt(["new", "feat/m", "--no-space"], as("t1"));
    const inbox = join(repo, ".git", "hwt", "inbox.jsonl");
    for (const opts of [as("t1"), {}]) {
      const r = hwt(["tell", "t141", "fix the login page"], opts);
      expect(r.code).toBe(1);
      expect(r.err).toContain("hwt send <worktree> <text>");
    }
    expect(fake().sent).toEqual([]);
    expect(existsSync(inbox) ? readFileSync(inbox, "utf8") : "").toBe("");
  });

  test("tell --help shows the usage; a working session's tell that starts with a target is refused", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    hwt(["claim"], as("t1"));
    const wt = json(hwt(["new", "feat/a", "--no-space"], as("t1"))).path;
    hwt(["new", "feat/b", "--no-space"], as("t1"));
    for (const h of [["--help"], ["-h"]]) {
      const r = hwt(["tell", ...h], { cwd: wt });
      expect(r.code).toBe(0);
      expect(r.out).toContain("usage: hwt tell <text>");
    }
    for (const text of [["t141", "do x"], ["t13y: do x"], ["feat-b", "do x"], ["feat/b", "do x"]]) {
      const r = hwt(["tell", ...text], { cwd: wt });
      expect(r.code, text.join(" ")).toBe(1);
      expect(r.err).toContain("hwt send <worktree> <text>");
    }
    expect(fake().sent).toEqual([]);
    // Narrow: a tag first, its own worktree, or a word that only starts with t.
    for (const text of ["[decision] t141 can go", "feat-a is done", "token refresh: done", "t-shirt sizes"]) {
      expect(hwt(["tell", text], { cwd: wt }).code, text).toBe(0);
    }
    expect(fake().sent).toHaveLength(4);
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
    const a1 = json(hwt(["line", "add"], { cwd: w1 }));
    expect(a1.next).toStartWith("end your turn");
    const m1 = a1.merge;
    const m2 = json(hwt(["line", "add"], { cwd: w2 })).merge;
    expect(json(hwt(["line", "next"], as("t2"))).next.id).toBe(m2);
    expect(json(hwt(["line", "next"], as("t1"))).next.id).toBe(m1);
    hwt(["line", "set", m2, "merging"], as("t2"));
    expect(json(hwt(["line", "next"], as("t1"))).busy.id).toBe(m2);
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

  test("claim in a working worktree refuses: a working session can't become a main", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    hwt(["claim"], as("t1"));
    const wt = json(hwt(["new", "feat/p", "--no-space"], as("t1"))).path;
    terminal("w1", wt, 2);
    const r = hwt(["claim"], { cwd: wt, ...as("w1") });
    expect(r.code).toBe(1);
    expect(r.err).toContain("a working session can't become a main; ask the main");
    expect(Object.keys(ledger().mains)).toEqual(["t1"]);
    expect(ledger().worktrees["feat/p"].owner).toBe("t1");
    expect(fake().sent).toEqual([]);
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
    const add = json(hwt(["line", "add", "schema", "change"], { cwd: wt }));
    expect(add).toMatchObject({ branch: "feat/m", state: "queued" });
    let n = json(hwt(["line", "next"])).next;
    expect(n.checks).toMatchObject({ approval_why: ["db/**: db/schema.sql"], files: 1, ahead: 1, behind: 0, conflict: false, ready: true });
    expect(n.may_merge).toBe(false);
    hwt(["line", "set", add.merge, "waiting_user", "--why", "schema"]);
    expect(json(hwt(["line", "next"])).waiting_user[0]).toMatchObject({ id: add.merge });
    expect(hwt(["line", "approve", add.merge]).err).toContain("ask the person first");
    hwt(["line", "approve", add.merge, "--why", "the person: ok"]);
    n = json(hwt(["line", "next"])).next;
    expect(n.may_merge).toBe(true);
    hwt(["line", "set", add.merge, "merging"]);
    expect(json(hwt(["line", "next"])).busy.id).toBe(add.merge);
    expect(hwt(["line", "set", add.merge, "bogus"]).code).toBe(1);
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

  test("--help prints usage and adds nothing", () => {
    const r = hwt(["task", "add", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("usage: hwt task add");
    expect(json(hwt(["task", "ls", "--all"]))).toEqual([]);
    for (const cmd of [["task", "add", "--help"], ["line", "add", "-h"], ["new", "--help"], ["line", "--help"]]) {
      const out = hwt(cmd, { cwd: dir }); // outside any git repo (what brew test does)
      expect(out.code).toBe(0);
      expect(out.out).toStartWith("usage:");
    }
    expect(hwt(["line", "--help"], { cwd: dir }).out).toContain("hwt line add");
    // hwt mq was the old name: gone, and it says what to run instead.
    const mq = hwt(["mq", "add"], { cwd: dir });
    expect(mq.code).toBe(2);
    expect(mq.err).toContain("unknown command mq: hwt mq is now hwt line");
  });

  test("note: --help and stray options write nothing; --drop removes a wrong note", () => {
    config({ mainSession: true });
    for (const cmd of [["note", "--help"]]) {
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

  test("status keeps notes on finished branches and cuts long tasks; --full shows all; n is what --drop takes", () => {
    config({ mainSession: true });
    hwt(["new", "feat/done", "--no-space"]);
    hwt(["new", "feat/open", "--no-space", "--task", "x".repeat(500)]);
    hwt(["note", "general rule"]);
    hwt(["note", "--branch", "feat/done", "merge when green"]);
    hwt(["note", "--branch", "feat/open", "ask before merging"]);
    hwt(["rm", "feat/done"]);
    const st = json(hwt(["status"]));
    expect(st.notes.map((n: { n: number; text: string }) => [n.n, n.text])).toEqual([[1, "general rule"], [2, "merge when green"], [3, "ask before merging"]]);
    expect(st.worktrees[0].ledger.task.length).toBeLessThan(260);
    const full = json(hwt(["status", "--full"]));
    expect(full.notes).toHaveLength(3);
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

  test("note: an approval-like text warns toward mq approve; --ask-merge needs --branch; branch notes say whether they hold", () => {
    config({ mainSession: true });
    // Which texts read as an approval: test/unit/notes.test.ts (looksLikeApproval).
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
