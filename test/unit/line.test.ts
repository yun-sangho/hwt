// Unit tests of the line's flow over runs: runQueue with an in-memory GitHub (LineIO) instead of git and gh, the
// way test/fake/gh does them: a merge moves the base on, so open PRs fall behind; update-branch brings one up to
// date and starts its CI again. The ledger and inbox are real files in a temp folder (its .git/hwt; not a real repo).
// Stand-ins for git, gh and hc on PATH log every call: git and gh must never run, and hc says which terminals live.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLedger, stateDir, updateLedger, type Merge, type MergeState } from "../../src/ledger.ts";
import { dirtyOn, type WorktreeRead } from "../../src/git.ts";
import { BEHIND_WAIT, COMPUTING_WAIT, move, runQueue, type Checks, type LineIO, type RunReport } from "../../src/mq.ts";
import { stamp } from "../../src/util.ts";

interface Pr {
  branch: string;
  state: "OPEN" | "MERGED";
  ci: "pass" | "pending";
  /** The base's version its head has: behind while the base has moved on since. */
  at: number;
  head: string;
  sha?: string;
  mergedHead?: string;
  unknownViews?: number;
  queued?: boolean;
  /** Touches db/**: asks the person (mergeApproval). */
  db?: boolean;
  /** Local commits on the branch not pushed. */
  unpushed?: number;
}

/** The change's patch id: the same through updates (a rebase keeps the change). */
const patchOf = (p: Pr) => (p.db ? "patch-db" : `patch-${p.branch}`);

/** GitHub as test/fake/gh plays it, in memory. */
class GitHub {
  version = 0;
  prs = new Map<number, Pr>();
  calls: { cmd: string; n: number; head?: string }[] = [];
  /** GitHub doesn't require branches up to date (no BEHIND). */
  behindAllowed = false;
  /** After a merge the other open PRs read UNKNOWN this many times (GitHub recomputing). */
  unknownAfterMerge = 0;
  /** The base requires a GitHub merge queue: gh pr merge adds the PR to it instead of merging. */
  mergeQueue = false;
  /** Worktrees by path: the branch each is on, and whether it has uncommitted changes. */
  worktrees = new Map<string, { branch: string; dirty: boolean }>();
  private wt: WorktreeRead = {
    exists: (path) => this.worktrees.has(path),
    branch: (path) => this.worktrees.get(path)!.branch,
    dirty: (path) => this.worktrees.get(path)!.dirty,
  };

  open(n: number, branch: string, x: Partial<Pr> = {}) {
    this.prs.set(n, { branch, state: "OPEN", ci: "pass", at: this.version, head: `${branch}@0`, ...x });
  }
  private squash(n: number, pr: Pr) {
    Object.assign(pr, { state: "MERGED", sha: `merge-${n}`, mergedHead: pr.head });
    this.version++;
    if (this.unknownAfterMerge) for (const p of this.prs.values()) if (p.state === "OPEN") p.unknownViews = this.unknownAfterMerge;
  }
  io(): LineIO {
    const pr = (n: number | null) => this.prs.get(n ?? -1)!;
    return {
      fetch: () => {},
      base: () => "main",
      checks: (m) => {
        const p = pr(m.pr);
        const behind = this.version - p.at;
        const unknown = p.state === "OPEN" && (p.unknownViews ?? 0) > 0;
        if (unknown) p.unknownViews!--;
        const why = p.db ? ["db/**: db/s.sql"] : [];
        return {
          base: "origin/main", head: p.head, conflict: false, dirty: dirtyOn(m.path, m.branch, this.wt), unpushed: p.unpushed ?? 0,
          ahead: 1, behind, files: 2, lines: 12,
          pr: {
            state: p.state, mergeable: unknown ? "UNKNOWN" : "MERGEABLE",
            mergeStateStatus: unknown ? "UNKNOWN" : behind && !this.behindAllowed ? "BEHIND" : p.ci === "pending" ? "BLOCKED" : "CLEAN",
            ci: p.ci, failing: [], base: "main", head: p.head, ref: { id: `PR_${m.pr}`, host: "github.com" }, title: `Change ${m.pr}`,
          },
          approval_why: why,
          approval_reasons: why.map((text) => ({ kind: "path" as const, text })),
          patch: patchOf(p), ready: p.ci === "pass",
        } satisfies Checks;
      },
      status: (n) => {
        const p = pr(n);
        if (p.state === "MERGED") return { kind: "merged", sha: p.sha!, head: p.mergedHead! };
        return p.queued ? { kind: "pending" } : { kind: "open" };
      },
      merge: (n) => {
        this.calls.push({ cmd: "merge", n: n! });
        const p = pr(n);
        if (p.state !== "OPEN" || p.ci !== "pass") return { ok: false, code: 1, out: "", err: "not mergeable" };
        if (this.mergeQueue) p.queued = true;
        else this.squash(n!, p);
        return { ok: true, code: 0, out: "", err: "" };
      },
      updateBranch: (n) => {
        this.calls.push({ cmd: "update-branch", n: n! });
        const p = pr(n);
        Object.assign(p, { at: this.version, head: `${p.branch}@${this.version}`, ci: "pending" });
        return { ok: true, code: 0, out: "", err: "" };
      },
      isAncestor: () => false,
      fastForward: () => {},
      afterMerge: () => null,
      deleteRemoteBranch: () => {},
    };
  }
}

