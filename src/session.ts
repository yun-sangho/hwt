// Main sessions: who they are, which one owns what, and the guard that keeps new/rm in them.
//
// A repo can have several main sessions, all in the main checkout (the session-start hook claims every session
// there). Each main owns the worktrees it makes, and those working sessions report to it alone.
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
 * old branch stays behind: its PR and that PR's merge (pr_merged). Carried over, a merge of the old branch's PR
 * would read as the new branch's.
 */
export function moveWorktree(l: Ledger, old: string, b: string): void {
  const w = l.worktrees[old];
  if (!w || l.worktrees[b]) return;
  const { pr: _pr, pr_merged: _merged, ...rest } = w;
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

/**
 * The main this caller is, if it claimed one: its id is in the ledger and it works in the main checkout, where it
 * claimed (a record an older hwt claimed in a worktree makes no main: that worktree is a working one).
 */
export function myMain(main: string, l = readLedger(main)): { id: string; record: MainRecord } | null {
  const id = selfId(l);
  const r = id ? l.mains[id] : undefined;
  return r && samePath(r.path, main) && samePath(workDir(), main) ? { id, record: r } : null;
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
  /** Mains that had this terminal before (a new agent session in it): their records came to this one. */
  took_over: string[];
}

/**
 * Register the caller as a main session of the main checkout. Other mains stay mains.
 * A main whose terminal this caller now has is gone (one agent per terminal): its worktrees, tasks and notes
 * come to this one, so a new session in the same terminal carries on the same work.
 */
export function claimMain(main: string, id = mainId()): Claim {
  if (!id) die("no agent session or hc terminal to name this main session by");
  const terminal = herdr.myTerminal() || null;
  if (terminal) herdr.label(terminal, mainLabel(main));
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
    l.mains[id] = { terminal, session: sessionFromEnv() || (id !== terminal ? id : null), path: main, claimed: stamp() };
  });
  return { id, terminal, path: main, took_over: tookOver };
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

/**
 * Whether a note holds its branch's merge for the person's yes. Only hwt note --branch B --ask-merge does now;
 * a branch note from before 0.4.11 (no ask_merge field) still does, as it did when it was written.
 */
export function noteAsksMerge(n: Pick<Note, "branch" | "ask_merge">): boolean {
  return !!n.branch && n.ask_merge !== false;
}

/**
 * The session-start briefing always carries every --keep note; past about this many characters of them, hwt note
 * --keep warns, since the briefing (BRIEF_MAX) has to give up the rest of the ledger to make room.
 */
export const KEEP_BUDGET = 5000;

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
