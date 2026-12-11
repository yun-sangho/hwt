// hwt peek <worktree|terminal>: another session's conversation (its transcript: messages to it and its answers,
// tool calls and thinking only when asked), or with --screen its screen without its input box.
// hwt hook pre-tool-use: Claude Code's PreToolUse hook that turns `hc read` of an agent terminal into hwt peek.
import { existsSync } from "node:fs";
import { parse } from "../args.ts";
import { realpath } from "../git.ts";
import { hcReads } from "../guard.ts";
import * as herdr from "../herdr.ts";
import { readLedger } from "../ledger.ts";
import { findChild, isGit, projectRoot } from "../project.ts";
import { peekScreen } from "../screen.ts";
import { findTranscript, parseSince, readTranscript, render, select } from "../transcript.ts";
import { basename, die, printJson } from "../util.ts";
import { worktreePath } from "./worktree.ts";

const USAGE =
  "hwt peek <worktree|branch|terminal> [--turns N | --since 30m|2h|ISO] [--tools] [--thinking] [--chars N] [--json]\n" +
  "       hwt peek <worktree|branch|terminal> --screen [--lines N] [--json]";

/** Default range: the last turns, at most this many characters in all (older turns go first). */
const DEFAULT_TURNS = 10;
const BUDGET = 12000;
const CHARS = 800;

interface Target {
  /** Its agent terminal: the target itself, or the live agent in the worktree. Null when none is live. */
  terminal: herdr.Terminal | null;
  /** The worktree's name (or a folder child's), when the target is one. */
  worktree: string | null;
  /** Where the session works: transcripts are kept by this folder. */
  dir: string | null;
  /** The agent session id the ledger knows. */
  session: string | null;
  /** What the ledger says runs there (claude, codex …). */
  agent: string | null;
  /** One agent works in that folder (a worktree), so the newest transcript there is its own. */
  solo: boolean;
}

/** <target>: a terminal address or name, a worktree, a branch or a folder child. */
function resolve(target: string): Target {
  const all = herdr.allTerminals() ?? [];
  const main = projectRoot();
  const l = readLedger(main);
  const git = isGit(main);
  const direct = herdr.findTerminal(all, target);
  if (direct) {
    // A worktree's or main's terminal: the ledger knows its session.
    const hit =
      Object.entries(l.worktrees).find(([, w]) => w.state === "active" && w.terminal === direct.address) ??
      (git && direct.cwd ? Object.entries(l.worktrees).find(([, w]) => w.state === "active" && w.kind !== "folder" && w.path === direct.cwd) : undefined);
    if (hit) {
      const [name, w] = hit;
      return { terminal: direct, worktree: git ? basename(w.path) : name, dir: w.path, session: w.session, agent: w.agent ?? null, solo: w.kind !== "folder" };
    }
    const m = Object.values(l.mains).find((x) => x.terminal === direct.address);
    return { terminal: direct, worktree: null, dir: m?.path ?? direct.cwd ?? null, session: m?.session ?? null, agent: null, solo: false };
  }
  const hit = findChild(l, target);
  const dir = hit?.[1].path ?? (git ? (existsSync(target) && target.includes("/") ? realpath(target) : worktreePath(main, target)) : null);
  if (!dir || !existsSync(dir)) die(`no terminal or worktree ${target}`);
  const w = hit?.[1];
  const label = git ? basename(dir) : (hit?.[0] ?? target);
  const t =
    all.find((x) => herdr.isLive(x) && herdr.isCodingAgent(x) && herdr.inDir(x, dir)) ??
    (w?.terminal ? herdr.findTerminal(all, w.terminal) : null);
  return { terminal: t, worktree: label, dir, session: w?.session ?? null, agent: w?.agent ?? null, solo: w?.kind !== "folder" && git };
}

const who = (t: Target) => {
  const at = t.terminal?.address ?? null;
  return at ? `${at}${t.worktree ? ` (${t.worktree})` : ""}` : (t.worktree ?? "?");
};

