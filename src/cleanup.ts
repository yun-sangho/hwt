// [cleanup check]: before a worktree with a live working session goes (the merge line's cleanup after its merge, or
// hwt rm --kill-agents), its session is asked whether anything of its work is kept outside the worktree. hwt sees
// uncommitted changes, unpushed commits and talk; it can't see a patch in a scratchpad, a plan not done yet, a
// measurement or a background job still running. Only the session can say:
//   hwt cleanup --ok             nothing outside: the line removes it on its next pass (hwt rm: run it again)
//   hwt cleanup --keep "why"     hold (hold_by: session) and [cleanup held] to the main, which asks the person
// No answer within mergeLine.cleanupAsk seconds (default 300; 0: never asks): it goes after the usual checks, unless
// the session is working then (held, like a still-talking session). The answer is the session's, not the person's.
import { langFor, mainConfig } from "./config.ts";
import * as herdr from "./herdr.ts";
import type { Terminal } from "./herdr.ts";
import { appendInbox, updateLedger, type CleanupAsk } from "./ledger.ts";
import { messages } from "./messages.ts";
import { inboxId, stamp } from "./util.ts";

/** mergeLine.cleanupAsk: seconds a [cleanup check] waits for its answer; 0 never asks. Default 300. */
export function cleanupAskSeconds(main: string): number {
  const v = mainConfig(main).mergeLine?.cleanupAsk;
  return typeof v === "number" && v >= 0 ? v : 300;
}

/**
 * Where a [cleanup check] stands, t being the live agent terminal in the worktree now (null: none):
 *   none        nothing asked
 *   ok / kept   answered hwt cleanup --ok / --keep
 *   gone        asked, no answer, and no live session any more: nobody left to answer
 *   waiting     asked, no answer yet, within secs
 *   over        no answer within secs, the session idle: it goes after the usual checks
 *   over_working  no answer within secs, the session working: it stays (held)
 */
export type AskState = "none" | "ok" | "kept" | "gone" | "waiting" | "over" | "over_working";

export function askState(ask: CleanupAsk | undefined, t: Terminal | null, secs: number, now = Date.now()): AskState {
  if (!ask) return "none";
  if (ask.answer) return ask.answer.ok ? "ok" : "kept";
  if (!t) return "gone";
  const at = Date.parse(ask.at);
  if (Number.isFinite(at) && now - at < secs * 1000) return "waiting";
  return herdr.statusWord(t) === "working" ? "over_working" : "over";
}

/**
 * Send [cleanup check] to the session in t, about worktree <key> (what: what happened), and record it on the
 * worktree (a new ask replaces an older one), also in the worktree's own log. False when it couldn't be sent.
 */
export function askCleanup(main: string, key: string, path: string, t: Terminal, what: string, by: CleanupAsk["by"], merge?: string): boolean {
  const m = messages(langFor(main));
  const text = `${m.tags.cleanupCheck}${merge ? ` ${merge}` : ""} ${key}: ${m.cleanupAsk(what, cleanupAskSeconds(main))}`;
  if (!herdr.send(t.address, text)) return false;
  appendInbox(main, { id: inboxId(), at: stamp(), from: "", name: "", branch: key, path, session: "", wake: false, worktree: true, text });
  updateLedger(main, (l) => {
    const w = l.worktrees[key];
    if (w?.state === "active") w.cleanup_ask = { at: stamp(), terminal: t.address, by, ...(merge ? { merge } : {}) };
  });
  return true;
}
