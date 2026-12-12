// Whether the person is talking with a working session: its agent terminal's hc turns now, against a mark taken
// earlier (when it queued its PR, or when cleanup held it after the merge). hc counts a turn when one ends; each
// hwt send from the main since is a turn that isn't the person's.
import { statusWord, type Terminal } from "./herdr.ts";
import type { Merge, WorktreeRecord } from "./ledger.ts";

/**
 * Someone talked with the session after it queued (or released) its PR: its terminal finished more turns than the
 * one it queued in, or works now past that turn. How, or null: nothing says so, or it can't be told (no live agent
 * in t, no turn recorded), and cleanup goes on as before.
 */
export function talkSinceQueued(mark: Merge["talk"], t: Terminal | null): string | null {
  if (!mark || !t) return null;
  const working = statusWord(t) === "working";
  // Another terminal (the session was restarted): its turns don't compare; working is all there is to go by.
  if (t.address !== mark.terminal) return working ? `working in ${t.address}` : null;
  if (typeof t.turn !== "number") return null;
  const sent = mark.sent ?? 0;
  const via = sent ? `, ${sent} from hwt send` : "";
  if (t.turn > mark.turn + sent) return `turn ${mark.turn}→${t.turn}${via}`;
  // Working on the turn it queued in is that turn ending, not a talk; nor is working on a send not yet answered.
  if (working && t.turn === mark.turn + sent) return `working, turn ${t.turn}${via}`;
  return null;
}

/**
 * Whether the person may still be talking with a session held as "still talking", t being the live agent terminal
 * in its worktree (null: none any more, nobody to talk with). Why, or null when no turn past the hold beyond the
 * main's own hwt sends, and not working. What can't be told (a restarted session, no turn, a hold from before
 * hold_talk) counts as maybe: only the person can say.
 */
export function talkSinceHeld(h: WorktreeRecord["hold_talk"], t: Terminal | null): string | null {
  if (!t) return null;
  const working = statusWord(t) === "working";
  if (!h) return `held before hwt recorded where the talk stood, and its session is live in ${t.address}${working ? " (working)" : ""}`;
  if (t.address !== h.terminal) return `its session was restarted (${h.terminal} → ${t.address})`;
  if (typeof t.turn !== "number" || h.turn < 0) return `its turn can't be read (${t.address})`;
  const sent = h.sent ?? 0;
  // Turns past the hold that aren't the main's sends; a turn running when it was held is the person's too.
  const theirs = t.turn - h.turn + (h.working ? 1 : 0) - sent;
  const how = `turn ${h.turn}→${t.turn}${h.working ? ", working when held" : ""}${sent ? `, ${sent} from hwt send` : ""}`;
  if (theirs > 0) return how;
  if (working && theirs >= 0) return `working now (${how})`;
  return null;
}

/**
 * Turns the person had with a held session since the hold (h: hold_talk, or hold_mark for a hold set with hwt hold),
 * t being the live agent terminal in its worktree, for hwt status: the turns past the hold that aren't the main's
 * hwt sends nor hwt's own notices, a turn running when it was held counted as theirs. Never below 0 (a send's turn
 * still running). Null when it can't be told: no mark, no live agent, another terminal (a restarted session), no turn.
 */
export function turnsSinceHeld(h: WorktreeRecord["hold_talk"], t: Terminal | null): number | null {
  if (!h || !t || t.address !== h.terminal || typeof t.turn !== "number" || h.turn < 0) return null;
  return Math.max(0, t.turn - h.turn + (h.working ? 1 : 0) - (h.sent ?? 0) - (h.notified ?? 0));
}
