// Where hwt works: a git repo. The project is the main checkout and each child session gets its own worktree.
// A plain folder (no git) is not supported: README "Plain folders" says how to run agents there with hc.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { currentBranch, gitCommonDir, realpath, repoMain, samePath, toplevel } from "./git.ts";
import type { Ledger, WorktreeRecord } from "./ledger.ts";
import { basename, die } from "./util.ts";

const gitCache = new Map<string, boolean>();

/** Whether <dir> is inside a git repo. */
export function isGit(dir: string): boolean {
  let v = gitCache.get(dir);
  if (v === undefined) {
    v = !!gitCommonDir(dir);
    gitCache.set(dir, v);
  }
  return v;
}

/** What hwt says outside a git repo. */
export const NOT_GIT = 'not a git repository — for a plain folder, see README "Plain folders"';

/** The project root: the main checkout of the repo <cwd> is in. Outside a git repo hwt stops with NOT_GIT. */
export function projectRoot(cwd = process.cwd()): string {
  if (!isGit(cwd)) die(NOT_GIT);
  return repoMain(cwd);
}

/** Where the ledger lives: <git common dir>/hwt. */
export function stateDirFor(root: string, create = true): string {
  const common = gitCommonDir(root);
  if (!common) die(NOT_GIT);
  const d = join(common, "hwt");
  if (create) mkdirSync(d, { recursive: true });
  return d;
}

/** The ledger key of the child session this caller is (the branch of the linked worktree it is in), or "" for a main. */
export function childKey(root: string): string {
  const top = toplevel();
  return top && !samePath(top, root) ? currentBranch() : "";
}

/** The folder the caller works in: its worktree, else the git checkout or current folder. */
export function workDir(): string {
  return toplevel() ?? realpath(process.cwd());
}

/** A child by key (branch), worktree folder name, or path. */
export function findChild(l: Ledger, target: string): [string, WorktreeRecord] | null {
  if (l.worktrees[target]) return [target, l.worktrees[target]!];
  const p = existsSync(target) && target.includes("/") ? realpath(target) : null;
  const hits = Object.entries(l.worktrees).filter(
    ([, w]) => w.state === "active" && (w.name === target || basename(w.path) === target || (!!p && samePath(w.path, p))),
  );
  return hits.length === 1 ? hits[0]! : null;
}
