// hwt done [TEXT]: a working session's work ended without a PR
import { gitOut } from "../git.ts";
import { readLedger, updateLedger } from "../ledger.ts";
import { baseBranch } from "../mq.ts";
import { childKey, isGit, projectRoot } from "../project.ts";
import { followBranch } from "../session.ts";
import { langFor } from "../config.ts";
import { messages, type DoneState } from "../messages.ts";
import { basename, printJson, stamp } from "../util.ts";
import { tell } from "./session.ts";

/** Merge items still on their way: the line cleans these up itself, there is nothing to report. */
const IN_LINE = new Set(["queued", "updating", "waiting_user", "merging", "verifying", "checking", "cleaning", "cleanup_asked"]);

/** "[done] …" / "[완료] …" told by a working session: the summary after the tag ("" for none), else null. */
export function doneSummary(text: string): string | null {
  const m = /^\s*\[(done|완료)\]\s*(.*)$/s.exec(text);
  return m ? m[2]!.trim() : null;
}

/** What is still only in the worktree: uncommitted files, commits not pushed, commits not in the base. */
export function doneState(path: string, main: string, branch: string): Pick<DoneState, "dirty" | "unpushed" | "ahead" | "base"> {
  const count = (range: string) => Number(gitOut(["rev-list", "--count", range], path) ?? 0) || 0;
  const dirty = (gitOut(["status", "--porcelain"], path) ?? "").split("\n").filter(Boolean).length;
  const base = baseBranch(main);
  const has = (ref: string) => !!gitOut(["rev-parse", "--verify", "--quiet", ref], path);
  const baseRef = has(`refs/remotes/origin/${base}`) ? `origin/${base}` : base;
  const ahead = has(baseRef) ? count(`${baseRef}..HEAD`) : 0;
  // Pushed: against its upstream, else origin/<branch>. Neither: never pushed (null) — all of ahead is local.
  const up = gitOut(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], path);
  const remote = up ?? (has(`refs/remotes/origin/${branch}`) ? `origin/${branch}` : null);
  const unpushed = remote ? count(`${remote}..HEAD`) : null;
  return { dirty, unpushed, ahead, base };
}

/**
 * hwt done [TEXT] (or hwt tell "[done] TEXT"): a working session whose work ends without a PR (an investigation,
 * an ops task, getting something ready) tells its main so. It wakes the main with what is still only in this
 * worktree (uncommitted files, commits not pushed or not in the base) and asks it to ask the person whether the
 * worktree can go; a hold keeps its own rule (only the person's words release it). The worktree records it.
 */
export function cmdDone(args: string[]): void {
  const summary = args.join(" ").trim();
  const main = projectRoot();
  followBranch(main);
  const l = readLedger(main);
  const branch = childKey(main, l);
  const w = branch ? l.worktrees[branch] : undefined;
  // Not a working session's worktree (a main, a worktree whose session is a main of its own): an ordinary tell.
  if (!w || w.state !== "active" || w.self_main) {
    printJson(tell(`${messages(langFor(main)).tags.done}${summary ? ` ${summary}` : ""}`));
    return;
  }
  const m = messages(langFor(main));
  const folder = w.kind === "folder" || !isGit(main);
  const item = (l.merges ?? []).filter((x) => x.branch === branch && x.state !== "done" && x.state !== "dropped").at(-1);
  if (item && IN_LINE.has(item.state)) {
    printJson({
      reported: false,
      why: `this branch is in the merge line (${item.id}, ${item.state}): the line removes the worktree once it is merged. ` +
        `If the work ends without that merge after all, ask the person, then: hwt line drop ${item.id} and hwt done again`,
    });
    process.exitCode = 1;
    return;
  }
  const wt = folder ? branch : basename(w.path);
  const task = (l.tasks ?? []).find((t) => t.branch === branch && t.state === "running")?.id ?? null;
  const st: DoneState = {
    wt,
    folder,
    ...(folder ? { dirty: 0, unpushed: 0, ahead: 0, base: "" } : doneState(w.path, main, branch)),
    hold: w.hold ?? null,
    task,
    pr: w.pr ?? null,
    merge: item ? { id: item.id, state: item.state } : null,
  };
  const r = tell(`${m.tags.done}${summary ? ` ${summary}` : ""}`, { after: m.doneReport(st) });
  updateLedger(main, (x) => {
    const y = x.worktrees[branch];
    if (y) y.done = { at: stamp(), summary, inbox: r.id };
  });
  printJson({ ...r, reported: true, state: { dirty: st.dirty, unpushed: st.unpushed, ahead: st.ahead, base: st.base || null, hold: st.hold }, hint: m.doneHint });
}
