// The merge line: a queue in the ledger (ledger.merges, ledger.mq) and the runner that drains it.
//
//   order     priority (high first), then place in line (seq). A re-queued branch keeps its place.
//   blocked   an item waits while a branch in its `after` hasn't merged.
//   states    only the moves in MOVES are allowed; every move is kept in the item's history.
//   plan      a pure function from an item and its checks to the next step (merge, update, wait, return, ask).
//   runner    `hwt line run`: one runner per repo at a time (a lease in the ledger).
//   batch     mergeLine.batch: merge every ready PR in a pass, then one deploy check for them all.
//   checking  an item with verify (the main's criteria, hwt new --verify) or post_deploy (the working session's,
//             line add --post-deploy) waits after its deploy for the working session to check production and
//             release it (hwt line release) or report a problem (hwt line problem). It holds only its worktree:
//             the line goes on. A commit that deployed nothing (every deploy run skipped) skips it.
//   cleanup_asked  merged and finished but for its worktree: its live working session was asked ([cleanup check],
//             cleanup.ts) whether anything of its work is kept outside it. Like checking, it holds only its worktree;
//             each pass looks at the answer (hwt cleanup --ok | --keep) or the time (mergeLine.cleanupAsk).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { langFor, mainConfig, type MergeApproval, type MergeQueueConfig } from "./config.ts";
import { currentBranch, dirtyOn, git, gitOut } from "./git.ts";
import * as herdr from "./herdr.ts";
import { appendInbox, readLedger, updateLedger, type DeployCheckRun, type Ledger, type Merge, type MergeState, type MqLease, type Note } from "./ledger.ts";
import { messages } from "./messages.ts";
import { checkDeploy } from "./deploy.ts";
import { noteAsksMerge, notifyMain, ownerOf, relatedNotes } from "./session.ts";
import { relatedFacts } from "./facts.ts";
import { afterMerge, afterMergeFound, afterMergeKey, describeAfterMerge, type AfterMerge } from "./aftermerge.ts";
import { delegationsFor, verdict, type AskReason } from "./delegation.ts";
import { talkSinceQueued } from "./talk.ts";
import { askCleanup, askState } from "./cleanup.ts";
import { basename, die, has, inboxId, run, runOut, sleepMs, stamp, warn, type RunResult } from "./util.ts";

// ---- States -------------------------------------------------------------------------------

export const MOVES: Record<MergeState, MergeState[]> = {
  queued: ["updating", "waiting_user", "merging", "verifying", "returned", "dropped"],
  updating: ["queued", "waiting_user", "merging", "verifying", "returned", "dropped"],
  waiting_user: ["queued", "returned", "dropped"],
  merging: ["verifying", "queued", "returned"],
  verifying: ["checking", "cleaning", "done", "failed", "returned"],
  checking: ["cleaning", "done", "failed", "dropped"],
  cleaning: ["verifying", "cleanup_asked", "done", "returned"],
  cleanup_asked: ["done", "dropped"],
  returned: ["queued", "dropped"],
  // A person may fix a failed deploy by hand and call it done.
  failed: ["queued", "done", "dropped"],
  done: [],
  dropped: [],
};
export const STATES = Object.keys(MOVES) as MergeState[];
/** In line: the runner looks at these. */
export const WAITING: MergeState[] = ["queued", "updating", "waiting_user"];
/** Requests submitted to GitHub or being finalized locally. */
export const IN_FLIGHT: MergeState[] = ["merging", "verifying", "cleaning"];
/** Shown by default (not finished). */
export const OPEN: MergeState[] = [...WAITING, ...IN_FLIGHT, "checking", "cleanup_asked", "returned"];

/** What the working session checks in production after the deploy, if anything. */
export const checksAfterDeploy = (m: Pick<Merge, "verify" | "post_deploy">) => (m.verify?.length ?? 0) + (m.post_deploy?.length ?? 0) > 0;

/** The checks, for a message: "verify: a | b; post-deploy: c", or "". */
export function checkList(m: Pick<Merge, "verify" | "post_deploy">): string {
  const parts = [m.verify?.length ? `verify: ${m.verify.join(" | ")}` : "", m.post_deploy?.length ? `post-deploy: ${m.post_deploy.join(" | ")}` : ""];
  return parts.filter(Boolean).join("; ");
}

/** Move <m> to <to>, or throw when MOVES doesn't allow it (force skips the check, for a person's override). */
export function move(m: Merge, to: MergeState, by: string, why: string | null = null, force = false): void {
  if (m.state !== to && !force && !MOVES[m.state]?.includes(to)) {
    die(`merge ${m.id}: ${m.state} → ${to} is not allowed (from ${m.state}: ${MOVES[m.state]?.join(", ") || "nothing"})`);
  }
  (m.history ??= []).push({ at: stamp(), from: m.state ?? null, to, by, why });
  m.state = to;
  m[to] = stamp();
  m.why = why;
}

// ---- Order --------------------------------------------------------------------------------

/** Items written before there was a seq get one from their place in the list. */
function seqOf(l: Ledger, m: Merge): number {
  return m.seq ?? (l.merges ?? []).indexOf(m) - 1_000_000;
}

/** Priority (high first), then place in line. */
export function ordered(l: Ledger, items = l.merges ?? []): Merge[] {
  return [...items].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || seqOf(l, a) - seqOf(l, b));
}

/** <initial>, or <initial>-2, -3, … : the first that none of <taken> is. */
export function uniqueId(initial: string, taken: string[]): string {
  let id = initial;
  for (let suffix = 2; taken.includes(id); suffix++) id = `${initial}-${suffix}`;
  return id;
}

/** The next place in line. Call inside updateLedger. */
export function nextSeq(l: Ledger): number {
  l.mq ??= { seq: 0, lease: null };
  return ++l.mq.seq;
}

/** Branches in m.after that haven't merged yet. A branch with no merge request and no live worktree counts as merged. */
export function blockedBy(l: Ledger, m: Merge): string[] {
  return (m.after ?? []).filter((b) => {
    const latest = (l.merges ?? []).findLast((x) => x.branch === b && x.state !== "dropped");
    if (latest) return latest.state !== "done";
    return l.worktrees[b]?.state === "active";
  });
}

// ---- Checks -------------------------------------------------------------------------------

interface PullRequestRef {
  id: string;
  host: string;
}

export interface PrInfo {
  state: string;
  mergeable: string;
  mergeStateStatus: string | null;
  ci: "pass" | "fail" | "pending" | null;
  failing: string[];
  base: string | null;
  head: string | null;
  ref: PullRequestRef | null;
}

export interface Checks {
  base: string;
  head: string | null;
  conflict: boolean;
  /** Uncommitted changes in its worktree while it is on the item's branch (dirtyOn); null: no worktree. */
  dirty: boolean | null;
  /** Local commits the PR doesn't have yet (not pushed). */
  unpushed: number;
  ahead: number;
  behind: number;
  pr: PrInfo | null;
  lines: number;
  approval: "auto" | "user";
  approval_why: string[];
  /** approval_why by kind: what a delegation (hwt line policy) may cover and what stays the person's. */
  approval_reasons: AskReason[];
  /** The change's patch id (base...head), when it needs the person's approval: what an approval is for. */
  patch: string | null;
  ready: boolean;
}

/** The patch id of base...head: the same for the same change, rebased or not (line numbers and commits aside). */
export function patchId(main: string, base: string, head: string): string | null {
  const diff = gitOut(["diff", "--no-color", "--no-ext-diff", `${base}...${head}`], main);
  if (diff === null) return null;
  if (diff === "") return "empty";
  return runOut(["git", "patch-id", "--stable"], { cwd: main, stdin: `${diff}\n` })?.split(/\s/)[0] || null;
}

/** An approval holds for the change it was given to: an approval of another change (or none) doesn't. */
export function approvalHolds(m: Pick<Merge, "approved" | "approved_patch">, c: Pick<Checks, "patch">): boolean {
  if (!m.approved) return false;
  // Approvals recorded before patch ids, or a patch git couldn't read: as before, the approval stands.
  return !m.approved_patch || !c.patch || m.approved_patch === c.patch;
}

/** The open PR of a branch, or null when it has none or gh can't say. */
export function openPrFor(main: string, branch: string): number | null {
  if (!has("gh")) return null;
  const v = readGhJson(main, ["pr", "view", branch, "--json", "number,state"]);
  return v?.state === "OPEN" && Number.isInteger(v.number) ? (v.number as number) : null;
}

/** The branch a PR comes from, or null when gh can't say. */
export function prHeadBranch(main: string, pr: number): string | null {
  return has("gh") ? nonemptyString(readGhJson(main, ["pr", "view", String(pr), "--json", "headRefName"])?.headRefName) : null;
}

