// hwt init / doctor / shell-init / hook session-start
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "../args.ts";
import { langFor, localConfigPath, mainConfig, mergeRepoConfigs, repoConfigFiles, userConfigPath, worktreesRoot, type RepoConfig } from "../config.ts";
import { currentBranch, gitOut, samePath, toplevel } from "../git.ts";
import { childKey, isGit, NOT_GIT, projectRoot } from "../project.ts";
import * as herdr from "../herdr.ts";
import { readLedger, stateDir, unackedInbox } from "../ledger.ts";
import { messages, selfCommand } from "../messages.ts";
import { claimMain, isMainSessionRepo, mainId, owns } from "../session.ts";
import { basename, die, has, printJson, run, runOut, warn } from "../util.ts";
import { liveDaemon, serviceInstalled } from "../daemon.ts";
import { hookPreToolUse } from "./peek.ts";
import { claudeDir, claudeHooksMissing, ourSkill } from "./install.ts";
import { shownNotes } from "./session.ts";
import { ledgerDrift } from "../drift.ts";

const INIT_USAGE = "hwt init [--local] [--main-session] [--setup CMD] [--lang en|ko] [--force]";

/**
 * Lockfiles in the repo root, one group per ecosystem, first match wins inside a group. A group counts only
 * when its manifest is there too: a stray package-lock.json in a Go repo is not a JS project.
 */
const SETUP_GROUPS: { manifest?: string; pick: [string, string][] }[] = [
  {
    manifest: "package.json",
    pick: [
      ["pnpm-lock.yaml", "pnpm install"],
      ["bun.lock", "bun install"],
      ["bun.lockb", "bun install"],
      ["yarn.lock", "yarn install"],
      ["package-lock.json", "npm ci"],
    ],
  },
  { pick: [["uv.lock", "uv sync"], ["poetry.lock", "poetry install"]] },
  { pick: [["Gemfile.lock", "bundle install"]] },
  { pick: [["go.sum", "go mod download"]] },
];

/** A setup command guessed from the lockfiles in the repo root: every ecosystem's, joined with &&. */
export function guessSetup(has: (file: string) => boolean): { setup: string; from: string[] } | undefined {
  const found = SETUP_GROUPS.filter((g) => !g.manifest || has(g.manifest))
    .map((g) => g.pick.find(([f]) => has(f)))
    .filter((p): p is [string, string] => !!p);
  if (!found.length) return undefined;
  return { setup: found.map(([, c]) => c).join(" && "), from: found.map(([f]) => f) };
}

export function cmdInit(args: string[]): void {
  const a = parse(args, { opts: ["setup", "lang"], flags: ["local", "main-session", "force"] }, INIT_USAGE);
  const main = projectRoot();
  if (!samePath(toplevel(), main)) die("run hwt init in the main checkout");
  // --local: the personal file, outside every checkout, so it is never committed.
  const local = a.flag.local === true;
  const f = local ? localConfigPath(main)! : join(main, ".hwt.json");
  if (existsSync(f) && !a.flag.force) die(`${f} exists (pass --force to rewrite it)`);
  const cfg: RepoConfig = { version: 1 };
  const guess = a.opt.setup === undefined ? guessSetup((f) => existsSync(join(main, f))) : undefined;
  const setup = a.opt.setup ?? guess?.setup;
  if (setup) cfg.setup = setup;
  if (guess) warn(`setup: ${guess.setup} (from ${guess.from.join(", ")}); change it in ${f} if that's wrong`);
  if (a.flag["main-session"]) {
    cfg.mainSession = true;
    // A committed .hwt.json is a merge-line setting a PR can change; the personal file is not in any PR.
    cfg.mergeApproval = { paths: local ? [".github/workflows/**"] : [".github/workflows/**", ".hwt.json"], maxLines: 400 };
  }
  if (a.opt.lang) {
    if (a.opt.lang !== "en" && a.opt.lang !== "ko") die("--lang is en or ko");
    cfg.lang = a.opt.lang;
  }
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(cfg, null, 2) + "\n");
  printJson({ written: f, config: cfg });
}

interface Check {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}

function version(cmd: string[]): string | null {
  return runOut(cmd)?.split("\n")[0]?.trim() ?? null;
}

