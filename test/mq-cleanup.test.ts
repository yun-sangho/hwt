// End-to-end tests of the merge queue runner: cleanup and a session the person still talks with, work after a merge.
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

  describe("cleanup and a session the person still talks with (the turn rules themselves: test/talk.test.ts)", () => {
    // These are about the checks hwt makes itself: the session isn't asked first (test/cleanup-ask.test.ts).
    beforeEach(() => {
      config({ mainSession: true, mergeApproval: { paths: ["db/**"] }, mergeLine: { cleanupAsk: 0 } });
      sh(["git", "push", "-q", "origin", "main"]);
    });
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
      const ok = json(hwt(["hold", "--release", "feat-o", "--person-said-done", "그 세션은 이제 됐어"], t1));
      expect(ok.released.person_said).toBe("그 세션은 이제 됐어");
      expect(ledger().worktrees["feat/o"]).toMatchObject({ hold_released: [expect.objectContaining({ person_said: "그 세션은 이제 됐어" })] });
      expect(ledger().worktrees["feat/o"].hold).toBeUndefined();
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
    // These are about the checks hwt makes itself: the session isn't asked first (test/cleanup-ask.test.ts).
    beforeEach(() => {
      config({ mainSession: true, mergeApproval: { paths: ["db/**"] }, mergeLine: { cleanupAsk: 0 } });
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
    // b and c were behind once a merged: merged as they were, CI not run again.
    expect(fake().calls.filter((c) => c.cmd === "gh pr update-branch")).toHaveLength(0);
    expect([originMain("feat-a").code, originMain("feat-b").code, originMain("feat-c").code]).toEqual([0, 0, 0]);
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

});
