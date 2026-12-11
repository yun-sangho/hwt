// Work on a branch after its PR merged: commits past the head GitHub merged (pushed or not), and uncommitted
// changes in its worktree. Neither is in the merge, and neither reaches the base by itself: a squash merge takes
// the PR's head at that moment, and a push to the branch afterwards only lands on a merged PR.
import { existsSync } from "node:fs";
import { currentBranch, git, gitOut, isDirty } from "./git.ts";

export interface AfterMerge {
  /** The PR head that was merged. */
  merged_head: string;
  /** Commits on the branch (local or origin's) that neither the merged head nor the base has. Merges aside. */
  commits: number;
  /** Some of them are on origin's branch: pushed after the merge. */
  pushed: boolean;
  /** Its worktree, still on the branch, has uncommitted changes. */
  dirty: boolean;
}

/** As recorded in the ledger: when it was seen, and what was last said about it (said again only when it changes). */
export interface AfterMergeRecord extends AfterMerge {
  at: string;
  told?: string;
}

export const afterMergeKey = (a: AfterMerge) => `${a.merged_head}:${a.commits}:${a.pushed}:${a.dirty}`;
export const afterMergeFound = (a: AfterMerge | null | undefined): a is AfterMerge => !!a && (a.commits > 0 || a.dirty);

const ref = (main: string, r: string) => (git(["show-ref", "--verify", "--quiet", r], main).ok ? r : null);

/**
 * What is on <branch> after <head> merged into <base>. path: its worktree, checked for uncommitted changes while it
 * is still on the branch (a session that moved to another branch works on something else there). Null when the
 * merged head isn't here to compare with (not fetched, or a history rewritten past it).
 */
export function afterMerge(main: string, o: { branch: string; path: string | null; head: string; base: string }): AfterMerge | null {
  if (!git(["cat-file", "-e", `${o.head}^{commit}`], main).ok) return null;
  const local = ref(main, `refs/heads/${o.branch}`);
  const remote = ref(main, `refs/remotes/origin/${o.branch}`);
  const base = ref(main, `refs/remotes/origin/${o.base}`) ?? ref(main, `refs/heads/${o.base}`);
  const count = (tips: (string | null)[]) => {
    const t = tips.filter((x): x is string => !!x);
    if (!t.length) return 0;
    const not = [o.head, ...(base ? [base] : [])];
    return Number(gitOut(["rev-list", "--count", "--no-merges", ...t, "--not", ...not], main)) || 0;
  };
  const commits = count([local, remote]);
  const pushed = commits > 0 && count([remote]) > 0;
  const dirty = !!o.path && existsSync(o.path) && currentBranch(o.path) === o.branch && isDirty(o.path);
  return { merged_head: o.head, commits, pushed, dirty };
}

/** "2 commit(s) after the merge (pushed), uncommitted changes" */
export function describeAfterMerge(a: AfterMerge): string {
  const parts: string[] = [];
  if (a.commits) parts.push(`${a.commits} commit(s) after the merged head ${a.merged_head.slice(0, 7)}${a.pushed ? " (pushed)" : ""}`);
  if (a.dirty) parts.push("uncommitted changes in the worktree");
  return parts.join(", ");
}
