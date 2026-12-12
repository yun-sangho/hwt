// Settings, in three layers: built-in defaults < user config (~/.config/hwt/config.json) < repo (.hwt.json).
// Environment variables win over all of them (HWT_ROOT, HWT_AGENT, HWT_LANG).
import type { DeployConfig } from "./deploy.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
  /**
   * The built-in deploy check (deploy.ts): the push runs on every merged commit (of the listed workflows, or of
   * every workflow) must finish with success; a finished run is a finished deploy. Runs before verify when both are set.
   */
  deploy?: DeployConfig;
  /** Seconds the deploy check may take. Default 1800. */
  verifyTimeout?: number;
  /**
   * Seconds the working session has for its post-deploy check (an item with verify or post_deploy) before its
   * main hears [check overdue]. Nothing is cleaned up on a timeout. Default 7200.
   */
  checkTimeout?: number;
  /** The repo's gc, run in the main checkout after the worktree is removed (sh -c). */
  gc?: string;
  /** Remove the worktree, its agent and its branches after a verified merge. Default true. */
  cleanup?: boolean;
  /**
   * Seconds an item waits while its worktree has uncommitted changes or unpushed commits (the working session is
   * likely still at it) before it goes back. It never merges like that. 0: back at once. Default 300.
   */
  dirtyGrace?: number;
  /**
   * Seconds cleanup waits for a live working session's answer to [cleanup check] (hwt cleanup --ok | --keep) before
   * removing its worktree (the merge line's cleanup, and hwt rm --kill-agents). No answer by then: removed after
   * the usual checks, unless the session is working (then held). 0: never asks. Default 300.
   */
  cleanupAsk?: number;
  /**
   * Patterns of check names ("*" and "?" match any characters, "/" included) (a check's name, or a status's context) the runner leaves out of a PR's CI:
   * a bot check that is not required and never finishes. A check re-run on the same commit counts by its latest run.
   */
  ignoreChecks?: string[];
  /** Times the runner brings a PR up to date with its base before returning it. Default 3. */
  maxUpdates?: number;
  /**
   * Bring a PR that is only behind its base (no conflict) up to date before merging it (gh pr update-branch, which
   * runs its CI again), one at a time when its turn comes. Default false: it merges as it is, and is updated only
   * when GitHub requires branches up to date (branch protection), which saves the CI run.
   */
  updateBehind?: boolean;
  /**
   * A PR with no CI checks reported waits instead of merging. Default: true when the repo has
   * .github/workflows (right after a push, GitHub shows no checks until CI starts).
   */
  requireChecks?: boolean;
  /**
   * Merge every ready PR first, then run one deploy check for them all (true, or the most to merge at once).
   * A PR that is only behind its base (no conflict, and GitHub doesn't require it up to date) merges without an
   * update. The check gets the newest merge in HWT_MQ_SHA/_PR/_ID/_BRANCH and all of them, oldest first, in
   * HWT_MQ_SHAS/_PRS/_IDS/_BRANCHES. Failed: every PR in the batch is failed. Default false (one at a time).
   */
  batch?: boolean | number;
}

export interface MaxActive {
  code?: number;
  light?: number;
}

/** .hwt.json at the repo root. */
export interface RepoConfig {
  version?: number;
  /** Runs once in a checkout `hwt new` creates, before the agent starts. */
  setup?: string;
  /** Main-session workflow: new/rm only from the main checkout, ledger, inbox, merge line. */
  mainSession?: boolean;
  mergeApproval?: MergeApproval;
  mergeLine?: MergeQueueConfig;
  /** The old name of mergeLine, still read when mergeLine isn't there (mergeLine wins when both are; hwt doctor says so). */
  mergeQueue?: MergeQueueConfig;
  /** Default agent command for `hwt new` in this repo. */
  agent?: string;
  /**
   * Most worktrees open at once (what the machine can run side by side: dev servers, tests). hwt new refuses
   * past it unless --over-limit. 0 or unset: no limit. A number counts every worktree; { code, light } counts
   * light ones (hwt new --light: research, docs, marketing — no dev server, no test runs) apart from the rest,
   * each against its own number (a kind left out, or 0: no limit for it).
   */
  maxActive?: number | MaxActive;
  /** Language of the instructions hwt gives agents and of its message tags. */
  lang?: Lang;
  notes?: NotesConfig;
  holds?: HoldsConfig;
}

/** When a hold comes up again for the person (see hold.ts). */
export interface HoldsConfig {
  /** A hold with no date (no --until, or merged/reviewed not yet met) is listed as hold_over after this many days. 0: never. Default 7. */
  askAfterDays?: number;
}

/** What hwt status shows of the notes. Notes are never deleted for this: hidden ones are counted. */
export interface NotesConfig {
  /** Notes older than this many days are left out of status (not --keep ones, nor ones holding a live merge). 0: never. Default 14. */
  hideAfterDays?: number;
}

/** ~/.config/hwt/config.json */
export interface UserConfig {
  /** Where checkouts go: <root>/<repo>/<branch slug>. Default: Herdr's worktrees.directory, else ~/.herdr/worktrees. */
  root?: string;
  agent?: string;
  lang?: Lang;
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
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

/** A .hwt.json as hwt uses it: the old mergeQueue key stands in for mergeLine when mergeLine isn't there. */
export function repoConfig(raw: RepoConfig | null): RepoConfig {
  if (!raw) return {};
  if (raw.mergeLine === undefined && raw.mergeQueue !== undefined) return { ...raw, mergeLine: raw.mergeQueue };
  return raw;
}

/** The main checkout's .hwt.json. Only this copy decides mainSession and mergeApproval. */
export function mainConfig(main: string): RepoConfig {
  return repoConfig(readJson<RepoConfig>(join(main, ".hwt.json")));
}

/** A checkout's own .hwt.json if it has one, else the main checkout's (for setup). */
export function checkoutConfig(wt: string, main: string): RepoConfig {
  const own = readJson<RepoConfig>(join(wt, ".hwt.json"));
  return own ? repoConfig(own) : mainConfig(main);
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

/**
 * The limit a new worktree of this kind is held to: its number, which .hwt.json key set it, and whether an open
 * worktree counts against it. null: no limit for this kind.
 */
export function activeLimit(
  m: RepoConfig["maxActive"],
  light: boolean,
): { max: number; key: string; split: boolean; counts: (w: { light?: boolean }) => boolean } | null {
  if (typeof m === "number") return m > 0 ? { max: m, key: "maxActive", split: false, counts: () => true } : null;
  if (!m || typeof m !== "object") return null;
  const max = (light ? m.light : m.code) ?? 0;
  if (!(max > 0)) return null;
  return { max, key: `maxActive.${light ? "light" : "code"}`, split: true, counts: (w) => !!w.light === light };
}
