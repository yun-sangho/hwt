// Git queries. Every hwt command runs from inside a checkout of the repo (main or linked).
import { existsSync, realpathSync } from "node:fs";
import { die, run, runOut, warn } from "./util.ts";

export function git(args: string[], cwd?: string) {
  return run(["git", ...args], { cwd });
}

export function gitOut(args: string[], cwd?: string): string | null {
  return runOut(["git", ...args], { cwd });
}

/**
 * A path git reports for <cwd> (its common git dir, its top level): one hwt command asks for it many times, and it
 * doesn't change while the command runs, so git is asked once. A path that is gone (a worktree removed meanwhile)
 * is asked again.
 */
const paths = new Map<string, string>();
function gitPath(args: string[], cwd: string): string | null {
  const key = `${cwd}\0${args.join(" ")}`;
  const hit = paths.get(key);
  if (hit && existsSync(hit)) return hit;
  const v = gitOut(args, cwd);
  if (v) paths.set(key, v);
  else paths.delete(key);
  return v;
}

/** The common git dir (<main checkout>/.git) of the checkout <cwd> is in, or null outside a repo. */
export function gitCommonDir(cwd = process.cwd()): string | null {
  return gitPath(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
}

/** Absolute path of the main checkout (the common git dir's parent). */
export function repoMain(cwd = process.cwd()): string {
  const common = gitCommonDir(cwd);
  if (!common) die("not in a git repository");
  return common.replace(/\/\.git\/?$/, "");
}

export function toplevel(cwd = process.cwd()): string | null {
  return gitPath(["rev-parse", "--show-toplevel"], cwd);
}

export function currentBranch(cwd = process.cwd()): string {
  return gitOut(["branch", "--show-current"], cwd) ?? "";
}

export function realpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && realpath(a) === realpath(b);
}

export interface WorktreeEntry {
  path: string;
  branch: string;
}

export function worktreeList(main: string): WorktreeEntry[] {
  const out = gitOut(["worktree", "list", "--porcelain"], main) ?? "";
  const list: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) list.push(cur);
      cur = { path: line.slice(9), branch: "" };
    } else if (line.startsWith("branch ") && cur) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    }
  }
  if (cur) list.push(cur);
  return list;
}

export function isDirty(dir: string): boolean {
  return (gitOut(["status", "--porcelain"], dir) ?? "") !== "";
}

/** How dirtyOn reads a worktree: git unless given (the unit tests give their own). */
export interface WorktreeRead {
  exists(path: string): boolean;
  branch(path: string): string;
  dirty(path: string): boolean;
}
const gitWorktree: WorktreeRead = { exists: existsSync, branch: currentBranch, dirty: isDirty };

/**
 * Whether <branch>'s worktree has uncommitted changes, counted only while it is on the branch: a session that moved
 * to another branch (git switch -c) works on something else there. Null when the worktree is gone.
 */
export function dirtyOn(path: string, branch: string, wt: WorktreeRead = gitWorktree): boolean | null {
  if (!wt.exists(path)) return null;
  return wt.branch(path) === branch && wt.dirty(path);
}

/** Paths a worktree touches: committed since it left the main branch, plus uncommitted ones. */
export function touchedPaths(wt: string, main: string): string[] {
  const set = new Set<string>();
  const mb = currentBranch(main);
  const base = mb ? gitOut(["merge-base", "HEAD", mb], wt) : null;
  if (base) for (const f of (gitOut(["diff", "--name-only", base], wt) ?? "").split("\n")) if (f) set.add(f);
  for (const l of (gitOut(["status", "--porcelain"], wt) ?? "").split("\n")) if (l.length > 3) set.add(l.slice(3));
  return [...set].sort();
}

/**
 * Where a new branch starts: HEAD, unless HEAD is a strict ancestor of its upstream (a local master left behind),
 * then the freshly fetched upstream. Local commits, no upstream, or a failed fetch (offline) leave it at HEAD.
 */
export function newBranchStart(cwd: string): string {
  const upstream = gitOut(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd);
  const branch = currentBranch(cwd);
  const remote = branch ? gitOut(["config", `branch.${branch}.remote`], cwd) : null;
  const merge = branch ? gitOut(["config", `branch.${branch}.merge`], cwd) : null;
  if (!upstream || !remote || !merge) return "HEAD";
  if (remote !== ".") {
    if (!git(["fetch", "--quiet", remote, merge], cwd).ok) {
      warn(`could not fetch ${upstream}; branching from HEAD`);
      return "HEAD";
    }
  }
  if (!git(["merge-base", "--is-ancestor", "HEAD", "@{upstream}"], cwd).ok) return "HEAD";
  const [head, up] = [gitOut(["rev-parse", "HEAD"], cwd), gitOut(["rev-parse", "@{upstream}"], cwd)];
  if (!head || !up || head === up) return "HEAD";
  warn(`${branch} is behind ${upstream}; branching from ${upstream}`);
  return up;
}
