// End-to-end: a worktree the merge line's cleanup keeps (on hold, still talking) — its live session hears its PR
// merged; and hwt status says whether the person talked with a held session since the hold (talk_since_hold).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeState } from "./fake/state.ts";

setDefaultTimeout(30_000);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const FAKE = join(import.meta.dir, "fake");
for (const f of ["herdr-app", "hc", "gh"]) chmodSync(join(FAKE, f), 0o755);

let dir: string;
let repo: string;
let origin: string;
let env: Record<string, string>;

const sh = (cmd: string[], cwd = repo) => {
  const p = Bun.spawnSync({ cmd, cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const hwt = (args: string[], o: { cwd?: string; env?: Record<string, string> } = {}) => {
  const p = Bun.spawnSync({ cmd: [process.execPath, CLI, ...args], cwd: o.cwd ?? repo, env: { ...env, ...o.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const json = (r: { out: string }) => JSON.parse(r.out);
const fake = (): FakeState => JSON.parse(readFileSync(env.HWT_FAKE_STATE!, "utf8"));
const setFake = (f: (s: FakeState) => void) => {
  const s = fake();
  f(s);
  writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
};
const ledger = () => JSON.parse(readFileSync(join(repo, ".git", "hwt", "ledger.json"), "utf8"));
const inbox = () => readFileSync(join(repo, ".git", "hwt", "inbox.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
const t1 = { env: { HC_TERMINAL_ID: "t1" } };
const tw = (address: string, status: string, turn: number) =>
  setFake((s) => Object.assign(s.terminals.find((t) => t.address === address)!, { status, turn }));
const sentTo = (address: string) => fake().sent.filter((x) => x.to === address).map((x) => x.text);

/** A worktree owned by t1 with its agent terminal (address, idle at turn 3), one pushed commit and PR n in line. */
function work(branch: string, n: number, address: string, hold?: string): string {
  const wt = json(hwt(["new", branch, "--no-space", ...(hold ? ["--hold", hold] : [])], t1)).path;
  writeFileSync(join(wt, branch.replace("/", "-")), "x\n");
  sh(["git", "add", "."], wt);
  sh(["git", "commit", "-qm", branch], wt);
  sh(["git", "push", "-q", "-u", "origin", branch], wt);
  setFake((s) => {
    s.prs = { ...s.prs, [n]: { head: branch, base: "main", state: "OPEN", checks: "pass" } };
    s.terminals.push({ address, name: null, agent: "claude-code", status: "done", state: "live", cwd: wt, labels: {}, parent: null, created_ms: 2, turn: 3 });
  });
  expect(hwt(["line", "add", "--pr", String(n)], { cwd: wt, env: { HC_TERMINAL_ID: address } }).code).toBe(0);
  return wt;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "hwt-kept-")));
  repo = join(dir, "repo");
  origin = join(dir, "origin.git");
  env = {
    PATH: `${FAKE}:${process.env.PATH}`,
    HOME: dir,
    HWT_ROOT: join(dir, "wts"),
    HWT_FAKE_STATE: join(dir, "fake.json"),
    HWT_FAKE_ORIGIN: origin,
    XDG_CONFIG_HOME: join(dir, "cfg"),
    HERDR_APP_HOME: join(dir, "herdr"),
    HWT_SELF: "hwt",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  };
  writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify({ seq: 100, spaces: [], terminals: [], sent: [], calls: [] }));
  sh(["git", "init", "-q", "-b", "main", repo], dir);
  sh(["git", "commit", "-q", "--allow-empty", "-m", "init"]);
  sh(["git", "init", "-q", "--bare", "-b", "main", origin], dir);
  sh(["git", "remote", "add", "origin", origin]);
  // A removed worktree's session isn't asked first here (that is test/cleanup-ask.test.ts).
  writeFileSync(join(repo, ".hwt.json"), JSON.stringify({ mainSession: true, mergeLine: { cleanupAsk: 0 } }));
  sh(["git", "add", "-A"]);
  sh(["git", "commit", "-qm", "config"]);
  sh(["git", "push", "-q", "-u", "origin", "main"]);
  sh(["git", "remote", "set-head", "origin", "main"]);
  setFake((s) => s.terminals.push({ address: "t1", name: null, agent: "claude-code", status: "done", state: "live", cwd: repo, labels: {}, parent: null, created_ms: 1 }));
  hwt(["claim"], t1);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("[merged] to the session of a worktree cleanup keeps", () => {
  test("on hold, still talking: each live session hears it, with the merge commit, also in its log; a removed one doesn't", () => {
    // One at a time: each starts from the main the last one merged into (none goes behind).
    const merged = (b: string) => expect(json(hwt(["line", "run"], t1)).merged).toEqual([b]);
    const held = work("docs/h", 1, "th", "person reviews it");
    merged("docs/h");
    const talked = work("feat/t", 2, "tt");
    tw("tt", "done", 5); // the person talked with it after it queued its PR
    merged("feat/t");
    const gone = work("feat/g", 3, "tg");
    merged("feat/g");
    expect(existsSync(held)).toBe(true);
    expect(existsSync(talked)).toBe(true);
    expect(existsSync(gone)).toBe(false);

    const merges = ledger().merges;
    for (const [address, branch, pr] of [["th", "docs/h", 1], ["tt", "feat/t", 2]] as const) {
      const sha = merges.find((m: { branch: string }) => m.branch === branch).sha as string;
      const text = sentTo(address).find((t) => t.startsWith("[merged]"));
      expect(text).toContain(`PR #${pr}`);
      expect(text).toContain(sha.slice(0, 12));
      expect(text).toContain("git switch -c <new branch> origin/main");
      expect(text).toContain(`More commits on ${branch} don't go into the PR`);
      // In that worktree's own log, not in the main's terminal as a second message.
      const logged = inbox().filter((m) => m.worktree && m.branch === branch && m.text.startsWith("[merged]"));
      expect(logged).toHaveLength(1);
      expect(logged[0].wake).toBe(false);
      const wt = branch === "docs/h" ? held : talked;
      expect(hwt(["inbox", "--log"], { cwd: wt, env: { HC_TERMINAL_ID: address } }).out).toContain("[merged]");
    }
    expect(sentTo("tg").filter((t) => t.startsWith("[merged]"))).toEqual([]);
    // The worker's notice goes to the worker only; what the main hears is unchanged.
    expect(sentTo("t1").filter((t) => t.includes("don't go into the PR"))).toEqual([]);
    expect(inbox().filter((m) => !m.worktree && m.text.includes("don't go into the PR"))).toEqual([]);
    // The notice's turn isn't the person's: counted apart from the main's sends.
    expect(ledger().worktrees["feat/t"].hold_talk).toMatchObject({ terminal: "tt", turn: 5, notified: 1 });
  });

  test("kept on hold, no live session: the worktree stays, says so, and nothing is sent", () => {
    const wt = work("docs/n", 1, "tn", "person reviews it");
    setFake((s) => Object.assign(s.terminals.find((t) => t.address === "tn")!, { state: "exited" }));
    expect(json(hwt(["line", "run"], t1)).merged).toEqual(["docs/n"]);
    expect(existsSync(wt)).toBe(true);
    expect(ledger().worktrees["docs/n"].state).toBe("active");
    expect(ledger().merges.find((m: { branch: string }) => m.branch === "docs/n").why).toContain("on hold");
    expect(sentTo("tn")).toEqual([]);
    expect(inbox().filter((m) => m.worktree && m.text.startsWith("[merged]"))).toEqual([]);
  });

  test("lang ko: [머지 완료]", () => {
    writeFileSync(join(repo, ".hwt.json"), JSON.stringify({ mainSession: true, lang: "ko" }));
    sh(["git", "commit", "-qam", "ko"]);
    sh(["git", "push", "-q", "origin", "main"]);
    work("docs/k", 1, "tk", "사용자가 본다");
    expect(json(hwt(["line", "run"], t1)).merged).toEqual(["docs/k"]);
    const text = sentTo("tk").find((t) => t.startsWith("[머지 완료]"));
    expect(text).toContain("PR #1 가 main 에 머지됐다");
    expect(text).toContain("docs/k 에 더 커밋하면 PR 에 들어가지 않는다");
  });
});

describe("hwt status: talk_since_hold", () => {
  const status = () => json(hwt(["status"], t1)).worktrees.find((w: { branch: string }) => w.branch === "docs/s").ledger;

  test("turns past hwt hold that aren't the main's sends; left out when they can't be read", () => {
    const wt = json(hwt(["new", "docs/s", "--no-space"], t1)).path;
    setFake((s) => s.terminals.push({ address: "ts", name: null, agent: "claude-code", status: "done", state: "live", cwd: wt, labels: {}, parent: null, created_ms: 2, turn: 3 }));
    expect(hwt(["hold", "docs-s", "person decides the scope", "--until", "reviewed"], t1).code).toBe(0);
    expect(ledger().worktrees["docs/s"].hold_mark).toMatchObject({ terminal: "ts", turn: 3, working: false });
    expect(status().talk_since_hold).toEqual({ turns: 0 });
    // The main's own send is not the person's talk.
    expect(hwt(["send", "docs-s", "a question"], t1).code).toBe(0);
    tw("ts", "done", 4);
    expect(status().talk_since_hold).toEqual({ turns: 0 });
    // The person talked with it twice and it works on a third.
    tw("ts", "working", 6);
    expect(status().talk_since_hold).toEqual({ turns: 2, working: true });
    expect(json(hwt(["status"], t1)).ledger_drift ?? []).not.toContainEqual(expect.objectContaining({ worktree: "docs-s" }));
    // A restarted session: its turns don't compare.
    setFake((s) => Object.assign(s.terminals.find((t) => t.address === "ts")!, { address: "ts2" }));
    expect(status().talk_since_hold).toBeUndefined();
    expect(status().hold).toBe("person decides the scope");
  });
});
