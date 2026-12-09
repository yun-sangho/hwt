// Whether the ledger still matches what it records: git's worktrees and GitHub's PRs. ledgerDrift reads only
// the ledger and the disk (it runs at every session start); syncGitHub asks GitHub and closes what it can prove
// over (the mq daemon runs it now and then, hwt sync on demand).
import { existsSync } from "node:fs";
import { readLedger, updateLedger, type Ledger } from "./ledger.ts";
import { noteOver, owns } from "./session.ts";
import { basename, has, run, stamp } from "./util.ts";

export interface Drift {
  kind: "task_without_worktree" | "task_pr_closed" | "worktree_gone" | "worktree_merged" | "keep_note_over";
  task?: string;
  branch?: string;
  /** keep_note_over: the note's n, as hwt status and hwt note --drop count it. */
  note?: number;
  pr?: number;
  /** What to run (after asking the person, where it says so). */
  fix: string;
}

const LIVE_MERGE = (s: string) => !["done", "failed", "dropped"].includes(s);

/**
 * Records of main <me> that no longer match the world:
 * - task_without_worktree: a running task whose worktree is gone with no merge on the way (the work was merged
 *   outside the queue, or dropped; hwt can't tell which).
 * - task_pr_closed: hwt sync found the task's PR closed without a merge.
 * - worktree_gone: an active worktree whose folder is gone (deleted by hand).
 * - worktree_merged: hwt sync found the PR of an open worktree merged outside the queue.
 * - keep_note_over: a --keep note whose branch, or everything it names, is over. It is still shown at every start;
 *   this asks the main to check with the person whether it still holds.
 */
export function ledgerDrift(l: Ledger, me: string, o: { git: boolean }): Drift[] {
  const out: Drift[] = [];
  const mine = (owner: string | null | undefined) => owns(me, owner);
  const live = (b: string) => (l.merges ?? []).some((m) => m.branch === b && LIVE_MERGE(m.state));
  for (const t of l.tasks ?? []) {
    if (t.state !== "running" || !t.branch || !mine(t.owner)) continue;
    if (t.pr_closed) {
      out.push({ kind: "task_pr_closed", task: t.id, branch: t.branch, pr: t.pr_closed, fix: `ask the person: hwt task drop ${t.id} --why "PR #${t.pr_closed} closed", or reopen the PR` });
      continue;
    }
    const w = l.worktrees[t.branch];
    if (w?.state !== "active" && !live(t.branch)) {
      out.push({ kind: "task_without_worktree", task: t.id, branch: t.branch, fix: `hwt task done ${t.id} --why "…" if its work landed, else hwt task drop ${t.id} --why "…"` });
    }
  }
  let n = 0;
  for (const x of l.notes) {
    if (!mine(x.owner)) continue;
    n++;
    if (x.keep && !x.replaced && noteOver(l, x)) {
      out.push({ kind: "keep_note_over", note: n, fix: `what this --keep note names is over, but it is shown at every start: ask the person whether it still holds; if not, hwt note --drop ${n}` });
    }
  }
  if (o.git) {
    for (const [b, w] of Object.entries(l.worktrees)) {
      if (w.state !== "active" || !mine(w.owner)) continue;
      if (!existsSync(w.path)) out.push({ kind: "worktree_gone", branch: b, fix: `hwt rm ${b} (records it as removed)` });
      else if (w.pr_merged && !live(b)) {
        out.push({ kind: "worktree_merged", branch: b, pr: w.pr_merged, fix: `PR #${w.pr_merged} is merged: ask the person, then hwt rm -D --kill-agents ${basename(w.path)}` });
      }
    }
  }
  return out;
}

/** Sync at most this often from the daemon (hwt sync always runs). */
export const SYNC_EVERY_MS = 10 * 60_000;

export interface SyncResult {
  checked: string[];
  tasks_done: { id: string; branch: string; pr: number }[];
  prs_closed: { id: string; branch: string; pr: number }[];
  worktrees_merged: { branch: string; pr: number }[];
  skipped?: string;
}

/** The newest PR from <branch> as gh sees it, or null (none, or gh failed). */
function latestPr(main: string, branch: string): { number: number; state: string } | null {
  const r = run(["gh", "pr", "list", "--head", branch, "--state", "all", "--limit", "5", "--json", "number,state"], { cwd: main });
  if (!r.ok) return null;
  try {
    const v = JSON.parse(r.out) as { number: number; state: string }[];
    return v.sort((a, b) => b.number - a.number)[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Compare the ledger with GitHub, for branches the merge queue isn't handling: a running task whose PR was merged
 * outside the queue is done; one whose PR was closed is marked (pr_closed) for the person to decide; an open
 * worktree whose PR was merged is marked (pr_merged). It never removes a worktree or drops a task by itself.
 */
export function syncGitHub(main: string, o: { force?: boolean; now?: number } = {}): SyncResult {
  const res: SyncResult = { checked: [], tasks_done: [], prs_closed: [], worktrees_merged: [] };
  const now = o.now ?? Date.now();
  const l = readLedger(main);
  if (!o.force && l.synced && now - Date.parse(l.synced) < SYNC_EVERY_MS) return { ...res, skipped: "synced recently" };
  if (!has("gh")) return { ...res, skipped: "no gh" };
  const live = (b: string) => (l.merges ?? []).some((m) => m.branch === b && LIVE_MERGE(m.state));
  const branches = new Set<string>();
  for (const t of l.tasks ?? []) if (t.state === "running" && t.branch && !live(t.branch)) branches.add(t.branch);
  for (const [b, w] of Object.entries(l.worktrees)) if (w.state === "active" && !w.pr_merged && !live(b)) branches.add(b);
  const found = new Map<string, { number: number; state: string }>();
  for (const b of branches) {
    res.checked.push(b);
    const pr = latestPr(main, b);
    if (pr) found.set(b, pr);
  }
  updateLedger(main, (x) => {
    x.synced = stamp();
    for (const t of x.tasks ?? []) {
      const pr = t.state === "running" && t.branch ? found.get(t.branch) : undefined;
      if (!pr) continue;
      if (pr.state === "MERGED") {
        Object.assign(t, { state: "done", closed: stamp() });
        t.why ??= `PR #${pr.number} merged outside the queue (hwt sync)`;
        delete t.pr_closed;
        res.tasks_done.push({ id: t.id, branch: t.branch!, pr: pr.number });
      } else if (pr.state === "CLOSED") {
        if (t.pr_closed !== pr.number) res.prs_closed.push({ id: t.id, branch: t.branch!, pr: pr.number });
        t.pr_closed = pr.number;
      } else delete t.pr_closed;
    }
    for (const [b, w] of Object.entries(x.worktrees)) {
      const pr = w.state === "active" ? found.get(b) : undefined;
      if (pr?.state === "MERGED" && !w.pr_merged) {
        w.pr_merged = pr.number;
        res.worktrees_merged.push({ branch: b, pr: pr.number });
      }
    }
  });
  return res;
}
