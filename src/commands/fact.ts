// hwt fact TEXT | fact ls
import { sessionFromEnv } from "../agents.ts";
import { parse } from "../args.ts";
import { appendFact, factIsAbout, factOwner, readFacts, type Fact } from "../facts.ts";
import * as herdr from "../herdr.ts";
import { readLedger, type Ledger, type WorktreeRecord } from "../ledger.ts";
import { childKey, projectRoot } from "../project.ts";
import { actsAsMain, followBranch, ownerOf, owns, selfId } from "../session.ts";
import { basename, die, inboxId, printJson, stamp } from "../util.ts";

const USAGE = `hwt fact [--worktree W] TEXT | fact ls [--worktree W] [--grep WORD] [--all] [--limit N]`;
const LS_USAGE = "hwt fact ls [--worktree W] [--grep WORD] [--all] [--limit N]";

/**
 * A worktree record by branch, folder name or terminal name, removed ones included (a fact can be written down
 * for work whose worktree is gone). An active one wins over a removed one of the same name.
 */
export function anyChild(l: Ledger, target: string): [string, WorktreeRecord] | null {
  if (l.worktrees[target]) return [target, l.worktrees[target]!];
  const hits = Object.entries(l.worktrees).filter(([, w]) => basename(w.path) === target || w.name === target);
  return hits.find(([, w]) => w.state === "active") ?? hits.at(-1) ?? null;
}

/**
 * hwt fact TEXT: a working session writes down, right away, what it did that left a trace outside its branch (a
 * console, a production database, a store, a secret, an outside account) or what the person settled with it on
 * its screen (scope, a decision). It wakes no one: it goes to the ledger's record of this worktree and its task,
 * with the time and the writer, and stays after the merge. A main writes one for a worktree with --worktree W
 * (what the person told it a working session did). hwt fact ls reads them.
 */
export function cmdFact(args: string[]): void {
  if (args[0] === "ls") return factLs(args.slice(1));
  const a = parse(args, { opts: ["worktree"] }, USAGE);
  const text = a.pos.join(" ").trim();
  if (!text) die(`usage: ${USAGE}`);
  const main = projectRoot();
  followBranch(main);
  const l = readLedger(main);
  const asMain = actsAsMain(main, l);
  const own = asMain ? "" : childKey(main, l);
  let branch: string;
  let w: WorktreeRecord | undefined;
  if (a.opt.worktree) {
    const hit = anyChild(l, a.opt.worktree);
    if (!hit) die(`no worktree ${a.opt.worktree} in the ledger (hwt status lists them; removed ones count too)`);
    [branch, w] = hit;
    if (!asMain && own && branch !== own) die(`a working session writes facts about its own worktree (${own}) only: leave out --worktree`);
  } else {
    if (!own) die(`which worktree is it about? From a main session: hwt fact --worktree <worktree> "…"`);
    branch = own;
    w = l.worktrees[own];
  }
  const fact: Fact = {
    id: inboxId(),
    at: stamp(),
    branch,
    worktree: w ? (w.kind === "folder" ? branch : basename(w.path)) : branch,
    task: (l.tasks ?? []).filter((t) => t.branch === branch).at(-1)?.id ?? null,
    owner: ownerOf(l, branch),
    by: asMain ? "main" : "worktree",
    session: sessionFromEnv() || null,
    terminal: herdr.myTerminal() || null,
    text,
  };
  appendFact(main, fact);
  printJson({ fact });
}

/**
 * hwt fact ls: the facts of this main's worktrees (in a working session: of its main's), removed and merged ones
 * included, oldest first, the newest --limit (default 50). --all: every main's. --worktree: one worktree's (by
 * branch or folder name, gone or not). --grep: only those with WORD in the text, branch, worktree or task.
 */
function factLs(args: string[]): void {
  const a = parse(args, { opts: ["worktree", "grep", "limit"], flags: ["all"] }, LS_USAGE);
  const main = projectRoot();
  const l = readLedger(main);
  const me = actsAsMain(main, l) ? selfId(l) : (ownerOf(l, childKey(main, l)) ?? "");
  const limit = a.opt.limit !== undefined ? Number(a.opt.limit) : 50;
  if (!Number.isInteger(limit) || limit < 1) die(`--limit takes a positive number\nusage: ${LS_USAGE}`);
  let facts = readFacts(main);
  if (!a.flag.all) facts = facts.filter((f) => owns(me, factOwner(l, f)));
  if (a.opt.worktree) {
    const hit = anyChild(l, a.opt.worktree);
    const t = a.opt.worktree;
    facts = facts.filter((f) => factIsAbout(f, t) || (!!hit && factIsAbout(f, hit[0])));
  }
  const g = a.opt.grep?.toLowerCase();
  if (g) facts = facts.filter((f) => [f.text, f.branch, f.worktree, f.task ?? ""].some((x) => x.toLowerCase().includes(g)));
  const omitted = Math.max(0, facts.length - limit);
  // Nothing in this main's: another main's worktree may have done it.
  const elsewhere = !a.flag.all && !facts.length && readFacts(main).length ? { hint: "none among this main's worktrees: --all looks at every main's" } : {};
  printJson(
    {
      ...elsewhere,
      facts: facts.slice(-limit).map(({ id, at, worktree, branch, task, by, text }) => ({ id, at, worktree, branch, ...(task ? { task } : {}), by, text })),
      ...(omitted ? { facts_omitted: omitted, hint: "older ones: --limit N, or narrow with --grep / --worktree" } : {}),
    },
    true,
  );
}
