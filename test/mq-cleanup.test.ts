// End-to-end tests of the merge queue runner: cleanup and a live agent session, work after a merge.
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repo, sh, hwt, json, fake, ledger, config, sandbox, t1, setFake, pr, work, originMain, originBranch, run, item, completeNativeMerge, queueRepo } from "./helpers.ts";

sandbox();
describe("merge queue runner", () => {
  queueRepo();

  describe("cleanup and a live agent session", () => {
    beforeEach(() => {
      config({ mainSession: true, mergeApproval: { paths: ["db/**"] } });
      sh(["git", "push", "-q", "origin", "main"]);
    });
    /** A worktree with its agent terminal tw (live, or exited) that queues its PR from that terminal. */
    const session = (branch: string, n: number, state = "live", status = "working") => {
      const wt = json(hwt(["new", branch, "--no-space"], t1)).path;
      writeFileSync(join(wt, "f"), "f\n");
      sh(["git", "add", "."], wt);
      sh(["git", "commit", "-qm", branch], wt);
      sh(["git", "push", "-q", "-u", "origin", branch], wt);
      pr(n, branch);
      setFake((s) => s.terminals.push({ address: "tw", name: null, agent: "claude-code", status, state: "live", cwd: wt, labels: {}, parent: null, created_ms: 2 }));
      expect(hwt(["mq", "add", "--pr", String(n)], { cwd: wt, env: { HC_TERMINAL_ID: "tw" } }).code).toBe(0);
      if (state !== "live") setFake((s) => Object.assign(s.terminals.find((t) => t.address === "tw")!, { state }));
      return wt;
    };
    const twState = () => fake().terminals.find((t) => t.address === "tw")!.state;

    test("its session closed: cleaned up", () => {
      const wt = session("feat/t", 1, "exited");
      expect(run().merged).toEqual(["feat/t"]);
      expect(existsSync(wt)).toBe(false);
      expect(item("feat/t").state).toBe("done");
    });

    test("a worktree an older hwt marked self_main (its session a main of its own): cleaned up like any other", () => {
      const wt = session("feat/t", 1, "exited");
      const f = join(repo, ".git", "hwt", "ledger.json");
      const l = JSON.parse(readFileSync(f, "utf8"));
      Object.assign(l.worktrees["feat/t"], { self_main: true, owner: "tw" });
      l.mains.tw = { terminal: "tw", session: null, path: wt, claimed: "then" };
      writeFileSync(f, JSON.stringify(l));
      expect(run().merged).toEqual(["feat/t"]);
      expect(existsSync(wt)).toBe(false);
      expect(item("feat/t").state).toBe("done");
      expect(item("feat/t").why ?? "").not.toContain("worktree kept");
    });

    test("its session open and stopped, nothing left: the worktree and the session go", () => {
      const wt = session("feat/t", 1, "live", "done");
      expect(run().merged).toEqual(["feat/t"]);
      expect(item("feat/t").state).toBe("done");
      expect(existsSync(wt)).toBe(false);
      expect(twState()).toBe("exited");
      expect(ledger().worktrees["feat/t"].state).not.toBe("active");
    });

    test("its session open with no status hc can read: kept, and the main hears why", () => {
      const wt = session("feat/t", 1, "live", "");
      expect(run().merged).toEqual(["feat/t"]);
      expect(item("feat/t").why).toContain("its agent session is still open (its status can't be read)");
      expect(existsSync(wt)).toBe(true);
      expect(twState()).toBe("live");
    });

    test("its session open and working: merged and closed out, the worktree and session stay; rm needs --kill-agents", () => {
      const wt = session("feat/t", 1);
      expect(run().merged).toEqual(["feat/t"]);
      expect(item("feat/t").state).toBe("done");
      expect(item("feat/t").why).toContain("worktree kept: its agent session is still open (working) — ask the person whether to close it, then hwt rm -D --kill-agents feat-t");
      expect(existsSync(wt)).toBe(true);
      expect(twState()).toBe("live");
      expect(ledger().worktrees["feat/t"].state).toBe("active");
      expect(ledger().worktrees["feat/t"].hold).toBeUndefined();
      // Everything else is done: the remote branch is gone, the main checkout is fast-forwarded.
      expect(originBranch("feat/t").code).not.toBe(0);
      expect(existsSync(join(repo, "f"))).toBe(true);
      // Its session heard the merge and how to go on.
      expect(fake().sent.find((x) => x.to === "tw" && x.text.startsWith("[merged]"))!.text).toContain("its session is still open");
      // rm refuses while the session is open; once the person said to close it, --kill-agents.
      const rm = hwt(["rm", "feat/t", "-D"], t1);
      expect(rm.code).not.toBe(0);
      expect(rm.err).toContain("ask the person whether to close them");
      expect(existsSync(wt)).toBe(true);
      expect(hwt(["rm", "feat/t", "-D", "--kill-agents"], t1).code).toBe(0);
      expect(existsSync(wt)).toBe(false);
      expect(twState()).toBe("exited");
    });

    test("rm refuses unpushed commits unless -f", () => {
      const wt = session("feat/u", 1, "exited");
      writeFileSync(join(wt, "g"), "g\n");
      sh(["git", "add", "."], wt);
      sh(["git", "commit", "-qm", "local"], wt);
      const r = hwt(["rm", "feat/u", "-D"], t1);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("1 commit(s) not pushed to origin/feat/u");
      expect(existsSync(wt)).toBe(true);
      expect(hwt(["rm", "feat/u", "-D", "-f"], t1).code).toBe(0);
      expect(existsSync(wt)).toBe(false);
    });

    test("hold --release just releases; --person-said-done is unknown", () => {
      const wt = session("feat/h", 1);
      expect(hwt(["hold", "feat-h", "the person reads it"], t1).code).toBe(0);
      const gone = hwt(["hold", "--release", "feat-h", "--person-said-done", "done"], t1);
      expect(gone.code).not.toBe(0);
      expect(gone.err).toContain("unknown option --person-said-done");
      expect(ledger().worktrees["feat/h"].hold).toBe("the person reads it");
      const r = hwt(["hold", "--release", "feat-h"], t1);
      expect(r.code).toBe(0);
      expect(ledger().worktrees["feat/h"].hold).toBeUndefined();
      expect(ledger().worktrees["feat/h"].hold_released).toEqual([expect.objectContaining({ hold: "the person reads it" })]);
      expect(existsSync(wt)).toBe(true);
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
    beforeEach(() => {
      config({ mainSession: true, mergeApproval: { paths: ["db/**"] } });
      sh(["git", "push", "-q", "origin", "main"]);
    });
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
      // Its session closed (an open one keeps the worktree: "cleanup and a live agent session" above).
      setFake((s) => Object.assign(s.terminals.find((t) => t.address === "tw")!, { state: "exited" }));
      expect(run().merged).toEqual(["feat/clean"]);
      expect(item("feat/clean").merged_head).toBe(head);
      expect(item("feat/clean").after_merge).toBeUndefined();
      expect(existsSync(wt)).toBe(false);
      expect(json(hwt(["sync"], t1)).after_merge).toEqual([]);
      expect(toTw()).toEqual([]);
      // The branch name taken again by a new worktree is new work: test/unit/release.test.ts (sameWorktree).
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

  test("a merge GitHub hasn't confirmed yet is looked at again in the same run; the line goes on after it", () => {
    setFake((s) => void (s.behindAllowed = true));
    work("feat/a", 1);
    work("feat/b", 2);
    setFake((s) => void (s.prs![1]!.confirmAfterPolls = 2));
    const r = json(hwt(["mq", "run"], { env: { HC_TERMINAL_ID: "t1", HWT_MQ_SETTLE_MS: "20" } }));
    expect(r.merged).toEqual(["feat/a", "feat/b"]);
  });

  test("mq prio puts an item first in line and the runner merges it first (the order itself: test/unit/order.test.ts)", () => {
    work("feat/a", 1);
    work("feat/b", 2);
    hwt(["mq", "prio", item("feat/b").id, "5"]);
    const ls = json(hwt(["mq", "ls"]));
    expect(ls.map((m: { branch: string; place: number }) => [m.branch, m.place])).toEqual([["feat/b", 1], ["feat/a", 2]]);
    // b merges first; a, now behind, is updated (what follows an update: test/unit/line.test.ts).
    expect(run().merged).toEqual(["feat/b"]);
    expect(item("feat/a")).toMatchObject({ state: "updating", updates: 1 });
  });


});
