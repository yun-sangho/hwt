// hwt new / rm / ls / send / title
import { existsSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../args.ts";
import { adapterFor } from "../agents.ts";
import { activeLimit, checkoutConfig, defaultAgent, langFor, mainConfig, worktreesRoot, type RepoConfig } from "../config.ts";
import { currentBranch, git, gitOut, isDirty, newBranchStart, realpath, samePath, toplevel, worktreeList } from "../git.ts";
import { childKey, findChild, projectRoot } from "../project.ts";
import * as herdr from "../herdr.ts";
import { type Ledger, readLedger, updateLedger, type WorktreeRecord } from "../ledger.ts";
import { messages, selfCommand } from "../messages.ts";
import { claimMain, isMainSessionRepo, mainOnly, relatedNotes, selfId } from "../session.ts";
import { relatedFacts } from "../facts.ts";
import { holdAskDays, parseUntil, UNTIL_USAGE } from "../hold.ts";
import { basename, die, lines, pidAlive, printJson, run, runOut, shQuote, shellWords, sleepMs, slug, stamp, warn } from "../util.ts";

const NEW_USAGE = "hwt new <branch|name> [--agent claude|codex|none|<cmd>] [--task TEXT] [--title T] [--task-id ID] [--verify CHECK]... [--hold REASON [--until merged|reviewed|DATE|<n>d]] [--resume-from ID [--fork]] [--no-space] [--no-hooks] [--over-limit]";

export function worktreePath(main: string, branchOrName: string): string {
  const base = join(worktreesRoot(), basename(main));
  const direct = join(base, branchOrName);
  return existsSync(direct) && !branchOrName.includes("/") ? direct : join(base, slug(branchOrName));
}

/** Setup runs in the space's own terminal (POSIX sh), in view, before the agent or shell takes over. */
function setupPrefix(setup: string): string {
  return `echo ${shQuote(`hwt: setup: ${setup}`)}\n{\n${setup}\n} || echo 'hwt: setup failed; carrying on' >&2\n`;
}

/**
 * How many checkouts the machine can run side by side is the repo's call (.hwt.json maxActive): refuse one more
 * past it. <except>: the worktree being made, not counted.
 */
function refuseOverLimit(main: string, except: string): void {
  const why = overLimit(mainConfig(main).maxActive, readLedger(main).worktrees, except);
  if (why) die(why);
}

/** Why one more worktree is refused under maxActive, or null when it fits. */
export function overLimit(
  m: RepoConfig["maxActive"], worktrees: Ledger["worktrees"], except: string, exists: (path: string) => boolean = existsSync,
): string | null {
  const max = activeLimit(m);
  if (!max) return null;
  const open = Object.entries(worktrees).filter(
    ([b, w]) => b !== except && w.state === "active" && !w.self_main && exists(w.path),
  );
  if (open.length < max) return null;
  return (
    `${open.length} worktrees are open and this repo allows ${max} at once (.hwt.json maxActive): ${open.map(([b]) => b).join(", ")}\n` +
      "  the person said to start it now: pass --over-limit\n" +
      '  otherwise queue it (hwt task decide <id> later --why "maxActive") until one is merged'
  );
}

export function cmdNew(args: string[]): void {
  const a = parse(
    args,
    {
      opts: ["agent", "task", "title", "task-id", "resume-from", "hold", "verify", "until"],
      flags: ["fork", "no-space", "no-hooks", "light", "over-limit"],
      // Herdr starts every worktree agent on its own (no parent) and can't name a terminal; these are
      // accepted so old callers keep working. `hc run` is the way to get a child agent.
      ignored: { name: true, detach: false, attach: false },
    },
    NEW_USAGE,
  );
  const branch = a.pos[0];
  if (!branch || a.pos.length > 1) die(`usage: ${NEW_USAGE}`);
  const nospace = !!a.flag["no-space"];
  // The installed skill may still say hwt new … --light until it is rewritten: accepted, and nothing more.
  if (a.flag.light) warn("--light no longer does anything; it will be removed");
  let task = a.opt.task ?? "";
  const taskId = a.opt["task-id"];
  // What must hold in production after the deploy: kept in the ledger (worktree, task), listed in [merged] to the main.
  const verify = lines(a.opt.verify) ?? [];
  if (a.opt.until !== undefined && !a.opt.hold) die(`--until says when a --hold ends: ${NEW_USAGE}`);
  const until = a.opt.until !== undefined ? parseUntil(a.opt.until) : undefined;

  const main = projectRoot();
  if (!git(["check-ref-format", "--branch", branch]).ok) die(`invalid branch name: ${branch}`);
  mainOnly(main, "new");
  if (!nospace && !herdr.herdrUp()) die("Herdr is not running (open it, or pass --no-space for the worktree only)");

  // A short title of the work, shown next to the worktree name everywhere: --title, else the task's
  // title (--task-id), else the first line of --task.
  let title = a.opt.title ?? "";
  if (!title && taskId) title = readLedger(main).tasks?.find((t) => t.id === taskId)?.title ?? "";
  if (!title && task) title = (task.split("\n")[0] ?? "").slice(0, 40);

  const wt = join(worktreesRoot(), basename(main), slug(branch));
  let created = false;
  if (existsSync(wt)) {
    warn(`reusing ${wt}`);
  } else {
    if (!a.flag["over-limit"]) refuseOverLimit(main, branch);
    const exists = git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], main).ok;
    const add = exists ? ["worktree", "add", wt, branch] : ["worktree", "add", "-b", branch, wt, newBranchStart(toplevel() ?? main)];
    if (!run(["git", ...add], { cwd: toplevel() ?? main, passthrough: true }).ok) die("git worktree add failed");
    created = true;
  }
  const setup = created && !a.flag["no-hooks"] ? (checkoutConfig(wt, main).setup ?? "") : "";
  // The main making it owns it: the working session reports to that main alone. Making a child makes the
  // caller a main if it wasn't one yet (a session that started before the hook could claim it).
  const l0 = readLedger(main);
  const owner = selfId(l0) || null;
  if (owner && !l0.mains[owner]) claimMain(main, childKey(main) || null, owner);
  if (taskId) {
    updateLedger(main, (l) => {
      for (const t of l.tasks ?? []) {
        if (t.id === taskId) Object.assign(t, { state: "running", branch, owner: owner ?? t.owner ?? null, started: stamp(), ...(verify.length ? { verify } : {}) });
      }
    });
  }
  // The person's earlier decisions about this branch or task: the main checks its --task against them.
  const lNow = readLedger(main);
  const related = relatedNotes(main, lNow, owner ?? "", { branches: [branch], tasks: taskId ? [taskId] : [] });
  // What was already done for this branch or task (an earlier worktree of it, outside its branch): don't redo it.
  const facts = relatedFacts(main, lNow, { branches: [branch], tasks: taskId ? [taskId] : [] });
  const base = {
    path: wt, branch, created, owner,
    ...(related.length ? { related_notes: related } : {}),
    ...(facts.length ? { related_facts: facts } : {}),
  };

  if (nospace) {
    let st: string | null = null;
    if (setup) {
      warn(`setup: ${setup}`);
      st = run(["sh", "-c", setup], { cwd: wt, passthrough: true }).ok ? "ok" : "failed";
      if (st === "failed") warn("setup failed; carrying on");
    }
    updateLedger(main, (l) => {
      l.worktrees[branch] = {
        path: wt, title, terminal: null, name: null, session: null, task: task.slice(0, 600), owner, created: stamp(), uid: crypto.randomUUID(), state: "active",
        ...(a.opt.hold ? newHold(a.opt.hold, until) : {}),
        ...(verify.length ? { verify } : {}),
      };
    });
    printJson({ ...base, space: null, terminal: null, setup: st });
    return;
  }

  const agentLine = a.opt.agent ?? defaultAgent(main);
  const none = agentLine === "" || agentLine === "none";

  // Already open in a space. With its agent live (or no agent asked for), show it instead of making a second
  // one. A space with no live agent is one Herdr restored after a restart or whose agent exited: it is closed
  // and opened again with the agent, so `--resume-from` brings the session back.
  const open = herdr.spacesIn(wt);
  if (open.length && (none || agentIn(wt))) {
    herdr.selectSpace(open[0]!);
    warn("already open, switched to its space");
    printJson({ ...base, space: open[0], terminal: null, reused_space: true });
    return;
  }
  let argv: string[] = [];
  let session: string | null = null;
  let kind = "none";
  if (!none) {
    const words = shellWords(agentLine);
    const adapter = adapterFor(words);
    kind = adapter.kind;
    const plan = adapter.plan(words, { worktree: wt, resume: a.opt["resume-from"], fork: !!a.flag.fork });
    argv = plan.argv;
    session = plan.session;
    // Working sessions report through `hwt tell`, which finds their main session and keeps an inbox copy.
    const msg = messages(langFor(main));
    if (task && verify.length) task += `\n\n${msg.verifyInTask(verify)}`;
    if (task && isMainSessionRepo(main)) task += `\n\n${msg.workerInstructions(selfCommand())}`;
    if (task) argv.push(task);
  }
  // Herdr starts argv through the person's login shell (their PATH), so a plain sh is enough for setup.
  // No agent and no setup: no argv, and Herdr opens the person's own shell.
  if (setup) {
    argv = none
      ? ["sh", "-c", `${setupPrefix(setup)}exec "\${SHELL:-/bin/sh}" -l`]
      : ["sh", "-c", `${setupPrefix(setup)}exec "$@"`, "sh", ...argv];
  }

  // Record the worktree before the agent starts: its first `hwt tell` may come within seconds. Reopened
  // (--resume-from, usually with no --task or --title), it keeps the title, task and age it had.
  updateLedger(main, (l) => {
    const prev = l.worktrees[branch]?.state === "active" ? l.worktrees[branch] : undefined;
    l.worktrees[branch] = {
      path: wt, title: title || prev?.title || "", agent: kind, terminal: null, name: null, session,
      task: task ? task.slice(0, 600) : (prev?.task ?? ""), owner: owner ?? prev?.owner ?? null,
      created: prev?.created ?? stamp(), uid: prev ? prev.uid : crypto.randomUUID(), state: "active",
      ...(a.opt.hold ? newHold(a.opt.hold, until) : prev?.hold ? pick(prev, ["hold", "hold_until", "hold_at"]) : {}),
      ...((verify.length ? verify : prev?.verify)?.length ? { verify: verify.length ? verify : prev!.verify } : {}),
      ...(prev?.pr ? { pr: prev.pr } : {}),
    };
  });
  // The space is named after the work and its tab after the worktree, so the sidebar shows
  // "<title> <branch>" and the Agents panel "<title> · <worktree>". Without a title, the tab gets the branch.
  const name = basename(wt);
  // Only now that the agent can start (its session was found): the old space goes.
  if (open.length) {
    warn(`no live agent in ${basename(wt)}: closing its space (and any terminal left there) to open it again with the agent`);
    for (const id of open) herdr.closeSpace(id);
  }
  const rec = readLedger(main).worktrees[branch];
  const spaceTitle = herdr.spaceName(title || rec?.title || "", rec?.pr);
  const r = herdr.newSpace({ folder: wt, name: spaceTitle || undefined, tab: spaceTitle ? name : branch, argv, focus: false });
  if (!r.ok) die(`herdr-app space.new failed: ${r.error}`);
  const { space, tab, terminal } = r.value;
  // hc can't name a terminal after the fact: the worktree goes on a label (hwt tell and send read it).
  herdr.label(terminal, `hwt.worktree=${name}`);
  updateLedger(main, (l) => {
    const w = l.worktrees[branch];
    if (w) Object.assign(w, { terminal, name, space });
  });
  printJson({ ...base, space, tab, terminal, name, parent: null, setup: setup ? "in-space" : null, session });
}