export function cmdDoctor(): void {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, required: boolean, detail: string) => checks.push({ name, ok, required, detail });

  const gv = version(["git", "--version"]);
  const m = gv?.match(/(\d+)\.(\d+)/);
  const gitOk = !!m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
  add("git", gitOk, true, gv ? `${gv}${gitOk ? "" : " (need 2.38+ for merge-tree --write-tree)"}` : "not found");

  add("herdr-app", has("herdr-app"), true, version(["herdr-app", "--version"]) ?? "not found");
  add("hc", has("hc"), true, version(["hc", "--version"]) ?? "not found");
  add("herdr running", herdr.herdrUp(), false, herdr.herdrUp() ? "window reachable" : "not running: hwt new needs it (or --no-space)");

  if (has("gh")) {
    const auth = run(["gh", "auth", "status"]).ok;
    add("gh", auth, false, auth ? "logged in: merge line checks PRs and CI" : "not logged in: merge line skips PR and CI checks");
  } else add("gh", false, false, "not found: merge line skips PR and CI checks, status --prs is empty");

  for (const agent of ["claude", "codex"]) {
    add(agent, has(agent), false, has(agent) ? (version([agent, "--version"]) ?? "found") : "not found");
  }
  add("worktrees root", true, false, worktreesRoot());
  {
    const skill = join(claudeDir(), "skills", "hwt", "SKILL.md");
    const missing = claudeHooksMissing();
    const ok = ourSkill(skill) && !missing.length;
    add("claude integration", ok, false, ok
      ? `skill, SessionStart and PreToolUse hooks in ${claudeDir()}`
      : `${ourSkill(skill) ? "" : "no hwt skill; "}${missing.map((m) => `no ${m}; `).join("")}run: hwt install claude`);
  }
  {
    const d = liveDaemon();
    const svc = process.platform === "darwin" && serviceInstalled();
    add("merge-line daemon", true, false, d
      ? `running (pid ${d.pid}${svc ? ", launchd" : ""})`
      : svc ? "installed in launchd but not running: see hwt line daemon status" : "off: a main runs hwt line run, or start one with hwt line daemon install");
  }
  add("user config", true, false, existsSync(userConfigPath()) ? userConfigPath() : `${userConfigPath()} (none, defaults)`);

  if (!isGit(process.cwd())) add("repo config", true, false, NOT_GIT);
  else {
    const main = projectRoot();
    const paths = [join(main, ".hwt.json"), localConfigPath(main)].filter((p): p is string => !!p);
    const bad: string[] = [];
    for (const p of paths) {
      if (!existsSync(p)) continue;
      try {
        JSON.parse(readFileSync(p, "utf8"));
      } catch (e) {
        bad.push(`${p}: ${e}`);
      }
    }
    const files = repoConfigFiles(main);
    const c = mergeRepoConfigs(files);
    // Which file each top-level key comes from: the last one that has it.
    const from = new Map<string, string>();
    for (const file of files) for (const k of Object.keys(file.config)) from.set(k, file.label);
    const keys = files.map((file) => {
      const mine = [...from].filter(([, l]) => l === file.label).map(([k]) => k);
      return `${file.label}: ${mine.length ? mine.join(", ") : "(all overridden)"}`;
    });
    const ok = !bad.length;
    let detail = files.length
      ? `${c.mainSession ? "main-session workflow" : "worktrees only"}${c.setup ? `, setup: ${c.setup}` : ""}; read ${files.map((file) => file.path).join(", ")}; keys from ${keys.join("; ")}`
      : "none (defaults; hwt init writes .hwt.json to commit, hwt init --local a personal one)";
    if (bad.length) detail = `${bad.join("; ")}${files.length ? `; ${detail}` : ""}`;
    add("repo config", ok, false, detail);
    try {
      const l = readLedger(main);
      add("ledger", true, false, `${stateDir(main, false)}: ${Object.keys(l.worktrees).length} worktrees, ${(l.tasks ?? []).length} tasks, ${unackedInbox(main).length} unread`);
    } catch (e) {
      add("ledger", false, false, String(e));
    }
  }
  const ok = checks.every((c) => c.ok || !c.required);
  printJson({ ok, checks }, true);
  if (!ok) process.exitCode = 1;
}

/**
 * hwt shell-init zsh|bash|fish: a wrapper so `hwt rm` run from inside the removed checkout leaves you in
 * the main checkout instead of a deleted folder. eval "$(hwt shell-init zsh)" in your shell's rc file.
 */
