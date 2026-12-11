// Another Claude session's conversation, read from its transcript (~/.claude/projects/<cwd>/<session>.jsonl):
// what the person and hwt said to it and what it answered, without tool calls, tool output or thinking unless
// asked. The transcript holds only what was sent, so an unsent draft in the input box is never in it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Who a user-side message came from. */
export type From =
  | "task" // the session's first prompt: hwt new's --task
  | "person" // typed (or a suggestion accepted) in that session
  | "hwt" // an hwt message put in its terminal: [merge returned], [rebase request], …
  | "letter" // sent from another terminal (hc send: <hc from="t3">…)
  | "command"; // a slash command the person ran (/clear, /compact …)

export type Entry =
  | { kind: "user"; from: From; sender?: string; at: string | null; text: string }
  | { kind: "assistant"; at: string | null; text: string }
  | { kind: "thinking"; at: string | null; text: string }
  | { kind: "tool"; at: string | null; name: string; input: string; result?: string; error?: boolean }
  | { kind: "compacted"; at: string | null };

/** Claude Code's project folder name for a cwd: every character but a letter or digit becomes '-'. */
export const projectDirName = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

export const claudeProjects = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");

export interface Found {
  path: string;
  session: string;
  /** How it was found: the ledger's id, or a later session in the same checkout (after /clear, a fork, a resume). */
  via: "ledger" | "latest";
}

const mtime = (p: string) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};

/**
 * The transcript of the Claude session in <cwds> (a checkout; its path as hwt and as the agent spelled it).
 * <session> is the ledger's id. A checkout with one agent (<follow>) follows it when it moved on: /clear, a
 * fork or a resume without the ledger knowing start a new transcript in the same folder, and the newest one is
 * that agent's. A shared folder (the main checkout, a plain-folder child) only trusts the id.
 */
export function findTranscript(cwds: string[], session: string | null, follow: boolean): Found | null {
  const root = claudeProjects();
  if (!existsSync(root)) return null;
  const dirs = [...new Set(cwds.map((c) => join(root, projectDirName(c))))].filter((d) => existsSync(d));
  let mine: string | null = null;
  if (session) {
    mine = dirs.map((d) => join(d, `${session}.jsonl`)).find((p) => existsSync(p)) ?? null;
    // A long path's folder name is shortened by Claude Code: look for the id anywhere.
    if (!mine)
      for (const d of readdirSync(root)) {
        const p = join(root, d, `${session}.jsonl`);
        if (existsSync(p)) {
          mine = p;
          break;
        }
      }
  }
  if (follow) {
    let best: { p: string; t: number } | null = null;
    for (const d of dirs)
      for (const f of readdirSync(d)) {
        if (!f.endsWith(".jsonl")) continue;
        const p = join(d, f);
        const t = mtime(p);
        if (!best || t > best.t) best = { p, t };
      }
    if (best && best.p !== mine && (!mine || best.t > mtime(mine)) && hasConversation(best.p))
      return { path: best.p, session: best.p.split("/").pop()!.replace(/\.jsonl$/, ""), via: "latest" };
  }
  return mine ? { path: mine, session: session!, via: "ledger" } : null;
}

/** A transcript with at least one message in it (not only bookkeeping lines). */
function hasConversation(p: string): boolean {
  try {
    return /"type":"(user|assistant)"/.test(readFileSync(p, "utf8"));
  } catch {
    return false;
  }
}

const SKIP_USER = /^\s*<(system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|task-notification|user-prompt-submit-hook)\b/;
const COMPACTED = /^This session is being continued from a previous conversation/;
/** An hwt message: its tag first, its inbox id or "nothing to do" note last. */
const HWT_MSG = /^\[[^\]\n]{1,40}\][^\n]*[\s\S]*\((hwt inbox|FYI|알림)[^)]*\)\s*$/;

/** One user text as the conversation shows it, or null when it isn't part of it. */
function userText(text: string, first: boolean): Omit<Extract<Entry, { kind: "user" }>, "at"> | { compacted: true } | null {
  if (COMPACTED.test(text)) return { compacted: true };
  if (SKIP_USER.test(text)) return null;
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    return { kind: "user", from: "command", text: `${cmd[1]!.trim()}${args ? ` ${args}` : ""}` };
  }
  const hc = /^\s*<hc from="([^"]*)">([\s\S]*?)(<\/hc>\s*)?$/.exec(text);
  if (hc) return { kind: "user", from: "letter", sender: hc[1], text: hc[2]!.trim() };
  if (HWT_MSG.test(text.trim())) return { kind: "user", from: "hwt", text: text.trim() };
  return { kind: "user", from: first ? "task" : "person", text: text.trim() };
}

