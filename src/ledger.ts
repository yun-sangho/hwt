// Main-session state, kept in <git common dir>/hwt/ (a plain folder's: ~/.local/state/hwt/projects/…), shared by
// every checkout and never committed:
//   ledger.json  {mains, notes, worktrees, tasks, merges}   rewritten under a lock (the one before: ledger.json.bak)
//   inbox.jsonl  one line per `hwt tell` (worker → its main), appended, never rewritten
//   acked        ids a main session has handled, one per line
//   shown        ids hwt has put in front of a main (inbox, wait, status): ack --all acks only these
// A repo can have several main sessions. Each owns the worktrees it made (worktree.owner = its id), and the
// tasks, notes, inbox messages and merge requests that come with them. Records with no owner (made before
// there were owners, or by no session at all) belong to every main.
// The format is the one the original zsh hwt wrote, so both can read the same ledger.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isGit, stateDirFor } from "./project.ts";
import { rememberRepo } from "./repos.ts";
import { die, shQuote, sleepMs } from "./util.ts";
import type { AfterMergeRecord } from "./aftermerge.ts";
import type { AskReason, Delegation } from "./delegation.ts";

/** A main session. Its id is its agent session id, else its hc terminal (see mainId). */
export interface MainRecord {
  terminal: string | null;
  session: string | null;
  /** Where it works: the main checkout, or a worktree whose working session became a main (hwt claim there). */
  path: string;
  claimed: string;
}

export interface Note {
  at: string;
  owner?: string | null;
  branch: string | null;
  text: string;
  /**
   * A note on a branch holds its merge for the person's yes (hwt note --branch B --ask-merge). Notes written
   * before 0.4.11 have no field: a branch note then still holds the merge, as it always did. Notes written since
   * carry it, true or false, so only an explicit --ask-merge holds.
   */
  ask_merge?: boolean;
  /** hwt note --keep: a standing rule, never hidden from status for its age. */
  keep?: boolean;
  /** When a later note replaced this one (hwt note --replaces <n>): hidden, never deleted. */
  replaced?: string;
  /**
   * hwt note --from <worktree>: the main didn't hear this from the person; a working session relayed it (a
   * [decision] tell). The worktree folder it came from, so the main can tell it from what the person said here.
   */
  from_worktree?: string;
}

export interface WorktreeRecord {
  path: string;
  title?: string;
  agent?: string;
  terminal: string | null;
  name: string | null;
  session: string | null;
  task?: string;
  /** The main session this worktree reports to. A promoted worktree owns itself. */
  owner?: string | null;
  /** Its session became a main of its own (hwt claim there). */
  self_main?: boolean;
  /** What must hold in production once its PR is deployed (hwt new --verify); its merge request carries it. */
  verify?: string[];
  /** Its PR, once the working session queued it (hwt line add --pr): the Herdr space is named "pr-<n> <title>". */
  pr?: number;
  /**
   * Its work runs no dev server or tests (research, docs, marketing): hwt new --light, or hwt light. It counts
   * against .hwt.json maxActive.light, not maxActive.code (a plain-number maxActive counts every worktree).
   */
  light?: boolean;
  /** "folder": a child in a plain folder, no checkout of its own. Default: a git worktree. */
  kind?: "worktree" | "folder";
  /** The Herdr space hwt opened for it. */
  space?: string | null;
  created: string;
  /**
   * Made once when the worktree is made (kept when it reopens): which worktree this is. A branch name taken again
   * gets a new one, even in the same second as the last (created is in seconds). Records from before 0.4.21 have none.
   */
  uid?: string;
  /** Kept until the person releases it (hwt hold): rm and the merge line's cleanup leave it. The reason. */
  hold?: string | null;
  /** When the hold ends (hwt hold --until): "merged", "reviewed" or a local date YYYY-MM-DD. See hold.ts. */
  hold_until?: string;
  /** When the hold was set (holds from before --until have none: see heldSince). */
  hold_at?: string;
  /**
   * The hold is cleanup's "still talking after the merge": the person was talking with its session when the merge
   * queue cleaned up. Its agent terminal then, the hc turn it had finished, whether it was working, and how many
   * hwt sends the main has put into it since (each is a turn that isn't the person's). hold --release and
   * rm --release-hold read the terminal again and refuse if the person may still be talking, unless
   * --person-said-done carries what the person said.
   */
  hold_talk?: HoldTalk;
  /**
   * Where the talk with its session stood when hwt hold set the hold (same shape as hold_talk): hwt status shows
   * the turns the person had with it since (talk_since_hold). Information only: it holds nothing back.
   */
  hold_mark?: HoldTalk;
  /** Who set the hold: "session" when its working session kept it (hwt cleanup --keep); else the main or cleanup. */
  hold_by?: "session";
  /**
   * The [cleanup check] sent to its live working session before its worktree goes (the merge line's cleanup, or
   * hwt rm), and its answer (hwt cleanup --ok | --keep). A --keep answer also holds the worktree (hold_by).
   */
  cleanup_ask?: CleanupAsk;
  /** Holds released (hold --release, rm --release-hold): what was held, and what the person said, if given. */
  hold_released?: { at: string; hold: string; until?: string; person_said?: string; talk?: string }[];
  /** Its working session said the work ended without a PR (hwt done): when, its summary, the message to the main. */
  done?: { at: string; summary: string; inbox: string };
  /** hwt sync found this branch's PR merged outside the line while the worktree is still open. */
  pr_merged?: number;
  /** That PR's head when it merged (hwt sync), to tell later work on the branch from the merged one. */
  merged_head?: string;
  /** Work on the branch after that merge, not in it (hwt sync): ledger_drift until it is gone or in a new PR. */
  after_merge?: AfterMergeRecord;
  state: "active" | "removed";
  removed?: string;
}

