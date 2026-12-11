// Facts: what a working session did that left a trace outside its branch (a console, a production database, a
// store, a secret, an outside account), and what the person settled with it on its screen (scope, decisions).
// A working session doesn't report progress, so without these the main only knows what reached it by hwt tell,
// and tells the person "not done yet" about something done yesterday.
//
// Kept in <state dir>/facts.jsonl, one line per fact, appended and never rewritten: no lock, no wake-up, and they
// outlive the worktree, its merge and its session ("did we make it yesterday?" still has an answer).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir, type Ledger } from "./ledger.ts";
import { expandAbout, owns, type About } from "./session.ts";
import { basename } from "./util.ts";

export interface Fact {
  id: string;
  at: string;
  /** The branch (a folder child: its name) the fact is about, and its worktree folder's name. */
  branch: string;
  worktree: string;
  /** The task that branch runs, if any. */
  task: string | null;
  /** The main that owned the worktree when the fact was written. */
  owner: string | null;
  /** Who wrote it: the worktree's working session, or a main writing it down for that worktree (--worktree). */
  by: "worktree" | "main";
  session: string | null;
  terminal: string | null;
  text: string;
}

const file = (main: string, create = false) => join(stateDir(main, create), "facts.jsonl");

export function appendFact(main: string, f: Fact): void {
  appendFileSync(file(main, true), JSON.stringify(f) + "\n");
}

/** Every fact, oldest first. A line that doesn't parse is skipped (one bad line never hides the rest). */
export function readFacts(main: string): Fact[] {
  const f = file(main);
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter((x) => x.trim())
    .flatMap((x) => {
      try {
        const v = JSON.parse(x);
        return v && typeof v.text === "string" ? [v as Fact] : [];
      } catch {
        return [];
      }
    });
}

/**
 * The main a fact belongs to now: its worktree's owner if the ledger still has that worktree (adopt moves it),
 * else the owner it was written with.
 */
export function factOwner(l: Ledger, f: Fact): string | null {
  const w = l.worktrees[f.branch];
  return w && basename(w.path) === f.worktree ? (w.owner ?? null) : f.owner;
}

/** Whether <target> (a branch, a worktree folder name, or a folder child's name) is what fact f is about. */
export function factIsAbout(f: Fact, target: string): boolean {
  return f.branch === target || f.worktree === target;
}

/** One line for a list: "12-11 14:03 feat-x: text", the text cut at max. */
export function factLine(f: Fact, max = 200): string {
  const t = f.text.replace(/\s+/g, " ");
  return `${f.at.slice(5, 10)} ${f.at.slice(11, 16)} ${f.worktree}${f.by === "main" ? " (main)" : ""}: ${t.length > max ? `${t.slice(0, max)}…` : t}`;
}

/** The facts of main <me> (its worktrees' and unowned ones), oldest first. */
export function myFacts(main: string, l: Ledger, me: string): Fact[] {
  return readFacts(main).filter((f) => owns(me, factOwner(l, f)));
}

/**
 * The facts about what an action touches (its branch, its task, its PR, as relatedNotes reads them), as lines,
 * newest last, at most max. Every main's: a fact is what happened, whoever's worktree it was.
 */
export function relatedFacts(main: string, l: Ledger, about: About, max = 5): string[] {
  const { branches, tasks, prs } = expandAbout(l, about);
  if (!branches.size && !tasks.size && !prs.size) return [];
  const prRef = (t: string) => [...t.matchAll(/#(\d+)\b/g)].some((x) => prs.has(Number(x[1])));
  return readFacts(main)
    .filter((f) => branches.has(f.branch) || [...branches].some((b) => f.worktree === b) || (!!f.task && tasks.has(f.task)) || prRef(f.text))
    .slice(-max)
    .map((f) => factLine(f));
}