const RM_USAGE = "hwt rm [<branch>|<path>] [-f] [-D] [--kill-agents] [--release-hold] [--task done|drop]";

export interface RmOptions {
  /** Discard uncommitted changes and unpushed commits. */
  force?: boolean;
  deleteBranch?: boolean;
  /** Close live agent sessions in it: only once the person said to close them. */
  killAgents?: boolean;
  /** Remove a worktree on hold (the person said its work can go). */
  releaseHold?: boolean;
  /** Close the running task on this branch: its work landed (done) or was given up (drop). */
  task?: "done" | "drop";
}

/** Refuse to remove a worktree the person wants kept. Returns the release to record, or null when nothing is held. */
export function holdReleaseOf(name: string, w: WorktreeRecord | undefined, o: Pick<RmOptions, "releaseHold">): HoldRelease | null {
  if (!w?.hold) return null;
  if (!o.releaseHold) die(`${name} is on hold: ${w.hold}\n  remove it only once the person says so (hwt hold --release ${name}, or rm --release-hold)`);
  return { at: stamp(), hold: w.hold, ...(w.hold_until ? { until: w.hold_until } : {}) };
}

type HoldRelease = NonNullable<WorktreeRecord["hold_released"]>[number];

/** Record a released hold on a worktree record (and clear it). */
function recordRelease(w: WorktreeRecord, r: HoldRelease): void {
  (w.hold_released ??= []).push(r);
  delete w.hold;
  delete w.hold_until;
  delete w.hold_at;
}

