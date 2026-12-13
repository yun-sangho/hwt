// Main sessions: who they are, which one owns what, and the guard that keeps new/rm in them.
//
// A repo can have several main sessions. By default a main works in the main checkout (the session-start hook
// claims every session there); a working session can also become a main of its own with `hwt claim` in its
// worktree. Each main owns the worktrees it makes, and those working sessions report to it alone.
import { basename } from "./util.ts";
import { mainConfig, langFor } from "./config.ts";
import { currentBranch, samePath, toplevel } from "./git.ts";
import { childKey, workDir } from "./project.ts";
import * as herdr from "./herdr.ts";
import { appendInbox, readLedger, updateLedger, type InboxMessage, type Ledger, type MainRecord, type Note } from "./ledger.ts";
import { sessionFromEnv } from "./agents.ts";
import { messages } from "./messages.ts";
import { die, inboxId, stamp } from "./util.ts";

export const mainLabel = (main: string) => `hwt.main=${basename(main)}`;

export function isMainSessionRepo(main: string): boolean {
  return mainConfig(main).mainSession === true;
}

/**
 * This process's main-session id: its agent session id (it survives a resume and a new terminal), else its hc
 * terminal. Empty outside any agent and terminal: such a caller sees every main's records.
 */
export function mainId(): string {
  return sessionFromEnv() || herdr.myTerminal() || "";
}

/**
 * The id this caller is known by in the ledger: mainId() if a main has it, else the main whose terminal this is
 * (a hook may have claimed with a session id the shell doesn't carry). Else mainId(), for records it makes.
 */
export function selfId(l: Ledger): string {
  const id = mainId();
  if (id && l.mains[id]) return id;
  const t = herdr.myTerminal();
  const byTerminal = t ? Object.entries(l.mains).find(([, r]) => r.terminal === t)?.[0] : undefined;
  return byTerminal ?? id;
}

/** A record with no owner belongs to every main; an empty id (no session at all) sees everything. */
export function owns(me: string, owner: string | null | undefined): boolean {
  return !me || !owner || owner === me;
}

/**
 * A working session that switched its worktree to another branch (git switch -c …-2): its record is still under
 * the old branch, so its owner, task and criteria aren't found and its messages go to every main. Move the record
 * (and the tasks and notes of that branch) to the branch it is on now. Returns the key it is under.
 */
export function followBranch(main: string): string {
  const top = toplevel();
  if (!top || samePath(top, main)) return "";
  const b = currentBranch(top);
  if (!b || readLedger(main).worktrees[b]) return b;
  updateLedger(main, (l) => {
    const old = Object.entries(l.worktrees).find(([, w]) => w.state === "active" && samePath(w.path, top))?.[0];
    if (old) moveWorktree(l, old, b);
  });
  return b;
}

/**
 * Move the worktree record on <old> to <b> (followBranch), with its open tasks and its notes. What belongs to the
 * old branch stays behind: its PR, that PR's merge (pr_merged, merged_head) and the work after it. Carried over,
 * a merge of the old branch's PR would read as the new branch's, and every commit of the new branch as work after it.
 */
export function moveWorktree(l: Ledger, old: string, b: string): void {
  const w = l.worktrees[old];
  if (!w || l.worktrees[b]) return;
  const { pr: _pr, pr_merged: _merged, merged_head: _head, after_merge: _after, ...rest } = w;
  l.worktrees[b] = rest;
  delete l.worktrees[old];
  for (const t of l.tasks ?? []) if (t.branch === old && t.state !== "done" && t.state !== "dropped") t.branch = b;
  for (const n of l.notes) if (n.branch === old) n.branch = b;
}

/** The main that owns the worktree on <branch>, if any. */
export function ownerOf(l: Ledger, branch: string): string | null {
  return l.worktrees[branch]?.owner ?? null;
}

export function liveTerminal(r: MainRecord | undefined): string {
  if (!r?.terminal) return "";
  const t = herdr.terminal(r.terminal);
  return t && herdr.isLive(t) ? t.address : "";
}

/** The main this caller is, if it claimed one: its id is in the ledger and it works where it claimed. */
export function myMain(main: string, l = readLedger(main)): { id: string; record: MainRecord } | null {
  const id = selfId(l);
  const r = id ? l.mains[id] : undefined;
  return r && samePath(r.path, workDir()) ? { id, record: r } : null;
}

/**
 * Whether this caller acts as a main: a claimed main, or anyone in the main checkout.
 */
export function actsAsMain(main: string, l = readLedger(main)): boolean {
  if (myMain(main, l)) return true;
  return !childKey(main) && samePath(workDir(), main);
}

export interface Claim {
  id: string;
  terminal: string | null;
  path: string;
  /** A worktree's session became a main: the main that owned the worktree before. */
  promoted_from: string | null;
  /** Mains that had this terminal before (a new agent session in it): their records came to this one. */
  took_over: string[];
}