export type TaskState = "queued" | "decided" | "running" | "done" | "dropped";

export interface Task {
  id: string;
  title: string;
  detail: string;
  touches: string[];
  from: string;
  owner?: string | null;
  added: string;
  state: TaskState;
  decision: string | null;
  /** What must hold in production once it ships (hwt new --task-id … --verify). */
  verify?: string[];
  why: string | null;
  branch: string | null;
  decided?: string;
  started?: string;
  closed?: string;
  /** hwt sync found its branch's PR closed without a merge: the person decides (task drop, or reopen). */
  pr_closed?: number;
}

/** A [cleanup check]: when, to which terminal, from where (the line's cleanup of merge <merge>, or hwt rm), the answer. */
export interface CleanupAsk {
  at: string;
  terminal: string;
  by: "line" | "rm";
  merge?: string;
  answer?: { at: string; ok: boolean; reason?: string };
}

/** A held session's agent terminal, its finished hc turn, whether it was working, the main's hwt sends since. */
export interface HoldTalk {
  terminal: string;
  turn: number;
  working: boolean;
  at: string;
  sent?: number;
  /**
   * hwt's own notices put into the session since (the [merged] cleanup sends a kept session): not the person's
   * turns. hwt status leaves them out of talk_since_hold; the release guard still counts them, so a release
   * there keeps asking for the person's words.
   */
  notified?: number;
}

/** Merge request states. The allowed moves between them are in mq.ts (MOVES). */
export type MergeState =
  | "queued" // waiting its turn
  | "updating" // the runner brought the PR up to date with its base; waiting for CI again
  | "waiting_user" // needs the person's yes (hwt line approve)
  | "merging"
  | "verifying" // merged; the repo's deploy check runs
  | "checking" // deployed; the working session checks the live site (verify, post_deploy), then releases it
  | "cleaning" // verified; worktree, agent and branches go
  | "cleanup_asked" // merged and finished but for its worktree: its live session was asked ([cleanup check]), answers within mergeLine.cleanupAsk
  | "done"
  | "returned" // back to the working session to fix; it mq adds again
  | "failed" // the deploy check failed after the merge
  | "dropped";

export interface MergeEvent {
  at: string;
  from: MergeState | null;
  to: MergeState;
  by: string;
  why: string | null;
}

