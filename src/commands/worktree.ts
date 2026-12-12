// hwt new / rm / ls / send / title
import { existsSync, rmdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "../args.ts";
import { adapterFor } from "../agents.ts";
import { activeLimit, checkoutConfig, defaultAgent, langFor, mainConfig, worktreesRoot, type RepoConfig } from "../config.ts";
import { currentBranch, git, gitOut, isDirty, newBranchStart, realpath, samePath, toplevel, worktreeList } from "../git.ts";
import { childKey, findChild, isGit, projectRoot } from "../project.ts";
import * as herdr from "../herdr.ts";
import { type Ledger, readLedger, updateLedger, type WorktreeRecord } from "../ledger.ts";
import { messages, selfCommand } from "../messages.ts";
import { claimMain, isMainSessionRepo, mainOnly, relatedNotes, selfId } from "../session.ts";
import { relatedFacts } from "../facts.ts";
import { holdAskDays, isTalkHold, parseUntil, UNTIL_USAGE } from "../hold.ts";
import { talkSinceHeld } from "../talk.ts";
import { askCleanup, askState, cleanupAskSeconds } from "../cleanup.ts";
import { basename, die, printJson, run, runOut, shQuote, shellWords, sleepMs, slug, stamp, warn } from "../util.ts";

const NEW_USAGE = "hwt new <branch|name> [--agent claude|codex|none|<cmd>] [--task TEXT] [--title T] [--task-id ID] [--verify CHECK]... [--hold REASON [--until merged|reviewed|DATE|<n>d]] [--resume-from ID [--fork]] [--dir D] [--no-space] [--no-hooks] [--light] [--over-limit]";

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
 * How many checkouts the machine can run side by side is the repo's call (.hwt.json maxActive): refuse one more of
 * this kind past it. A plain number counts every worktree; { code, light } counts each kind against its own.
 * <except>: the worktree being made or changed, not counted.
 */
function refuseOverLimit(main: string, light: boolean, except: string): void {
  const why = overLimit(mainConfig(main).maxActive, readLedger(main).worktrees, light, except);
  if (why) die(why);
}

/** Why one more worktree of this kind is refused under maxActive, or null when it fits. */
export function overLimit(
  m: RepoConfig["maxActive"], worktrees: Ledger["worktrees"], light: boolean, except: string, exists: (path: string) => boolean = existsSync,
): string | null {
  const lim = activeLimit(m, light);
  if (!lim) return null;
  const open = Object.entries(worktrees).filter(
    ([b, w]) => b !== except && w.state === "active" && w.kind !== "folder" && !w.self_main && lim.counts(w) && exists(w.path),
  );
  if (open.length < lim.max) return null;
  const what = lim.split ? `${light ? "light" : "code"} worktrees` : "worktrees";
  return (
    `${open.length} ${what} are open and this repo allows ${lim.max} at once (.hwt.json ${lim.key}): ${open.map(([b]) => b).join(", ")}\n` +
      (!lim.split
        ? '  light work (research, docs, marketing) can be counted apart: .hwt.json "maxActive": { "code": N, "light": M } and hwt new … --light\n'
        : light
          ? ""
          : "  work that runs no dev server or tests (research, docs, marketing) doesn't take a place here: hwt new … --light\n") +
      "  the person said to start it now: pass --over-limit\n" +
      '  otherwise queue it (hwt task decide <id> later --why "maxActive") until one is merged'
  );
}

export function cmdNew(args: string[]): void {
  const a = parse(
    args,
    {
      opts: ["agent", "task", "title", "task-id", "resume-from", "dir", "hold", "verify", "until"],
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
  // Research, docs, marketing: no dev server, no tests. It counts against maxActive.light, not .code.
  const light = !!a.flag.light;
  let task = a.opt.task ?? "";
  const taskId = a.opt["task-id"];
  // What must hold in production after the deploy: kept in the ledger (worktree, task), checked in [post-deploy check].
  const verify = a.opt.verify?.split("\n").map((s) => s.trim()).filter(Boolean) ?? [];
  if (a.opt.until !== undefined && !a.opt.hold) die(`--until says when a --hold ends: ${NEW_USAGE}`);
  const until = a.opt.until !== undefined ? parseUntil(a.opt.until) : undefined;

  const main = projectRoot();
  // In a git repo every child gets a worktree; in a plain folder it opens in the folder (or --dir), sharing it.
  const folder = !isGit(main);
  if (folder) {
    if (nospace) die("a plain folder has no checkout to make: a child here is its Herdr space (drop --no-space)");
    if (!/^[A-Za-z0-9._/-]+$/.test(branch)) die(`invalid child name: ${branch} (letters, digits, . _ / -)`);
  } else {
    if (a.opt.dir) die("--dir is for plain folders; in a git repo the child gets a worktree");
    if (!git(["check-ref-format", "--branch", branch]).ok) die(`invalid branch name: ${branch}`);
  }
  mainOnly(main, "new");
  if (!nospace && !herdr.herdrUp()) die("Herdr is not running (open it, or pass --no-space for the worktree only)");
  if (folder) {
    const w = readLedger(main).worktrees[branch];
    if (w?.state === "active") die(`child ${branch} exists (hwt send ${branch} …, or hwt rm ${branch} first)`);
  }

  // A short title of the work, shown next to the worktree name everywhere: --title, else the task's
  // title (--task-id), else the first line of --task.
  let title = a.opt.title ?? "";
  if (!title && taskId) title = readLedger(main).tasks?.find((t) => t.id === taskId)?.title ?? "";
  if (!title && task) title = (task.split("\n")[0] ?? "").slice(0, 40);

  const wt = folder ? realpath(resolve(a.opt.dir ?? main)) : join(worktreesRoot(), basename(main), slug(branch));
  if (folder && !existsSync(wt)) die(`no folder ${wt}`);
  let created = false;
  if (folder) {
    // Nothing to make: the child works in an existing folder.
  } else if (existsSync(wt)) {
    warn(`reusing ${wt}`);
  } else {
    if (!a.flag["over-limit"]) refuseOverLimit(main, light, branch);
    const exists = git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], main).ok;
    const add = exists ? ["worktree", "add", wt, branch] : ["worktree", "add", "-b", branch, wt, newBranchStart(toplevel() ?? main)];
    if (!run(["git", ...add], { cwd: toplevel() ?? main, passthrough: true }).ok) die("git worktree add failed");
    created = true;
  }
  const setup = created && !a.flag["no-hooks"] ? (checkoutConfig(wt, main).setup ?? "") : "";
  // The main making it owns it: the working session reports to that main alone. Making a child makes the
  // caller a main if it wasn't one yet (a session that started before the hook could claim it, a plain folder).
  const l0 = readLedger(main);
  const owner = selfId(l0) || null;
  if (owner && !l0.mains[owner]) claimMain(main, childKey(main, l0) || null, owner);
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
    path: wt, branch, created, owner, ...(folder ? { kind: "folder" as const } : {}), ...(light ? { light: true } : {}),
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
        ...(light ? { light: true } : {}),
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
  // and opened again with the agent, so `--resume-from` brings the session back. (A folder is shared: others'
  // spaces are there.)
  const open = folder ? [] : herdr.spacesIn(wt);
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
    if (task && (isMainSessionRepo(main) || folder)) task += `\n\n${msg.workerInstructions(selfCommand())}`;
    if (task && folder) task += `\n${msg.folderChild(branch, wt)}`;
    if (task) argv.push(task);
  }
  // Herdr starts argv through the person's login shell (their PATH), so a plain sh is enough for setup.
  // No agent and no setup: no argv, and Herdr opens the person's own shell.
  if (setup) {
    argv = none
      ? ["sh", "-c", `${setupPrefix(setup)}exec "\${SHELL:-/bin/sh}" -l`]
      : ["sh", "-c", `${setupPrefix(setup)}exec "$@"`, "sh", ...argv];
  }
  // A folder child can't be told apart by its folder (it shares it): it carries its name and its project.
  if (folder) {
    const shell = ["sh", "-c", 'exec "${SHELL:-/bin/sh}" -l'];
    argv = ["env", `HWT_PROJECT=${main}`, `HWT_CHILD=${branch}`, ...(argv.length ? argv : shell)];
  }

  // Record the worktree before the agent starts: its first `hwt tell` may come within seconds. Reopened
  // (--resume-from, usually with no --task or --title), it keeps the title, task and age it had.
  updateLedger(main, (l) => {
    const prev = l.worktrees[branch]?.state === "active" ? l.worktrees[branch] : undefined;
    l.worktrees[branch] = {
      path: wt, title: title || prev?.title || "", agent: kind, terminal: null, name: null, session,
      task: task ? task.slice(0, 600) : (prev?.task ?? ""), owner: owner ?? prev?.owner ?? null,
      created: prev?.created ?? stamp(), uid: prev ? prev.uid : crypto.randomUUID(), state: "active",
      ...(light || prev?.light ? { light: true } : {}),
      ...(a.opt.hold ? newHold(a.opt.hold, until) : prev?.hold ? pick(prev, ["hold", "hold_until", "hold_at"]) : {}),
      ...((verify.length ? verify : prev?.verify)?.length ? { verify: verify.length ? verify : prev!.verify } : {}),
      ...(folder ? { kind: "folder" as const } : {}),
      ...(prev?.pr ? { pr: prev.pr } : {}),
    };
  });
  // The space is named after the work and its tab after the worktree, so the sidebar shows
  // "<title> <branch>" and the Agents panel "<title> · <worktree>". Without a title, the tab gets the branch.
  const name = folder ? branch : basename(wt);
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

const RM_USAGE = "hwt rm [<branch>|<path>] [-f] [-D] [--kill-agents [--no-ask]] [--release-hold [--person-said-done TEXT]] [--task done|drop]";

export interface RmOptions {
  force?: boolean;
  deleteBranch?: boolean;
  killAgents?: boolean;
  /** Remove a worktree on hold (the person said its work can go). */
  releaseHold?: boolean;
  /** What the person said when they said they are done talking with its session (a "still talking" hold). */
  personSaid?: string;
  /** Close the running task on this branch: its work landed (done) or was given up (drop). */
  task?: "done" | "drop";
  /**
   * With killAgents, ask a live working session first ([cleanup check], cleanup.ts) and stop there until it
   * answers (hwt rm, unless --no-ask). The merge line's cleanup asks on its own and doesn't pass this.
   */
  ask?: boolean;
}

/** hwt rm stopped to ask its session first, or waits for the answer: nothing was removed. */
export interface RmAsked {
  removed: null;
  worktree: string;
  branch: string;
  /** True when this run sent the [cleanup check]; false while an earlier one waits for its answer. */
  asked: boolean;
  asked_at: string;
  working?: true;
  hint: string;
}

/**
 * Whether the person may still be talking with a session held as "still talking": its agent terminal read again
 * against where the talk stood when it was held. Why, or null when the terminal says no one talked since (no live
 * session in it any more, or no turn past the hold beyond the main's own hwt sends, and not working). What can't be
 * read (no hc, Herdr off, a restarted session, no turn) counts as maybe: only the person can say.
 */
export function talkSinceHold(w: WorktreeRecord): string | null {
  const all = herdr.allTerminals();
  if (!all) return "its terminal can't be read (no hc, or Herdr is off)";
  return talkSinceHeld(w.hold_talk, all.find((x) => herdr.isLive(x) && herdr.isAgent(x) && herdr.inDir(x, w.path)) ?? null);
}

/**
 * Refuse to remove (or release) a worktree the person wants kept. A "still talking" hold goes only once the
 * person said the talk is over (--person-said-done), or when its terminal shows no talk since it was held.
 * Returns the release to record, or null when nothing is held.
 */
function refuseHeld(name: string, w: WorktreeRecord | undefined, o: RmOptions, cmd = "rm"): HoldRelease | null {
  return holdReleaseOf(name, w, o, cmd, () => talkSinceHold(w!));
}

/**
 * refuseHeld's rules, with the talk check passed in (talkSinceHold, which reads the terminals): the release to
 * record, null when nothing is held; dies with what to do when the hold can't go yet.
 */
export function holdReleaseOf(
  name: string, w: WorktreeRecord | undefined, o: Pick<RmOptions, "releaseHold" | "personSaid">, cmd: string, talkSince: () => string | null,
): HoldRelease | null {
  if (!w?.hold) return null;
  if (!o.releaseHold && !o.personSaid) {
    die(`${name} is on hold: ${w.hold}\n  remove it only once the person says so (hwt hold --release ${name}, or rm --release-hold)`);
  }
  const base = { at: stamp(), hold: w.hold, ...(w.hold_until ? { until: w.hold_until } : {}) };
  // Its working session kept it (hwt cleanup --keep): that answer isn't the person's, so only their words release it.
  if (w.hold_by === "session") {
    if (!o.personSaid?.trim()) {
      die(
        `hwt ${cmd} refused: ${name} was kept by its working session at cleanup (${w.hold}). That is the session's answer, not the person's.\n` +
          `  Tell the person what it keeps and ask whether it can go. Only on their words: hwt hold --release ${name} --person-said-done "<what they said>" ` +
          `(or hwt rm --release-hold --person-said-done "…" -D --kill-agents ${name}). They are kept in the ledger.`,
      );
    }
    return { ...base, person_said: o.personSaid };
  }
  if (!isTalkHold(w)) return { ...base, ...(o.personSaid ? { person_said: o.personSaid } : {}) };
  if (o.personSaid !== undefined && !o.personSaid.trim()) die("--person-said-done needs the person's words");
  if (o.personSaid) return { ...base, person_said: o.personSaid };
  const why = talkSince();
  if (why) die(talkRefusal(name, w.hold, why, cmd));
  return { ...base, talk: "no talk since the hold" };
}

type HoldRelease = NonNullable<WorktreeRecord["hold_released"]>[number];

const talkRefusal = (name: string, hold: string, why: string, cmd: string) =>
  `hwt ${cmd} refused: ${name} is held because the person was talking with its session after the merge (${hold}), and they may still be: ${why}.\n` +
  `  Ask the person whether they are done talking with that session; don't guess from its screen (a turn that isn't from your own hwt send is the person's).\n` +
  `  Only once they say so, pass their words: hwt hold --release ${name} --person-said-done "<what they said>" ` +
  `(or hwt rm --release-hold --person-said-done "…" -D --kill-agents ${name}). They are kept in the ledger.`;

/** Record a released hold on a worktree record (and clear it). */
function recordRelease(w: WorktreeRecord, r: HoldRelease): void {
  (w.hold_released ??= []).push(r);
  delete w.hold;
  delete w.hold_talk;
  delete w.hold_mark;
  delete w.hold_by;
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

/**
 * A folder child: close its own space and terminal, nothing on disk (the folder isn't its). Refuses while its
 * agent is live, like rm in a worktree, unless killAgents.
 */
function removeFolderChild(main: string, target: string | undefined, o: RmOptions): RmResult {
  const l = readLedger(main);
  const key = target ?? (childKey(main, l) || die("name the child to remove"));
  const hit = findChild(l, key) ?? die(`no child ${key}`);
  const [name, w] = hit;
  if (w.state !== "active") die(`child ${name} was already removed`);
  const release = refuseHeld(name, w, o);
  const me = herdr.myTerminal();
  // From hc ls, not hc get: only the list says which program (agent) a terminal runs.
  const t = w.terminal ? herdr.terminals().find((x) => x.address === w.terminal) : undefined;
  const live = t && herdr.isLive(t) && t.address !== me ? t : null;
  if (live && herdr.isAgent(live) && !o.killAgents) {
    die(`${name}'s agent is live in ${live.address} (check it isn't working with hwt peek ${live.address}; pass --kill-agents to remove anyway)`);
  }
  let spaces = 0;
  if (w.space && herdr.spaces().some((x) => x.id === w.space)) {
    herdr.closeSpace(w.space);
    spaces = 1;
  }
  if (live) herdr.kill(live.address);
  updateLedger(main, (l2) => {
    const r = l2.worktrees[name];
    if (r && release) recordRelease(r, release);
    if (r) Object.assign(r, { state: "removed", removed: stamp() });
  });
  return { removed: w.path, branch: name, branch_deleted: false, spaces_closed: spaces, terminals_killed: live ? 1 : 0 };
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
  for (let i = 0; i < 30 && pids.some(alive); i++) sleepMs(100);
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
export function removeWorktree(main: string, target: string | undefined, o: RmOptions = {}): RmResult | RmAsked {
  if (!isGit(main)) return removeFolderChild(main, target, o);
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
    const r = refuseHeld(k, l0.worktrees[k], o);
    if (r) releases.set(k, r);
  }
  const gone = !existsSync(wt);
  if (gone && !records.length) die(`no worktree at ${wt}`);
  if (samePath(wt, main)) die("refusing to remove the main checkout");
  if (!gone && !o.force && isDirty(wt)) die(`${wt} has uncommitted changes (pass -f to discard them)`);

  // An agent whose terminal sits in the checkout may still be working (its cwd stays where it started).
  // Killing it cuts its turn off mid-way, so refuse unless the caller checked it and passes --kill-agents.
  const me = herdr.myTerminal();
  const inside = () => herdr.terminals().filter((t) => herdr.isLive(t) && t.address !== me && herdr.inDir(t, wt));
  if (!o.killAgents) {
    const agents = inside().filter(herdr.isAgent);
    if (agents.length) {
      die(
        `agent terminals are live in ${wt} (check they aren't working with hwt peek <id>; pass --kill-agents to remove anyway):\n` +
          agents.map((t) => `  ${t.address} ${t.agent} ${herdr.statusWord(t) ?? "?"} ${t.cwd}`).join("\n"),
      );
    }
  }
  // A live working session may keep something of this work outside the checkout (a patch in a scratchpad, a plan,
  // a running job) that the checks above can't see: ask it first and stop; run hwt rm again once it answers.
  if (o.ask && o.killAgents && !gone) {
    const asked = askFirst(main, l0, records, wt, branch, inside().find(herdr.isAgent) ?? null);
    if (asked) return asked;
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

/**
 * hwt rm's [cleanup check]: null to go on (no live agent, cleanupAsk 0, answered --ok, out of time with the session
 * idle, or nobody left to answer); else what to print: asked now, or still waiting for the answer.
 */
function askFirst(main: string, l: Ledger, records: string[], wt: string, branch: string, t: herdr.Terminal | null): RmAsked | null {
  const secs = cleanupAskSeconds(main);
  const key = records[0];
  if (!t || !secs || !key) return null;
  const w = l.worktrees[key]!;
  const m = messages(langFor(main));
  const name = basename(wt);
  const st = askState(w.cleanup_ask, t, secs);
  if (st === "ok" || st === "over" || st === "gone" || st === "kept") return null;
  if (st === "waiting" || st === "over_working") {
    const working = st === "over_working";
    return { removed: null, worktree: name, branch, asked: false, asked_at: w.cleanup_ask!.at, ...(working ? { working: true as const } : {}), hint: m.cleanupRmWait(name, w.cleanup_ask!.at, secs, working, false) };
  }
  if (!askCleanup(main, key, wt, t, m.cleanupRemoving(name), "rm")) return null;
  return { removed: null, worktree: name, branch, asked: true, asked_at: stamp(), hint: m.cleanupRmWait(name, "", secs, false, true) };
}

export function cmdRm(args: string[]): void {
  const a = parse(
    args,
    { opts: ["task", "person-said-done"], flags: ["force", "delete-branch", "kill-agents", "release-hold", "no-ask"], alias: { "-f": "--force", "-D": "--delete-branch" }, ignored: { "no-hooks": false } },
    RM_USAGE,
  );
  const task = a.opt.task;
  if (task !== undefined && task !== "done" && task !== "drop") die(`usage: ${RM_USAGE}`);
  const main = projectRoot();
  mainOnly(main, "rm");
  printJson(
    removeWorktree(main, a.pos[0], {
      force: a.flag.force, deleteBranch: a.flag["delete-branch"], killAgents: a.flag["kill-agents"], releaseHold: a.flag["release-hold"], personSaid: a.opt["person-said-done"], task,
      // --no-ask: the person said to remove it now, without asking its session.
      ask: !a.flag["no-ask"],
    }),
  );
}

const HOLD_USAGE = `hwt hold <worktree|branch> <reason> [${UNTIL_USAGE}] | hold --release <worktree|branch> [--person-said-done TEXT]`;

/**
 * hwt hold <worktree> REASON: keep a worktree (and its session) until the person releases it, e.g. a guide or
 * research the person still has to read. rm refuses it and the merge line's cleanup leaves it. --release lets it go;
 * a "still talking" hold (cleanup's) only once the person said the talk is over (--person-said-done), or when its
 * terminal shows no talk since. A new reason on a "still talking" hold keeps it one.
 * --until says when the hold ends (merged, reviewed, a date, or <n>d): then, or after holds.askAfterDays with no
 * date, ledger_drift lists it (hold_over) for the main to ask the person (see hold.ts). Holding again starts anew.
 * A "still talking" hold ends when the person says so: only a date fits it.
 */
export function cmdHold(args: string[]): void {
  const a = parse(args, { opts: ["person-said-done", "until"], flags: ["release"] }, HOLD_USAGE);
  const [target, ...reason] = a.pos;
  if (!target || (!a.flag.release && !reason.length)) die(`usage: ${HOLD_USAGE}`);
  const main = projectRoot();
  mainOnly(main, "hold");
  const l = readLedger(main);
  const hit = findChild(l, target) ?? (isGit(main) ? Object.entries(l.worktrees).find(([, w]) => w.state === "active" && worktreeList(main).some((x) => x.branch === target && samePath(x.path, w.path))) ?? null : null);
  if (!hit || hit[1].state !== "active") die(`no active worktree ${target} in the ledger`);
  const [key, rec] = hit;
  if (a.opt["person-said-done"] !== undefined && !a.flag.release) die(`--person-said-done goes with --release: ${HOLD_USAGE}`);
  if (a.opt.until !== undefined && a.flag.release) die(`--until goes with a reason, not --release: ${HOLD_USAGE}`);
  const until = a.opt.until !== undefined ? parseUntil(a.opt.until) : undefined;
  if ((until === "merged" || until === "reviewed") && isTalkHold(rec)) {
    die(`${key} is held because the person was talking with its session after the merge: that ends when they say so, not when it is ${until}. Give a date (--until YYYY-MM-DD or <n>d), or none`);
  }
  const t = a.flag.release ? null : herdr.agentIn(rec.path);
  const mark = t ? { terminal: t.address, turn: typeof t.turn === "number" ? t.turn : -1, working: herdr.statusWord(t) === "working", at: stamp() } : null;
  const release = a.flag.release ? refuseHeld(key, rec, { releaseHold: true, personSaid: a.opt["person-said-done"] }, "hold --release") : null;
  updateLedger(main, (x) => {
    const w = x.worktrees[key]!;
    if (!a.flag.release) {
      delete w.hold_until;
      delete w.hold_mark;
      Object.assign(w, newHold(reason.join(" "), until));
      // Where the talk with its session stands now: hwt status shows the turns the person had with it since.
      if (mark) w.hold_mark = mark;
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
  if (isGit(main)) return void process.stdout.write((gitOut(["worktree", "list"], main) ?? "") + "\n");
  const kids = Object.entries(readLedger(main).worktrees).filter(([, w]) => w.state === "active");
  process.stdout.write(`${main}  (folder)\n` + kids.map(([k, w]) => `  ${k}  ${w.path}  ${w.terminal ?? "-"}${w.title ? `  ${w.title}` : ""}\n`).join(""));
}

/**
 * A turn the main's hwt send put into a session isn't the person talking with it: count it where hwt measures that
 * talk (a "still talking" hold, a queued merge's talk mark), as long as it went to the terminal measured there.
 */
function countSend(main: string, dir: string, to: string): void {
  updateLedger(main, (l) => {
    for (const w of Object.values(l.worktrees)) {
      if (w.state !== "active" || !w.hold || !samePath(w.path, dir)) continue;
      for (const h of [w.hold_talk, w.hold_mark]) if (h?.terminal === to) h.sent = (h.sent ?? 0) + 1;
    }
    for (const x of l.merges ?? []) {
      if (x.talk?.terminal === to && x.state !== "done" && x.state !== "dropped" && samePath(x.path, dir)) x.talk.sent = (x.talk.sent ?? 0) + 1;
    }
  });
}

/** hwt send <worktree|branch|path|name> TEXT: main → the live agent of that child, whatever its id is now. */
export function cmdSend(args: string[]): void {
  const [target, ...rest] = args;
  if (!target || !rest.length) die("usage: hwt send <worktree|branch|path|name> <text>");
  const main = projectRoot();
  const l = readLedger(main);
  const hit = findChild(l, target);
  let to: string | undefined;
  let label: string;
  let title = "";
  let dir = "";
  if (isGit(main)) {
    const wt = hit?.[1].path ?? (existsSync(target) && target.includes("/") ? realpath(target) : worktreePath(main, target));
    if (!existsSync(wt)) die(`no worktree for ${target}`);
    to = agentIn(wt);
    dir = wt;
    label = basename(wt);
    title = (hit?.[1] ?? l.worktrees[currentBranch(wt)] ?? Object.values(l.worktrees).find((w) => w.state === "active" && samePath(w.path, wt)))?.title ?? "";
  } else {
    const [name, w] = hit ?? die(`no child ${target}`);
    const t = w.terminal ? herdr.terminal(w.terminal) : null;
    to = t && herdr.isLive(t) ? t.address : undefined;
    dir = w.path;
    label = name;
    title = w.title ?? "";
  }
  if (!to) die(`no live agent in ${label} (reopen it: hwt new <branch> --resume-from <session>)`);
  if (!herdr.send(to, rest.join(" "))) {
    die(`hc send ${to} failed (tried 3 times). It may still have arrived: check with hwt peek ${to} before sending it again`);
  }
  countSend(main, dir, to);
  printJson({ worktree: label, title, terminal: to, sent: true });
}

const LIGHT_USAGE = "hwt light <worktree|branch> [--off [--over-limit]]";

/**
 * hwt light <worktree>: its work runs no dev server or tests (research, docs, marketing), so it counts against
 * maxActive.light, not maxActive.code. --off: it does now (refused past maxActive.code unless --over-limit).
 */
export function cmdLight(args: string[]): void {
  const a = parse(args, { flags: ["off", "over-limit"] }, LIGHT_USAGE);
  const [target] = a.pos;
  if (!target || a.pos.length > 1) die(`usage: ${LIGHT_USAGE}`);
  const main = projectRoot();
  mainOnly(main, "light");
  const hit = findChild(readLedger(main), target);
  if (!hit || hit[1].state !== "active") die(`no active worktree ${target} in the ledger`);
  const [key, rec] = hit;
  const light = !a.flag.off;
  // A plain-number maxActive counts both kinds alike: changing kind takes no new place.
  const split = typeof mainConfig(main).maxActive === "object";
  if (split && !!rec.light !== light && !a.flag["over-limit"]) refuseOverLimit(main, light, key);
  updateLedger(main, (l) => {
    const w = l.worktrees[key]!;
    if (light) w.light = true;
    else delete w.light;
  });
  printJson({ worktree: isGit(main) ? basename(rec.path) : key, branch: key, light });
}

/** hwt title <worktree|branch|name> TEXT: rename the work (ledger, and the Herdr space of that child). */
export function cmdTitle(args: string[]): void {
  const [target, ...rest] = args;
  if (!target || !rest.length) die("usage: hwt title <worktree|branch|name> <text>");
  const main = projectRoot();
  const text = rest.join(" ");
  const hit = findChild(readLedger(main), target);
  let key: string;
  let spaces: string[];
  if (isGit(main)) {
    const wt = hit?.[1].path ?? worktreePath(main, target);
    if (!existsSync(wt)) die(`no worktree for ${target}`);
    key = currentBranch(wt);
    spaces = herdr.spacesIn(wt);
  } else {
    const [name, w] = hit ?? die(`no child ${target}`);
    key = name;
    spaces = w.space ? [w.space] : [];
  }
  let pr: number | undefined;
  updateLedger(main, (l) => {
    const w = l.worktrees[key];
    if (w) w.title = text;
    pr = w?.pr;
  });
  for (const id of spaces) herdr.renameSpace(id, herdr.spaceName(text, pr));
  printJson({ worktree: hit ? (isGit(main) ? basename(hit[1].path) : hit[0]) : target, title: text });
}

export { mainConfig };
