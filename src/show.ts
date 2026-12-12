// hwt line show <id|pr|branch>: where one merge stands, in one word and one line, for answering the person.
//
// The word is the ledger's state (queued, updating, waiting_user, merging, verifying, checking, cleaning, cleanup_asked, done,
// returned, failed, dropped), corrected by GitHub where the ledger can lag: a PR GitHub reports merged is
// "merged" whatever the ledger still says (the line records it on its next pass). A PR the ledger never saw is
// "merged", "open" or "closed" as GitHub has it. `merged` answers "is it merged?" on its own: everything from
// verifying on is past the merge, and a failed item failed after it (the deploy or the post-deploy check).
import { findRuns, type Run } from "./deploy.ts";
import type { Ledger, Merge, MergeState } from "./ledger.ts";
import { blockedBy, checkList, ordered, previewQueue, queueConfig, WAITING, type PreviewEntry } from "./mq.ts";
import { has, run } from "./util.ts";

export type ShowState = MergeState | "merged" | "open" | "closed";

export interface Shown {
  state: ShowState;
  merged: boolean;
  /** What it waits for next, or what came of it. */
  line: string;
  id: string | null;
  branch: string | null;
  pr: number | null;
  sha: string | null;
  /** The ledger's own state when GitHub says otherwise (merged outside the line, or before the line saw it). */
  ledger_state?: MergeState;
  /** When it entered its state (ledger). */
  since?: string;
  place?: number;
  deploy?: { result: "success" | "failure" | "running" | "none" | "unknown"; runs: { workflow: string; status: string; conclusion: string; url: string }[] };
}

export interface GhPr {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  sha: string | null;
  branch: string | null;
}

/** After the merge: the line has a merge commit for these. */
const PAST_MERGE: MergeState[] = ["verifying", "checking", "cleaning", "cleanup_asked", "done", "failed"];

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "?");

function ghPr(main: string, ref: string): GhPr | null {
  if (!has("gh")) return null;
  const r = run(["gh", "pr", "view", ref, "--json", "number,state,mergeCommit,headRefName"], { cwd: main });
  if (!r.ok) return null;
  try {
    const v = JSON.parse(r.out) as { number?: unknown; state?: unknown; mergeCommit?: { oid?: unknown } | null; headRefName?: unknown };
    if (typeof v.number !== "number" || (v.state !== "OPEN" && v.state !== "MERGED" && v.state !== "CLOSED")) return null;
    const sha = typeof v.mergeCommit?.oid === "string" && v.mergeCommit.oid ? v.mergeCommit.oid : null;
    return { number: v.number, state: v.state, sha, branch: typeof v.headRefName === "string" ? v.headRefName : null };
  } catch {
    return null;
  }
}

/** The push runs on a merge commit (the deploy workflows if mergeLine.deploy lists them) and what they add up to. */
function deployOf(main: string, sha: string): NonNullable<Shown["deploy"]> {
  if (!has("gh")) return { result: "unknown", runs: [] };
  const listed = queueConfig(main).deploy?.workflows;
  const runs: Run[] = [];
  for (const w of listed?.length ? listed : [undefined]) {
    const r = findRuns(main, sha, w);
    if (r === "error") return { result: "unknown", runs: [] };
    runs.push(...r.map((x) => ({ ...x, workflowName: x.workflowName ?? w })));
  }
  return deployResult(runs);
}

/** What a merge commit's runs add up to: none, failure (one finished badly), success (all finished well), running. */
export function deployResult(runs: Run[]): NonNullable<Shown["deploy"]> {
  const result = !runs.length
    ? "none"
    : runs.some((x) => x.status === "completed" && !["success", "skipped", "neutral"].includes(x.conclusion))
      ? "failure"
      : runs.every((x) => x.status === "completed")
        ? "success"
        : "running";
  return { result, runs: runs.map((x) => ({ workflow: x.workflowName ?? "?", status: x.status, conclusion: x.conclusion, url: x.url })) };
}