/** A hold set now: its reason, when it ends (--until, parsed), and when it was set. */
function newHold(reason: string, until: string | undefined): Pick<WorktreeRecord, "hold" | "hold_until" | "hold_at"> {
  return { hold: reason, ...(until ? { hold_until: until } : {}), hold_at: stamp() };
}

function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Partial<Pick<T, K>> {
  return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])) as Partial<Pick<T, K>>;
}

export interface RmResult {
  removed: string;
  branch: string;
  branch_deleted: boolean;
  spaces_closed: number;
  terminals_killed: number;
  /** The checkout was already gone (deleted by hand): only git's and the ledger's records were cleared. */
  already_gone?: boolean;
  /** Processes still working in the checkout that were stopped so it could be removed. */
  processes_stopped?: number[];
  /** Tasks on this branch closed with --task. */
  tasks_closed?: string[];
  /** Tasks still running on this branch (no --task): close them, or status lists them in ledger_drift. */
  tasks_running?: string[];
  hint?: string;
}

/** Active ledger records of the worktree at <wt>, whatever branch it is on now. */
function recordsAt(l: Ledger, wt: string, branch: string): string[] {
  return Object.entries(l.worktrees)
    .filter(([k, w]) => w.state === "active" && (k === branch || samePath(w.path, wt) || w.path === wt))
    .map(([k]) => k);
}