export interface Merge {
  id: string;
  branch: string;
  pr: number | null;
  path: string;
  from: string;
  note: string;
  requested: string;
  /**
   * When its worktree was made (the worktree's created), if queued from one: a worktree on the branch with another
   * created stamp is a new one that took the name again. Stamps are in seconds, so comparing with requested can't tell.
   */
  wt_created?: string;
  /** Its worktree's uid, if queued from one: a worktree on the branch with another uid is a new one. Wins over wt_created. */
  wt_uid?: string;
  state: MergeState;
  why: string | null;
  /** Place in line: enqueue order, kept when the same branch is queued again after a return. */
  seq?: number;
  /** Higher goes first. Default 0. */
  priority?: number;
  /** Branches whose merges must be done first. */
  after?: string[];
  /** Times the runner brought the PR up to date with its base. */
  updates?: number;
  /** The merge commit, once merged. */
  sha?: string;
  /** The PR's head that GitHub merged: commits on the branch past it are not in the merge. */
  merged_head?: string;
  /**
   * Work on the branch after the merge (commits past merged_head, uncommitted changes in its worktree), seen at
   * cleanup or by hwt sync: not in the merge. ledger_drift until it is gone or the worktree queues a new PR.
   */
  after_merge?: AfterMergeRecord;
  /** What must hold in production after the deploy: the main's criteria (hwt new --verify), only it changes them. */
  verify?: string[];
  /** Risks of this implementation to check after the deploy: the working session's (hwt line add --post-deploy). */
  post_deploy?: string[];
  /** checking: when it started; released (hwt line release) with what the check found; overdue: the main was told. */
  checking_since?: string;
  released?: string;
  check_result?: string;
  /** Checks the working session couldn't make yet (hwt line release --defer): each went to the owning main as a task. */
  deferred?: { check: string; task: string }[];
  check_overdue?: string;
  /** The deploy check running for it now (verifying), by which process: hwt line daemon status shows it. */
  deploy_check?: DeployCheckRun;
  history?: MergeEvent[];
  approved?: string;
  approved_why?: string;
  /** What was approved: the patch id of the PR's change (base...head). A different change asks again. */
  approved_patch?: string;
  /** The patch id the person was asked about ([merge approval]); approve records it. */
  asked_patch?: string;
  /** Why it was asked about ([merge approval]): mergeApproval paths or lines, a --ask-merge note, branch protection. */
  ask_reasons?: AskReason[];
  /** The delegation (hwt line policy) that let the main say yes itself, when the request was sent. */
  delegated?: string;
  /** When the runner first saw its worktree dirty or with unpushed commits (cleared once it is clean and pushed). */
  dirty_since?: string;
  /**
   * The working session's agent terminal when it queued (line add) or released (line release) this item, and the
   * hc turn it may reach without anyone having talked to it: its turn then, plus the one it was in. Past that,
   * cleanup keeps the worktree and its terminal (the person is still talking with it). sent: turns the main's
   * hwt send put into it since (not the person's).
   */
  talk?: { terminal: string; turn: number; sent?: number };
  [stateStamp: string]: unknown;
}

/** One runner at a time drains the line, whichever main started it. */
export interface DeployCheckRun {
  /** "deploy" (mergeLine.deploy, the push runs) or "script" (mergeLine.verify). */
  kind: "deploy" | "script";
  since: string;
  pid: number;
  host: string;
  /** mergeLine.verifyTimeout, seconds. */
  timeout: number;
}

export interface MqLease {
  holder: string;
  pid: number;
  host: string;
  since: string;
  /** Epoch ms of its last sign of life. */
  beat: number;
}

export interface Ledger {
  mains: Record<string, MainRecord>;
  /** The single main of ledgers written before there could be several; read for nothing now. */
  main?: unknown;
  notes: Note[];
  worktrees: Record<string, WorktreeRecord>;
  tasks?: Task[];
  merges?: Merge[];
  mq?: { seq: number; lease: MqLease | null };
  /** When hwt sync last compared the ledger with GitHub. */
  synced?: string;
  /** Merge approvals the person handed to a main (hwt line policy): see delegation.ts. */
  delegations?: Delegation[];
}

export interface InboxMessage {
  id: string;
  at: string;
  from: string;
  name: string;
  branch: string;
  path: string;
  session: string;
  /** For one main only (otherwise the sender's worktree owner decides who reads it). */
  to?: string;
  /**
   * false: a log entry (hwt inbox --log, hwt status). It is put in front of the main marked as needing nothing,
   * so the main knows where things stand; it doesn't end hwt wait and never needs an ack. Absent or true: it
   * needs the main's decision.
   */
  wake?: boolean;
  /**
   * true: a log entry for the working session of <branch>, not for any main (hwt inbox --log in that worktree).
   * Nothing is sent to a terminal: it has nothing to do.
   */
  worktree?: boolean;
  text: string;
}

