// Shared by the end-to-end tests: a throwaway git repo per test, the real CLI, and fake herdr-app/hc/gh on PATH
// (test/fake). Each test file calls sandbox() once at its top; dir, repo and env are reset before each test.
import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout } from "bun:test";
import { chmodSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakePr, FakeState } from "./fake/state.ts";


export const CLI = join(import.meta.dir, "..", "src", "cli.ts");
export const FAKE = join(import.meta.dir, "fake");
chmodSync(join(FAKE, "herdr-app"), 0o755);
chmodSync(join(FAKE, "hc"), 0o755);
chmodSync(join(FAKE, "gh"), 0o755);

export let dir: string;
export let repo: string;
export let env: Record<string, string>;

export function sh(cmd: string[], cwd = repo) {
  const p = Bun.spawnSync({ cmd, cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
export function hwt(args: string[], opts: { cwd?: string; env?: Record<string, string>; stdin?: string } = {}) {
  const p = Bun.spawnSync({
    cmd: [process.execPath, CLI, ...args],
    cwd: opts.cwd ?? repo,
    env: { ...env, ...opts.env },
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
export const json = (r: { out: string }) => JSON.parse(r.out);
export const fake = (): FakeState => JSON.parse(readFileSync(env.HWT_FAKE_STATE!, "utf8"));
export const ledger = () => JSON.parse(readFileSync(join(repo, ".git", "hwt", "ledger.json"), "utf8"));
export const config = (c: object) => {
  writeFileSync(join(repo, ".hwt.json"), JSON.stringify(c));
  sh(["git", "add", "-A"]);
  sh(["git", "commit", "-qm", "config"]);
};

// Each test file builds its starting repos once and copies them for every test: a copy is faster than running git.
let templates: string | undefined;
let queueTemplate: { repo: string; origin: string } | undefined;
afterAll(() => {
  if (templates) rmSync(templates, { recursive: true, force: true });
});
const templateDir = () => (templates ??= realpathSync(mkdtempSync(join(tmpdir(), "hwt-template-"))));
/** A repo with one empty commit on main, made once per test file. */
let plainTemplate: string | undefined;
function plainRepo(): string {
  if (!plainTemplate) {
    plainTemplate = join(templateDir(), "repo");
    sh(["git", "init", "-q", "-b", "main", plainTemplate], templateDir());
    sh(["git", "commit", "-q", "--allow-empty", "-m", "init"], plainTemplate);
  }
  return plainTemplate;
}

/** A fresh repo (and HOME, fake state) for every test in the calling file. */
export function sandbox(): void {
  setDefaultTimeout(30_000);
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "hwt-test-")));
    repo = join(dir, "repo");
    env = {
      PATH: `${FAKE}:${process.env.PATH}`,
      HOME: dir,
      HWT_ROOT: join(dir, "wts"),
      HWT_FAKE_STATE: join(dir, "fake.json"),
      XDG_CONFIG_HOME: join(dir, "cfg"),
      XDG_STATE_HOME: join(dir, ".local", "state"),
      HERDR_APP_HOME: join(dir, "herdr"),
      HWT_SELF: "hwt",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
      // No automatic maintenance or gc after each commit, fetch and push: every test's repos are new and small.
      GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "gc.auto", GIT_CONFIG_VALUE_1: "0",
    };
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify({ seq: 100, spaces: [], terminals: [], sent: [], calls: [] }));
    cpSync(plainRepo(), repo, { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
}

// ---- merge queue runner: a bare origin, a main session (t1) that claimed the repo, fake PRs ----------------

export let origin: string;
export const t1 = { env: { HC_TERMINAL_ID: "t1" } };
export const setFake = (f: (s: FakeState) => void) => {
  const s = fake();
  f(s);
  writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
};
export const pr = (n: number, head: string, checks: FakePr["checks"] = "pass") =>
  setFake((s) => {
    s.prs = { ...s.prs, [n]: { head, base: "main", state: "OPEN", checks } };
  });
export const checks = (n: number, c: FakePr["checks"]) => setFake((s) => void (s.prs![n]!.checks = c));
/** The main approves the change a line add queued (hwt line approve, no --why). */
export const approve = (add: { out: string }) => hwt(["line", "approve", json(add).merge], t1);
/**
 * A worktree owned by t1 with one pushed commit and a PR, in line. Its main approves the change ahead (hwt line
 * approve, no --why), unless ask: a change under mergeApproval isn't approved that way, so the line asks about it.
 */
export const work = (branch: string, n: number, file = branch.replace("/", "-"), body = "x\n", o: { ask?: boolean } = {}) => {
  const wt = json(hwt(["new", branch, "--no-space"], t1)).path;
  writeFileSync(join(wt, file), body);
  sh(["git", "add", "."], wt);
  sh(["git", "commit", "-qm", branch], wt);
  sh(["git", "push", "-q", "-u", "origin", branch], wt);
  pr(n, branch);
  const add = hwt(["line", "add", "--pr", String(n)], { cwd: wt });
  expect(add.code).toBe(0);
  if (!o.ask) approve(add);
  return wt;
};
export const originMain = (f: string) => sh(["git", "-C", origin, "show", `main:${f}`]);
export const originBranch = (branch: string) => sh(["git", "-C", origin, "rev-parse", "--verify", "-q", branch]);
export const run = (...a: string[]) => json(hwt(["line", "run", ...a], t1));
export const item = (branch: string) => ledger().merges.filter((m: { branch: string; state: string }) => m.branch === branch && m.state !== "dropped").at(-1);
export const completeNativeMerge = (n: number, branch: string) => {
  const sha = originBranch(branch).out.trim();
  const base = fake().prs![n]!.base;
  expect(sh(["git", "-C", origin, "update-ref", `refs/heads/${base}`, sha]).code).toBe(0);
  setFake((s) => Object.assign(s.prs![n]!, { state: "MERGED", sha }));
  return sha;
};

/** The queue repo and its origin, made once per test file. Only origin's path in .git/config differs between copies. */
function queueRepos(): { repo: string; origin: string } {
  if (!queueTemplate) {
    const t = { repo: join(templateDir(), "queue"), origin: join(templateDir(), "origin.git") };
    cpSync(plainRepo(), t.repo, { recursive: true });
    sh(["git", "init", "-q", "--bare", "-b", "main", t.origin], templateDir());
    sh(["git", "remote", "add", "origin", t.origin], t.repo);
    writeFileSync(join(t.repo, ".hwt.json"), JSON.stringify({ mainSession: true, mergeApproval: { paths: ["db/**"] } }));
    sh(["git", "add", "-A"], t.repo);
    sh(["git", "commit", "-qm", "config"], t.repo);
    sh(["git", "push", "-q", "-u", "origin", "main"], t.repo);
    sh(["git", "remote", "set-head", "origin", "main"], t.repo);
    queueTemplate = t;
  }
  return queueTemplate;
}

/** The merge queue runner's repo: origin, a config that asks the person about db/**, and t1 as its main. */
export function queueRepo(): void {
  beforeEach(() => {
    const t = queueRepos();
    origin = join(dir, "origin.git");
    rmSync(repo, { recursive: true, force: true });
    cpSync(t.repo, repo, { recursive: true });
    cpSync(t.origin, origin, { recursive: true });
    const gitConfig = join(repo, ".git", "config");
    writeFileSync(gitConfig, readFileSync(gitConfig, "utf8").replaceAll(t.origin, origin));
    env.HWT_FAKE_ORIGIN = origin;
    setFake((s) => s.terminals.push({ address: "t1", name: null, agent: "claude-code", status: "done", state: "live", cwd: repo, labels: {}, parent: null, created_ms: 1 }));
    hwt(["claim"], t1);
  });
}