/** Pids of processes whose working directory is <dir> or below it, except this hwt and the shells it runs in. */
function processesIn(dir: string): number[] {
  const out = runOut(["lsof", "-n", "-d", "cwd", "-F", "pn"]);
  if (!out) return [];
  const mine = new Set<number>();
  const parents = new Map<number, number>();
  for (const line of (runOut(["ps", "-A", "-o", "pid=,ppid="]) ?? "").split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (p) parents.set(p, pp ?? 0);
  }
  for (let p = process.pid; p > 1 && !mine.has(p); p = parents.get(p) ?? 0) mine.add(p);
  const hits: number[] = [];
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n") {
      const p = line.slice(1);
      if (pid && !mine.has(pid) && (p === dir || p.startsWith(dir + "/"))) hits.push(pid);
    }
  }
  return [...new Set(hits)];
}

/**
 * git worktree remove, and when it fails (a dev server still writing build output into the checkout: "Directory
 * not empty"), stop the processes still working in it and try once more. The checkout was checked clean (or the
 * caller passed -f), so what is left is theirs. Returns the pids it stopped.
 */
function removeCheckout(main: string, wt: string, force: boolean, killAgents: boolean): number[] {
  const remove = (f: boolean) => run(["git", "worktree", "remove", ...(f ? ["--force"] : []), wt], { cwd: main, passthrough: true }).ok;
  if (remove(force)) return [];
  const pids = processesIn(wt);
  // An agent started outside Herdr is no leftover: same rule as an agent terminal.
  const agents = pids.filter((p) => /^(claude|codex)$/.test(basename(runOut(["ps", "-o", "comm=", "-p", String(p)]) ?? "")));
  if (agents.length && !killAgents) {
    die(`git worktree remove failed for ${wt}, and agents are working in it: ${agents.join(" ")} (pass --kill-agents to stop them)`);
  }
  for (const p of pids) {
    try {
      process.kill(p, "SIGTERM");
    } catch {}
  }
  for (let i = 0; i < 30 && pids.some(pidAlive); i++) sleepMs(100);
  if (pids.length) warn(`stopped processes still working in ${wt}: ${pids.join(" ")}`);
  if (remove(true)) return pids;
  // git let go of it but the folder came back (something wrote into it again): the files are leftovers.
  if (existsSync(wt) && !worktreeList(main).some((w) => samePath(w.path, wt))) {
    try {
      rmSync(wt, { recursive: true, force: true });
      return pids;
    } catch (e) {
      die(`git let go of ${wt}, but what is left of it can't be deleted (${(e as Error).message})\n  ${BY_HAND}`);
    }
  }
  const left = processesIn(wt);
  die(
    `git worktree remove failed for ${wt}` +
      (left.length ? ` (still working in it: ${left.join(" ")}; see ps -p ${left.join(",")})` : "") +
      `\n  ${BY_HAND}`,
  );
}

