// Settings, in layers: built-in defaults < user config (~/.config/hwt/config.json) < repo (.hwt.json, committed)
// < personal repo config (<git common dir>/hwt/config.json, never committed). The two repo files merge key by key
// at the top level. Environment variables win over all of them (HWT_ROOT, HWT_AGENT, HWT_LANG).
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { gitCommonDir } from "./git.ts";
import { expandHome, warn } from "./util.ts";

export type Lang = "en" | "ko";

export interface MergeApproval {
  /** Globs (Bun.Glob): touching any of these needs the user's yes before merging. */
  paths?: string[];
  /** More changed lines than this needs the user's yes. 0 or unset: no limit. */
  maxLines?: number;
  /**
   * Globs (Bun.Glob) of files whose lines don't count toward maxLines: tests, snapshots, lockfiles. A glob
   * without "/" also matches a file's name in any folder ("*.lock"). paths still applies to these files.
   */
  ignore?: string[];
}

/** How `hwt line run` merges, checks the deploy and cleans up. */
export interface MergeQueueConfig {
  /** gh pr merge method. Default "squash". */
  method?: "squash" | "merge" | "rebase";
  /** Branch PRs merge into, when a PR doesn't say. Default: origin's HEAD, else the main checkout's branch. */
  base?: string;
  /** Deploy check run in the main checkout after the merge (sh -c). Exit 0 = passed. Env: HWT_MQ_ID, _BRANCH, _PR, _SHA. */
  verify?: string;
  /** Seconds the deploy check may take. Default 1800. */
  verifyTimeout?: number;
  /** The repo's gc, run in the main checkout after the worktree is removed (sh -c). */
  gc?: string;
  /** Remove the worktree, its agent and its branches after a verified merge. Default true. */
  cleanup?: boolean;
  /**
   * Seconds an item waits while its worktree has uncommitted changes or unpushed commits (the working session is
   * likely still at it) before it goes back. It never merges like that. 0: back at once. Default 300.
   */
  dirtyGrace?: number;
  /** Times the runner brings a PR up to date with its base before returning it. Default 3. */
  maxUpdates?: number;
  /**
   * Merge every ready PR first, then run one deploy check for them all (true, or the most to merge at once).
   * The check gets the newest merge in HWT_MQ_SHA/_PR/_ID/_BRANCH and all of them, oldest first, in
   * HWT_MQ_SHAS/_PRS/_IDS/_BRANCHES. Failed: every PR in the batch is failed. Default false (one at a time).
   */
  batch?: boolean | number;
}

/** .hwt.json at the repo root, or the personal <git common dir>/hwt/config.json. */
export interface RepoConfig {
  version?: number;
  /** Runs once in a checkout `hwt new` creates, before the agent starts. */
  setup?: string;
  /** Main-session workflow: new/rm only from the main checkout, ledger, inbox, merge line. */
  mainSession?: boolean;
  mergeApproval?: MergeApproval;
  mergeLine?: MergeQueueConfig;
  /** Default agent command for `hwt new` in this repo. */
  agent?: string;
  /**
   * Most worktrees open at once (what the machine can run side by side: dev servers, tests). hwt new refuses
   * past it unless --over-limit. 0 or unset: no limit. Counts every worktree. (An old { code, light } is read
   * as its code, with a warning: see activeLimit.)
   */
  maxActive?: number;
  /** Language of the instructions hwt gives agents and of its message tags. */
  lang?: Lang;
}

/** ~/.config/hwt/config.json */
export interface UserConfig {
  /** Where checkouts go: <root>/<repo>/<branch slug>. Default: Herdr's worktrees.directory, else ~/.herdr/worktrees. */
  root?: string;
  agent?: string;
  lang?: Lang;
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) {
    // existsSync follows links: a link whose target is gone is there, but can't be read.
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) warn(`can't read ${path}: broken link`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    warn(`can't read ${path}`);
    return null;
  }
}

export function userConfigPath(): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "hwt", "config.json");
}

export function userConfig(): UserConfig {
  return readJson<UserConfig>(userConfigPath()) ?? {};
}

/** Settings hwt no longer reads ("group.key"), and why. */
const REMOVED_KEYS: Record<string, string> = {
  "notes.hideAfterDays": "notes are no longer hidden; the briefing carries the --keep notes and the newest others (hwt note --drop <n> the ones no longer true)",
  "holds.askAfterDays": "a hold lasts until hwt hold --release or hwt rm --release-hold",
};

/** mergeLine settings hwt no longer reads, and what to do instead. */
const REMOVED_LINE_KEYS: Record<string, string> = {
  deploy: 'the built-in deploy check is gone: use a mergeLine.verify script (README "Deploy check")',
  requireChecks: "a PR with no CI checks reported waits when a workflow in .github/workflows runs for PRs",
  ignoreChecks: "every check counts",
  updateBehind: "a PR that is only behind merges as it is, updated only when GitHub requires it",
  cleanupAsk: "cleanup no longer asks the working session ([cleanup check]); a worktree whose agent session is still open stays, and the main asks the person",
  checkTimeout: "the line no longer waits for post-deploy checks: [merged] lists them to the main",
};

