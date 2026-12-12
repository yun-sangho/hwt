// Whether the ledger still matches what it records: git's worktrees and GitHub's PRs. ledgerDrift reads only
// the ledger and the disk (it runs at every session start); syncGitHub asks GitHub and closes what it can prove
// over (the line daemon runs it now and then, hwt sync on demand).
import { existsSync } from "node:fs";
import { afterMerge, afterMergeFound, afterMergeKey, type AfterMerge, type AfterMergeRecord } from "./aftermerge.ts";
import { langFor } from "./config.ts";
import { holdAskDays, holdOver, isTalkHold, reviewedFrom } from "./hold.ts";
import * as herdr from "./herdr.ts";
import { readLedger, updateLedger, type Ledger, type Merge } from "./ledger.ts";
import { messages } from "./messages.ts";
import { baseBranch, hasOrigin } from "./mq.ts";
import { noteOver, notifyMain, owns } from "./session.ts";
import { basename, has, run, stamp } from "./util.ts";

export interface Drift {
  kind:
    | "task_without_worktree" | "task_pr_closed" | "worktree_gone" | "worktree_merged" | "keep_note_over"
    | "commits_after_merge" | "dirty_after_merge" | "hold_over";
  task?: string;
  branch?: string;
  /** keep_note_over: the note's n, as hwt status and hwt note --drop count it. */
  note?: number;
  pr?: number;
  /** commits_after_merge: how many, and whether some are on origin. */
  commits?: number;
  pushed?: boolean;
  /** hold_over: the hold's reason and why it is over. */
  hold?: string;
  why?: string;
  /** What to run (after asking the person, where it says so). */
  fix: string;
}

const LIVE_MERGE = (s: string) => !["done", "failed", "dropped"].includes(s);

/**
 * Records of main <me> that no longer match the world:
 * - task_without_worktree: a running task whose worktree is gone with no merge on the way (the work was merged
 *   outside the line, or dropped; hwt can't tell which).
 * - task_pr_closed: hwt sync found the task's PR closed without a merge.
 * - worktree_gone: an active worktree whose folder is gone (deleted by hand).
 * - worktree_merged: hwt sync found the PR of an open worktree merged outside the line.
 * - keep_note_over: a --keep note whose branch, or everything it names, is over. It is still shown at every start;
 *   this asks the main to check with the person whether it still holds.
 * - commits_after_merge / dirty_after_merge: the merge line's cleanup or hwt sync found work on a merged branch
 *   past the head that merged (pushed or not), or uncommitted changes in its worktree: none of it is in the merge.
 * - hold_over: a worktree on hold whose hold is over (its --until met, or held past holds.askAfterDays; see
 *   hold.ts). hwt doesn't release it: the main asks the person in one line whether it can go.
 * main: where to read the inbox for --until reviewed, and .hwt.json (without it, reviewed holds wait for the days).
 */