const BY_HAND = "don't delete the folder by hand: fix what is in the way and run hwt rm again, so the ledger follows";

/** hwt rm without the guard and the printing: the merge line runner cleans up through this too. */
export function removeWorktree(main: string, target: string | undefined, o: RmOptions = {}): RmResult {
  let wt: string;
  let branch: string;
  const l0 = readLedger(main);
  if (!target) {
    wt = toplevel() ?? die("not in a checkout");
    branch = currentBranch();
    if (samePath(wt, main)) die("this is the main checkout; name a branch");
  } else if (existsSync(target) && !l0.worktrees[target]) {
    wt = realpath(target);
    branch = currentBranch(wt);
  } else {
    // The ledger's branch, a worktree name, or the branch a worktree is on now (its session may have switched).
    branch = target;
    wt =
      (l0.worktrees[target]?.state === "active" ? l0.worktrees[target]!.path : undefined) ??
      findChild(l0, target)?.[1].path ??
      worktreeList(main).find((w) => w.branch === target)?.path ??
      l0.worktrees[target]?.path ??
      join(worktreesRoot(), basename(main), slug(target));
    if (existsSync(wt)) branch = currentBranch(wt) || target;
  }
  const records = recordsAt(l0, wt, branch);
  const releases = new Map<string, HoldRelease>();
  for (const k of records) {
    const r = holdReleaseOf(k, l0.worktrees[k], o);
    if (r) releases.set(k, r);
  }
  const gone = !existsSync(wt);
  if (gone && !records.length) die(`no worktree at ${wt}`);
  if (samePath(wt, main)) die("refusing to remove the main checkout");
  if (!gone && !o.force && isDirty(wt)) die(`${wt} has uncommitted changes (pass -f to discard them)`);
  if (!gone && !o.force) {
    const n = unpushed(wt, branch);
    if (n) die(`${wt} has ${n} commit(s) not pushed to origin/${branch} (push them, or pass -f to discard them)`);
  }

  // An agent session in the checkout may still be talking with the person, or keep something of this work outside
  // it (a scratchpad patch, a plan) that the checks above can't see. Only the person says it can close: refuse
  // unless they did (--kill-agents).
  const me = herdr.myTerminal();
  const inside = () => herdr.terminals().filter((t) => herdr.isLive(t) && t.address !== me && herdr.inDir(t, wt));
  if (!o.killAgents) {
    const agents = inside().filter(herdr.isAgent);
    if (agents.length) {
      die(
        `agent sessions are open in ${wt}: ask the person whether to close them, and only then hwt rm --kill-agents (with your other flags):\n` +
          agents.map((t) => `  ${t.address} ${t.agent} ${herdr.statusWord(t) ?? "?"} ${t.cwd}`).join("\n"),
      );
    }
  }
  // There is no teardown: whatever the checkout leaves behind (databases, ports, dev servers) is the repo's
  // to reclaim with its own gc, run by the main session after rm.

  // Look up spaces first; close them last, since the caller may be running inside one. Other terminals in the
  // checkout go first: a dev server left running there keeps writing into it and makes the remove fail.
  const ids = herdr.spacesIn(wt);
  let killed = 0;
  for (const t of inside()) {
    herdr.kill(t.address);
    killed++;
  }
  process.chdir(main);
  let stopped: number[] = [];
  if (gone) {
    // Deleted by hand (or the remove got half way): forget it in git and in the ledger.
    git(["worktree", "prune"], main);
    warn(`${wt} is already gone; recording it as removed`);
  } else {
    stopped = removeCheckout(main, wt, !!o.force, !!o.killAgents);
  }
  try {
    rmdirSync(join(wt, "..")); // the repo's folder under the worktrees root, once empty
  } catch {}
  let deleted = false;
  if (o.deleteBranch && branch) deleted = run(["git", "branch", "-D", branch], { cwd: main, passthrough: true }).ok;
  for (const id of ids) herdr.closeSpace(id);
  // Terminals that showed up in the checkout meanwhile (a space Herdr hadn't shown yet, or one started by hand).
  for (const t of inside()) {
    herdr.kill(t.address);
    killed++;
  }
  const closed: string[] = [];
  const running: string[] = [];
  updateLedger(main, (l) => {
    const keys = new Set([...records, ...recordsAt(l, wt, branch)]);
    for (const k of keys) {
      const r = releases.get(k);
      if (r) recordRelease(l.worktrees[k]!, r);
      Object.assign(l.worktrees[k]!, { state: "removed", removed: stamp() });
    }
    for (const t of l.tasks ?? []) {
      if (t.state !== "running" || !t.branch || !(keys.has(t.branch) || t.branch === branch)) continue;
      if (o.task) {
        Object.assign(t, { state: o.task === "drop" ? "dropped" : "done", closed: stamp() });
        t.why ??= o.task === "drop" ? "worktree removed without its work (hwt rm --task drop)" : "work landed (hwt rm --task done)";
        closed.push(t.id);
      } else running.push(t.id);
    }
  });
  return {
    ...(closed.length ? { tasks_closed: closed } : {}),
    ...(running.length
      ? { tasks_running: running, hint: `the task is still running: hwt task done|drop ${running.join(" ")} (the merge line closes it after its own merge)` }
      : {}),
    removed: wt, branch, branch_deleted: deleted, spaces_closed: ids.length, terminals_killed: killed,
    ...(gone ? { already_gone: true } : {}), ...(stopped.length ? { processes_stopped: stopped } : {}),
  };
}