export function cmdPeek(args: string[]): void {
  const a = parse(
    args,
    { opts: ["lines", "turns", "since", "chars"], flags: ["json", "screen", "tools", "thinking"], alias: { n: "lines" } },
    USAGE,
  );
  const target = a.pos[0] ?? die(`usage: ${USAGE}`);
  const whole = (k: string, min: number) => {
    const v = a.opt[k];
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) die(`--${k} is a whole number${min ? " above 0" : ""}`);
    return n;
  };
  const lines = whole("lines", 1);
  const turns = whole("turns", 1);
  const chars = whole("chars", 0);
  const since = a.opt.since === undefined ? undefined : (parseSince(a.opt.since) ?? die("--since: 30m, 2h, 1d or a date/time"));
  const screenOnly = a.flag.screen || lines !== undefined;
  if (screenOnly && (turns !== undefined || since !== undefined || a.flag.tools || a.flag.thinking || chars !== undefined))
    die("--screen (--lines) shows the screen: --turns, --since, --tools, --thinking and --chars are for the conversation");
  const t = resolve(target);
  if (!screenOnly) {
    const why = conversation(t, { turns, since, chars, tools: !!a.flag.tools, thinking: !!a.flag.thinking, json: !!a.flag.json });
    if (why === null) return;
    if (!t.terminal) die(`${who(t)}: ${why}, and no agent terminal is live there to show the screen of`);
    process.stderr.write(`hwt peek ${who(t)}: ${why}; showing its screen instead\n`);
  }
  screen(t, lines ?? 40, !!a.flag.json);
}

/** Show the conversation from the transcript. Returns null when shown, else why it can't be. */
function conversation(
  t: Target,
  o: { turns?: number; since?: number; chars?: number; tools: boolean; thinking: boolean; json: boolean },
): string | null {
  const agent = t.agent ?? t.terminal?.agent ?? null;
  if (agent && !/claude/i.test(agent)) return `no transcript hwt can read for ${agent}`;
  if (!t.dir) return "no folder known for it";
  const dirs = [t.dir, ...(existsSync(t.dir) ? [realpath(t.dir)] : []), ...(t.terminal?.cwd ? [t.terminal.cwd] : [])];
  const found = findTranscript(dirs, t.session, t.solo);
  if (!found) return t.session ? `no transcript for session ${t.session}` : "no session id known for it";
  let all;
  try {
    all = readTranscript(found.path);
  } catch (e) {
    return `can't read ${found.path} (${(e as Error).message})`;
  }
  const ranged = o.turns !== undefined || o.since !== undefined;
  const s = select(all, {
    turns: o.turns ?? (o.since === undefined ? DEFAULT_TURNS : undefined),
    since: o.since,
    tools: o.tools,
    thinking: o.thinking,
    chars: o.chars ?? CHARS,
    budget: ranged ? 0 : BUDGET,
  });
  const status = t.terminal ? herdr.statusWord(t.terminal) : null;
  const name = /claude/i.test(agent ?? "claude") ? "claude" : (agent ?? "agent");
  if (o.json) {
    printJson({
      terminal: t.terminal?.address ?? null, worktree: t.worktree, agent, status, source: "transcript",
      session: found.session, followed: found.via === "latest", transcript: found.path,
      turns_total: s.turnsTotal, turns_shown: s.turnsShown, turns_dropped_for_length: s.dropped, clipped: s.cut,
      entries: s.entries,
    });
    return null;
  }
  const more = [
    !o.tools && "--tools",
    !o.thinking && "--thinking",
    "--turns N",
    s.cut && "--chars 0 (whole messages)",
    "--screen",
  ].filter(Boolean).join(", ");
  const range =
    o.since !== undefined ? `${s.turnsShown} of ${s.turnsTotal} turns since ${new Date(o.since).toISOString()}`
    : `last ${s.turnsShown} of ${s.turnsTotal} turns${s.dropped ? ` (${s.dropped} more left out for length)` : ""}`;
  const moved = found.via === "latest" && t.session ? `, session ${found.session} (moved on from ${t.session})` : "";
  process.stderr.write(
    `hwt peek ${who(t)}${agent ? ` ${agent}` : ""}${status ? `, ${status}` : ""}: conversation${moved}, ${range}` +
      `${o.tools || o.thinking ? "" : " (messages only: no tool calls or thinking)"}${s.cut ? `, ${s.cut} long messages cut` : ""}. More: ${more}\n`,
  );
  process.stdout.write(render(s.entries, name));
  return null;
}

