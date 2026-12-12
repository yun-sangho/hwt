// hwt cleanup --ok | --keep "why": a working session's answer to [cleanup check] (see cleanup.ts)
import { parse } from "../args.ts";
import { langFor } from "../config.ts";
import { readLedger, updateLedger } from "../ledger.ts";
import { messages } from "../messages.ts";
import { childKey, projectRoot } from "../project.ts";
import { followBranch } from "../session.ts";
import { basename, die, printJson, stamp } from "../util.ts";
import { tell } from "./session.ts";

const USAGE = 'hwt cleanup --ok | --keep "<what is kept outside the worktree, and why>"';

/**
 * From the worktree that got [cleanup check]. --ok: nothing of its work is kept outside the worktree; the line
 * removes it on its next pass (after hwt rm's ask, the main hears it and runs rm again). --keep: the worktree stays
 * on hold (hold_by: session; only the person's words release it) and the main hears [cleanup held], to ask the person.
 */
export function cmdCleanup(args: string[]): void {
  const a = parse(args, { opts: ["keep"], flags: ["ok"] }, USAGE);
  const keep = a.opt.keep?.trim();
  if (a.pos.length || !!a.flag.ok === (a.opt.keep !== undefined)) die(`usage: ${USAGE}`);
  if (a.opt.keep !== undefined && !keep) die(`--keep needs what is kept, and why: ${USAGE}`);
  const main = projectRoot();
  followBranch(main);
  const l = readLedger(main);
  const key = childKey(main, l);
  const w = key ? l.worktrees[key] : undefined;
  if (!key || !w || w.state !== "active") die("hwt cleanup answers a [cleanup check], from the working session's own worktree");
  const ask = w.cleanup_ask;
  if (!ask) die("no [cleanup check] was sent to this worktree: there is nothing to answer");
  if (ask.answer && !ask.answer.ok) die(`already answered --keep (${ask.answer.reason ?? ""}): the worktree is on hold, and only the person releases it, through your main`);
  const m = messages(langFor(main));
  const wt = basename(w.path);
  updateLedger(main, (x) => {
    const y = x.worktrees[key];
    if (y?.state !== "active" || !y.cleanup_ask) return;
    y.cleanup_ask.answer = { at: stamp(), ok: !keep, ...(keep ? { reason: keep } : {}) };
    if (keep) {
      delete y.hold_until;
      delete y.hold_talk;
      delete y.hold_mark;
      Object.assign(y, { hold: m.cleanupKeptHold(keep), hold_at: stamp(), hold_by: "session" as const });
    }
  });
  const ref = `${ask.merge ? ` ${ask.merge}` : ""} ${key}`;
  // --keep wakes the main (the person decides); --ok after hwt rm's ask tells it to run rm again. The line needs no one.
  const told = keep ? tell(`${m.tags.cleanupHeld}${ref}: ${m.cleanupKept(wt, keep)}`) : ask.by === "rm" ? tell(`${m.tags.cleanupCheck}${ref}: ${m.cleanupOkRm(wt)}`) : null;
  const next = keep
    ? "this worktree and session stay on hold; your main asks the person whether they can go. End your turn"
    : ask.by === "rm"
      ? "your main runs hwt rm again: this worktree and session go. End your turn"
      : "the merge line removes this worktree and session on its next pass. End your turn";
  printJson({ answered: keep ? "keep" : "ok", worktree: wt, ...(told ? { told: told.id, delivered: told.delivered } : {}), next });
}