/** Files already warned about, so each warns once per process. */
const warned = new Set<string>();

/** Warns once per process per file about settings in it that are no longer read. <label> names the file. */
function warnRemovedKeys(raw: Record<string, unknown> | null, path: string, label: string): void {
  if (!raw || warned.has(path)) return;
  warned.add(path);
  for (const k of Object.keys(REMOVED_KEYS)) {
    const [g, key] = k.split(".") as [string, string];
    const v = raw[g];
    if (!!v && typeof v === "object" && key in v) warn(`${label} ${k} is no longer read: ${REMOVED_KEYS[k]}. Remove it`);
  }
  // The merge line's settings were "mergeQueue" before: unread, a repo would merge with none of them.
  if ("mergeQueue" in raw) warn(`${label} mergeQueue is no longer read: rename it to mergeLine`);
  const line = raw.mergeLine;
  if (!line || typeof line !== "object") return;
  for (const k of Object.keys(REMOVED_LINE_KEYS)) {
    if (k in line) warn(`${label} mergeLine.${k} is no longer read: ${REMOVED_LINE_KEYS[k]}. Remove it`);
  }
}

const commonDirs = new Map<string, string | null>();

/** The personal repo config: <git common dir>/hwt/config.json, next to the ledger and outside every checkout. */
export function localConfigPath(main: string): string | null {
  if (!commonDirs.has(main)) commonDirs.set(main, gitCommonDir(main));
  const common = commonDirs.get(main);
  return common ? join(common, "hwt", "config.json") : null;
}

/** One repo config file hwt read. */
export interface RepoConfigFile {
  path: string;
  /** How warnings and doctor name it: relative to the main checkout when inside it. */
  label: string;
  config: RepoConfig;
}

/** The repo config files that exist, committed .hwt.json first, then the personal file that overrides it. */
export function repoConfigFiles(main: string): RepoConfigFile[] {
  const paths = [join(main, ".hwt.json"), localConfigPath(main)].filter((p): p is string => !!p);
  const files: RepoConfigFile[] = [];
  for (const path of paths) {
    const rel = relative(main, path);
    const label = rel.startsWith("..") ? path : rel;
    const raw = readJson<RepoConfig>(path);
    warnRemovedKeys(raw as Record<string, unknown> | null, path, label);
    if (raw) files.push({ path, label, config: raw });
  }
  return files;
}

/** Later files win, whole top-level keys at a time (a personal mergeLine replaces the committed one). */
export function mergeRepoConfigs(files: RepoConfigFile[]): RepoConfig {
  return Object.assign({}, ...files.map((f) => f.config)) as RepoConfig;
}

/** The repo's settings: the main checkout's .hwt.json under the personal file. Only these decide mainSession and mergeApproval. */
export function mainConfig(main: string): RepoConfig {
  return mergeRepoConfigs(repoConfigFiles(main));
}

/**
 * For setup: a checkout's own .hwt.json if it has one (its branch may change setup), else the main checkout's;
 * the personal file overrides either, since it is the person's for every checkout of the repo.
 */
export function checkoutConfig(wt: string, main: string): RepoConfig {
  const own = readJson<RepoConfig>(join(wt, ".hwt.json"));
  if (!own) return mainConfig(main);
  const local = repoConfigFiles(main).filter((f) => f.path !== join(main, ".hwt.json"));
  return mergeRepoConfigs([{ path: join(wt, ".hwt.json"), label: ".hwt.json", config: own }, ...local]);
}

/** Herdr's own New worktree destination, so hwt checkouts land next to the ones made in the app. */
function herdrWorktreesDir(): string | null {
  const home = process.env.HERDR_APP_HOME || join(homedir(), ".config", "herdr-app");
  const s = readJson<{ worktrees?: { directory?: string } }>(join(home, "settings.json"));
  return s?.worktrees?.directory ?? null;
}

export function worktreesRoot(): string {
  return expandHome(process.env.HWT_ROOT || userConfig().root || herdrWorktreesDir() || "~/.herdr/worktrees");
}

export function langFor(main: string | null): Lang {
  const l = process.env.HWT_LANG || (main ? mainConfig(main).lang : undefined) || userConfig().lang || "en";
  return l === "ko" ? "ko" : "en";
}

export function defaultAgent(main: string): string {
  return process.env.HWT_AGENT || mainConfig(main).agent || userConfig().agent || "claude";
}

let warnedSplit = false;

/**
 * The most worktrees open at once under .hwt.json maxActive, or null for no limit. The old { code, light } form
 * (light worktrees counted apart) is gone: its code is the limit, for every worktree, and hwt warns once.
 */
export function activeLimit(m: unknown): number | null {
  let max = m;
  if (m && typeof m === "object") {
    max = (m as { code?: unknown }).code;
    if (!warnedSplit) {
      warnedSplit = true;
      warn(`.hwt.json maxActive { code, light }: light worktrees are no longer counted apart; using code (${typeof max === "number" ? max : "none"}) for every worktree. Set "maxActive": <number>`);
    }
  }
  return typeof max === "number" && max > 0 ? max : null;
}