/** mergeLine.ignoreChecks: "*" and "?" match any characters, "/" included (check names read "workflow / job"). */
export function checkNameMatcher(globs: string[]): (name: string) => boolean {
  const res = globs.map((g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`));
  return (name) => res.some((re) => re.test(name));
}

/**
 * Where a PR's CI stands, from gh's statusCheckRollup: null with no checks (ignoreChecks aside), else fail (with
 * the failing checks' names), pass, or pending. A check re-run on the same head repeats in the rollup; only its
 * latest run counts.
 */
export function ciOf(rollup: Record<string, unknown>[], ignoreChecks: string[]): Pick<PrInfo, "ci" | "failing"> {
  const word = (x: Record<string, unknown>) => nonemptyString(x.conclusion) ?? nonemptyString(x.state) ?? "";
  const label = (x: Record<string, unknown>) => nonemptyString(x.name) ?? nonemptyString(x.context) ?? "?";
  const ignored = checkNameMatcher(ignoreChecks);
  const latest = new Map<string, Record<string, unknown>>();
  for (const x of rollup) {
    const key = nonemptyString(x.context) ?? `${nonemptyString(x.workflowName) ?? ""}\0${label(x)}`;
    // A run still queued has no start yet (GitHub: empty or 0001-01-01): it is the newest of its check.
    const at = (e: Record<string, unknown>) => {
      const t = nonemptyString(e.startedAt) ?? nonemptyString(e.createdAt) ?? "";
      return !t || t.startsWith("0001-") ? "9999" : t;
    };
    const prev = latest.get(key);
    if (!prev || at(x) >= at(prev)) latest.set(key, x);
  }
  const checks = [...latest.values()].filter((x) => !ignored(label(x)));
  const failing = checks
    .filter((x) => ["FAILURE", "CANCELLED", "TIMED_OUT", "ERROR", "ACTION_REQUIRED"].includes(word(x)))
    .map(label);
  const ci = checks.length === 0
    ? null
    : failing.length
      ? "fail"
      : checks.every((x) => ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(word(x)))
        ? "pass"
        : "pending";
  return { ci, failing };
}

export function prInfo(main: string, pr: number): PrInfo | null {
  if (!has("gh")) return null;
  const v = readGhJson(main, ["pr", "view", String(pr), "--json", "state,mergeable,mergeStateStatus,statusCheckRollup,baseRefName,headRefOid,id,url"]);
  if (!v || typeof v.state !== "string" || typeof v.mergeable !== "string") return null;
  const rollup: unknown = v.statusCheckRollup ?? [];
  if (!Array.isArray(rollup) || !rollup.every(isObject)) return null;
  const { ci, failing } = ciOf(rollup, queueConfig(main).ignoreChecks ?? []);
  return {
    state: v.state,
    mergeable: v.mergeable,
    mergeStateStatus: nonemptyString(v.mergeStateStatus),
    ci,
    failing,
    base: nonemptyString(v.baseRefName),
    head: nonemptyString(v.headRefOid),
    ref: pullRequestRef(v),
  };
}

export type MergeStatus =
  | { kind: "merged"; sha: string; head: string | null }
  | { kind: "queued"; queue: string }
  | { kind: "closed" | "open" | "pending" | "unknown" };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nonemptyString = (value: unknown): string | null => typeof value === "string" && value ? value : null;

function pullRequestRef(pr: Record<string, unknown>): PullRequestRef | null {
  const host = typeof pr.url === "string" ? URL.parse(pr.url)?.hostname : null;
  const id = nonemptyString(pr.id);
  return host && id ? { id, host } : null;
}

function queueKey(host: string, queue: unknown): string | null {
  const id = isObject(queue) ? nonemptyString(queue.id) : null;
  return id ? `${host}/${id}` : null;
}

function readGhJson(main: string, args: string[]): Record<string, unknown> | null {
  const result = run(["gh", ...args], { cwd: main });
  if (!result.ok) return null;
  try {
    const value: unknown = JSON.parse(result.out);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function mergeState(pr: Record<string, unknown> | null): MergeStatus {
  if (pr?.state === "CLOSED") return { kind: "closed" };
  if (pr?.state === "OPEN") return { kind: "open" };
  if (pr?.state === "MERGED" && isObject(pr.mergeCommit) && typeof pr.mergeCommit.oid === "string" && pr.mergeCommit.oid) {
    // A merged PR's head stays the one GitHub merged, whatever is pushed to its branch afterwards.
    return { kind: "merged", sha: pr.mergeCommit.oid, head: nonemptyString(pr.headRefOid) };
  }
  return { kind: "unknown" };
}

function mergeStatus(main: string, number: number | null): MergeStatus {
  if (number === null) return { kind: "unknown" };
  const pr = readGhJson(main, ["pr", "view", String(number), "--json", "state,mergeCommit,headRefOid,id,url"]);
  if (!pr) return { kind: "unknown" };
  const state = mergeState(pr);
  if (state.kind !== "open") return state;
  const ref = pullRequestRef(pr);
  if (!ref) return { kind: "unknown" };

  const current = readGhJson(main, [
    "api", "graphql", "--hostname", ref.host, "-f", `id=${ref.id}`,
    "-f", "query=query($id:ID!){node(id:$id){...on PullRequest{state headRefOid mergeCommit{oid} mergeQueueEntry{id mergeQueue{id}} autoMergeRequest{enabledAt}}}}",
    "--jq", ".data.node",
  ]);
  return liveMergeStatus(current, ref.host);
}

/** What GitHub's PR node (state, merge commit, merge queue entry, auto-merge) says about a merge on its way. */
export function liveMergeStatus(current: Record<string, unknown> | null, host: string): MergeStatus {
  const observed = mergeState(current);
  if (observed.kind !== "open" || !current) return observed;
  if (current.mergeQueueEntry === null && current.autoMergeRequest === null) return observed;
  if (isObject(current.mergeQueueEntry) && nonemptyString(current.mergeQueueEntry.id)) {
    const queue = queueKey(host, current.mergeQueueEntry.mergeQueue);
    return queue ? { kind: "queued", queue } : { kind: "pending" };
  }
  if (isObject(current.autoMergeRequest) && typeof current.autoMergeRequest.enabledAt === "string") return { kind: "pending" };
  return { kind: "unknown" };
}

const hasRef = (main: string, ref: string) => git(["show-ref", "--verify", "--quiet", ref], main).ok;
export const hasOrigin = (main: string) => !!gitOut(["remote", "get-url", "origin"], main);

/** The branch PRs merge into: the PR's base, the config's, origin's HEAD, else the main checkout's branch. */
export function baseBranch(main: string, prBase?: string | null): string {
  const head = gitOut(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], main)?.replace(/^origin\//, "");
  return prBase || mainConfig(main).mergeLine?.base || head || currentBranch(main);
}

/** A branch as the remote has it when there is one (that is what the PR merges), else the local branch. */
const remoteOr = (main: string, b: string) => (hasRef(main, `refs/remotes/origin/${b}`) ? `origin/${b}` : b);

/** A file of --numstat: a rename ("a => b", "dir/{a => b}/f") is the new path. */
export function numstatPath(p: string): string {
  return p.replace(/\{[^{}]* => ([^{}]*)\}/g, "$1").replace(/^.* => /, "").replace(/\/{2,}/g, "/");
}

/** mergeApproval.ignore: a glob matches the path, and one without "/" also a file's name in any folder. */
export function ignoreMatcher(globs: string[]): (path: string) => boolean {
  const gs = globs.map((pat) => ({ g: new Bun.Glob(pat), name: !pat.includes("/") }));
  return (path) => gs.some(({ g, name }) => g.match(path) || (name && g.match(path.slice(path.lastIndexOf("/") + 1))));
}

/**
 * Why a change needs the person's yes: it touches a mergeApproval path, changes more than mergeApproval.maxLines
 * lines (files matching mergeApproval.ignore aside), or a note holds its branch. files: git diff --name-only;
 * numstat: git diff --numstat (added, deleted, path per line).
 */
export function approvalReasons(
  cfg: MergeApproval, files: string[], numstat: string, notes: Pick<Note, "branch" | "text" | "ask_merge">[], branch: string,
): { lines: number; reasons: AskReason[] } {
  const ignored = ignoreMatcher(cfg.ignore ?? []);
  const lines = numstat
    .split("\n")
    .reduce((s, x) => {
      const [a, d, path = ""] = x.split("\t");
      if (path && ignored(numstatPath(path))) return s;
      return s + (Number(a) || 0) + (Number(d) || 0);
    }, 0);
  const reasons: AskReason[] = [];
  for (const pat of cfg.paths ?? []) {
    const g = new Bun.Glob(pat);
    const hit = files.find((f) => g.match(f));
    if (hit) reasons.push({ kind: "path", text: `${pat}: ${hit}` });
  }
  const maxl = cfg.maxLines ?? 0;
  if (maxl > 0 && lines > maxl) reasons.push({ kind: "lines", text: `${lines} lines > ${maxl}` });
  // A note that holds this branch's merge (--ask-merge, or a branch note from before 0.4.11) is the person's
  // word on it: they say yes before the merge goes ahead. Other branch notes are only notes.
  for (const n of notes) if (n.branch === branch && noteAsksMerge(n)) reasons.push({ kind: "note", text: `note: ${n.text}` });
  return { lines, reasons };
}

/**
 * Checks per item: worktree clean, unpushed commits, commits ahead of the base, behind it, conflicts with it
 * now (git merge-tree), PR state and CI (with gh), and who may merge: "user" when it touches a mergeApproval
 * path, changes more than mergeApproval.maxLines lines (files matching mergeApproval.ignore aside), or a note holds
 * its branch (hwt note --branch B --ask-merge; a branch note from before 0.4.11).
 */
export function mqChecks(main: string, m: Pick<Merge, "branch" | "pr" | "path">, l = readLedger(main)): Checks {
  const prj = m.pr ? prInfo(main, m.pr) : null;
  const baseName = baseBranch(main, prj?.base);
  const base = remoteOr(main, baseName);
  const headRef = remoteOr(main, m.branch);
  const headOid = gitOut(["rev-parse", "--verify", headRef], main);
  const head = headOid ?? headRef;
  const count = (range: string) => Number(gitOut(["rev-list", "--count", range], main) ?? 0) || 0;
  const conflict = !git(["merge-tree", "--write-tree", base, head], main).ok;
  const ahead = count(`${base}..${head}`);
  const behind = count(`${head}..${base}`);
  const unpushed = headRef === m.branch ? 0 : count(`${head}..${m.branch}`);
  const dirty = dirtyOn(m.path, m.branch);
  const files = (gitOut(["diff", "--name-only", `${base}...${head}`], main) ?? "").split("\n").filter(Boolean);
  const numstat = gitOut(["diff", "--numstat", `${base}...${head}`], main) ?? "";
  const { lines, reasons } = approvalReasons(mainConfig(main).mergeApproval ?? {}, files, numstat, l.notes, m.branch);
  const why = reasons.map((r) => r.text);
  return {
    base, head: headOid, conflict, dirty, unpushed, ahead, behind, pr: prj, lines,
    approval: why.length ? "user" : "auto",
    approval_why: why,
    approval_reasons: reasons,
    patch: why.length ? patchId(main, base, head) : null,
    ready: !conflict && dirty !== true && ahead > 0 && (prj === null || (prj.state === "OPEN" && prj.ci === "pass")),
  };
}

// ---- Plan ---------------------------------------------------------------------------------

type QueueStep =
  | { act: "merge" }
  | { act: "update"; why: string }
  | { act: "wait"; why: string; holds?: true; computing?: true }
  | { act: "blocked"; why: string }
  | { act: "ask"; why: string; patch?: string | null; reasons?: AskReason[] }
  | { act: "return"; why: string; rebase?: boolean }
  | { act: "merged_elsewhere" }
  | { act: "drop"; why: string };

export type Step = QueueStep | { act: "enqueue" };

export const BEHIND_WAIT = "behind; updated when its turn comes";
export const COMPUTING_WAIT = "GitHub is still computing whether it can merge";

/**
 * Whether an item takes a turn at the head of the line: it was just updated, or it is up to date and only
 * waits for its CI, with nothing left to ask the person. Items behind it are updated only once it is gone.
 */
export const holdsTurn = (s: Step) => s.act === "update" || (s.act === "wait" && !!s.holds);

/**
 * The next step for an item in line. Pure: the runner does what it says.
 *
 * A branch that is merely behind (no conflict) merges without an update, which would start its CI over; it is
 * updated only when GitHub requires it (mergeStateStatus BEHIND) or with updateBehind (mergeLine.updateBehind).
 *
 * turn (default true): the item is at the head of the line (see holdsTurn): only then is a branch that is to be
 * updated updated; otherwise it waits, and is updated once, when its turn comes. A change that needs the person is
 * asked about as it is (CI passed, no conflict), behind or not: the approval holds for the change (patch id), so
 * an update afterwards doesn't undo it.
 *
 * settling: the worktree has been dirty (or has unpushed commits) for less than mergeLine.dirtyGrace: it waits
 * instead of going back.
 */
export function plan(
  m: Merge, c: Checks,
  o: {
    maxUpdates: number; blockedBy: string[]; requireChecks?: boolean; batch?: boolean | number; updateBehind?: boolean;
    turn?: boolean; settling?: boolean;
  },
): QueueStep {
  if (o.blockedBy.length) return { act: "blocked", why: `after ${o.blockedBy.join(", ")}` };
  if (m.pr == null) return { act: "return", why: "no PR: open one, then hwt line add --pr <n>" };
  if (!c.pr) return { act: "wait", why: "can't read the PR (gh)" };
  if (c.pr.state === "MERGED") return { act: "merged_elsewhere" };
  if (c.pr.state === "CLOSED") return { act: "drop", why: "PR closed" };
  // Uncommitted or unpushed: the working session is most likely still at it. It waits (o.settling: within
  // mergeLine.dirtyGrace), then goes back. Never merged like this: a merge needs a clean, pushed worktree.
  // Not once updated (updating): the PR was clean and pushed when the line ran update-branch, and its CI is running
  // on GitHub's commit. Going back would throw that run away; work started since isn't in the PR, and cleanup after
  // the merge keeps it (afterMerge: [after merge]).
  if (m.state !== "updating" && (c.dirty || c.unpushed > 0)) {
    const what = c.dirty ? "uncommitted changes in the worktree" : `${c.unpushed} commit(s) not pushed`;
    if (o.settling) return { act: "wait", why: `${what}; waiting` };
    return { act: "return", why: c.dirty ? `${what}: commit and push them` : `${what}: push them` };
  }
  if (c.ahead === 0) return { act: "return", why: `no commits ahead of ${c.base}` };
  if (c.conflict || c.pr.mergeable === "CONFLICTING" || c.pr.mergeStateStatus === "DIRTY") {
    return { act: "return", why: `conflicts with ${c.base}: rebase and push`, rebase: true };
  }
  if (c.pr.ci === "fail") return { act: "return", why: `CI failed: ${c.pr.failing.join(", ")}` };
  const ask = c.approval === "user" && !approvalHolds(m, c);
  // A PR that is only behind merges as it is (no update, so no new CI run), unless GitHub requires branches up to
  // date (BEHIND) or mergeLine.updateBehind asks for it (not when batching). The conflict check above runs
  // against the base as it is now, so a base that moved is checked again before the merge.
  if (!ask && (c.pr.mergeStateStatus === "BEHIND" || (c.behind > 0 && !!o.updateBehind && !o.batch))) {
    if (o.turn === false) return { act: "wait", why: BEHIND_WAIT };
    if ((m.updates ?? 0) >= o.maxUpdates) {
      return { act: "return", why: `still behind ${c.base} after ${m.updates} update(s): rebase and push`, rebase: true };
    }
    return { act: "update", why: `${c.behind} commit(s) behind ${c.base}` };
  }
  const holds = ask ? {} : { holds: true as const };
  if (c.pr.ci === "pending") return { act: "wait", why: "CI running", ...holds };
  // Right after a merge GitHub recomputes the other PRs' mergeability for a few seconds (mergeable UNKNOWN): the
  // runner looks again shortly in the same run (see runQueue) rather than leaving them to the next round.
  if (c.pr.mergeable === "UNKNOWN") return { act: "wait", why: COMPUTING_WAIT, computing: true, ...holds };
  if (c.pr.ci === null && o.requireChecks) return { act: "wait", why: "no CI checks reported yet", ...holds };
  // The person is asked only about a change that can merge as it is (no conflict, CI passed on its own head):
  // an approval is never followed by a return for CI. Approved ahead (line approve before the ask), it holds.
  if (ask) {
    const changed = m.approved ? "changed since it was approved; " : "";
    return { act: "ask", why: changed + c.approval_why.join("; "), patch: c.patch, reasons: c.approval_reasons };
  }
  if (c.pr.mergeStateStatus === "BLOCKED") {
    const why = "branch protection blocks the merge (review?)";
    return { act: "ask", why, reasons: [{ kind: "protection", text: why }] };
  }
  return { act: "merge" };
}

// ---- What the line asks git and GitHub --------------------------------------------------------

/**
 * Every git and gh call of runQueue and previewQueue, so that the line's flow can run without them (the unit tests
 * give an in-memory GitHub). The deploy check (mergeLine.deploy, verify), gc and Herdr are not in it.
 */
export interface LineIO {
  /** git fetch --prune origin, when there is an origin. */
  fetch(): void;
  /** The branch PRs merge into (baseBranch). */
  base(): string;
  checks(m: Merge, l: Ledger): Checks;
  status(pr: number | null): MergeStatus;
  /** Whether (and into which GitHub merge queue, of what build capacity) the PR can be enqueued now. */
  admission(c: Checks): NativeAdmission | null;
  merge(pr: number | null, method: string): RunResult;
  enqueue(a: NativeAdmission): RunResult;
  updateBranch(pr: number | null): RunResult;
  /** git merge-base --is-ancestor a b */
  isAncestor(a: string, b: string): boolean;
  /** The main checkout fast-forwards to origin's base, if it is on the base with no tracked changes. */
  fastForward(): void;
  afterMerge(o: { branch: string; path: string | null; head: string; base: string }): AfterMerge | null;
  /** Deletes the branch on origin, if origin has it. */
  deleteRemoteBranch(branch: string): void;
}

/** The line's git and gh calls in the main checkout. */
export const gitLine = (main: string): LineIO => ({
  fetch: () => {
    if (hasOrigin(main)) run(["git", "fetch", "-q", "--prune", "origin"], { cwd: main });
  },
  base: () => baseBranch(main),
  checks: (m, l) => mqChecks(main, m, l),
  status: (pr) => mergeStatus(main, pr),
  admission: (c) => nativeAdmission(main, c),
  merge: (pr, method) => run(["gh", "pr", "merge", String(pr), `--${method}`], { cwd: main }),
  enqueue: (a) => enqueue(main, a),
  updateBranch: (pr) => run(["gh", "pr", "update-branch", String(pr)], { cwd: main }),
  isAncestor: (a, b) => run(["git", "merge-base", "--is-ancestor", a, b], { cwd: main }).ok,
  fastForward: () => {
    const base = baseBranch(main);
    const tracked = (gitOut(["status", "--porcelain", "--untracked-files=no"], main) ?? "") === "";
    if (currentBranch(main) === base && tracked && hasRef(main, `refs/remotes/origin/${base}`)) {
      run(["git", "merge", "-q", "--ff-only", `origin/${base}`], { cwd: main });
    }
  },
  afterMerge: (o) => afterMerge(main, o),
  deleteRemoteBranch: (branch) => {
    if (hasOrigin(main) && hasRef(main, `refs/remotes/origin/${branch}`)) run(["git", "push", "-q", "origin", "--delete", branch], { cwd: main });
  },
});

// ---- Lease --------------------------------------------------------------------------------

const STALE_MS = 10 * 60_000;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function leaseLive(x: MqLease | null | undefined): x is MqLease {
  if (!x) return false;
  if (Date.now() - x.beat > STALE_MS) return false;
  return x.host !== hostname() || pidAlive(x.pid);
}

const mine = (x: MqLease | null | undefined) => !!x && x.pid === process.pid && x.host === hostname();

export function acquireLease(main: string, holder: string): void {
  let held: MqLease | null = null;
  updateLedger(main, (l) => {
    l.mq ??= { seq: (l.merges ?? []).length, lease: null };
    if (leaseLive(l.mq.lease) && !mine(l.mq.lease)) {
      held = l.mq.lease;
      return;
    }
    l.mq.lease = { holder, pid: process.pid, host: hostname(), since: stamp(), beat: Date.now() };
  });
  if (held) {
    const h = held as MqLease;
    die(`the merge line runner is already running (${h.holder}, pid ${h.pid} on ${h.host}, since ${h.since})`);
  }
}

function beat(main: string): void {
  updateLedger(main, (l) => {
    if (mine(l.mq?.lease)) l.mq!.lease!.beat = Date.now();
  });
}

function releaseLease(main: string): void {
  updateLedger(main, (l) => {
    if (mine(l.mq?.lease)) l.mq!.lease = null;
  });
}

// ---- Runner -------------------------------------------------------------------------------

export interface RunOptions {
  watch: boolean;
  /** Seconds between passes while watching. */
  interval: number;
  /** Seconds a watching runner stays up. */
  timeout: number;
  dryRun: boolean;
  /** The runner's name in histories and the lease (the main that started it). */
  by: string;
  /** Removes a worktree (hwt rm -D --kill-agents); passed in so this module doesn't import the commands. */
  remove: (branch: string) => void;
  /** What the runner asks git and GitHub: gitLine(main) unless given (the unit tests give their own). */
  io?: LineIO;
}

export interface RunEvent {
  id: string;
  branch: string;
  from: MergeState;
  to: MergeState;
  why: string | null;
}

export interface RunReport {
  events: RunEvent[];
  merged: string[];
  /** Items still in line, with what they wait for. */
  waiting: { id: string; branch: string; state: MergeState; step: Step }[];
  unblocked_tasks: { id: string; title: string; owner: string | null }[];
  /** Post-deploy checks deferred at release (hwt line release --defer) of items done this run: the main's tasks now. */
  deferred_tasks?: { id: string; branch: string; check: string; owner: string | null }[];
  dry_run?: boolean;
}

export type PendingMerge =
  | { kind: "native"; queue: string; why: string }
  | { kind: "serial"; why: string; confirming?: true };

export type PendingMerges = Map<string, PendingMerge>;
type Progress = "next" | "restart" | PendingMerge;

export interface NativeAdmission {
  ref: PullRequestRef;
  head: string;
  queue: string;
  capacity: number;
}

export type ScheduledStep = QueueStep | { act: "enqueue"; admission: NativeAdmission };

export const queueConfig = (main: string): Required<Pick<MergeQueueConfig, "method" | "verifyTimeout" | "cleanup" | "maxUpdates" | "requireChecks" | "dirtyGrace" | "cleanupAsk">> & MergeQueueConfig => ({
  method: "squash",
  dirtyGrace: 300,
  cleanupAsk: 300,
  verifyTimeout: 1800,
  cleanup: true,
  maxUpdates: 3,
  requireChecks: existsSync(join(main, ".github", "workflows")),
  ...mainConfig(main).mergeLine,
});

/** Uncommitted changes or unpushed commits in the item's worktree. */
const unsettled = (c: Checks) => c.dirty === true || c.unpushed > 0;

/**
 * Whether an unsettled item is still within mergeLine.dirtyGrace, counted from x.dirty_since (the runner's first
 * sight of it; a preview that hasn't recorded one counts from now).
 */
export function settling(x: Pick<Merge, "dirty_since">, c: Checks, grace: number, now = Date.now()): boolean {
  if (!unsettled(c)) return false;
  const since = x.dirty_since ? Date.parse(x.dirty_since) : now;
  return Number.isFinite(since) && now - since < grace * 1000;
}

function nativeAdmission(main: string, c: Checks): NativeAdmission | null {
  const pr = c.pr;
  if (!pr?.ref || !pr.base || !c.head || c.head !== pr.head) return null;
  const ref = pr.ref;
  const current = readGhJson(main, [
    "api", "graphql", "--hostname", ref.host, "-f", `id=${ref.id}`, "-f", `base=${pr.base}`,
    "-f", "query=query($id:ID!,$base:String!){node(id:$id){...on PullRequest{state baseRefName headRefOid repository{mergeQueue(branch:$base){id configuration{maximumEntriesToBuild}}}}}}",
    "--jq", ".data.node",
  ]);
  if (current?.state !== "OPEN" || current.baseRefName !== pr.base || current.headRefOid !== c.head) return null;
  const queue = isObject(current.repository) ? current.repository.mergeQueue : null;
  if (!isObject(queue) || !isObject(queue.configuration)) return null;
  const key = queueKey(ref.host, queue);
  const capacity = queue.configuration.maximumEntriesToBuild;
  if (!key || typeof capacity !== "number" || !Number.isSafeInteger(capacity) || capacity <= 0) return null;
  return { ref, head: c.head, queue: key, capacity };
}

/**
 * Turns at the head of the line in one pass: how many items took one, how many there are (lazily read), and the
 * items already updated (state updating) not yet looked at: they keep their turn even behind an item that moved
 * up in line meanwhile (an approval, a priority), so their update isn't wasted.
 */
/** What schedule reads of the line's config. */
export type ScheduleConfig = Pick<ReturnType<typeof queueConfig>, "maxUpdates" | "requireChecks" | "dirtyGrace"> &
  Pick<MergeQueueConfig, "batch" | "updateBehind" | "verify" | "deploy" | "gc">;
/** Whether the PR can go into a GitHub merge queue now: nativeAdmission, read when schedule needs it. */
export type Admit = () => NativeAdmission | null;

export interface Turns {
  held: number;
  capacity?: number;
  reserved: Set<string>;
}

export const newTurns = (items: Merge[]): Turns => ({ held: 0, reserved: new Set(items.filter((x) => x.state === "updating").map((x) => x.id)) });

/**
 * Whether the head of the line has room for one more: one at a time, or with a GitHub merge queue (and no deploy
 * check or gc, which take merges one by one) as many as it builds at once.
 */
function turnFree(cfg: ScheduleConfig, turns: Turns, admit: Admit): boolean {
  const taken = turns.held + turns.reserved.size;
  if (taken === 0) return true;
  turns.capacity ??= cfg.verify || cfg.deploy || cfg.gc ? 1 : (admit()?.capacity ?? 1);
  return taken < turns.capacity;
}

/**
 * The step for an item in line, given what is already on its way to merge (pending) and the turns taken this pass.
 * Pure but for admit: whether (and into which GitHub merge queue, of what build capacity) the PR can be enqueued,
 * which the runner reads from GitHub (nativeAdmission) when it is asked.
 */
export function schedule(
  x: Merge, c: Checks, l: Ledger, cfg: ScheduleConfig, pending: PendingMerges, turns: Turns, admit: Admit,
): ScheduledStep {
  turns.reserved.delete(x.id);
  const o = { ...cfg, blockedBy: blockedBy(l, x), settling: settling(x, c, cfg.dirtyGrace) };
  let next = plan(x, c, o);
  // Only behind: updated when its turn comes, not while another item ahead of it is on its way to merge.
  if (next.act === "update" && !turnFree(cfg, turns, admit)) next = plan(x, c, { ...o, turn: false });
  if (holdsTurn(next)) turns.held++;
  if (!pending.size) return next;
  const wait: QueueStep = { act: "wait", why: "waiting for in-flight merges" };
  if (next.act === "update" || next.act === "merged_elsewhere") return wait;
  if (next.act !== "merge") return next;
  const waits = [...pending.values()];
  if (cfg.verify || cfg.deploy || cfg.gc || waits.some((entry) => entry.kind === "serial")) return wait;
  const admission = admit();
  if (!admission) return wait;
  const used = waits.filter((entry) => entry.kind === "native" && entry.queue === admission.queue).length;
  if (used >= admission.capacity) return { act: "wait", why: "GitHub merge queue is at its build capacity" };
  return { act: "enqueue", admission };
}

export function pendingMerge(status: MergeStatus, mayOverlap: boolean): PendingMerge {
  if (status.kind === "queued" && mayOverlap) return { kind: "native", queue: status.queue, why: "waiting for the GitHub merge queue" };
  if (status.kind === "queued" || status.kind === "pending") return { kind: "serial", why: "waiting for the GitHub merge queue or auto-merge" };
  return { kind: "serial", why: "can't confirm PR merge status (gh)" };
}

function enqueue(main: string, { ref, head }: NativeAdmission): RunResult {
  return run([
    "gh", "api", "graphql", "--hostname", ref.host, "-f", `id=${ref.id}`, "-f", `head=${head}`,
    "-f", "query=mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{id}}}",
  ], { cwd: main });
}

export type PreviewEntry = RunReport["waiting"][number] & { checks?: Checks };

export function* previewQueue(main: string, l: Ledger, observed?: PendingMerges, io = gitLine(main)): Generator<PreviewEntry> {
  const cfg = queueConfig(main);
  const items = ordered(l);
  const pending = new Map(observed);
  const inFlight = items.filter((x) => IN_FLIGHT.includes(x.state));
  const inFlightSteps = new Map<string, Step>();
  const turns = newTurns(items);
  for (const x of inFlight) {
    const status = observed ? null : io.status(x.pr);
    const entry: PendingMerge = pending.get(x.id) ?? (status
      ? pendingMerge(status, x.state === "merging")
      : { kind: "serial", why: `${x.state}: resumes here` });
    pending.set(x.id, entry);
    const step: Step = status?.kind === "merged"
      ? { act: "merged_elsewhere" }
      : status?.kind === "closed"
        ? { act: "return", why: "PR closed before merging" }
        : status?.kind === "open"
          ? { act: "return", why: "PR is open with no pending GitHub merge request" }
          : { act: "wait", why: entry.why };
    inFlightSteps.set(x.id, step);
  }
  for (const x of items) {
    const row = { id: x.id, branch: x.branch, state: x.state };
    const inFlightStep = inFlightSteps.get(x.id);
    if (inFlightStep) {
      yield { ...row, step: inFlightStep };
      continue;
    }
    if (!WAITING.includes(x.state)) continue;
    if (x.state === "waiting_user" && !x.approved) {
      yield { ...row, step: { act: "ask", why: x.why ?? "" } };
      continue;
    }
    const checks = io.checks(x, l);
    const step = schedule(x, checks, l, cfg, pending, turns, () => io.admission(checks));
    yield { ...row, step: step.act === "enqueue" ? { act: "enqueue" } : step, checks };
    if (step.act !== "enqueue" && step.act !== "merge") continue;
    const admission = step.act === "enqueue" ? step.admission : io.admission(checks);
    if (admission) {
      pending.set(x.id, { kind: "native", queue: admission.queue, why: "scheduled for the GitHub merge queue" });
    }
  }
}

function tail(s: string, n = 20): string {
  return s.trim().split("\n").slice(-n).join("\n");
}

/**
 * mergeLine.verify for these merges (oldest first). The script runs in a process group of its own (perl setpgrp,
 * where there is perl), so verifyTimeout ends what it started too (a node it ran), not only its shell.
 */
export function verifyScript(main: string, script: string, xs: Merge[], timeoutS: number): { why: string; log: string } | null {
  const last = xs.at(-1)!;
  const all = (f: (y: Merge) => string) => xs.map(f).join(" ");
  const group = Bun.which("perl") ? ["perl", "-e", "setpgrp; exec @ARGV or die $!"] : [];
  const r = Bun.spawnSync({
    cmd: [...group, "sh", "-c", script],
    cwd: main,
    env: {
      ...process.env, HWT_MQ_ID: last.id, HWT_MQ_BRANCH: last.branch, HWT_MQ_PR: String(last.pr ?? ""), HWT_MQ_SHA: last.sha ?? "",
      HWT_MQ_IDS: all((y) => y.id), HWT_MQ_BRANCHES: all((y) => y.branch), HWT_MQ_PRS: all((y) => String(y.pr ?? "")),
      HWT_MQ_SHAS: all((y) => y.sha ?? ""),
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutS * 1000,
  });
  if (r.exitCode === 0) return null;
  const timedOut = r.exitCode === null;
  if (timedOut && group.length && r.pid) {
    try {
      process.kill(-r.pid, "SIGTERM");
    } catch {}
  }
  const out = tail(`${r.stdout.toString()}\n${r.stderr.toString()}`);
  if (timedOut) return { why: `deploy check didn't finish in ${timeoutS}s (mergeLine.verifyTimeout)`, log: out };
  return { why: `deploy check failed (exit ${r.exitCode})`, log: out };
}

/** How many times (and how often) a run looks again while GitHub recomputes mergeability after a merge. */
const SETTLE_LOOKS = 12;
const settleMs = () => Number(process.env.HWT_MQ_SETTLE_MS) || 5_000;

/** Drain the line: see the file comment. Returns what happened and what still waits. */
export function runQueue(main: string, o: RunOptions): RunReport {
  const cfg = queueConfig(main);
  const io = o.io ?? gitLine(main);
  const m = messages(langFor(main));
  // Batching only changes anything with a deploy check: without one, each merge is cleaned up as it lands.
  const batchMax = cfg.batch === true ? Infinity : typeof cfg.batch === "number" && cfg.batch > 1 ? cfg.batch : 0;
  const checked = !!(cfg.verify || cfg.deploy);
  const batching = batchMax > 0 && checked;
  const report: RunReport = { events: [], merged: [], waiting: [], unblocked_tasks: [] };
  if (o.dryRun) report.dry_run = true;
  // Merge commits whose deploy runs were all skipped: nothing went live, so no post-deploy check.
  const undeployed = new Set<string>();

  /** Change one item in the ledger (under its lock) and log the move. */
  const moveItem = (id: string, to: MergeState, why: string | null, change?: (x: Merge) => void) => {
    updateLedger(main, (l) => {
      const x = (l.merges ?? []).find((y) => y.id === id);
      if (!x) return;
      const from = x.state;
      change?.(x);
      // A repeat (updated again while updating) is a step too: it goes in the history and the report.
      move(x, to, o.by, why);
      report.events.push({ id, branch: x.branch, from, to, why });
    });
  };

  /**
   * Give the working session (if live) what came back to it, in full. Its main gets one line in its log (not in
   * front of it: the working session handles it), or nothing with toMain false.
   */
  const giveBack = (x: Merge, text: string, toMain = true): boolean => {
    const agent = herdr.agentIn(x.path)?.address;
    if (agent) herdr.send(agent, text);
    const owner = toMain ? ownerOf(readLedger(main), x.branch) : null;
    if (owner) notifyMain(main, owner, { branch: x.branch, path: x.path, text: text.split("\n")[0]!, wake: false });
    return !!agent;
  };

  const fetch = () => io.fetch();

  /** Mark the merges whose deploy check runs now (or none), so hwt line daemon status can show it. */
  const markCheck = (xs: Merge[], kind: DeployCheckRun["kind"] | null) => {
    const ids = new Set(xs.map((y) => y.id));
    updateLedger(main, (l) => {
      for (const y of l.merges ?? []) {
        if (!ids.has(y.id)) continue;
        if (kind) y.deploy_check = { kind, since: stamp(), pid: process.pid, host: hostname(), timeout: cfg.verifyTimeout };
        else delete y.deploy_check;
      }
    });
  };

  /** The deploy check for these merges (oldest first): null when it passed, else why and the log's tail. */
  const verify = (xs: Merge[]): { why: string; log: string } | null => {
    try {
      if (cfg.deploy) {
        markCheck(xs, "deploy");
        const failed = checkDeploy(main, cfg.deploy, xs.map((y) => ({ sha: y.sha ?? "", branch: y.branch, pr: y.pr })), cfg.verifyTimeout, undeployed);
        if (failed || !cfg.verify) return failed;
      }
      markCheck(xs, "script");
      return verifyScript(main, cfg.verify!, xs, cfg.verifyTimeout);
    } finally {
      markCheck(xs, null);
    }
  };

  /** Merged: record it, then (unless batching, which checks later) the deploy check and cleanup. */
  const finish = (x: Merge, sha: string, why: string | null, head: string | null): "done" | "deferred" => {
    const { id } = x;
    const verified = x.state === "cleaning" && x.sha === sha;
    if (head && !x.merged_head) {
      x.merged_head = head;
      updateLedger(main, (l) => {
        const y = (l.merges ?? []).find((z) => z.id === id);
        if (y) y.merged_head ??= head;
      });
    }
    if (!verified && (x.state !== "verifying" || x.sha !== sha)) {
      moveItem(id, "verifying", why, (y) => { y.sha = sha; });
      if (x.state !== "verifying" && x.state !== "cleaning") report.merged.push(x.branch);
    }
    if (!verified && checked) {
      if (batching) return "deferred";
      const failed = verify([{ ...x, sha }]);
      if (failed) {
        moveItem(id, "failed", failed.why);
        giveBack(x, `${m.tags.deployFailed} ${id} ${x.branch}: ${failed.why}\n${failed.log}`);
        return "done";
      }
    }
    cleanUp(x);
    return "done";
  };

  /** One deploy check for every merged item waiting for one, then cleanup. False when there were none. */
  const verifyBatch = (): boolean => {
    fetch();
    const xs = ordered(readLedger(main)).filter((y) => y.state === "verifying" && y.sha);
    if (!xs.length) return false;
    // Oldest merge first: an earlier merge is an ancestor of a later one.
    const before = (a: Merge, b: Merge) => io.isAncestor(a.sha!, b.sha!);
    xs.sort((a, b) => (a.sha === b.sha ? 0 : before(a, b) ? -1 : before(b, a) ? 1 : 0));
    const failed = verify(xs);
    if (!failed) {
      for (const x of xs) cleanUp(x);
      return true;
    }
    const why = xs.length > 1 ? `${failed.why} for ${xs.length} merged together: ${xs.map((y) => y.branch).join(", ")}` : failed.why;
    const owners = new Set<string>();
    for (const x of xs) {
      moveItem(x.id, "failed", why);
      giveBack(x, `${m.tags.deployFailed} ${x.id} ${x.branch}: ${why}\n${failed.log}`, false);
      const owner = ownerOf(readLedger(main), x.branch);
      if (owner) owners.add(owner);
    }
    // The person decides which one broke it: every owning main hears it (once), awake.
    for (const owner of owners) {
      notifyMain(main, owner, { branch: xs.at(-1)!.branch, path: main, text: `${m.tags.deployFailed} ${why}`, wake: true });
    }
    return true;
  };

  /** After a passed (or no) deploy check: remove the worktree, gc, fast-forward, close the task. */
  /** Done: the owning main hears it (awake), so it never has to wait or poll for a merge. */
  const done = (x: Merge, why: string | null) => {
    moveItem(x.id, "done", why);
    announce(x, why);
  };

  /** [merged] to the owning main (awake): at done, or when cleanup asked its session first (the worktree goes later). */
  const announce = (x: Merge, why: string | null) => {
    const owner = ownerOf(readLedger(main), x.branch);
    const text = `${m.tags.merged} ${x.id} ${x.branch}${x.pr ? ` PR #${x.pr}` : ""}${why ? ` (${why})` : ""}` +
      (x.deferred?.length ? `\n${m.deferredChecks(x.deferred)}` : "");
    for (const d of x.deferred ?? []) (report.deferred_tasks ??= []).push({ id: d.task, branch: x.branch, check: d.check, owner });
    // A main that ran the runner itself has the result in its output already.
    if (owner && owner !== o.by) notifyMain(main, owner, { branch: x.branch, path: main, text, wake: true });
  };

  /** Keep the main checkout on the merged base, so new worktrees start from it. */
  const fastForward = () => {
    fetch();
    io.fastForward();
  };

  /** The owning main hears it, awake. */
  const tellOwner = (x: Merge, text: string) => {
    const owner = ownerOf(readLedger(main), x.branch);
    if (owner) notifyMain(main, owner, { branch: x.branch, path: main, text, wake: true });
    else warn(text);
  };

  /** Deployed with checks to make: the working session checks production; the line goes on meanwhile. */
  const startCheck = (x: Merge) => {
    fastForward();
    moveItem(x.id, "checking", checkList(x), (y) => { y.checking_since = stamp(); });
    const text = `${m.tags.postDeploy} ${x.id} ${x.branch}${x.pr ? ` PR #${x.pr}` : ""}: ${m.postDeployCheck(x.id, x.verify ?? [], x.post_deploy ?? [])}`;
    if (!giveBack(x, text)) {
      tellOwner(x, `${m.tags.checkOverdue} ${x.id} ${x.branch}: deployed, but no live working session to check it (${checkList(x)}). Resume it (hwt new ${x.branch} --resume-from …) or check yourself, then hwt line release ${x.id} --result "…"`);
      updateLedger(main, (l) => {
        const y = (l.merges ?? []).find((z) => z.id === x.id);
        if (y) y.check_overdue = stamp();
      });
    }
  };

  /** An item in checking: released → cleanup; out of time → its main hears it, once. */
  const tendCheck = (x: Merge): boolean => {
    if (x.released) {
      cleanUp(x);
      return true;
    }
    const since = Date.parse(x.checking_since ?? "");
    if (!x.check_overdue && Number.isFinite(since) && Date.now() - since > (cfg.checkTimeout ?? 7200) * 1000) {
      updateLedger(main, (l) => {
        const y = (l.merges ?? []).find((z) => z.id === x.id);
        if (y) y.check_overdue = stamp();
      });
      tellOwner(x, `${m.tags.checkOverdue} ${x.id} ${x.branch}: the post-deploy check isn't done after ${Math.round((cfg.checkTimeout ?? 7200) / 60)} min (${checkList(x)}); the worktree stays until hwt line release ${x.id} or hwt line problem ${x.id} "…"`);
    }
    return false;
  };

  const stillTalking = (x: Merge): string | null => (x.talk ? talkSinceQueued(x.talk, herdr.agentIn(x.path)) : null);

  /**
   * A worktree cleanup kept (on hold, still talking): its live working session hears that its PR merged, and how to
   * go on, also in its own log (hwt inbox --log there). That turn isn't the person's: the hold's talk mark counts it
   * as a notice (hwt status leaves it out of talk_since_hold). No live session: nothing sent.
   */
  const tellKept = (x: Merge, why: string) => {
    const t = herdr.agentIn(x.path);
    if (!t) return;
    const sha = readLedger(main).merges?.find((y) => y.id === x.id)?.sha ?? x.sha ?? null;
    const text = `${m.tags.merged} ${x.id} ${x.branch}${x.pr ? ` PR #${x.pr}` : ""} (${why}): ${m.mergedKept(x.pr ?? null, sha, x.branch, io.base())}`;
    if (!herdr.send(t.address, text)) return;
    appendInbox(main, { id: inboxId(), at: stamp(), from: "", name: "", branch: x.branch, path: x.path, session: "", wake: false, worktree: true, text });
    updateLedger(main, (l) => {
      const w = l.worktrees[x.branch];
      if (w?.state !== "active") return;
      for (const h of [w.hold_talk, w.hold_mark]) if (h?.terminal === t.address) h.notified = (h.notified ?? 0) + 1;
    });
  };

  const cleanUp = (x: Merge): void => {
    const { id } = x;
    const verified = x.state === "cleaning";
    if (!verified && x.state !== "checking" && checksAfterDeploy(x) && !(x.sha && undeployed.has(x.sha))) {
      startCheck(x);
      return;
    }
    if (!cfg.cleanup) {
      done(x, null);
      return;
    }
    if (!verified) moveItem(id, "cleaning", null);
    const l = readLedger(main);
    const notes: string[] = [];
    const w = l.worktrees[x.branch];
    const ownMain = !!w?.self_main;
    let talking: string | null = null;
    let asking = false;
    // Work on the branch past the merged head (a push after the merge, a commit or an edit in its worktree) isn't
    // in the merge: its branch and worktree stay, and its session hears how to put it in a new PR.
    fetch();
    const head = x.merged_head ?? readLedger(main).merges?.find((y) => y.id === id)?.merged_head;
    const after = head ? io.afterMerge({ branch: x.branch, path: w?.state === "active" ? x.path : null, head, base: io.base() }) : null;
    const unmerged = afterMergeFound(after);
    if (unmerged) {
      notes.push(`not in the merge: ${describeAfterMerge(after)}`);
      const told = giveBack(x, `${m.tags.afterMerge} ${id} ${x.branch}: ${m.afterMergeWorker(x.pr, x.branch, after, io.base())}`, false);
      updateLedger(main, (l2) => {
        const y = (l2.merges ?? []).find((z) => z.id === id);
        if (y) y.after_merge = { ...after, at: stamp(), ...(told ? { told: afterMergeKey(after) } : {}) };
      });
    }
    if (ownMain) notes.push("worktree kept: its session is a main of its own");
    else if (w?.state === "active" && w.hold) {
      notes.push(`worktree kept: on hold (${w.hold}); hwt rm --release-hold once the person says so`);
      tellKept(x, `on hold: ${w.hold}`);
    }
    else if (w?.state === "active" && (talking = stillTalking(x))) {
      // The person is still talking with its session: the merge is done, the talk isn't. Kept on hold until
      // they say it is over (the owning main asks them).
      const wt = basename(x.path);
      const why = m.stillTalking(talking);
      // Where the talk stands now: hold --release and rm --release-hold compare against it.
      const t = herdr.agentIn(x.path);
      updateLedger(main, (l2) => {
        const y = l2.worktrees[x.branch];
        if (y?.state !== "active") return;
        y.hold = why;
        y.hold_at = stamp();
        if (t) y.hold_talk = { terminal: t.address, turn: typeof t.turn === "number" ? t.turn : -1, working: herdr.statusWord(t) === "working", at: stamp() };
      });
      notes.push(`worktree kept: ${why}`);
      tellOwner(x, `${m.tags.cleanupHeld} ${x.id} ${x.branch}${x.pr ? ` PR #${x.pr}` : ""}: ${m.cleanupHeld(wt, why)}`);
      tellKept(x, why);
    } else if (w?.state === "active" && unmerged) {
      notes.push("worktree kept: work after the merge");
    } else if (w?.state === "active") {
      // A live working session is asked first ([cleanup check]): what it keeps outside the worktree hwt can't see.
      // It answered an earlier ask (hwt rm's) with --ok: no need to ask again.
      const t = cfg.cleanupAsk > 0 ? herdr.agentIn(x.path) : null;
      const sha = readLedger(main).merges?.find((y) => y.id === id)?.sha ?? x.sha ?? null;
      if (t && askState(w.cleanup_ask, t, cfg.cleanupAsk) !== "ok" &&
        askCleanup(main, x.branch, x.path, t, m.cleanupMerged(x.pr ?? null, sha, x.branch, io.base()), "line", id)) {
        asking = true;
        notes.push(m.cleanupAskNote(cfg.cleanupAsk));
      } else removeNow(x, notes);
    }
    if (after?.pushed) notes.push(`origin/${x.branch} kept`);
    else io.deleteRemoteBranch(x.branch);
    if (cfg.gc && !asking) gc(notes);
    fastForward();
    const previouslyUnblocked = report.unblocked_tasks.length;
    updateLedger(main, (l2) => {
      for (const t of l2.tasks ?? []) {
        if (t.branch === x.branch && t.state === "running") Object.assign(t, { state: "done", closed: stamp() });
        if (t.state === "decided" && t.decision === `after:${x.branch}`) report.unblocked_tasks.push({ id: t.id, title: t.title, owner: t.owner ?? null });
      }
    });
    for (const t of report.unblocked_tasks.slice(previouslyUnblocked).filter((t) => t.owner)) {
      notifyMain(main, t.owner!, { branch: x.branch, path: main, text: `${m.tags.unblocked} ${t.id} ${t.title} (after:${x.branch} merged)`, wake: true });
    }
    if (asking) {
      // Everything but the worktree is done; the main hears it now. The worktree waits for the answer (tendAsk).
      moveItem(id, "cleanup_asked", m.cleanupAskNote(cfg.cleanupAsk));
      announce(x, notes.join("; ") || null);
    } else done(x, notes.join("; ") || null);
  };

  const gc = (notes: string[]) => {
    const g = run(["sh", "-c", cfg.gc!], { cwd: main });
    if (!g.ok) notes.push(`gc failed: ${tail(g.err || g.out, 3)}`);
  };

  const removeNow = (x: Merge, notes: string[]) => {
    try {
      o.remove(x.branch);
    } catch (e) {
      notes.push(`hwt rm failed: ${(e as Error).message}`);
    }
  };

  /**
   * An item in cleanup_asked: its worktree goes once its session answered --ok, or the time ran out with the
   * session idle (or gone); --keep (a hold) or the time running out while it works keeps it. False while it waits.
   * The main heard [merged] when it was asked; here it hears only what needs it ([cleanup held], a failed rm).
   */
  const tendAsk = (x: Merge): boolean => {
    const w = readLedger(main).worktrees[x.branch];
    if (w?.state !== "active") {
      moveItem(x.id, "done", "worktree already removed");
      return true;
    }
    if (w.hold) {
      moveItem(x.id, "done", `worktree kept: on hold (${w.hold})`);
      return true;
    }
    const t = herdr.agentIn(x.path);
    const st = askState(w.cleanup_ask, t, cfg.cleanupAsk);
    if (st === "waiting") return false;
    const notes: string[] = [];
    if (st === "over_working") {
      // Like a session still talking after the merge: held until the person says it's over.
      const why = m.cleanupNoAnswer(cfg.cleanupAsk);
      updateLedger(main, (l2) => {
        const y = l2.worktrees[x.branch];
        if (y?.state !== "active") return;
        y.hold = why;
        y.hold_at = stamp();
        if (t) y.hold_talk = { terminal: t.address, turn: typeof t.turn === "number" ? t.turn : -1, working: true, at: stamp() };
      });
      tellOwner(x, `${m.tags.cleanupHeld} ${x.id} ${x.branch}${x.pr ? ` PR #${x.pr}` : ""}: ${m.cleanupHeld(basename(x.path), why)}`);
      moveItem(x.id, "done", `worktree kept: ${why}`);
      return true;
    }
    removeNow(x, notes);
    if (cfg.gc) gc(notes);
    const how = st === "ok" ? "its session answered hwt cleanup --ok" : st === "gone" ? "its session is gone" : `no answer in ${cfg.cleanupAsk} s`;
    moveItem(x.id, "done", [`worktree removed: ${how}`, ...notes].join("; "));
    if (notes.length) tellOwner(x, `${m.tags.merged} ${x.id} ${x.branch}: ${notes.join("; ")}`);
    return true;
  };

  const giveBackMerge = (x: Merge, why: string, rebase = false) => {
    moveItem(x.id, "returned", why);
    giveBack(x, `${rebase ? m.tags.rebaseRequest : m.tags.returned} ${x.id} ${x.branch}: ${why}. ${m.requeue}`);
  };

  const reconcile = (x: Merge, submission?: { result: RunResult; command: string }): Progress => {
    const status = io.status(x.pr);
    switch (status.kind) {
      case "merged":
        if (finish(x, status.sha, null, status.head) === "deferred") {
          fetch(); // the next item's checks see this merge on the base
          return "next";
        }
        return "restart";
      case "queued":
      case "pending":
      case "unknown":
        return pendingMerge(status, x.state === "merging" || !!submission);
      case "closed":
        giveBackMerge(x, "PR closed before merging");
        return "next";
      case "open":
        if (submission?.result.ok) return { kind: "serial", why: "waiting for GitHub to confirm the merge request", confirming: true };
        if (submission) moveItem(x.id, "queued", `${submission.command} failed: ${tail(submission.result.err || submission.result.out, 3)}`);
        else giveBackMerge(x, "PR is open with no pending GitHub merge request");
        return "next";
    }
  };

  const step = (x: Merge, s: ScheduledStep): Progress => {
    switch (s.act) {
      case "merge": {
        moveItem(x.id, "merging", null);
        const r = io.merge(x.pr, cfg.method);
        return reconcile(x, { result: r, command: "gh pr merge" });
      }
      case "enqueue": {
        moveItem(x.id, "merging", null);
        return reconcile(x, { result: io.enqueue(s.admission), command: "GitHub merge queue admission" });
      }
      case "merged_elsewhere": {
        const status = io.status(x.pr);
        if (status.kind !== "merged") return { kind: "serial", why: "can't confirm PR merge status (gh)" };
        if (finish(x, status.sha, "merged outside the line", status.head) === "deferred") {
          fetch();
          return "next";
        }
        return "restart";
      }
      case "update": {
        const r = io.updateBranch(x.pr);
        if (!r.ok) {
          moveItem(x.id, "returned", `gh pr update-branch failed: ${tail(r.err || r.out, 3)}`);
          giveBack(x, `${m.tags.rebaseRequest} ${x.id} ${x.branch}: ${s.why}; couldn't update it here, rebase and push, then hwt line add again`);
          return "next";
        }
        moveItem(x.id, "updating", s.why, (y) => {
          y.updates = (y.updates ?? 0) + 1;
        });
        // Nothing for the working session to do: a record in its log (hwt inbox --log), no turn in its conversation.
        appendInbox(main, {
          id: inboxId(), at: stamp(), from: "", name: "", branch: x.branch, path: x.path, session: "", wake: false, worktree: true,
          text: `${m.tags.baseUpdated} ${x.id} ${x.branch}: ${m.baseUpdated}`,
        });
        return "next";
      }
      case "return":
        giveBackMerge(x, s.why, s.rebase);
        return "next";
      case "ask":
        if (x.state !== "waiting_user") {
          const reasons = s.reasons ?? [];
          const owner0 = ownerOf(readLedger(main), x.branch);
          // A delegation the person gave the main (hwt line policy): the main may say yes itself, unless only the
          // person (a --ask-merge note) or GitHub (branch protection) can.
          const v = verdict(reasons, delegationsFor(readLedger(main), x.branch, owner0 ?? null));
          moveItem(x.id, "waiting_user", s.why, (y) => {
            // An approval of another change no longer holds; the person is asked about this one.
            delete y.approved;
            delete y.approved_why;
            delete y.approved_patch;
            if (s.patch) y.asked_patch = s.patch;
            else delete y.asked_patch;
            y.ask_reasons = reasons;
            if (v.delegated) y.delegated = v.by.id;
            else delete y.delegated;
          });
          const lNow = readLedger(main);
          const owner = ownerOf(lNow, x.branch);
          const checks = checkList(x);
          // The person's earlier decisions about this branch, task or PR, so the main asks with them in hand.
          const about = { branches: [x.branch], prs: x.pr ? [x.pr] : [] };
          const related = relatedNotes(main, lNow, owner ?? "", about).slice(0, 5);
          // What its working session did outside the branch (production, consoles, secrets) or settled with the person.
          const facts = relatedFacts(main, lNow, about, 5);
          const text = `${m.tags.approval} ${x.id} ${x.branch}${x.pr ? ` PR #${x.pr}` : ""}: ${s.why} — hwt line approve ${x.id}` +
            (checks ? ` (after the deploy, checked in production: ${checks}; change with hwt line edit ${x.id} --verify … --post-deploy …)` : "") +
            (reasons.length ? `\n${m.approvalReasons(reasons)}` : "") +
            `\n${m.approvalVerdict(v, x.id)}` +
            (related.length ? `\nnotes about it: ${related.map((r) => `[${r.n}] ${r.from_worktree ? `(via ${r.from_worktree}) ` : ""}${r.text.length > 200 ? `${r.text.slice(0, 200)}…` : r.text}`).join(" | ")}` : "") +
            (facts.length ? `\nfacts: ${facts.join(" | ")}` : "");
          if (owner) notifyMain(main, owner, { branch: x.branch, path: x.path, text, wake: true });
          else warn(text);
        }
        return "next";
      case "drop":
        moveItem(x.id, "dropped", s.why);
        return "next";
      case "wait":
      case "blocked":
        // Stays in line. updating → queued once CI has picked the update up is not needed: plan reads CI.
        return "next";
    }
  };

  /** Whether the last pass left an item waiting for GitHub to compute its mergeability (COMPUTING_WAIT). */
  let computing = false;

  /** One pass over the line: in-flight items first (a crashed runner left them), then in order. */
  const pass = (): PendingMerges | "restart" => {
    computing = false;
    fetch();
    let l = readLedger(main);
    const pending: PendingMerges = new Map();
    let finalized = false;
    for (const x of ordered(l).filter((y) => y.state === "checking")) if (tendCheck(x)) finalized = true;
    for (const x of ordered(readLedger(main)).filter((y) => y.state === "cleanup_asked")) if (tendAsk(x)) finalized = true;
    l = readLedger(main);
    for (const x of ordered(l).filter((y) => IN_FLIGHT.includes(y.state))) {
      const progress = reconcile(x);
      if (progress === "restart") finalized = true;
      else if (progress !== "next") pending.set(x.id, progress);
    }
    if (finalized) return "restart";
    l = readLedger(main);
    let merges = 0;
    const line = ordered(l).filter((y) => y.state === "queued" || y.state === "updating" || y.state === "waiting_user");
    const turns = newTurns(line);
    for (const x of line) {
      if (x.state === "waiting_user" && !x.approved) continue;
      const c = io.checks(x, readLedger(main));
      // The grace for an unsettled worktree counts from the first pass that saw it; settled, it starts over.
      if (unsettled(c) !== !!x.dirty_since) {
        const since = unsettled(c) ? stamp() : undefined;
        x.dirty_since = since;
        updateLedger(main, (l2) => {
          const y = (l2.merges ?? []).find((z) => z.id === x.id);
          if (!y) return;
          if (since) y.dirty_since = since;
          else delete y.dirty_since;
        });
      }
      let s = schedule(x, c, readLedger(main), cfg, pending, turns, () => io.admission(c));
      if (batching && s.act === "merge" && merges >= batchMax) s = { act: "wait", why: `batch is full (${batchMax})` };
      if (s.act === "wait" && s.computing) computing = true;
      if (s.act === "merge") merges++;
      const progress = step(x, s);
      if (progress === "restart") return progress;
      if (progress !== "next") pending.set(x.id, progress);
    }
    // Batching: everything merged in this pass (and any left verifying) gets one deploy check now.
    if (batching && verifyBatch()) return "restart";
    return pending;
  };

  const leftover = (pending?: PendingMerges) => {
    fetch();
    report.waiting = Array.from(previewQueue(main, readLedger(main), pending, io),
      ({ id, branch, state, step }) => ({ id, branch, state, step }));
  };

  if (o.dryRun) {
    leftover();
    return report;
  }
  acquireLease(main, o.by);
  let pending: PendingMerges = new Map();
  try {
    const end = Date.now() + o.timeout * 1000;
    // Looks again since the last merge of this run: bounded, and counted afresh after each merge (finitely many).
    let looks = 0;
    let mergedSeen = 0;
    for (;;) {
      beat(main);
      const progress = pass();
      if (progress === "restart") continue;
      pending = progress;
      if (report.merged.length !== mergedSeen) {
        mergedSeen = report.merged.length;
        looks = 0;
      }
      // A merge in this run left another item waiting while GitHub recomputes its mergeability, or a merge just
      // submitted isn't confirmed yet (it holds the line): look again in a few seconds, so one round merges every
      // item that is ready, not only those GitHub had already computed.
      const confirming = [...pending.values()].some((p) => p.kind === "serial" && p.confirming);
      if (((computing && mergedSeen > 0) || confirming) && looks < SETTLE_LOOKS) {
        looks++;
        sleepMs(settleMs());
        continue;
      }
      const l = readLedger(main);
      const inLine = (l.merges ?? []).some((x) => x.state === "queued" || x.state === "updating" || x.state === "cleanup_asked" || (x.state === "waiting_user" && x.approved));
      if (!o.watch || (!pending.size && !inLine) || Date.now() >= end) break;
      sleepMs(Math.min(o.interval * 1000, Math.max(0, end - Date.now())));
    }
  } finally {
    releaseLease(main);
  }
  leftover(pending);
  return report;
}
