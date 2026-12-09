// What another session's screen shows above its input box. The input box holds text the person typed but
// hasn't sent (a draft): it is not theirs to read yet, so `hwt peek` cuts it away before anything sees it.
// When the box can't be found for sure, less is shown, never the draft.

/** How the screen was cut. */
export type Cut =
  | "input-box" // Claude Code: the box between two rules (❯ …), and everything under it
  | "dialog" // Claude Code: a dialog in place of the box (permission, question, trust): from its top rule down
  | "prompt" // Codex: from its last › prompt line down
  | "none"; // a shell (no agent) with no prompt box found: nothing cut

export type Peeked = { ok: true; lines: string[]; cut: Cut; hidden: number } | { ok: false; reason: string };

/** A rule line of Claude Code's input box or dialog top: nothing but ─ across the screen. */
const isRule = (s: string) => /^\s*─{20,}\s*$/.test(s);
/** The first line inside Claude Code's input box: ❯, or the mode's mark (! bash, # memory, & background). */
const isBoxPrompt = (s: string) => /^\s{0,2}[❯!#&>](\s|$)/.test(s);
/** Rules this close together may be a box hc drew in a way not seen yet: treat them as one. */
const BOX_SPAN = 60;
/** Codex's prompt line. */
const isCodexPrompt = (s: string) => /^\s{0,2}›(\s|$)/.test(s);
/** A hint drawn flush right just above the box ("ctrl+g to edit in Vim", "◐ medium · /effort"). */
const isRightHint = (s: string) => /^\s{20,}\S/.test(s);

function claudeCut(lines: string[]): { at: number; cut: Cut } | null {
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (isRule(lines[i]!)) { last = i; break; }
  if (last < 0) return null;
  let top = -1;
  for (let i = last - 1; i >= 0; i--) if (isRule(lines[i]!)) { top = i; break; }
  if (top >= 0 && isBoxPrompt(lines[top + 1] ?? "")) {
    let at = top;
    while (at > 0 && isRightHint(lines[at - 1]!)) at--;
    return { at, cut: "input-box" };
  }
  // No box under the last rule: a dialog took its place, and a dialog can hold typed text too
  // ("Type something else", "tell Claude what to do differently"). Hide it from its top rule down, or from the
  // rule above when that one is close: a box whose first line looks new is still a box, and showing less is fine.
  let at = top >= 0 && last - top <= BOX_SPAN ? top : last;
  while (at > 0 && isRightHint(lines[at - 1]!)) at--;
  return { at, cut: "dialog" };
}

function codexCut(lines: string[]): { at: number; cut: Cut } | null {
  for (let i = lines.length - 1; i >= 0; i--) if (isCodexPrompt(lines[i]!)) return { at: i, cut: "prompt" };
  return null;
}

/** Trailing spaces off, runs of blank lines down to one, no blank lines at either end. */
export function tidy(lines: string[]): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const l = raw.replace(/\s+$/, "");
    if (!l && (!out.length || !out[out.length - 1])) continue;
    out.push(l);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

/**
 * The screen text of a terminal running <agent> (hc ls's agent; null for a shell), without its input box and
 * whatever is under it, tidied, at most the last <max> lines. Refuses (ok: false) when an agent's screen has no
 * input box it can find: showing nothing beats showing a draft.
 */
export function peekScreen(text: string, agent: string | null | undefined, max = 40): Peeked {
  const lines = text.split("\n");
  const codexFirst = /codex/i.test(agent ?? "");
  const found = codexFirst ? (codexCut(lines) ?? claudeCut(lines)) : (claudeCut(lines) ?? codexCut(lines));
  let kept: string[];
  let cut: Cut;
  if (found) {
    kept = lines.slice(0, found.at);
    cut = found.cut;
  } else if (!agent) {
    kept = lines;
    cut = "none";
  } else {
    return {
      ok: false,
      reason: `couldn't find ${agent}'s input box on its screen, so nothing is shown (its unsent draft could be anywhere). Judge it by hc ls status, hwt status and the messages it sent`,
    };
  }
  const hidden = tidy(lines.slice(kept.length)).length;
  const t = tidy(kept);
  return { ok: true, lines: max > 0 ? t.slice(-max) : t, cut, hidden };
}
