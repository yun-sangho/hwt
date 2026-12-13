// A merge commit's push runs on GitHub, for hwt line show: the newest run of each workflow that ran on it.
// (The line's own deploy check is the repo's mergeLine.verify script: README "Deploy check".)
import { run } from "./util.ts";

export interface Run {
  databaseId: number;
  status: string;
  conclusion: string;
  url: string;
  workflowName?: string;
}

/** The newest run per workflow (of <workflow> when given: one at most). */
export function newestRuns(runs: Run[], workflow?: string): Run[] {
  const newest = new Map<string, Run>();
  for (const x of [...runs].sort((a, b) => b.databaseId - a.databaseId)) {
    const key = workflow ?? x.workflowName ?? String(x.databaseId);
    if (!newest.has(key)) newest.set(key, x);
  }
  return [...newest.values()];
}

/** The push runs on <sha> (of <workflow>, or of every workflow), the newest per workflow. */
export function findRuns(main: string, sha: string, workflow?: string): Run[] | "error" {
  const r = run(
    ["gh", "run", "list", ...(workflow ? ["--workflow", workflow] : []), "--commit", sha, "--event", "push", "--json", "databaseId,status,conclusion,url,workflowName"],
    { cwd: main },
  );
  if (!r.ok) return "error";
  try {
    return newestRuns(JSON.parse(r.out) as Run[], workflow);
  } catch {
    return "error";
  }
}