/**
 * Register the caller as a main session: in the project root, or as child <child> (a worktree)
 * whose session becomes a main of its own (it then owns that child record, and its old main is told). Other
 * mains stay mains.
 * A main whose terminal this caller now has is gone (one agent per terminal): its worktrees, tasks and notes
 * come to this one, so a new session in the same terminal carries on the same work.
 */
export function claimMain(main: string, child: string | null, id = mainId()): Claim {
  if (!id) die("no agent session or hc terminal to name this main session by");
  const terminal = herdr.myTerminal() || null;
  if (terminal) herdr.label(terminal, mainLabel(main));
  const path = child ? (readLedger(main).worktrees[child]?.path ?? die(`no child ${child} in the ledger`)) : main;
  let promotedFrom: string | null = null;
  const branch = child ?? "";
  const tookOver: string[] = [];
  updateLedger(main, (l) => {
    l.mains ??= {};
    if (terminal) {
      for (const [old, r] of Object.entries(l.mains)) {
        if (old === id || r.terminal !== terminal) continue;
        tookOver.push(old);
        delete l.mains[old];
      }
    }
    const moved = (o: string | null | undefined) => !!o && tookOver.includes(o);
    for (const w of Object.values(l.worktrees)) if (moved(w.owner)) w.owner = id;
    for (const t of l.tasks ?? []) if (moved(t.owner)) t.owner = id;
    for (const n of l.notes) if (moved(n.owner)) n.owner = id;
    const w = child ? l.worktrees[child] : undefined;
    if (w) {
      if (w.owner !== id) promotedFrom = w.owner ?? null;
      w.owner = id;
      w.self_main = true;
    }
    l.mains[id] = { terminal, session: sessionFromEnv() || (id !== terminal ? id : null), path, claimed: stamp() };
  });
  if (promotedFrom && promotedFrom !== id) {
    const text = messages(langFor(main)).promoted(basename(path), branch);
    notifyMain(main, promotedFrom, { branch, path, text, wake: false });
  }
  return { id, terminal, path, promoted_from: promotedFrom, took_over: tookOver };
}

/**
 * Put a message in one main's inbox and in front of it (a turn in its conversation). One that needs its decision
 * (wake) waits for an ack; a log entry is marked as needing nothing, and only keeps the main's picture current.
 */
export function notifyMain(main: string, to: string, m: { branch: string; path: string; text: string; wake: boolean }): boolean {
  const id = inboxId();
  const me = herdr.myTerminal();
  appendInbox(main, { id, at: stamp(), from: me, name: "", branch: m.branch, path: m.path, session: sessionFromEnv(), to, wake: m.wake, text: m.text });
  // A log entry goes to the main's terminal too, marked as needing nothing: the main keeps knowing where every
  // PR is without anyone asking it.
  const t = liveTerminal(readLedger(main).mains[to]);
  const tail = m.wake ? `(hwt inbox ${id})` : messages(langFor(main)).fyi(id);
  return !!t && t !== me && herdr.send(t, `${m.text} ${tail}`);
}

/**
 * Live terminals a message from <branch> goes to: its owner's, or, for a worktree with no owner, every live
 * main in the main checkout (they all read unowned mail).
 */
export function recipients(main: string, branch: string, l = readLedger(main)): string[] {
  const owner = ownerOf(l, branch);
  if (owner) {
    const t = liveTerminal(l.mains[owner]);
    return t ? [t] : [];
  }
  return [
    ...new Set(
      Object.values(l.mains)
        .filter((r) => samePath(r.path, main))
        .map(liveTerminal)
        .filter(Boolean),
    ),
  ];
}

/** A note about a branch whose work is over (worktree removed, or merge done): left out of status by default. */
export function noteIsOver(l: Ledger, branch: string | null): boolean {
  const w = branch ? l.worktrees[branch] : undefined;
  return !!branch && w?.state !== "active" &&
    (w?.state === "removed" || (l.merges ?? []).some((x) => x.branch === branch && x.state === "done"));
}

/**
 * Whether a note holds its branch's merge for the person's yes. Only hwt note --branch B --ask-merge does now;
 * a branch note from before 0.4.11 (no ask_merge field) still does, as it did when it was written.
 */
export function noteAsksMerge(n: Pick<Note, "branch" | "ask_merge">): boolean {
  return !!n.branch && n.ask_merge !== false;
}

/** PR states from GitHub (hwt status --prs), when they were read. */
export type PrStates = { number: number; state: string }[] | null;

/** A PR is over when GitHub says MERGED/CLOSED, else when the line merged it or every request for it was dropped. */
function prIsOver(l: Ledger, pr: number, prs: PrStates): boolean {
  const g = prs?.find((p) => p.number === pr);
  if (g) return g.state === "MERGED" || g.state === "CLOSED";
  const ms = (l.merges ?? []).filter((m) => m.pr === pr);
  return ms.length > 0 && (ms.some((m) => m.state === "done") || ms.every((m) => m.state === "dropped"));
}