const empty = (): Ledger => ({ mains: {}, notes: [], worktrees: {} });

/** <git common dir>/hwt in a repo; a folder under ~/.local/state/hwt for a plain folder (see project.ts). */
export function stateDir(main: string, create = true): string {
  return stateDirFor(main, create);
}

/**
 * The ledger as written, or an empty one when there is none yet. A ledger that is there but can't be read stops
 * the command: reading it as empty would let the next write replace every note, task and merge with nothing.
 */
export function readLedger(main: string): Ledger {
  const f = join(stateDir(main, false), "ledger.json");
  if (!existsSync(f)) return empty();
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(f, "utf8"));
  } catch (e) {
    unreadable(f, (e as Error).message);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) unreadable(f, "not a JSON object");
  return { ...empty(), ...(v as Ledger) };
}

function unreadable(f: string, why: string): never {
  const bak = f + ".bak";
  die(
    `can't read ${f} (${why}); hwt leaves it as it is.\n` +
      (existsSync(bak) ? `  the copy from before the last write: cp ${shQuote(bak)} ${shQuote(f)}\n` : "") +
      "  or fix the JSON by hand",
  );
}

/** How long a write waits for the lock. A lock older than STALE_MS is a crashed hwt's and is taken over. */
const STALE_MS = 30_000;
const lockWaitMs = () => Number(process.env.HWT_LOCK_WAIT_MS) || STALE_MS + 5_000;

/**
 * Lock (mkdir, atomic on every filesystem), read, change, write a temp file, rename, unlock. The ledger it
 * replaces is kept as ledger.json.bak. No lock, no write: two writers would each drop the other's change.
 */
export function updateLedger(main: string, change: (l: Ledger) => void): Ledger {
  const d = stateDir(main);
  const lock = join(d, "lock");
  const until = Date.now() + lockWaitMs();
  let locked = false;
  while (!locked) {
    try {
      mkdirSync(lock);
      locked = true;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_MS) rmdirSync(lock);
      } catch {}
      if (Date.now() >= until) {
        die(`the ledger is locked (${lock}); another hwt is writing it. Try again, or remove that folder if no hwt is running`);
      }
      sleepMs(100);
    }
  }
  try {
    const l = readLedger(main);
    change(l);
    const f = join(d, "ledger.json");
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(l, null, 2) + "\n");
    if (existsSync(f)) copyFileSync(f, f + ".bak");
    renameSync(tmp, f);
    // The merge-line daemon looks at every git repo whose ledger hwt writes.
    if (isGit(main)) rememberRepo(main);
    return l;
  } finally {
    try {
      rmdirSync(lock);
    } catch {}
  }
}

export function appendInbox(main: string, m: InboxMessage): void {
  appendFileSync(join(stateDir(main), "inbox.jsonl"), JSON.stringify(m) + "\n");
}

export function readInbox(main: string): InboxMessage[] {
  const f = join(stateDir(main, false), "inbox.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as InboxMessage];
      } catch {
        return [];
      }
    });
}

function ackedIds(main: string): Set<string> {
  const f = join(stateDir(main, false), "acked");
  return new Set(existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : []);
}

/** Messages that need the main and that it hasn't handled yet (log entries never need handling). */
export function unackedInbox(main: string): InboxMessage[] {
  const acked = ackedIds(main);
  return readInbox(main).filter((m) => m.wake !== false && !acked.has(m.id));
}

/** Log entries: what happened that the main may look at, but needn't act on. */
export function logInbox(main: string): InboxMessage[] {
  return readInbox(main).filter((m) => m.wake === false);
}

export function ack(main: string, ids: string[]): void {
  if (ids.length) appendFileSync(join(stateDir(main), "acked"), ids.join("\n") + "\n");
}

/** Record that these messages were put in front of a main (so ack --all may take them). */
export function markShown(main: string, ids: string[]): void {
  if (ids.length) appendFileSync(join(stateDir(main), "shown"), ids.join("\n") + "\n");
}

export function shownIds(main: string): Set<string> {
  const f = join(stateDir(main, false), "shown");
  return new Set(existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : []);
}