let home: string;
let main: string;
let gh: GitHub;
let removed: string[];
const saved = { ...process.env };
const stubLog = () => join(home, "stub.log");

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "hwt-line-")));
  const bin = join(home, "bin");
  mkdirSync(bin);
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${stubLog()}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // The one git call answered: where the ledger is (<main>/.git/hwt, as in a repo).
  stub("git", `[ "$*" = "rev-parse --path-format=absolute --git-common-dir" ] && { echo "$(pwd -P)/.git"; exit 0; }\nexit 1`);
  stub("gh", "exit 1");
  stub("hc", `case "$1" in ls) cat "${join(home, "terminals.json")}" ;; send) exit 0 ;; *) exit 1 ;; esac`);
  Object.assign(process.env, {
    PATH: `${bin}:/bin:/usr/bin`, HOME: home, XDG_CONFIG_HOME: join(home, "cfg"), XDG_STATE_HOME: join(home, "state"),
    HC_TERMINAL_ID: "t1", HWT_MQ_SETTLE_MS: "1", HWT_SEND_RETRY_MS: "1",
  });
  delete process.env.HWT_LANG;
});
afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  main = mkdtempSync(join(home, "main-"));
  writeFileSync(join(main, ".hwt.json"), JSON.stringify({ mainSession: true, mergeApproval: { paths: ["db/**"] } }));
  writeFileSync(join(home, "terminals.json"), JSON.stringify({ terminals: [] }));
  rmSync(stubLog(), { force: true });
  gh = new GitHub();
  removed = [];
  updateLedger(main, (l) => {
    l.mains.t1 = { terminal: "t1", session: null, path: main, claimed: stamp() };
  });
});
// git and gh never ran: every call went through the in-memory GitHub. (The one git call finds where the ledger is:
// the stand-in says <main>/.git.)
afterEach(() => {
  let log = "";
  try {
    log = readFileSync(stubLog(), "utf8");
  } catch {}
  expect(log.split("\n").filter((x) => /^(git|gh) /.test(x) && x !== "git rev-parse --path-format=absolute --git-common-dir")).toEqual([]);
});

/**
 * A worktree of t1's on <branch> with PR n, in line, approved ahead by its main (hwt line approve) for its change,
 * unless it touches db/** (x.db) or x.ask: then the line asks.
 */
const queue = (branch: string, n: number, x: Partial<Pr> & { ask?: boolean } = {}) => {
  const { ask, ...prx } = x;
  gh.open(n, branch, prx);
  const approved = ask || x.db ? {} : { approved: stamp(), approved_why: "main: in scope", approved_patch: patchOf(gh.prs.get(n)!) };
  const path = join(main, "wts", branch.replace("/", "-"));
  gh.worktrees.set(path, { branch, dirty: false });
  updateLedger(main, (l) => {
    l.worktrees[branch] = { path, terminal: null, name: null, session: null, owner: "t1", state: "active", created: stamp() } as (typeof l.worktrees)[string];
    l.mq ??= { seq: 0 } as NonNullable<typeof l.mq>;
    const seq = ++l.mq.seq;
    (l.merges ??= []).push({ id: `M${n}`, branch, pr: n, path, from: "t1", note: "", requested: stamp(), state: "queued", why: null, seq, ...approved });
  });
  return path;
};
const line = (dryRun = false): RunReport =>
  runQueue(main, { watch: false, interval: 0, timeout: 0, dryRun, by: "t1", remove: (b) => void removed.push(b), io: gh.io() });
