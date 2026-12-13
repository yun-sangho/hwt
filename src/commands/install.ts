// hwt install / uninstall claude: put hwt's skill and session-start wiring where Claude Code looks:
// <claude dir>/skills/hwt/SKILL.md + hooks in <claude dir>/settings.json: SessionStart (the session's role and
// ledger) and PreToolUse on Bash (hc read of an agent terminal → hwt peek). Codex: README "Codex" says what to copy.
// Every write is idempotent; settings.json is backed up before it changes.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import skillEn from "../../skills/hwt/SKILL.md" with { type: "text" };
import skillKo from "../../skills/hwt/SKILL.ko.md" with { type: "text" };
import { parse } from "../args.ts";
import { langFor, type Lang } from "../config.ts";
import { selfCommand } from "../messages.ts";
import { die, printJson, shQuote } from "../util.ts";

const USAGE = "hwt install|uninstall claude [--lang en|ko] [--dry-run]   (all: the same as claude)";

export type Change = "create" | "update" | "unchanged" | "remove" | "absent";

export interface Action {
  target: "claude";
  what: string;
  path: string;
  change: Change;
  note?: string;
}

export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

export const skillText = (lang: Lang) => (lang === "ko" ? skillKo : skillEn);

/** The command a hook runs. Quoted when the path has spaces; `bun <cli.ts>` in development stays two words. */
export function hookCommand(sub: HookSub = "session-start"): string {
  const self = selfCommand();
  const cmd = /\s/.test(self) && !/\/bun(-\w+)? /.test(self) ? shQuote(self) : self;
  return `${cmd} hook ${sub}`;
}

type HookSub = "session-start" | "pre-tool-use";

/** The Claude Code hooks hwt installs. */
interface HookSpec {
  event: "SessionStart" | "PreToolUse";
  sub: HookSub;
  matcher?: string;
  timeout: number;
  /** An older hook this one replaces. */
  legacy?: RegExp;
}

const HOOKS: HookSpec[] = [
  { event: "SessionStart", sub: "session-start", timeout: 20, legacy: /hwt-session-start/ },
  // Turns `hc read` of an agent terminal into `hwt peek` (the input box is an unsent draft).
  { event: "PreToolUse", sub: "pre-tool-use", matcher: "Bash", timeout: 10 },
];

const hookWhat = (h: HookSpec) => `${h.event} hook`;
const isOurs = (c: unknown, sub: HookSub) =>
  typeof c === "string" && (c.includes(`hwt hook ${sub}`) || new RegExp(`/hwt['"]? hook ${sub}`).test(c));
const isOursOrLegacy = (c: unknown, h: HookSpec) => isOurs(c, h.sub) || (!!h.legacy && h.legacy.test(String(c ?? "")));

function write(path: string, text: string, dry: boolean, backup: boolean): void {
  if (dry) return;
  mkdirSync(dirname(path), { recursive: true });
  if (backup && existsSync(path)) copyFileSync(path, `${path}.hwt-backup`);
  writeFileSync(path + ".tmp", text);
  renameSync(path + ".tmp", path);
}

function syncFile(target: Action["target"], what: string, path: string, text: string, dry: boolean): Action {
  const before = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (before === text) return { target, what, path, change: "unchanged" };
  write(path, text, dry, false);
  return { target, what, path, change: before === null ? "create" : "update" };
}

/** A skill directory is ours only when its SKILL.md says `name: hwt`. */
function ourSkill(path: string): boolean {
  return existsSync(path) && /^name:\s*hwt\s*$/m.test(readFileSync(path, "utf8"));
}

function removeSkill(target: Action["target"], dir: string, dry: boolean): Action {
  const file = join(dir, "SKILL.md");
  if (!existsSync(file)) return { target, what: "skill", path: file, change: "absent" };
  if (!ourSkill(file)) return { target, what: "skill", path: file, change: "unchanged", note: "not hwt's skill; left alone" };
  if (!dry) rmSync(dir, { recursive: true, force: true });
  return { target, what: "skill", path: file, change: "remove" };
}

// ---- Claude Code ------------------------------------------------------------------------

interface HookEntry {
  type?: string;
  command?: string;
  timeout?: number;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookEntry[];
}
type Settings = Record<string, unknown> & { hooks?: Record<string, HookGroup[]> };

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v as Settings;
  } catch (e) {
    die(`can't parse ${path} (${e instanceof Error ? e.message : e}); fix it by hand, hwt won't overwrite it`);
  }
}

