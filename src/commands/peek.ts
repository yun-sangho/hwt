// hwt peek <worktree|terminal> [--lines N] [--json]: another session's screen without its input box.
// hwt hook pre-tool-use: Claude Code's PreToolUse hook that turns `hc read` of an agent terminal into hwt peek.
import { existsSync } from "node:fs";
import { parse } from "../args.ts";
import { realpath } from "../git.ts";
import { hcReads } from "../guard.ts";
import * as herdr from "../herdr.ts";
import { readLedger } from "../ledger.ts";
import { findChild, isGit, projectRoot } from "../project.ts";
import { peekScreen } from "../screen.ts";
import { basename, die, printJson } from "../util.ts";
import { worktreePath } from "./worktree.ts";

const USAGE = "hwt peek <worktree|branch|terminal> [--lines N] [--json]";

/** The terminal to read for <target>: a terminal address or name, or the live agent of a worktree or child. */
function resolve(target: string): { terminal: herdr.Terminal; worktree: string | null } {
  const all = herdr.allTerminals() ?? die("can't list terminals (is hc installed and Herdr running?)");
  const direct = herdr.findTerminal(all, target);
  if (direct) return { terminal: direct, worktree: null };
  const main = projectRoot();
  const l = readLedger(main);
  const hit = findChild(l, target);
  const dir = hit?.[1].path ?? (isGit(main) ? (existsSync(target) && target.includes("/") ? realpath(target) : worktreePath(main, target)) : null);
  if (!dir || !existsSync(dir)) die(`no terminal or worktree ${target}`);
  const label = isGit(main) ? basename(dir) : (hit?.[0] ?? target);
  const t =
    all.find((x) => herdr.isLive(x) && herdr.isCodingAgent(x) && herdr.inDir(x, dir)) ??
    (hit?.[1].terminal ? herdr.findTerminal(all, hit[1].terminal) : null);
  if (!t) die(`no agent terminal in ${label}`);
  return { terminal: t, worktree: label };
}

export function cmdPeek(args: string[]): void {
  const a = parse(args, { opts: ["lines"], flags: ["json"], alias: { n: "lines" } }, USAGE);
  const target = a.pos[0] ?? die(`usage: ${USAGE}`);
  const max = a.opt.lines === undefined ? 40 : Number(a.opt.lines);
  if (!Number.isInteger(max) || max < 1) die("--lines is a whole number above 0");
  const { terminal: t, worktree } = resolve(target);
  const text = herdr.screenText(t.address, max) ?? die(`hc read ${t.address} failed`);
  const p = peekScreen(text, herdr.isCodingAgent(t) ? (t.agent ?? "agent") : null, max);
  const who = `${t.address}${worktree ? ` (${worktree})` : ""}`;
  const status = herdr.statusWord(t);
  if (!p.ok) die(`${who}: ${p.reason}`);
  if (a.flag.json) {
    printJson({ terminal: t.address, worktree, agent: t.agent ?? null, status, cut: p.cut, lines: p.lines });
    return;
  }
  const note =
    p.cut === "input-box" ? "input box and below hidden"
    : p.cut === "dialog" ? "a dialog is open (permission or question); hidden from its top, with anything typed in it"
    : p.cut === "prompt" ? "prompt line and below hidden"
    : "not an agent: nothing hidden";
  process.stderr.write(`hwt peek ${who}${t.agent ? ` ${t.agent}` : ""}${status ? `, ${status}` : ""}: ${note}\n`);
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
    `${why}. Use \`${peek}\` instead: the same screen without the input box (--lines N for more). ` +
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