export function deployWords(d: Shown["deploy"]): string {
  if (!d) return "";
  const runs = d.runs.map((x) => `${x.workflow} ${x.status === "completed" ? x.conclusion : x.status}`).join(", ");
  switch (d.result) {
    case "none": return "no deploy runs on it";
    case "unknown": return "deploy runs unreadable (gh)";
    case "running": return `deploy running (${runs})`;
    case "success": return `deployed (${runs})`;
    case "failure": return `deploy failed (${runs})`;
  }
}

/** The item a reference names: a merge id, a PR number (#n or n), or a branch. The latest one that isn't dropped. */
export function findItem(l: Ledger, ref: string): { item: Merge | null; pr: number | null; branch: string | null } {
  const merges = l.merges ?? [];
  const byId = merges.find((m) => m.id === ref);
  if (byId) return { item: byId, pr: byId.pr, branch: byId.branch };
  const n = /^#?\d+$/.test(ref) ? Number(ref.replace("#", "")) : null;
  const hits = merges.filter((m) => (n !== null ? m.pr === n : m.branch === ref));
  const item = hits.findLast((m) => m.state !== "dropped") ?? hits.at(-1) ?? null;
  return { item, pr: n ?? item?.pr ?? null, branch: n === null ? ref : (item?.branch ?? null) };
}

/** What showMerge reads besides the ledger: GitHub's PR, a merge commit's deploy runs, the runner's plan, the config. */
export interface ShowReads {
  pr: (ref: string) => GhPr | null;
  deploy: (sha: string) => NonNullable<Shown["deploy"]>;
  preview: () => Iterable<PreviewEntry>;
  cleanupAsk: () => number;
}

export const showReads = (main: string, l: Ledger): ShowReads => ({
  pr: (ref) => ghPr(main, ref),
  deploy: (sha) => deployOf(main, sha),
  preview: () => previewQueue(main, l),
  cleanupAsk: () => queueConfig(main).cleanupAsk,
});