/** One line in the summary of a tool call: what it was asked to do. */
export function toolInput(name: string, input: unknown): string {
  const v = (input ?? {}) as Record<string, unknown>;
  const pick = ["command", "file_path", "path", "pattern", "url", "query", "description", "skill", "prompt", "notebook_path"]
    .map((k) => v[k])
    .find((x) => typeof x === "string" && x);
  const s = typeof pick === "string" ? pick : JSON.stringify(v);
  const extra = name === "Grep" && typeof v.path === "string" ? ` in ${v.path}` : "";
  return oneLine(s + extra, 160);
}

const oneLine = (s: string, max: number) => {
  const l = s.replace(/\s+/g, " ").trim();
  return l.length > max ? `${l.slice(0, max - 1)}…` : l;
};

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((b) => (b?.type === "text" ? String(b.text ?? "") : b?.type === "image" ? "[image]" : ""))
      .join("\n");
  return "";
}

/** One line about a tool's result: its size, or the first line of an error. */
function resultSummary(content: unknown, error: boolean): string {
  const t = resultText(content).trim();
  if (error) return `error: ${oneLine(t.split("\n")[0] ?? "", 160)}`;
  if (!t) return "ok";
  const lines = t.split("\n");
  return lines.length > 1 ? `${lines.length} lines` : oneLine(t, 120);
}

/** The conversation in a transcript's text (jsonl), oldest first. Subagents' messages (sidechains) are left out. */
export function parseTranscript(jsonl: string): Entry[] {
  const out: Entry[] = [];
  const tools = new Map<string, Extract<Entry, { kind: "tool" }>>();
  let sawUser = false;
  for (const raw of jsonl.split("\n")) {
    if (!raw.trim()) continue;
    let v: any;
    try {
      v = JSON.parse(raw);
    } catch {
      continue; // a line still being written
    }
    if ((v.type !== "user" && v.type !== "assistant") || v.isSidechain) continue;
    const at: string | null = typeof v.timestamp === "string" ? v.timestamp : null;
    const content = v.message?.content;
    if (v.type === "assistant") {
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === "text" && String(b.text ?? "").trim()) out.push({ kind: "assistant", at, text: String(b.text).trim() });
        else if (b?.type === "thinking" && String(b.thinking ?? "").trim()) out.push({ kind: "thinking", at, text: String(b.thinking).trim() });
        else if (b?.type === "tool_use") {
          const e: Extract<Entry, { kind: "tool" }> = { kind: "tool", at, name: String(b.name ?? "?"), input: toolInput(String(b.name), b.input) };
          if (typeof b.id === "string") tools.set(b.id, e);
          out.push(e);
        }
      }
      continue;
    }
    // A user line: the person's words, hwt's, a tool's result, or Claude Code's own (meta, reminders).
    if (v.isMeta || v.isCompactSummary === true) {
      if (v.isCompactSummary) out.push({ kind: "compacted", at });
      continue;
    }
    if (v.origin?.kind && v.origin.kind !== "human") continue; // task notifications and the like
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    const texts: string[] = [];
    for (const b of blocks) {
      if (b?.type === "tool_result") {
        const e = tools.get(String(b.tool_use_id));
        if (e) {
          e.error = b.is_error === true;
          e.result = resultSummary(b.content, e.error);
        }
      } else if (b?.type === "text" && typeof b.text === "string") texts.push(b.text);
      else if (b?.type === "image") texts.push("[image]");
    }
    if (!texts.length) continue;
    const u = userText(texts.join("\n"), !sawUser);
    if (!u) continue;
    if ("compacted" in u) {
      out.push({ kind: "compacted", at });
      continue;
    }
    sawUser = true;
    out.push({ ...u, at });
  }
  return out;
}

