// End-to-end tests of the merge queue runner: approvals, delegation, deploy checks, mq show, post-deploy checks.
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
import { CLI, FAKE, dir, repo, env, sh, hwt, json, fake, ledger, config, sandbox, origin, t1, setFake, pr, checks, work, originMain, originBranch, run, item, completeNativeMerge, queueRepo } from "./helpers.ts";

sandbox();
describe("merge queue runner", () => {
  queueRepo();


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

});