/** Commits on the worktree's HEAD that origin/<branch> doesn't have; 0 when the branch was never pushed (or its remote branch is gone). */
function unpushed(wt: string, branch: string): number {
  if (!branch || !gitOut(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], wt)) return 0;
  return Number(gitOut(["rev-list", "--count", `origin/${branch}..HEAD`], wt) ?? 0) || 0;
}

export function cmdRm(args: string[]): void {
  const a = parse(
    args,
    { opts: ["task", "person-said-done"], flags: ["force", "delete-branch", "kill-agents", "release-hold"], alias: { "-f": "--force", "-D": "--delete-branch" }, ignored: { "no-hooks": false } },
    RM_USAGE,
  );
  const task = a.opt.task;
  if (task !== undefined && task !== "done" && task !== "drop") die(`usage: ${RM_USAGE}`);
  const main = projectRoot();
  mainOnly(main, "rm");
  ignorePersonSaid(a.opt["person-said-done"]);
  printJson(
    removeWorktree(main, a.pos[0], {
      force: a.flag.force, deleteBranch: a.flag["delete-branch"], killAgents: a.flag["kill-agents"], releaseHold: a.flag["release-hold"], task,
    }),
  );
}

/** --person-said-done is gone (a release no longer reads the session's talk); skills installed before still pass it. */
function ignorePersonSaid(v: string | undefined): void {
  if (v !== undefined) warn("--person-said-done is no longer needed and is ignored");
}

const HOLD_USAGE = `hwt hold <worktree|branch> <reason> [${UNTIL_USAGE}] | hold --release <worktree|branch>`;

/**
 * hwt hold <worktree> REASON: keep a worktree (and its session) until the person releases it, e.g. a guide or
 * research the person still has to read. rm refuses it and the merge line's cleanup leaves it. --release lets it go.
 * --until says when the hold ends (merged, reviewed, a date, or <n>d): then, or after holds.askAfterDays with no
 * date, ledger_drift lists it (hold_over) for the main to ask the person (see hold.ts). Holding again starts anew.
 */