const item = (branch: string): Merge => readLedger(main).merges!.findLast((m) => m.branch === branch)!;
const calls = (cmd: string) => gh.calls.filter((c) => c.cmd === cmd);
const inbox = (): { text: string; branch: string; to?: string; wake: boolean; worktree?: boolean }[] => {
  try {
    return readFileSync(join(stateDir(main), "inbox.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
  } catch {
    return [];
  }
};
const ci = (n: number, c: Pr["ci"]) => void (gh.prs.get(n)!.ci = c);

describe("the line over runs", () => {
  test("one run merges every ready PR while GitHub recomputes mergeability after each merge", () => {
    Object.assign(gh, { behindAllowed: true, unknownAfterMerge: 2 });
    queue("feat/a", 1);
    queue("feat/b", 2);
    queue("feat/c", 3);
    const r = line();
    expect(r.merged).toEqual(["feat/a", "feat/b", "feat/c"]);
    expect(r.waiting).toEqual([]);
    // b and c were behind once a merged: merged as they were, CI not run again.
    expect(calls("update-branch")).toEqual([]);
    expect(calls("merge").map((c) => c.n)).toEqual([1, 2, 3]);
    expect(removed).toEqual(["feat/a", "feat/b", "feat/c"]);
    // Computing without a merge in the run: the wait says so, and the run doesn't linger on it.
    queue("feat/d", 4, { unknownViews: 50 });
    const r2 = line();
    expect(r2.merged).toEqual([]);
    expect(r2.waiting).toMatchObject([{ branch: "feat/d", step: { act: "wait", why: COMPUTING_WAIT } }]);
    expect(gh.prs.get(4)!.unknownViews).toBe(48);
  });

  test("only the head of the line is updated; the rest wait for their turn; [base updated] is a record, not a message", () => {
    queue("feat/a", 1);
    const wb = queue("feat/b", 2);
    queue("feat/c", 3);
    writeFileSync(join(home, "terminals.json"), JSON.stringify({ terminals: [{ address: "t9", agent: "claude-code", status: "done", state: "live", cwd: wb, labels: {} }] }));
    const r = line();
    // a merges; b and c are behind: b, at the head, is updated; c waits for its turn.
    expect(r.merged).toEqual(["feat/a"]);
    expect(item("feat/b")).toMatchObject({ state: "updating", updates: 1 });
    expect(item("feat/c").state).toBe("queued");
    expect(item("feat/c").updates ?? 0).toBe(0);
    expect(calls("update-branch").map((c) => c.n)).toEqual([2]);
    expect(r.waiting.map((x) => [x.branch, "why" in x.step ? x.step.why : undefined])).toEqual([["feat/b", "CI running"], ["feat/c", BEHIND_WAIT]]);
    // b's working session isn't woken; the update is a record in its own log, not the main's.
    expect(readFileSync(stubLog(), "utf8")).not.toContain("hc send t9");
    expect(inbox().filter((x) => x.text.startsWith("[base updated]"))).toMatchObject([{ branch: "feat/b", wake: false, worktree: true }]);
    expect(inbox().filter((x) => x.text.startsWith("[base updated]"))[0]!.to).toBeUndefined();
    // b merges after its CI; then c's turn: updated (turns across passes: test/unit/schedule.test.ts).
    ci(2, "pass");
    expect(line().merged).toEqual(["feat/b"]);
    expect(item("feat/c")).toMatchObject({ state: "updating", updates: 1 });
  });

  test("a change that needs approval is asked about before it is updated; an item waiting for the person doesn't hold the turn", () => {
    queue("feat/a", 1);
    queue("feat/db", 2, { db: true });
    queue("feat/c", 3);
    line();
    // a merged; db is behind with CI passed: asked now, not updated. c takes the turn instead.
    expect(item("feat/db")).toMatchObject({ state: "waiting_user", asked_patch: "patch-db" });
    expect(item("feat/db").updates ?? 0).toBe(0);
    expect(item("feat/c")).toMatchObject({ state: "updating", updates: 1 });
    expect(inbox().filter((x) => x.text.startsWith("[merge decision]"))).toMatchObject([{ branch: "feat/db", to: "t1", wake: true }]);
    // hwt line approve: approved for the change it was asked about.
    updateLedger(main, (l) => {
      const m = l.merges!.find((x) => x.branch === "feat/db")!;
      Object.assign(m, { approved: stamp(), approved_why: "", approved_patch: m.asked_patch });
      move(m, "queued" as MergeState, "t1", "approved");
    });
    // Approved while c holds the turn: db waits; c merges, then db is updated once and merges, not asked again.
    expect(line().waiting.find((x) => x.branch === "feat/db")!.step).toMatchObject({ act: "wait", why: BEHIND_WAIT });
    ci(3, "pass");
    expect(line().merged).toEqual(["feat/c"]);
    expect(item("feat/db")).toMatchObject({ state: "updating", updates: 1 });
    ci(2, "pass");
    expect(line().merged).toEqual(["feat/db"]);
    expect(item("feat/db").history!.filter((h) => h.to === "waiting_user")).toHaveLength(1);
  });

  test("a GitHub merge queue: gh pr merge hands the PR to it; the line waits, the rest behind it, until it merged", () => {
    queue("feat/first", 1);
    queue("feat/second", 2);
    gh.mergeQueue = true;
    expect(line().merged).toEqual([]);
    expect(line().waiting.map((x) => [x.branch, x.state, x.step.act]))
      .toEqual([["feat/first", "merging", "wait"], ["feat/second", "queued", "wait"]]);
    expect(calls("merge")).toHaveLength(1);
    expect(removed).toEqual([]);

    // GitHub's queue merged it: the line records it, cleans up, and the next one goes ahead (updated first: behind).
    const first = gh.prs.get(1)!;
    Object.assign(first, { state: "MERGED", sha: "merge-1", mergedHead: first.head, queued: false });
    gh.version++;
    expect(line().merged).toEqual(["feat/first"]);
    expect(item("feat/first").state).toBe("done");
    expect(item("feat/second").state).toBe("updating");
  });

  test("a worktree that moved to another branch (git switch -c) doesn't hold its merged-ready PR back; on the branch it does", () => {
    writeFileSync(join(main, ".hwt.json"), JSON.stringify({ mainSession: true, mergeLine: { dirtyGrace: 0 } }));
    const wa = queue("feat/a", 1);
    const wb = queue("feat/b", 2);
    // a's session started its next branch in the same worktree and works there; b's has uncommitted changes on b.
    gh.worktrees.set(wa, { branch: "feat/next", dirty: true });
    gh.worktrees.set(wb, { branch: "feat/b", dirty: true });
    const r = line();
    expect(r.merged).toEqual(["feat/a"]);
    expect(item("feat/b")).toMatchObject({ state: "returned", why: "uncommitted changes in the worktree: commit and push them" });
  });

  test("an updated item (updating) isn't sent back for its worktree: it merges once its CI passes", () => {
    writeFileSync(join(main, ".hwt.json"), JSON.stringify({ mainSession: true, mergeLine: { dirtyGrace: 0 } }));
    queue("feat/a", 1);
    const wb = queue("feat/b", 2);
    queue("feat/c", 3);
    line();
    expect(item("feat/b")).toMatchObject({ state: "updating", updates: 1 });
    // While its CI runs on GitHub's update, the session goes on in the worktree: uncommitted changes, a local commit.
    gh.worktrees.set(wb, { branch: "feat/b", dirty: true });
    gh.prs.get(2)!.unpushed = 1;
    expect(line().waiting.find((x) => x.branch === "feat/b")!.step).toMatchObject({ act: "wait", why: "CI running" });
    expect(item("feat/b").state).toBe("updating");
    ci(2, "pass");
    expect(line().merged).toEqual(["feat/b"]);
    expect(item("feat/b").history!.some((h) => h.to === "returned")).toBe(false);
  });
});

describe("the main decides: the line never merges on its own", () => {
  /** hwt line approve, as the ledger records it: for the change it was asked about. */
  const approve = (branch: string) =>
    updateLedger(main, (l) => {
      const m = l.merges!.findLast((x) => x.branch === branch)!;
      Object.assign(m, { approved: stamp(), approved_why: "in scope", approved_patch: m.asked_patch });
      move(m, "queued", "t1", "approved");
    });
  const decisions = () => inbox().filter((x) => x.text.startsWith("[merge decision]"));

  test("a ready PR waits for its main's decision with [merge decision]; approved, it merges", () => {
    queue("feat/a", 1, { ask: true });
    updateLedger(main, (l) => {
      (l.tasks ??= []).push({ id: "T7", title: "Add a", detail: "", touches: [], from: "t1", owner: "t1", added: stamp(), state: "running", decision: "now", why: null, branch: "feat/a" });
      l.notes.push({ at: stamp(), owner: "t1", branch: "feat/a", text: "keep the old flag" });
      const m = l.merges!.find((x) => x.branch === "feat/a")!;
      Object.assign(m, { verify: ["login works"], post_deploy: ["cache warm"] });
    });
    const r = line();
    expect(r.merged).toEqual([]);
    expect(calls("merge")).toEqual([]);
    expect(item("feat/a")).toMatchObject({ state: "waiting_user", why: "ready to merge", asked_patch: "patch-feat/a", ask_reasons: [] });
    expect(r.waiting).toMatchObject([{ branch: "feat/a", step: { act: "ask" } }]);
    expect(decisions()).toMatchObject([{ branch: "feat/a", to: "t1", wake: true }]);
    const text = decisions()[0]!.text;
    for (const part of ["M1 feat/a PR #1 \"Change 1\"", "2 file(s), 12 line(s)", "task: T7 Add a", "verify: login works; post-deploy: cache warm", "notes: keep the old flag", "mergeApproval: no", "hwt line approve M1", "hwt line return M1"]) {
      expect(text).toContain(part);
    }
    // Asked once: the next run doesn't ask again.
    line();
    expect(decisions()).toHaveLength(1);
    approve("feat/a");
    expect(line().merged).toEqual(["feat/a"]);
  });

  test("a change under mergeApproval says so in [merge decision], with why: ask the person first", () => {
    queue("feat/db", 2, { db: true });
    line();
    const text = decisions()[0]!.text;
    expect(text).toContain("mergeApproval: yes");
    expect(text).toContain("mergeApproval.paths db/**: db/s.sql");
    expect(text).toContain("ASK THE PERSON FIRST");
  });

  test("no main to hear it: the PR waits in line, never merged, and shows as waiting_user", () => {
    queue("feat/a", 1, { ask: true });
    updateLedger(main, (l) => {
      delete l.mains.t1;
      l.worktrees["feat/a"]!.owner = null;
    });
    for (let i = 0; i < 3; i++) expect(line().merged).toEqual([]);
    expect(calls("merge")).toEqual([]);
    expect(item("feat/a").state).toBe("waiting_user");
    expect(item("feat/a").history!.filter((h) => h.to === "waiting_user")).toHaveLength(1);
  });

  test("approved, then the change grows: asked again", () => {
    queue("feat/a", 1, { ask: true });
    line();
    approve("feat/a");
    Object.assign(gh.prs.get(1)!, { db: true });
    expect(line().merged).toEqual([]);
    expect(item("feat/a")).toMatchObject({ state: "waiting_user", why: "changed since it was approved; db/**: db/s.sql" });
    expect(item("feat/a").approved).toBeUndefined();
  });
});

describe("cleanup: the one delete check", () => {
  test("a live agent session keeps its worktree; the rest is done and the main's [merged] says to ask the person", () => {
    const wa = queue("feat/a", 1);
    queue("feat/b", 2);
    writeFileSync(join(home, "terminals.json"), JSON.stringify({ terminals: [{ address: "t9", agent: "claude-code", status: "working", state: "live", cwd: wa, labels: {} }] }));
    Object.assign(gh, { behindAllowed: true });
    // Run by the daemon: a main that runs the line itself reads [merged] in its output, not its inbox.
    const r = runQueue(main, { watch: false, interval: 0, timeout: 0, dryRun: false, by: "daemon", remove: (b) => void removed.push(b), io: gh.io() });
    expect(r.merged).toEqual(["feat/a", "feat/b"]);
    // b had no live session: removed. a's stays, but its merge is done (no state waits on the person).
    expect(removed).toEqual(["feat/b"]);
    expect(item("feat/a").state).toBe("done");
    expect(item("feat/a").history!.at(-1)!.why).toContain("worktree kept: its agent session is still open");
    const merged = inbox().find((x) => !x.worktree && x.branch === "feat/a" && x.text.startsWith("[merged]"))!;
    expect(merged.wake).toBe(true);
    expect(merged.text).toContain("ask the person whether to close it, then hwt rm -D --kill-agents feat-a");
    // Its session hears the merge too (a record in its own log), with how to go on.
    const told = inbox().find((x) => x.worktree && x.branch === "feat/a" && x.text.startsWith("[merged]"))!;
    expect(told.text).toContain("its session is still open");
    expect(told.text).toContain("git switch -c <new branch> origin/main");
  });

  test("an item an older hwt left in cleanup_asked retries its cleanup instead of crashing", () => {
    const wa = queue("feat/a", 1);
    gh.prs.get(1)!.state = "MERGED";
    Object.assign(gh.prs.get(1)!, { sha: "merge-1", mergedHead: "feat/a@0" });
    updateLedger(main, (l) => {
      const x = l.merges!.find((m) => m.branch === "feat/a")!;
      Object.assign(x, { state: "cleanup_asked" as MergeState, sha: "merge-1", merged_head: "feat/a@0" });
    });
    expect(readLedger(main).merges![0]!.state).toBe("cleaning");
    line();
    expect(item("feat/a").state).toBe("done");
    expect(removed).toEqual(["feat/a"]);
    expect(gh.worktrees.has(wa)).toBe(true); // the stand-in remove only records the branch
  });
});