export function cmdShellInit(args: string[]): void {
  const shell = args[0] ?? basename(process.env.SHELL ?? "zsh");
  const bin = selfCommand();
  const posix = `hwt() {
  local main
  main=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && main=\${main%/.git}
  command ${bin} "$@"
  local rc=$?
  [ -d "$PWD" ] || cd "\${main:-$HOME}"
  return $rc
}
`;
  const fish = `function hwt
  set -l main (git rev-parse --path-format=absolute --git-common-dir 2>/dev/null | string replace -r '/\\.git$' '')
  command ${bin} $argv
  set -l rc $status
  test -d "$PWD"; or cd (test -n "$main"; and echo $main; or echo $HOME)
  return $rc
end
`;
  if (shell === "zsh" || shell === "bash" || shell === "sh") process.stdout.write(posix);
  else if (shell === "fish") process.stdout.write(fish);
  else die("usage: hwt shell-init zsh|bash|fish");
}

/**
 * Claude Code puts at most 10,000 characters of a hook's output into the session; past that it saves the output
 * to a file and shows only the first 2,000 (https://code.claude.com/docs/en/hooks). The briefing stays under this,
 * with some room to spare.
 */
export const BRIEF_MAX = 9000;
const NOTE_MAX = 400;
/**
 * Besides every --keep note, the briefing carries only this many of the newest others: the rest are read when
 * needed (hwt note ls [--grep]).
 */
export const BRIEF_NOTES = 5;
/** A --keep note is cut only past this (they all go in, so one very long one can't crowd out the rest). */
const KEEP_MAX = 1000;

const cut = <T extends string | null | undefined>(t: T, max = 200): T =>
  (t && t.length > max ? `${t.slice(0, max)}… (hwt status --full)` : t) as T;

/**
 * The main's briefing under BRIEF_MAX: the ledger summary first, notes last (a cut preview still shows what is
 * running). Every --keep note goes in (cut at KEEP_MAX); to make room the summary's lists lose their last items
 * (counted in <list>_omitted). Then the other notes, newest first, while they fit; the rest are counted in
 * notes_omitted. Only if the --keep notes alone overflow are they cut shorter, and as a last resort the oldest
 * counted in keep_omitted (hwt note --keep warns long before that: KEEP_BUDGET).
 */
export function fitBrief(
  intro: string, base: Record<string, unknown>, notes: { text: string; keep?: boolean; at: string }[],
): Record<string, unknown> {
  const size = (b: object) => intro.length + 1 + JSON.stringify(b).length + 1;
  const b: Record<string, unknown> = { ...base };
  const lists = ["inbox_unacked", "worktrees", "tasks", "merges"].filter((k) => Array.isArray(b[k]));
  const trimmed: Record<string, number> = {};
  const clip = (t: string, max: number) => (t.length > max ? `${t.slice(0, max)}… (hwt note ls)` : t);
  const keepNotes = notes.filter((n) => n.keep);
  let keep = keepNotes.map((n) => clip(n.text, KEEP_MAX));
  const others = notes.filter((n) => !n.keep);
  // Many notes usually means old decisions left standing next to the ones that changed them.
  const review = notes.length > 30 ? `${notes.length} notes: drop the ones no longer true (hwt note --drop <n>)` : "";
  const notesHint = (left: number) =>
    [
      left ? `${left} older notes are not here: read them when needed (hwt note ls --all, hwt note ls --grep WORD), before acting on a branch, task or PR they may be about` : "",
      review,
    ].filter(Boolean).join("; ");
  // Room for the notes keys and hints below, at their longest (every other note left out).
  const reserve = JSON.stringify({ notes_omitted: others.length, notes_hint: notesHint(others.length), hint: "" }).length + 40;
  const over = () => size({ ...b, notes: keep }) + reserve > BRIEF_MAX;
  // The summary's lists give way first, longest list first.
  while (over()) {
    const k = lists.filter((x) => (b[x] as unknown[]).length).sort((x, y) => JSON.stringify(b[y]).length - JSON.stringify(b[x]).length)[0];
    if (!k) break;
    b[k] = (b[k] as unknown[]).slice(0, -1);
    // The counts and the hint count toward the size too.
    trimmed[k] = (trimmed[k] ?? 0) + 1;
    b[`${k}_omitted`] = trimmed[k];
    b.hint = "the briefing is cut to fit: hwt status shows everything";
  }
  // Lists trimmed to the bone and the --keep notes still overflow: cut them shorter, then the oldest give way.
  if (over()) keep = keepNotes.map((n) => clip(n.text, 300));
  while (over() && keep.length) {
    keep = keep.slice(1);
    b.keep_omitted = ((b.keep_omitted as number | undefined) ?? 0) + 1;
  }
  const rest = others.slice(-BRIEF_NOTES).reverse().map((n) => clip(n.text, NOTE_MAX));
  const out = (k: number) => {
    const left = others.length - k;
    const hint = notesHint(left);
    return {
      ...b,
      ...(left ? { notes_omitted: left } : {}),
      ...(hint ? { notes_hint: hint } : {}),
      notes: [...keep, ...rest.slice(0, k)],
    };
  };
  let k = rest.length;
  if (size(out(k)) > BRIEF_MAX) {
    // The most that fit, found by bisection (each note's size varies).
    let lo = 0, hi = k;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(out(mid)) <= BRIEF_MAX) lo = mid;
      else hi = mid - 1;
    }
    k = lo;
  }
  return out(k);
}