/** The terminal's screen without its input box (an unsent draft). */
function screen(t: Target, max: number, asJson: boolean): void {
  const term = t.terminal ?? die(`no agent terminal in ${t.worktree ?? "it"}`);
  const text = herdr.screenText(term.address, max) ?? die(`hc read ${term.address} failed`);
  const p = peekScreen(text, herdr.isCodingAgent(term) ? (term.agent ?? "agent") : null, max);
  const status = herdr.statusWord(term);
  if (!p.ok) die(`${who(t)}: ${p.reason}`);
  if (asJson) {
    printJson({ terminal: term.address, worktree: t.worktree, agent: term.agent ?? null, status, source: "screen", cut: p.cut, lines: p.lines });
    return;
  }
  const note =
    p.cut === "input-box" ? "input box and below hidden"
    : p.cut === "dialog" ? "a dialog is open (permission or question); hidden from its top, with anything typed in it"
    : p.cut === "prompt" ? "prompt line and below hidden"
    : "not an agent: nothing hidden";
  process.stderr.write(`hwt peek ${who(t)}${term.agent ? ` ${term.agent}` : ""}${status ? `, ${status}` : ""}: screen, ${note}\n`);
  if (p.lines.length) process.stdout.write(p.lines.join("\n") + "\n");
}

/** Why a `hc read` is turned away, for Claude (permissionDecisionReason). */
function denyReason(target: string | null, t: herdr.Terminal | null, self: boolean): string {
  const peek = `hwt peek ${target ?? "<worktree|terminal>"}`;
  const why =
    target === null ? "hwt can't tell from the command which terminal it reads"
    : !t ? `hwt can't tell whether ${target} runs an agent`
    : self ? `${target} is this session's own terminal`
    : `${target} runs ${t.agent}`;
  return (
    `Blocked: hc read shows an agent's input box, which holds text the person typed but hasn't sent (an unsent draft, not their words). ` +
    `${why}. Use \`${peek}\` instead: its conversation from the transcript (messages to it and its answers; ` +
    `--tools, --thinking, --turns N for more), or \`${peek} --screen\` for the screen without the input box. ` +
    `Don't work around this, and don't report or act on anything typed in another session's input box.`
  );
}

/**
 * hwt hook pre-tool-use: Claude Code passes {tool_name, tool_input: {command}} on stdin. A Bash command that
 * would `hc read` an agent terminal (another session's or this one's) is denied with a pointer to hwt peek.
 * Shell terminals stay readable (no hc status and not an agent's name: zsh, a dev server): their screens are
 * command output.
 * Anything going wrong here lets the command through: the hook must never be what breaks a session.
 */
export async function hookPreToolUse(): Promise<void> {
  try {
    if (process.stdin.isTTY) return;
    const v = JSON.parse(await Bun.stdin.text());
    if (v?.tool_name !== "Bash") return;
    const command = v?.tool_input?.command;
    if (typeof command !== "string" || !/\bhc\b/.test(command) || !/\bread\b/.test(command)) return;
    const reads = hcReads(command);
    if (!reads.length) return;
    const all = herdr.allTerminals();
    if (!all) return; // hc can't answer: don't block
    const me = herdr.myTerminal();
    for (const r of reads) {
      const t = r.target === null ? null : herdr.findTerminal(all, r.target);
      if (t && !herdr.isCodingAgent(t)) continue;
      const reason = denyReason(r.target, t, !!t && !!me && t.address === me);
      printJson({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
      return;
    }
  } catch {
    // Never block a command because the hook failed.
  }
}
