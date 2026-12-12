// End-to-end tests of the merge queue runner: behind PRs, CI, dirty worktrees, approvals by change, after:.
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

  describe("check runs repeated on one commit (the rollup itself: test/mq.test.ts)", () => {
    const run1 = (name: string, conclusion: string, startedAt: string, extra: object = {}) =>
      ({ __typename: "CheckRun", workflowName: "lint", name, conclusion, status: "COMPLETED", startedAt, ...extra });
    const rollup = (...entries: object[]) => setFake((s) => void (s.prs![1]!.rollup = entries as Record<string, unknown>[]));

    test("a later passing run replaces an earlier failed one", () => {
      work("feat/rerun", 1);
      rollup(run1("Lint", "CANCELLED", "2026-12-01T08:31:16Z"), run1("Lint", "SUCCESS", "2026-12-01T08:31:36Z"));
      expect(run().merged).toEqual(["feat/rerun"]);
    });

    test("a later failing run fails the PR even though an earlier one passed", () => {
      work("feat/regress", 1);
      rollup(run1("Lint", "SUCCESS", "2026-12-01T08:31:16Z"), run1("Lint", "FAILURE", "2026-12-01T08:31:36Z"));
      expect(run().merged).toEqual([]);
      expect(item("feat/regress")).toMatchObject({ state: "returned", why: "CI failed: Lint" });
    });

    test("mergeQueue.ignoreChecks drops a bot check that never finishes", () => {
      config({ mainSession: true, mergeQueue: { ignoreChecks: ["CodeRabbit*"] } });
      work("feat/bot", 1);
      rollup(run1("Lint", "SUCCESS", "2026-12-01T08:31:36Z"), run1("CodeRabbit", "", "2026-12-01T08:31:40Z", { status: "IN_PROGRESS" }));
      expect(run().merged).toEqual(["feat/bot"]);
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
