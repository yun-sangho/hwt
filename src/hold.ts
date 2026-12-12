// When a hold is over. A hold keeps a worktree (and its session) until the person releases it; the main that set
// it tends to forget why it is still there. Each hold carries when it ends (hwt hold --until):
//   merged    its branch merged (through the line, or outside it as hwt sync found)
//   reviewed  its session reported to the main after the hold, and the main handled every such report (acked)
//   <date>    that day came (YYYY-MM-DD; --until 3d is stored as the date three days on)
// A hold with no date (none, merged or reviewed) is also over once holds.askAfterDays have passed since it was set,
// so none stays forgotten. A "still talking" hold (the merge line's cleanup: the person was talking with its
// session after the merge) ends when the person says the talk is over, so only a date or the default applies to
// it, and its release still needs their words. An over hold isn't released by hwt: ledger_drift lists it
// (hold_over) for the main to ask the person in one line.
import { mainConfig } from "./config.ts";
import { messages } from "./messages.ts";
import { readInbox, unackedInbox, type Ledger, type WorktreeRecord } from "./ledger.ts";
import { die, stamp } from "./util.ts";

export const UNTIL_USAGE = "--until merged|reviewed|YYYY-MM-DD|<n>d";

/** Hold reasons cleanup wrote before hold_talk existed (0.4.13–0.4.17): "still talking after the merge (…)". */
const TALK_REASONS = (["en", "ko"] as const).map((x) => messages(x).stillTalking("").replace(/\s*\(\)$/, ""));

/** The hold is cleanup's "still talking after the merge" (not one the main set for the person to look at). */
export const isTalkHold = (w: WorktreeRecord): boolean => !!w.hold && (!!w.hold_talk || TALK_REASONS.some((r) => w.hold!.startsWith(r)));

/** States a merge request is in once its PR merged. */
const MERGED = ["verifying", "checking", "cleaning", "cleanup_asked", "done", "failed"];

/** The stored form of --until: merged, reviewed, or a local date. Dies on anything else. */
export function parseUntil(v: string, now = new Date()): string {
  const s = v.trim();
  if (s === "merged" || s === "reviewed") return s;
  const d = /^(\d+)d$/.exec(s);
  if (d) return stamp(new Date(now.getTime() + Number(d[1]) * 86_400_000)).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s))) return s;
  die(`--until takes merged, reviewed, a date (YYYY-MM-DD) or days (3d), not "${v}"`);
}

/** Days after which a hold with no date comes up again (.hwt.json holds.askAfterDays; 0: never). Default 7. */
export function holdAskDays(main: string): number {
  const d = mainConfig(main).holds?.askAfterDays;
  return typeof d === "number" && d >= 0 ? d : 7;
}

/** When the hold was set: recorded since --until, else the talk mark's time, else the worktree's. */
export const heldSince = (w: WorktreeRecord): string => w.hold_at ?? w.hold_talk?.at ?? w.created;

export interface HoldCheck {
  /** Where the merge line and hwt sync record merges. */
  ledger: Ledger;
  /** Days for a hold with no date (holdAskDays). */
  days: number;
  now?: number;
  /** Whether <branch>'s session reported to the main since <since> and every such report was handled. */
  reviewed?: (branch: string, since: string) => boolean;
}

/** Why <branch>'s hold is over, or null while it holds (or nothing is held). */
export function holdOver(branch: string, w: WorktreeRecord, c: HoldCheck): string | null {
  if (!w.hold) return null;
  const now = c.now ?? Date.now();
  const since = heldSince(w);
  const u = w.hold_until;
  if (u === "merged") {
    const m = (c.ledger.merges ?? []).find((x) => x.branch === branch && MERGED.includes(x.state));
    if (m || w.pr_merged) return `held until merged, and ${m?.pr || w.pr_merged ? `PR #${m?.pr || w.pr_merged}` : branch} merged`;
  } else if (u === "reviewed") {
    if (c.reviewed?.(branch, since)) return "held until reviewed, and its report to the main was handled";
  } else if (u) {
    return stamp(new Date(now)).slice(0, 10) >= u ? `held until ${u}` : null;
  }
  const at = Date.parse(since);
  if (c.days > 0 && Number.isFinite(at) && now - at > c.days * 86_400_000) {
    return `held ${Math.floor((now - at) / 86_400_000)} days (since ${since.slice(0, 10)}${u ? `, until ${u}` : ", no --until"})`;
  }
  return null;
}

/**
 * The reviewed check from <main>'s inbox: a message that needed the main, from <branch>, at or after <since>,
 * and none of those still unhandled.
 */
export function reviewedFrom(main: string): (branch: string, since: string) => boolean {
  let all: ReturnType<typeof readInbox> | null = null;
  let open: Set<string> | null = null;
  return (branch, since) => {
    all ??= readInbox(main);
    open ??= new Set(unackedInbox(main).map((m) => m.id));
    const t = Date.parse(since);
    const mine = all.filter((m) => m.branch === branch && m.wake !== false && !m.worktree && Date.parse(m.at) >= t);
    return mine.length > 0 && mine.every((m) => !open!.has(m.id));
  };
}