export function ledgerDrift(l: Ledger, me: string, o: { git: boolean; main?: string; now?: number }): Drift[] {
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
  const check = { ledger: l, days: o.main ? holdAskDays(o.main) : 7, now: o.now, ...(o.main ? { reviewed: reviewedFrom(o.main) } : {}) };
  for (const [b, w] of Object.entries(l.worktrees)) {
    if (w.state !== "active" || !w.hold || !mine(w.owner) || (o.git && !existsSync(w.path))) continue;
    const why = holdOver(b, w, check);
    if (!why) continue;
    const wt = o.git ? basename(w.path) : b;
    const fix = isTalkHold(w)
      ? `ask the person in one line whether they are done talking with ${wt}'s session; yes: hwt rm --release-hold --person-said-done "<their words>" -D --kill-agents ${wt}; no: hwt hold ${wt} "<reason>" --until <date>`
      : `ask the person in one line whether ${wt} can go; yes: hwt rm --release-hold -D --kill-agents ${wt}; no: hwt hold ${wt} "<reason>" --until merged|reviewed|<date>`;
    out.push({ kind: "hold_over", branch: b, hold: w.hold.slice(0, 160), why, fix });
  }
  if (o.git) {
    const after = afterMergeRecords(l);
    for (const x of after) {
      if (!mine(l.worktrees[x.branch]?.owner)) continue;
      out.push(...afterMergeDrift(x.branch, x.pr, x.path, x.after));
    }
    // Work after the merge says what to do with that worktree; worktree_merged's rm -D would lose it.
    const afterBranches = new Set(after.map((x) => x.branch));
    for (const [b, w] of Object.entries(l.worktrees)) {
      if (w.state !== "active" || !mine(w.owner)) continue;
      if (!existsSync(w.path)) out.push({ kind: "worktree_gone", branch: b, fix: `hwt rm ${b} (records it as removed)` });
      // A held one is hold_over's: kept until the person says it can go.
      else if (w.pr_merged && !live(b) && !afterBranches.has(b) && !w.hold) {
        out.push({ kind: "worktree_merged", branch: b, pr: w.pr_merged, fix: `PR #${w.pr_merged} is merged: ask the person, then hwt rm -D --kill-agents ${basename(w.path)}` });
      }
    }
  }
  return out;
}

function afterMergeDrift(branch: string, pr: number | null, path: string, a: AfterMergeRecord): Drift[] {
  const out: Drift[] = [];
  const h = a.merged_head.slice(0, 7);
  const what = pr ? `PR #${pr}` : `the merge of ${branch}`;
  const wt = basename(path);
  if (a.commits) {
    out.push({
      kind: "commits_after_merge", branch, ...(pr ? { pr } : {}), commits: a.commits, pushed: a.pushed,
      fix: `${a.commits} commit(s) on ${branch} after ${what} merged (at ${h})${a.pushed ? ", pushed to origin," : ""} are not in it: don't report them as shipped. ` +
        `Its working session, if live, was told to put them in a new PR; if it isn't, ask the person: a new worktree for them (git cherry-pick ${h}..${a.pushed ? `origin/${branch}` : branch} onto the base), or drop them` +
        `${a.pushed ? ` (git push origin --delete ${branch})` : ""}`,
    });
  }
  if (a.dirty) {
    out.push({
      kind: "dirty_after_merge", branch, ...(pr ? { pr } : {}),
      fix: `${wt} has uncommitted changes after ${what} merged, so it can't be removed (hwt rm: uncommitted changes) and they are in no PR. ` +
        `Its working session, if live, was told to commit them to a new branch and PR; if the person says to discard them: hwt rm -f -D --kill-agents ${wt}`,
    });
  }
  return out;
}

/** Look at merges done this long ago at most for work after them. */
export const AFTER_MERGE_DAYS = 30;

/** The worktree on a merge item's branch is the one it was queued from (see afterMergeCandidates). */
export function sameWorktree(x: Merge, w: Ledger["worktrees"][string]): boolean {
  if (x.wt_uid) return w.uid === x.wt_uid;
  if (x.wt_created) return w.created === x.wt_created;
  return Date.parse(w.created) <= Date.parse(x.requested);
}

/** When a merge item was done (its last move), as epoch ms. */
const doneAt = (x: Merge) => Date.parse(x.history?.at(-1)?.at ?? x.requested);

/**
 * Merged branches to look at for work after the merge: done merges with a merged head (the latest for their
 * branch, and no later request from the same worktree: a new PR from there carries the follow-up), and open
 * worktrees hwt sync found merged outside the line.
 */