export function showMerge(main: string, l: Ledger, ref: string, reads: ShowReads = showReads(main, l)): Shown | null {
  const { item, pr, branch } = findItem(l, ref);
  // GitHub is asked whenever the ledger can't say the PR is merged: before the merge, or a PR it never saw.
  const gh = !item || !PAST_MERGE.includes(item.state) ? reads.pr(String(pr ?? branch ?? ref)) : null;

  if (!item) {
    if (!gh) return null;
    const base = { id: null, branch: gh.branch, pr: gh.number, sha: gh.sha };
    if (gh.state === "MERGED") {
      const deploy = gh.sha ? reads.deploy(gh.sha) : undefined;
      return { state: "merged", merged: true, line: `merged outside the merge line (${short(gh.sha)})${deploy ? `; ${deployWords(deploy)}` : ""}`, ...base, ...(deploy ? { deploy } : {}) };
    }
    if (gh.state === "CLOSED") return { state: "closed", merged: false, line: "PR closed without a merge; not in the merge line", ...base };
    return { state: "open", merged: false, line: "PR open, not merged, not in the merge line (its working session queues it with hwt line add)", ...base };
  }

  const since = item.history?.at(-1)?.at;
  const common = { id: item.id, branch: item.branch, pr: item.pr, ...(since ? { since } : {}) };

  // GitHub merged it, the ledger hasn't caught up (or it was merged outside the line after a return or drop).
  if (gh?.state === "MERGED") {
    const deploy = gh.sha ? reads.deploy(gh.sha) : undefined;
    const lag = WAITING.includes(item.state) || item.state === "merging" ? "the line records it on its next pass" : `merged outside the line after it was ${item.state}`;
    return {
      state: "merged", merged: true, sha: gh.sha, ledger_state: item.state,
      line: `merged on GitHub (${short(gh.sha)}); ${lag}${deploy ? `; ${deployWords(deploy)}` : ""}`,
      ...common, ...(deploy ? { deploy } : {}),
    };
  }

  const sha = item.sha ?? null;
  const why = item.why ? `: ${item.why}` : "";
  const shown = (line: string, extra: Partial<Shown> = {}): Shown => ({ state: item.state, merged: PAST_MERGE.includes(item.state), line, sha, ...common, ...extra });

  switch (item.state) {
    case "queued":
    case "updating":
    case "waiting_user":
    case "merging": {
      const line = ordered(l).filter((m) => WAITING.includes(m.state));
      const place = line.findIndex((m) => m.id === item.id) + 1 || undefined;
      const prClosed = gh?.state === "CLOSED" ? "; the PR is closed on GitHub (the line drops it)" : "";
      if (item.state === "waiting_user" && !item.approved) {
        return shown(`not merged: waits for the person's approval (hwt line approve ${item.id})${why}${prClosed}`, { place });
      }
      if (item.state === "merging") return shown(`not merged yet: merge submitted to the GitHub merge queue or auto-merge, waiting for it to land${prClosed}`);
      // What the runner would do with it now (the same plan line run --dry-run shows).
      const blocked = blockedBy(l, item);
      let next = blocked.length ? `blocked: after ${blocked.join(", ")}` : "";
      if (!next) {
        for (const e of reads.preview()) {
          if (e.id !== item.id) continue;
          const s = e.step;
          next = s.act === "merge" || s.act === "enqueue" ? "merges on the runner's next pass"
            : s.act === "update" ? `updated with its base on the next pass (${s.why})`
            : s.act === "merged_elsewhere" ? "merged on GitHub; the line records it on its next pass"
            : `${s.act}${"why" in s && s.why ? `: ${s.why}` : ""}`;
          break;
        }
      }
      const approved = item.approved ? "approved; " : "";
      const what = item.state === "updating" ? "brought up to date with its base, waiting for CI again" : `in line${place ? ` (place ${place})` : ""}`;
      return shown(`not merged: ${approved}${what}${next ? `; next: ${next}` : ""}${prClosed}`, { place });
    }
    case "verifying": {
      const deploy = sha ? reads.deploy(sha) : undefined;
      return shown(`merged (${short(sha)}); deploy check running${deploy ? `: ${deployWords(deploy)}` : ""}`, deploy ? { deploy } : {});
    }
    case "checking": {
      const deploy = sha ? reads.deploy(sha) : undefined;
      const wait = item.released
        ? `post-deploy check released (${item.check_result ?? ""}); cleaned up on the line's next pass`
        : `waits for its working session's post-deploy check (hwt line release) since ${item.checking_since ?? since ?? "?"}: ${checkList(item)}`;
      return shown(`merged (${short(sha)}) and deployed; ${wait}`, deploy ? { deploy } : {});
    }
    case "cleaning":
      return shown(`merged (${short(sha)}) and deployed; cleaning up the worktree`);
    case "cleanup_asked": {
      const ask = l.worktrees[item.branch]?.cleanup_ask;
      const secs = reads.cleanupAsk();
      const answer = ask?.answer?.ok ? "it answered hwt cleanup --ok; removed on the line's next pass"
        : `waits for its answer (hwt cleanup --ok | --keep) since ${ask?.at ?? since ?? "?"}, at most ${secs} s`;
      return shown(`merged (${short(sha)}) and finished but for its worktree: its session was asked whether anything is kept outside it ([cleanup check]); ${answer}`);
    }
    case "done": {
      const deploy = sha ? reads.deploy(sha) : undefined;
      return shown(`merged (${short(sha)}) and finished${deploy ? `; ${deployWords(deploy)}` : ""}${item.check_result ? `; post-deploy check: ${item.check_result}` : ""}`, deploy ? { deploy } : {});
    }
    case "failed": {
      const deploy = sha ? reads.deploy(sha) : undefined;
      const what = item.check_result && item.history?.at(-1)?.why?.startsWith("post-deploy check") ? "the post-deploy check found a problem" : "the deploy check failed";
      return shown(`merged (${short(sha)}), but ${what}${why}; the worktree stays for a fix in a new PR`, deploy ? { deploy } : {});
    }
    case "returned":
      return shown(`not merged: returned to its working session${why}; it queues again with hwt line add once fixed`);
    case "dropped": {
      const prOpen = gh?.state === "OPEN" ? "; the PR is still open on GitHub" : gh?.state === "CLOSED" ? "; the PR is closed" : "";
      return shown(`not merged: taken out of the line${why}${prOpen}`);
    }
  }
}
