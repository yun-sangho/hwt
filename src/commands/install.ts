// hwt install / uninstall claude|codex|all: put hwt's skill and session-start wiring where the agents look.
//   Claude Code: <claude dir>/skills/hwt/SKILL.md + hooks in <claude dir>/settings.json: SessionStart (the
//                session's role and ledger) and PreToolUse on Bash (hc read of an agent terminal → hwt peek)
//   Codex:       <codex dir>/skills/hwt/SKILL.md + a marked block in <codex dir>/AGENTS.md (Codex has no
//                session-start hook, so the block tells it to run `hwt hook session-start` itself)
// Every write is idempotent; settings.json and AGENTS.md are backed up before they change.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import skillEn from "../../skills/hwt/SKILL.md" with { type: "text" };
import skillKo from "../../skills/hwt/SKILL.ko.md" with { type: "text" };
import { parse } from "../args.ts";
import { langFor, type Lang } from "../config.ts";
import { selfCommand } from "../messages.ts";
import { die, printJson, shQuote } from "../util.ts";

const USAGE = "hwt install|uninstall claude|codex|all [--lang en|ko] [--dry-run]";

export type Change = "create" | "update" | "unchanged" | "remove" | "absent";

export interface Action {
  target: "claude" | "codex";
  what: string;
  path: string;
  change: Change;
  note?: string;
}

export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
export const codexDir = () => process.env.CODEX_HOME || join(homedir(), ".codex");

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

// ---- Codex --------------------------------------------------------------------------------

const BEGIN = "<!-- hwt:begin (managed by `hwt install codex`; edits here are overwritten) -->";
const END = "<!-- hwt:end -->";

export function codexBlock(lang: Lang): string {
  const self = selfCommand();
  const body =
    lang === "ko"
      ? `## hwt (워크트리·메인 세션 작업 방식)

- 워크트리는 \`hwt\` 로만 만들고 지운다. \`git worktree add\` 를 직접 쓰지 않는다. 사용법 전체는 \`hwt\` 스킬(\`${join(codexDir(), "skills", "hwt", "SKILL.md")}\`).
- git 레포에서 세션을 시작하면 먼저 \`${self} hook session-start\` 를 실행해 이 세션이 메인 세션인지 작업 세션인지, 장부에 무엇이 있는지 확인하고 그 안내를 따른다(출력이 없으면 hwt 작업 방식이 아닌 레포다).
- 다른 세션이 하는 일은 \`hc read\` 가 아니라 \`hwt peek <worktree|terminal>\` 로 본다: 기본은 대화(메시지와 답)만, 필요할 때만 \`--tools\`·\`--thinking\`·\`--screen\`(입력창의 초안은 빼고 보여 준다).
- 작업 세션은 메인에게 \`hwt tell "[…] …"\` 로만 보내고, \`GIT_DIR\` 등으로 메인 체크아웃의 git 상태를 우회해 고치지 않는다(커밋이 막히면 사용자에게 알린다).
- 지울 때 \`-f\`(변경 버림)·\`-D\`(브랜치 삭제)는 사용자 허락 없이 쓰지 않는다.`
      : `## hwt (worktrees and the main-session workflow)

- Make and remove worktrees only with \`hwt\`, never \`git worktree add\`. Full usage: the \`hwt\` skill (\`${join(codexDir(), "skills", "hwt", "SKILL.md")}\`).
- When a session starts in a git repo, first run \`${self} hook session-start\`: it says whether this session is the main session or a working session and what the ledger holds. Follow it (no output: the repo doesn't use the hwt workflow).
- See what another session is doing with \`hwt peek <worktree|terminal>\`, never \`hc read\`: its conversation by default (messages and answers), \`--tools\`, \`--thinking\` or \`--screen\` only when needed (the screen leaves out the input box, an unsent draft).
- A working session reaches the main only with \`hwt tell "[…] …"\` and never works around the main checkout's git state (\`GIT_DIR\` …); if a commit is blocked, tell the person.
- Don't use \`-f\` (discard changes) or \`-D\` (delete the branch) on removal without the person's permission.`;
  return `${BEGIN}\n${body}\n${END}`;
}

const blockRe = () => new RegExp(`${escape(BEGIN.slice(0, 15))}[\\s\\S]*?${escape(END)}\\n?`);
function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function syncCodexBlock(lang: Lang, dry: boolean): Action {
  const path = join(codexDir(), "AGENTS.md");
  const before = existsSync(path) ? readFileSync(path, "utf8") : null;
  const block = codexBlock(lang) + "\n";
  let after: string;
  if (before === null) after = block;
  else if (blockRe().test(before)) after = before.replace(blockRe(), block);
  else after = before.replace(/\n*$/, "\n\n") + block;
  if (after === before) return { target: "codex", what: "AGENTS.md block", path, change: "unchanged" };
  write(path, after, dry, true);
  return { target: "codex", what: "AGENTS.md block", path, change: before === null ? "create" : "update" };
}

export function removeCodexBlock(dry: boolean): Action {
  const path = join(codexDir(), "AGENTS.md");
  if (!existsSync(path)) return { target: "codex", what: "AGENTS.md block", path, change: "absent" };
  const before = readFileSync(path, "utf8");
  if (!blockRe().test(before)) return { target: "codex", what: "AGENTS.md block", path, change: "absent" };
  const after = before.replace(blockRe(), "").replace(/\n{3,}$/, "\n\n").replace(/\n+$/, "\n");
  write(path, after, dry, true);
  return { target: "codex", what: "AGENTS.md block", path, change: "remove" };
}

export function codexBlockInstalled(): boolean {
  const path = join(codexDir(), "AGENTS.md");
  return existsSync(path) && blockRe().test(readFileSync(path, "utf8"));
}

// ---- Commands -----------------------------------------------------------------------------

function targets(t: string | undefined): ("claude" | "codex")[] {
  if (t === "claude" || t === "codex") return [t];
  if (t === "all") return ["claude", "codex"];
  die(`usage: ${USAGE}`);
}

export function cmdInstall(args: string[]): void {
  const a = parse(args, { opts: ["lang"], flags: ["dry-run"] }, USAGE);
  const lang: Lang = a.opt.lang === "ko" || a.opt.lang === "en" ? a.opt.lang : a.opt.lang ? die("--lang is en or ko") : langFor(null);
  const dry = !!a.flag["dry-run"];
  const actions: Action[] = [];
  for (const t of targets(a.pos[0])) {
    if (t === "claude") {
      actions.push(syncFile("claude", "skill", join(claudeDir(), "skills", "hwt", "SKILL.md"), skillText(lang), dry));
      actions.push(...syncClaudeHooks(dry));
    } else {
      actions.push(syncFile("codex", "skill", join(codexDir(), "skills", "hwt", "SKILL.md"), skillText(lang), dry));
      actions.push(syncCodexBlock(lang, dry));
    }
  }
  printJson({ lang, dry_run: dry, actions }, true);
}

export function cmdUninstall(args: string[]): void {
  const a = parse(args, { flags: ["dry-run"] }, USAGE);
  const dry = !!a.flag["dry-run"];
  const actions: Action[] = [];
  for (const t of targets(a.pos[0])) {
    if (t === "claude") {
      actions.push(removeSkill("claude", join(claudeDir(), "skills", "hwt"), dry));
      actions.push(...removeClaudeHooks(dry));
    } else {
      actions.push(removeSkill("codex", join(codexDir(), "skills", "hwt"), dry));
      actions.push(removeCodexBlock(dry));
    }
  }
  printJson({ dry_run: dry, actions }, true);
}

export { ourSkill };