export function afterMergeCandidates(l: Ledger, now: number): { branch: string; pr: number | null; path: string; head: string; active: boolean; item?: string }[] {
  const merges = l.merges ?? [];
  const out: ReturnType<typeof afterMergeCandidates> = [];
  merges.forEach((x, i) => {
    if (x.state !== "done" || !x.merged_head) return;
    if (merges.slice(i + 1).some((y) => y.state !== "dropped" && (y.branch === x.branch || y.path === x.path))) return;
    if (now - doneAt(x) > AFTER_MERGE_DAYS * 86_400_000) return;
    const w = l.worktrees[x.branch];
    // The branch name taken again by a new worktree: new work, not left over from this merge. By its uid; items
    // from before wt_uid by its created stamp (in seconds: two made in one second look alike), and before
    // wt_created, one made after this was queued (its own came before).
    if (w && !sameWorktree(x, w)) return;
    out.push({ branch: x.branch, pr: x.pr, path: x.path, head: x.merged_head, active: w?.state === "active" && w.path === x.path, item: x.id });
  });
  for (const [b, w] of Object.entries(l.worktrees)) {
    if (w.state !== "active" || !w.pr_merged || !w.merged_head) continue;
    if (merges.some((y) => y.branch === b && y.state !== "dropped")) continue;
    out.push({ branch: b, pr: w.pr_merged, path: w.path, head: w.merged_head, active: true });
  }
  return out;
}

/** Recorded work after a merge, wherever it is recorded (merge item, or worktree merged outside the line). */
function afterMergeRecords(l: Ledger): { branch: string; pr: number | null; path: string; after: AfterMergeRecord }[] {
  const out: ReturnType<typeof afterMergeRecords> = [];
  for (const x of l.merges ?? []) if (x.after_merge && afterMergeFound(x.after_merge)) out.push({ branch: x.branch, pr: x.pr, path: x.path, after: x.after_merge });
  for (const [b, w] of Object.entries(l.worktrees)) if (w.after_merge && afterMergeFound(w.after_merge)) out.push({ branch: b, pr: w.pr_merged ?? null, path: w.path, after: w.after_merge });
  return out;
}

export interface AfterMergeFound {
  branch: string;
  pr: number | null;
  commits: number;
  pushed: boolean;
  dirty: boolean;
}

/**
 * Look at merged branches for work after the merge (see afterMergeCandidates): record it for ledger_drift, and
 * when it is new or changed, tell the working session (if live) how to put it in a new PR and its main (a
 * record). What is gone, or now on its way in a new PR, is cleared.
 */
export function checkAfterMerge(main: string, now = Date.now()): AfterMergeFound[] {
  const l = readLedger(main);
  const cands = afterMergeCandidates(l, now);
  const stale = (l.merges ?? []).some((x) => x.after_merge) || Object.values(l.worktrees).some((w) => w.after_merge);
  if (!cands.length && !stale) return [];
  if (cands.length && hasOrigin(main)) run(["git", "fetch", "-q", "--prune", "origin"], { cwd: main });
  const base = baseBranch(main);
  const seen = new Map<string, { c: (typeof cands)[number]; a: AfterMerge | null }>();
  for (const c of cands) seen.set(c.item ?? `wt:${c.branch}`, { c, a: afterMerge(main, { branch: c.branch, path: c.active ? c.path : null, head: c.head, base }) });
  const found: AfterMergeFound[] = [];
  const tell: { c: (typeof cands)[number]; a: AfterMerge }[] = [];
  const apply = (key: string, rec: { after_merge?: AfterMergeRecord }) => {
    const s = seen.get(key);
    // Not looked at (no longer a candidate) or nothing there: cleared. Not comparable (null): left as it was.
    if (!s) return void delete rec.after_merge;
    if (!s.a) return;
    if (!afterMergeFound(s.a)) return void delete rec.after_merge;
    const k = afterMergeKey(s.a);
    const prev = rec.after_merge;
    rec.after_merge = { ...s.a, at: prev && afterMergeKey(prev) === k ? prev.at : stamp(), ...(prev?.told ? { told: prev.told } : {}) };
    if (prev?.told !== k) {
      rec.after_merge.told = k;
      tell.push({ c: s.c, a: s.a });
    }
    found.push({ branch: s.c.branch, pr: s.c.pr, commits: s.a.commits, pushed: s.a.pushed, dirty: s.a.dirty });
  };
  updateLedger(main, (x) => {
    for (const y of x.merges ?? []) if (y.after_merge || seen.has(y.id)) apply(y.id, y);
    for (const [b, w] of Object.entries(x.worktrees)) if (w.after_merge || seen.has(`wt:${b}`)) apply(`wt:${b}`, w);
  });
  const m = messages(langFor(main));
  const owners = readLedger(main);
  for (const { c, a } of tell) {
    const text = `${m.tags.afterMerge} ${c.item ? `${c.item} ` : ""}${c.branch}: ${m.afterMergeWorker(c.pr, c.branch, a, base)}`;
    const agent = c.active ? herdr.agentIn(c.path)?.address : undefined;
    if (agent) herdr.send(agent, text);
    const owner = owners.worktrees[c.branch]?.owner;
    const line = `${m.tags.afterMerge} ${c.branch}${c.pr ? ` PR #${c.pr}` : ""}: ${a.commits ? `${a.commits} commit(s)${a.pushed ? " (pushed)" : ""} after the merge` : ""}${a.commits && a.dirty ? ", " : ""}${a.dirty ? "uncommitted changes" : ""} not in it${agent ? "; its working session was told" : "; no live working session: see ledger_drift"}`;
    if (owner) notifyMain(main, owner, { branch: c.branch, path: c.path, text: line, wake: false });
  }
  return found;
}