/** Make <s> hold exactly one of hwt's <h> hooks, in a group with the right matcher. True when it changed. */
function placeHook(s: Settings, h: HookSpec): { changed: boolean; note?: string } {
  const want = hookCommand(h.sub);
  const hooks = (s.hooks ??= {});
  const groups = (hooks[h.event] ??= []);
  let found = false;
  let changed = false;
  let note: string | undefined;
  for (const g of groups) {
    for (const e of g.hooks ?? []) {
      if (!isOursOrLegacy(e.command, h)) continue;
      // A duplicate, or one under another matcher (it would run for the wrong tools): dropped below.
      if (found || (h.matcher !== undefined && g.matcher !== h.matcher)) {
        e.command = undefined;
        changed = true;
        continue;
      }
      found = true;
      if (h.legacy?.test(e.command ?? "")) note = `replaced the old hook ${e.command}`;
      if (e.command !== want || e.type !== "command") {
        e.type = "command";
        e.command = want;
        e.timeout ??= h.timeout;
        changed = true;
      }
    }
  }
  for (const g of groups) if (g.hooks) g.hooks = g.hooks.filter((e) => e.command !== undefined);
  hooks[h.event] = groups.filter((g) => (g.hooks?.length ?? 0) > 0 || g.hooks === undefined);
  if (!found) {
    hooks[h.event]!.push({ ...(h.matcher ? { matcher: h.matcher } : {}), hooks: [{ type: "command", command: want, timeout: h.timeout }] });
    changed = true;
  }
  return { changed, note };
}

/** Ensure hwt's hooks are each there exactly once (replacing the old herdr-worktree script hook); one write. */
export function syncClaudeHooks(dry: boolean): Action[] {
  const path = join(claudeDir(), "settings.json");
  const existed = existsSync(path);
  const s = readSettings(path);
  const actions = HOOKS.map((h): Action => {
    const r = placeHook(s, h);
    return { target: "claude", what: hookWhat(h), path, change: !r.changed ? "unchanged" : existed ? "update" : "create", note: r.note };
  });
  if (actions.some((a) => a.change !== "unchanged")) write(path, JSON.stringify(s, null, 2) + "\n", dry, true);
  return actions.map((a) => (a.note ? a : { target: a.target, what: a.what, path: a.path, change: a.change }));
}

export function removeClaudeHooks(dry: boolean): Action[] {
  const path = join(claudeDir(), "settings.json");
  if (!existsSync(path)) return HOOKS.map((h) => ({ target: "claude", what: hookWhat(h), path, change: "absent" }));
  const s = readSettings(path);
  const actions = HOOKS.map((h): Action => {
    const groups = s.hooks?.[h.event];
    let removed = false;
    for (const g of groups ?? []) {
      const before = g.hooks?.length ?? 0;
      g.hooks = (g.hooks ?? []).filter((e) => !isOurs(e.command, h.sub));
      if (g.hooks.length !== before) removed = true;
    }
    if (removed) {
      s.hooks![h.event] = groups!.filter((g) => (g.hooks?.length ?? 0) > 0);
      if (s.hooks![h.event]!.length === 0) delete s.hooks![h.event];
    }
    return { target: "claude", what: hookWhat(h), path, change: removed ? "remove" : "absent" };
  });
  if (!actions.some((a) => a.change === "remove")) return actions;
  if (s.hooks && Object.keys(s.hooks).length === 0) delete s.hooks;
  write(path, JSON.stringify(s, null, 2) + "\n", dry, true);
  return actions;
}

/** The hwt hooks missing from settings.json (for doctor); empty when all are wired. */
export function claudeHooksMissing(): string[] {
  const path = join(claudeDir(), "settings.json");
  let s: Settings = {};
  try {
    if (existsSync(path)) s = JSON.parse(readFileSync(path, "utf8")) as Settings;
  } catch {}
  return HOOKS.filter((h) => !(s.hooks?.[h.event] ?? []).some((g) => (g.hooks ?? []).some((e) => isOursOrLegacy(e.command, h)))).map(hookWhat);
}

// ---- Commands -----------------------------------------------------------------------------

/** The one target: claude ("all" is kept as its old name). Codex is wired by hand (README "Codex"). */
function checkTarget(t: string | undefined): void {
  if (t === "claude" || t === "all") return;
  if (t === "codex") die('hwt doesn\'t install into Codex: see README "Codex" for the skill and the AGENTS.md block to copy');
  die(`usage: ${USAGE}`);
}

export function cmdInstall(args: string[]): void {
  const a = parse(args, { opts: ["lang"], flags: ["dry-run"] }, USAGE);
  const lang: Lang = a.opt.lang === "ko" || a.opt.lang === "en" ? a.opt.lang : a.opt.lang ? die("--lang is en or ko") : langFor(null);
  const dry = !!a.flag["dry-run"];
  checkTarget(a.pos[0]);
  const actions: Action[] = [
    syncFile("claude", "skill", join(claudeDir(), "skills", "hwt", "SKILL.md"), skillText(lang), dry),
    ...syncClaudeHooks(dry),
  ];
  printJson({ lang, dry_run: dry, actions }, true);
}

export function cmdUninstall(args: string[]): void {
  const a = parse(args, { flags: ["dry-run"] }, USAGE);
  const dry = !!a.flag["dry-run"];
  checkTarget(a.pos[0]);
  const actions: Action[] = [removeSkill("claude", join(claudeDir(), "skills", "hwt"), dry), ...removeClaudeHooks(dry)];
  printJson({ dry_run: dry, actions }, true);
}

export { ourSkill };