export interface ShowOpts {
  /** The last N turns (a turn starts at each message to the agent). */
  turns?: number;
  /** Only what came at or after this time (ms). */
  since?: number;
  tools?: boolean;
  thinking?: boolean;
  /** Longest a message is shown (characters); 0 = whole. */
  chars: number;
  /** Most characters shown in all, when no range was asked for: older turns go first. 0 = no limit. */
  budget: number;
}

export interface Shown {
  entries: Entry[];
  turnsTotal: number;
  turnsShown: number;
  /** Turns left out to keep within the budget. */
  dropped: number;
  /** Messages cut to `chars`. */
  cut: number;
}

/** Cut long text in the middle: its start says what it is about, its end what came of it. */
export function clip(text: string, max: number): { text: string; cut: boolean } {
  if (!max || text.length <= max) return { text, cut: false };
  const head = Math.ceil(max * 0.65);
  const tail = max - head;
  return { text: `${text.slice(0, head).trimEnd()}\n[… ${text.length - max} chars left out …]\n${text.slice(-tail).trimStart()}`, cut: true };
}

/** What to show of <all>: the asked turns or time, only the asked kinds, each message clipped, within the budget. */
export function select(all: Entry[], o: ShowOpts): Shown {
  const kept = all.filter((e) => (e.kind === "tool" ? o.tools : e.kind === "thinking" ? o.thinking : true));
  // Split into turns: each message to the agent starts one; anything before the first (a resumed tail) is turn 0.
  const turns: Entry[][] = [];
  for (const e of kept) {
    if (e.kind === "user" || !turns.length) turns.push([]);
    turns[turns.length - 1]!.push(e);
  }
  let pick = turns;
  if (o.since !== undefined) pick = pick.filter((t) => t.some((e) => e.at && Date.parse(e.at) >= o.since!));
  if (o.turns !== undefined) pick = pick.slice(-o.turns);
  let cut = 0;
  const clipped = pick.map((t) =>
    t.map((e): Entry => {
      if (e.kind === "compacted" || e.kind === "tool") return e;
      const c = clip(e.text, o.chars);
      if (c.cut) cut++;
      return { ...e, text: c.text };
    }),
  );
  let dropped = 0;
  if (o.budget) {
    let size = 0;
    let from = clipped.length;
    while (from > 0) {
      const s = clipped[from - 1]!.reduce((n, e) => n + render([e]).length, 0);
      if (size + s > o.budget && from < clipped.length) break;
      size += s;
      from--;
    }
    dropped = from;
    clipped.splice(0, from);
  }
  return { entries: clipped.flat(), turnsTotal: turns.length, turnsShown: clipped.length, dropped, cut };
}

const pad = (n: number) => String(n).padStart(2, "0");
function when(at: string | null): string {
  if (!at) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return ` · ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Plain text for a person or an agent to read: a header line per message, tools and thinking indented. */
export function render(entries: Entry[], agent = "agent"): string {
  const out: string[] = [];
  for (const e of entries) {
    if (e.kind === "user") {
      const who =
        e.from === "person" ? "person"
        : e.from === "task" ? "task (first prompt)"
        : e.from === "command" ? "person ran"
        : e.from === "letter" ? `letter from ${e.sender}`
        : "hwt";
      out.push(`── ${who}${when(e.at)}`, e.text, "");
    } else if (e.kind === "assistant") out.push(`── ${agent}${when(e.at)}`, e.text, "");
    else if (e.kind === "thinking") out.push(`   (thinking) ${e.text.replace(/\n/g, "\n   ")}`, "");
    else if (e.kind === "tool") out.push(`   ⚙ ${e.name}: ${e.input}${e.result !== undefined ? `  → ${e.result}` : ""}`);
    else out.push("── (context compacted: earlier turns were summarized)", "");
  }
  // Tool lines sit together; a blank line after the last one.
  const s = out.join("\n").replace(/(   ⚙ [^\n]*)\n(?=──)/g, "$1\n\n");
  return s.trimEnd() + (s.trim() ? "\n" : "");
}

/** --since: 30m, 2h, 1d, or a date/time Date.parse reads. */
export function parseSince(s: string, now = Date.now()): number | null {
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(s.trim());
  if (m) return now - Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] as "s"];
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

export function readTranscript(path: string): Entry[] {
  return parseTranscript(readFileSync(path, "utf8"));
}