/** Sync at most this often from the daemon (hwt sync always runs). */
export const SYNC_EVERY_MS = 10 * 60_000;

export interface SyncResult {
  checked: string[];
  tasks_done: { id: string; branch: string; pr: number }[];
  prs_closed: { id: string; branch: string; pr: number }[];
  worktrees_merged: { branch: string; pr: number }[];
  /** Merged branches with work after the merge, not in it (see checkAfterMerge). */
  after_merge: AfterMergeFound[];
  skipped?: string;
}

/** The newest PR from <branch> as gh sees it, or null (none, or gh failed). */
function latestPr(main: string, branch: string): { number: number; state: string; headRefOid?: string } | null {
  const r = run(["gh", "pr", "list", "--head", branch, "--state", "all", "--limit", "5", "--json", "number,state,headRefOid"], { cwd: main });
  if (!r.ok) return null;
  try {
    const v = JSON.parse(r.out) as { number: number; state: string; headRefOid?: string }[];
    return v.sort((a, b) => b.number - a.number)[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Compare the ledger with GitHub, for branches the merge line isn't handling: a running task whose PR was merged
 * outside the line is done; one whose PR was closed is marked (pr_closed) for the person to decide; an open
 * worktree whose PR was merged is marked (pr_merged). It never removes a worktree or drops a task by itself.
 */
export function syncGitHub(main: string, o: { force?: boolean; now?: number } = {}): SyncResult {
  const res: SyncResult = { checked: [], tasks_done: [], prs_closed: [], worktrees_merged: [], after_merge: [] };
  const now = o.now ?? Date.now();
  const l = readLedger(main);
  if (!o.force && l.synced && now - Date.parse(l.synced) < SYNC_EVERY_MS) return { ...res, skipped: "synced recently" };
  if (!has("gh")) return { ...res, skipped: "no gh" };
  const live = (b: string) => (l.merges ?? []).some((m) => m.branch === b && LIVE_MERGE(m.state));
  const branches = new Set<string>();
  for (const t of l.tasks ?? []) if (t.state === "running" && t.branch && !live(t.branch)) branches.add(t.branch);
  for (const [b, w] of Object.entries(l.worktrees)) if (w.state === "active" && !w.pr_merged && !live(b)) branches.add(b);
  const found = new Map<string, { number: number; state: string; headRefOid?: string }>();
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
        t.why ??= `PR #${pr.number} merged outside the line (hwt sync)`;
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
        if (pr.headRefOid) w.merged_head = pr.headRefOid;
        res.worktrees_merged.push({ branch: b, pr: pr.number });
      }
    }
  });
  res.after_merge = checkAfterMerge(main, now);
  return res;
}