/** A branch is over when its worktree is gone and its merge is done (or every request for it was dropped). */
function branchIsOver(l: Ledger, b: string): boolean {
  if (noteIsOver(l, b)) return true;
  const ms = (l.merges ?? []).filter((m) => m.branch === b);
  return l.worktrees[b]?.state !== "active" && ms.length > 0 && ms.every((m) => m.state === "dropped");
}

/** A branch with work going on: its worktree is open, or a merge request for it is. */
function branchIsLive(l: Ledger, b: string): boolean {
  return l.worktrees[b]?.state === "active" ||
    (l.merges ?? []).some((m) => m.branch === b && !["done", "failed", "dropped"].includes(m.state));
}

/**
 * What a note's text points at: PR numbers (#12), branch names the ledger knows (or a worktree's folder name, for
 * its branch), and task ids. A branch or folder name counts only when it has a "/" or "-" in it and stands alone,
 * so a plain word ("docs") isn't read as one.
 */
const esc = (b: string) => b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether <text> names branch or folder <b> on its own (only names with a "/" or "-", so not a plain word). */
function names(text: string, b: string): boolean {
  return /[/-]/.test(b) && new RegExp(`(^|[^\\w/.-])${esc(b)}($|[^\\w/-])`).test(text);
}

function noteRefs(l: Ledger, text: string): { prs: number[]; branches: string[]; tasks: string[] } {
  const prs = [...text.matchAll(/#(\d+)\b/g)].map((x) => Number(x[1]));
  const named = (b: string) => names(text, b);
  const branches = new Set([...Object.keys(l.worktrees), ...(l.merges ?? []).map((m) => m.branch)].filter(named));
  for (const [b, w] of Object.entries(l.worktrees)) if (named(basename(w.path))) branches.add(b);
  const tasks = (l.tasks ?? []).filter((t) => new RegExp(`(^|[^\\w])${esc(t.id)}($|[^\\w])`).test(text)).map((t) => t.id);
  return { prs, branches: [...branches], tasks };
}

/** Days after which a note leaves status (.hwt.json notes.hideAfterDays; 0: never). */
export function noteHideDays(main: string): number {
  const d = mainConfig(main).notes?.hideAfterDays;
  return typeof d === "number" && d >= 0 ? d : 14;
}

/**
 * Why status leaves a note out, or null to show it. Never a --keep note (only --replaces hides one), nor one that
 * holds a live branch's merge. "replaced": a later note took its place. "done": its branch is over, or everything
 * its text points at (PRs, branches, worktrees, tasks) is over. "old": older than days.
 * Nothing is deleted: hwt status --full and hwt note ls --all show every note.
 */
export function noteHidden(
  l: Ledger, n: Pick<Note, "at" | "branch" | "text" | "ask_merge" | "keep" | "replaced">, o: { days: number; prs?: PrStates; now?: number },
): "done" | "old" | "replaced" | null {
  if (n.replaced) return "replaced";
  // A --keep note is the person's standing rule: it goes to every start until --drop or --replaces takes it out.
  if (n.keep) return null;
  if (n.branch && noteAsksMerge(n) && branchIsLive(l, n.branch)) return null;
  if (noteOver(l, n, o.prs)) return "done";
  const at = Date.parse(n.at);
  if (o.days > 0 && Number.isFinite(at) && (o.now ?? Date.now()) - at > o.days * 86_400_000) return "old";
  return null;
}

/** Whether what a note is about is over: its branch, or every PR, branch, worktree and task its text names. */
export function noteOver(l: Ledger, n: Pick<Note, "branch" | "text">, prs?: PrStates): boolean {
  if (n.branch && branchIsOver(l, n.branch)) return true;
  const r = noteRefs(l, n.text);
  const taskOver = (id: string) => ["done", "dropped"].includes(l.tasks?.find((t) => t.id === id)?.state ?? "");
  return r.prs.length + r.branches.length + r.tasks.length > 0 &&
    r.prs.every((p) => prIsOver(l, p, prs ?? null)) && r.branches.every((b) => branchIsOver(l, b)) && r.tasks.every(taskOver);
}

export interface About {
  branches?: string[];
  tasks?: string[];
  prs?: number[];
}

/**
 * The notes of main <me> about what an action touches, as status shows them (n as --drop counts it): notes on the
 * branch, or naming it, its task, its PR or its worktree folder. A task brings its branch; a branch its tasks and
 * PRs. hwt hands these over when the main acts (new, task decide, line approve, a merge approval request), so it
 * doesn't have to know which notes to look up.
 */
/** What an action touches, widened: a task brings its branch, a PR its branch, a branch its tasks and PRs. */
export function expandAbout(l: Ledger, about: About): { branches: Set<string>; tasks: Set<string>; prs: Set<number> } {
  const branches = new Set(about.branches ?? []);
  const tasks = new Set(about.tasks ?? []);
  const prs = new Set(about.prs ?? []);
  for (const t of l.tasks ?? []) if (tasks.has(t.id) && t.branch) branches.add(t.branch);
  for (const m of l.merges ?? []) if (m.pr && prs.has(m.pr)) branches.add(m.branch);
  for (const t of l.tasks ?? []) if (t.branch && branches.has(t.branch)) tasks.add(t.id);
  for (const m of l.merges ?? []) if (m.pr && branches.has(m.branch)) prs.add(m.pr);
  // A worktree's folder name stands for its branch too (facts carry both).
  for (const [b, w] of Object.entries(l.worktrees)) if (branches.has(b)) branches.add(basename(w.path));
  return { branches, tasks, prs };
}

export function relatedNotes(main: string, l: Ledger, me: string, about: About): { n: number; text: string; keep?: true; from_worktree?: string }[] {
  const { branches, tasks, prs } = expandAbout(l, about);
  if (!branches.size && !tasks.size && !prs.size) return [];
  const days = noteHideDays(main);
  const out: { n: number; text: string; keep?: true; from_worktree?: string }[] = [];
  let n = 0;
  for (const x of l.notes) {
    if (!owns(me, x.owner)) continue;
    n++;
    if (noteHidden(l, x, { days })) continue;
    const r = noteRefs(l, x.text);
    // A branch the ledger doesn't know yet (hwt new is making it) is looked for by name too.
    const hit = (!!x.branch && branches.has(x.branch)) || r.branches.some((b) => branches.has(b)) || [...branches].some((b) => names(x.text, b)) ||
      r.tasks.some((t) => tasks.has(t)) || r.prs.some((p) => prs.has(p));
    if (hit) out.push({ n, text: x.text, ...(x.keep ? { keep: true as const } : {}), ...(x.from_worktree ? { from_worktree: x.from_worktree } : {}) });
  }
  return out;
}

/**
 * The session-start briefing always carries every --keep note; past about this many characters of them, hwt note
 * --keep warns, since the briefing (BRIEF_MAX) has to give up the rest of the ledger to make room.
 */
export const KEEP_BUDGET = 5000;

/**
 * Notes that read like <text>, most alike first: Dice similarity of character pairs, after a leading label such as
 * "사용자 결정(12-09):" (every note has one, so it would make them all look alike).
 */
export function similarNotes<T extends { text: string }>(text: string, notes: T[], min = 0.45): T[] {
  const pairs = (t: string) => {
    const s = t.replace(/^[^:：\n]{0,40}[:：]\s*/, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    const g = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2));
    return g;
  };
  const a = pairs(text);
  if (a.size < 3) return [];
  return notes
    .map((n) => {
      const b = pairs(n.text);
      let common = 0;
      for (const g of b) if (a.has(g)) common++;
      return { n, score: (2 * common) / (a.size + b.size || 1) };
    })
    .filter((x) => x.score >= min)
    .sort((x, y) => y.score - x.score)
    .map((x) => x.n);
}

/** Text that reads like a merge approval ("the person approved PR #12", "사용자 승인 #12 머지"). */
export function looksLikeApproval(text: string): boolean {
  return /승인|approv/i.test(text) && /머지|merge|#\d+/i.test(text);
}

/** Whether main <me> reads message <m>: addressed to it, or from a worktree it owns (or nobody owns); never a working session's log. */
export function readsMessage(l: Ledger, me: string, m: InboxMessage): boolean {
  if (m.worktree) return false;
  if (!me) return true;
  if (m.to) return m.to === me;
  return owns(me, ownerOf(l, m.branch));
}

/**
 * With "mainSession": true in the main checkout's .hwt.json, refuse unless the caller acts as a main (in the
 * main checkout, or a claimed main in its worktree). Guards new, rm, adopt, hold, a main's own mailbox (inbox,
 * ack, wait) and its notes: a working session must not mark its main's mail handled, nor write the main's notes
 * (it reports a decision with hwt tell "[decision] …" and the main notes it).
 */
export function mainOnly(main: string, cmd: "new" | "rm" | "adopt" | "inbox" | "ack" | "wait" | "note" | "hold"): void {
  if (process.env.HWT_ANYWHERE) return;
  if (!isMainSessionRepo(main)) return;
  const l = readLedger(main);
  if (actsAsMain(main, l)) return;
  const owner = ownerOf(l, childKey(main));
  const now = owner ? liveTerminal(l.mains[owner]) : "";
  die(messages(langFor(main)).mainOnly(main, cmd, now));
}