export function cmdHold(args: string[]): void {
  const a = parse(args, { opts: ["person-said-done", "until"], flags: ["release"] }, HOLD_USAGE);
  const [target, ...reason] = a.pos;
  if (!target || (!a.flag.release && !reason.length)) die(`usage: ${HOLD_USAGE}`);
  const main = projectRoot();
  mainOnly(main, "hold");
  const l = readLedger(main);
  const hit = findChild(l, target) ?? Object.entries(l.worktrees).find(([, w]) => w.state === "active" && worktreeList(main).some((x) => x.branch === target && samePath(x.path, w.path))) ?? null;
  if (!hit || hit[1].state !== "active") die(`no active worktree ${target} in the ledger`);
  const [key, rec] = hit;
  ignorePersonSaid(a.opt["person-said-done"]);
  if (a.opt.until !== undefined && a.flag.release) die(`--until goes with a reason, not --release: ${HOLD_USAGE}`);
  const until = a.opt.until !== undefined ? parseUntil(a.opt.until) : undefined;
  const release = a.flag.release ? holdReleaseOf(key, rec, { releaseHold: true }) : null;
  updateLedger(main, (x) => {
    const w = x.worktrees[key]!;
    if (!a.flag.release) {
      delete w.hold_until;
      Object.assign(w, newHold(reason.join(" "), until));
    } else if (release) recordRelease(w, release);
  });
  const days = holdAskDays(main);
  printJson({
    worktree: key, hold: a.flag.release ? null : reason.join(" "),
    ...(!a.flag.release ? { until: until ?? null } : {}),
    ...(release ? { released: release } : {}),
    ...(!a.flag.release && !until && days
      ? { hint: `no --until: hwt status lists it as hold_over after ${days} days for you to ask the person; say when it ends (${UNTIL_USAGE})` }
      : {}),
  });
}

/** The live agent working in <wt>, if any. */
export function agentIn(wt: string): string | undefined {
  return herdr.terminals().find((t) => herdr.isLive(t) && herdr.isAgent(t) && herdr.inDir(t, wt))?.address;
}

export function cmdLs(): void {
  const main = projectRoot();
  process.stdout.write((gitOut(["worktree", "list"], main) ?? "") + "\n");
}

/** hwt send <worktree|branch|path|name> TEXT: main → the live agent of that child, whatever its id is now. */
export function cmdSend(args: string[]): void {
  const [target, ...rest] = args;
  if (!target || !rest.length) die("usage: hwt send <worktree|branch|path|name> <text>");
  const main = projectRoot();
  const l = readLedger(main);
  const hit = findChild(l, target);
  const dir = hit?.[1].path ?? (existsSync(target) && target.includes("/") ? realpath(target) : worktreePath(main, target));
  if (!existsSync(dir)) die(`no worktree for ${target}`);
  const to = agentIn(dir);
  const label = basename(dir);
  const title = (hit?.[1] ?? l.worktrees[currentBranch(dir)] ?? Object.values(l.worktrees).find((w) => w.state === "active" && samePath(w.path, dir)))?.title ?? "";
  if (!to) die(`no live agent in ${label} (reopen it: hwt new <branch> --resume-from <session>)`);
  if (!herdr.send(to, rest.join(" "))) {
    die(`hc send ${to} failed (tried 3 times). It may still have arrived: check with hwt peek ${to} before sending it again`);
  }
  printJson({ worktree: label, title, terminal: to, sent: true });
}

/** hwt title <worktree|branch|name> TEXT: rename the work (ledger, and the Herdr space of that child). */
export function cmdTitle(args: string[]): void {
  const [target, ...rest] = args;
  if (!target || !rest.length) die("usage: hwt title <worktree|branch|name> <text>");
  const main = projectRoot();
  const text = rest.join(" ");
  const hit = findChild(readLedger(main), target);
  const wt = hit?.[1].path ?? worktreePath(main, target);
  if (!existsSync(wt)) die(`no worktree for ${target}`);
  const key = currentBranch(wt);
  const spaces = herdr.spacesIn(wt);
  let pr: number | undefined;
  updateLedger(main, (l) => {
    const w = l.worktrees[key];
    if (w) w.title = text;
    pr = w?.pr;
  });
  for (const id of spaces) herdr.renameSpace(id, herdr.spaceName(text, pr));
  printJson({ worktree: hit ? basename(hit[1].path) : target, title: text });
}