/**
 * hwt hook session-start: for an agent's session-start hook (Claude Code passes {cwd, session_id} on stdin). In
 * a repo whose main checkout has "mainSession": true, it tells the starting session its role and what of the
 * ledger is its own; a session in the main checkout (or in a worktree it claimed) is claimed as a main.
 * Prints nothing anywhere else, and never fails the session start.
 */
export async function cmdHook(args: string[]): Promise<void> {
  if (args[0] === "pre-tool-use") return hookPreToolUse();
  if (args[0] !== "session-start") die("usage: hwt hook session-start|pre-tool-use");
  try {
    let cwd = process.cwd();
    let session = "";
    if (!process.stdin.isTTY) {
      const input = await Bun.stdin.text();
      try {
        const v = JSON.parse(input);
        if (typeof v?.cwd === "string" && existsSync(v.cwd)) cwd = v.cwd;
        if (typeof v?.session_id === "string") session = v.session_id;
      } catch {}
    }
    process.chdir(cwd);
    // Outside a git repo (a plain folder) hwt has nothing to say: stay silent.
    if (!isGit(cwd) || !toplevel()) return;
    const main = projectRoot();
    if (!isMainSessionRepo(main)) return;
    const m = messages(langFor(main));
    const self = selfCommand();
    const id = session || mainId();
    const key = childKey(main);
    if (!key) {
      // Every session that isn't a child is a main; there can be several, each with its own children.
      const claimed = !!id;
      if (claimed) claimMain(main, id);
      const l = readLedger(main);
      const mine = (o: string | null | undefined) => owns(id, o);
      const others = Object.keys(l.mains).filter((x) => x !== id).length;
      const shown = shownNotes(l, { all: true, me: id });
      const drift = ledgerDrift(l, id);
      const intro = m.sessionStartMain(basename(main), claimed);
      const brief = fitBrief(intro, {
        me: id || null,
        other_mains: others,
        // First, so a cut preview shows it: records that no longer match git or GitHub, each with its fix.
        ...(drift.length ? { ledger_drift: drift.slice(0, 15), ...(drift.length > 15 ? { ledger_drift_more: drift.length - 15 } : {}) } : {}),
        tasks: (l.tasks ?? [])
          .filter((t) => ["queued", "decided", "running"].includes(t.state) && mine(t.owner))
          .map(({ id, title, state, decision, branch }) => ({ id, title: cut(title), state, decision: cut(decision), branch })),
        merges: (l.merges ?? [])
          .filter((x) => !["done", "failed", "dropped"].includes(x.state) && mine(l.worktrees[x.branch]?.owner))
          .map(({ id, branch, pr, state }) => ({ id, branch, pr, state })),
        inbox_unacked: unackedInbox(main)
          .filter((x) => (x.to ? x.to === id || !id : mine(l.worktrees[x.branch]?.owner)))
          .map(({ id, text }) => ({ id, text: text.slice(0, 200) })),
        worktrees: Object.entries(l.worktrees)
          .filter(([, w]) => w.state === "active" && mine(w.owner))
          .map(([b, w]) => ({ branch: b, title: w.title ?? null, session: w.session })),
      }, shown.notes.map((n) => (n.from_worktree ? { ...n, text: `(via ${n.from_worktree}) ${n.text}` } : n)));
      process.stdout.write(`${intro}\n${JSON.stringify(brief)}\n`);
    } else {
      process.stdout.write(m.sessionStartWorker(basename(main), basename(toplevel()!), currentBranch(), self) + "\n");
    }
  } catch {
    // Never fail a session start.
  }
}

