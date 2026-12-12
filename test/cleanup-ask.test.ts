// End-to-end: [cleanup check] — before a worktree with a live working session goes (the merge line's cleanup, hwt rm
// --kill-agents), its session is asked whether anything of its work is kept outside it, and answers with
// hwt cleanup --ok | --keep. Plus askState, the pure rule for where an ask stands.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askState } from "../src/cleanup.ts";
import type { Terminal } from "../src/herdr.ts";
import { config, fake, hwt, item, json, ledger, originBranch, queueRepo, repo, sandbox, setFake, sh, t1 } from "./helpers.ts";

sandbox();
queueRepo();

const inbox = () => readFileSync(join(repo, ".git", "hwt", "inbox.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
const sentTo = (address: string) => fake().sent.filter((x) => x.to === address).map((x) => x.text);
const tw = (address: string, status: string, turn: number) =>
  setFake((s) => Object.assign(s.terminals.find((t) => t.address === address)!, { status, turn }));
const editLedger = (f: (l: any) => void) => {
  const p = join(repo, ".git", "hwt", "ledger.json");
  const l = JSON.parse(readFileSync(p, "utf8"));
  f(l);
  writeFileSync(p, JSON.stringify(l));
};
/** Moves the [cleanup check] on <branch> back in time, past mergeLine.cleanupAsk. */
const askedLongAgo = (branch: string) => editLedger((l) => void (l.worktrees[branch].cleanup_ask.at = "2020-01-01T00:00:00+00:00"));
const lineConfig = (mergeLine: object, extra: object = {}) => {
  config({ mainSession: true, mergeLine, ...extra });
  sh(["git", "push", "-q", "origin", "main"]);
};

/** A worktree owned by t1 with a live agent terminal (address, idle at turn 3), one pushed commit; PR n in line. */
function session(branch: string, n: number, address: string, queue = true): string {
  const wt = json(hwt(["new", branch, "--no-space"], t1)).path;
  writeFileSync(join(wt, `${branch.replace("/", "-")}.txt`), "x\n");
  sh(["git", "add", "."], wt);
  sh(["git", "commit", "-qm", branch], wt);
  sh(["git", "push", "-q", "-u", "origin", branch], wt);
  setFake((s) => {
    s.prs = { ...s.prs, [n]: { head: branch, base: "main", state: "OPEN", checks: "pass" } };
    s.terminals.push({ address, name: null, agent: "claude-code", status: "done", state: "live", cwd: wt, labels: {}, parent: null, created_ms: 2, turn: 3 });
  });
  if (queue) expect(hwt(["line", "add", "--pr", String(n)], { cwd: wt, env: { HC_TERMINAL_ID: address } }).code).toBe(0);
  return wt;
}
const answer = (wt: string, address: string, ...a: string[]) => hwt(["cleanup", ...a], { cwd: wt, env: { HC_TERMINAL_ID: address } });
const lineRun = () => json(hwt(["line", "run"], t1));

describe("the merge line's cleanup asks a live session first", () => {
  test("asks, waits (cleanup_asked, the line goes on), then removes after --ok", () => {
    const wt = session("feat/a", 1, "ta");
    const report = lineRun();
    expect(report.merged).toEqual(["feat/a"]);
    const it = item("feat/a");
    expect(it.state).toBe("cleanup_asked");
    expect(existsSync(wt)).toBe(true);
    // The session hears what merged (PR, main commit) and how to answer; in its own log too.
    const ask = sentTo("ta").find((t) => t.startsWith("[cleanup check]"))!;
    expect(ask).toContain("PR #1 is merged into main as " + it.sha.slice(0, 12));
    expect(ask).toContain("hwt cleanup --ok");
    expect(ask).toContain('hwt cleanup --keep "<what, and why>"');
    // It stands in for the [merged] a kept session gets.
    expect(sentTo("ta").filter((t) => t.startsWith("[merged]"))).toEqual([]);
    expect(inbox().filter((m) => m.worktree && m.text.startsWith("[cleanup check]"))).toHaveLength(1);
    expect(ledger().worktrees["feat/a"].cleanup_ask).toMatchObject({ terminal: "ta", by: "line", merge: it.id });
    // Everything but the worktree is done now (the main that ran the line has it in the report).
    expect(report.events).toContainEqual(expect.objectContaining({ branch: "feat/a", to: "cleanup_asked" }));
    expect(originBranch("feat/a").code).not.toBe(0);
    // hwt line show says so.
    const shown = json(hwt(["line", "show", "1"], t1));
    expect(shown).toMatchObject({ state: "cleanup_asked", merged: true });
    expect(shown.line).toContain("hwt cleanup --ok | --keep");

    // Another PR merges meanwhile: the wait holds only its own worktree.
    session("feat/b", 2, "tb");
    expect(lineRun().merged).toEqual(["feat/b"]);
    expect(item("feat/a").state).toBe("cleanup_asked");

    const r = answer(wt, "ta", "--ok");
    expect(r.code).toBe(0);
    expect(json(r)).toMatchObject({ answered: "ok" });
    // The line's ask needs no word to the main.
    expect(json(r).told).toBeUndefined();
    lineRun();
    expect(existsSync(wt)).toBe(false);
    expect(item("feat/a").state).toBe("done");
    expect(item("feat/a").why).toContain("hwt cleanup --ok");
  });

  test("--keep: hold set by the session, [cleanup held] wakes the main; only the person's words release it", () => {
    const wt = session("feat/k", 1, "tk");
    lineRun();
    const r = answer(wt, "tk", "--keep", "next PR's patch is in the scratchpad");
    expect(r.code).toBe(0);
    expect(json(r).answered).toBe("keep");
    const w = ledger().worktrees["feat/k"];
    expect(w).toMatchObject({ hold_by: "session", cleanup_ask: { answer: { ok: false, reason: "next PR's patch is in the scratchpad" } } });
    expect(w.hold).toContain("next PR's patch is in the scratchpad");
    // A second answer can't undo --keep.
    expect(answer(wt, "tk", "--ok").code).not.toBe(0);
    const held = inbox().find((m) => !m.worktree && m.text.startsWith("[cleanup held]"))!;
    expect(held.wake).not.toBe(false);
    expect(held.text).toContain("not the person's");
    lineRun();
    expect(item("feat/k").state).toBe("done");
    expect(existsSync(wt)).toBe(true);
    // The session's answer isn't the person's: release needs their words.
    const refused = hwt(["hold", "--release", "feat-k"], t1);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("not the person's");
    expect(hwt(["rm", "--release-hold", "-D", "--kill-agents", "feat-k"], t1).code).not.toBe(0);
    expect(hwt(["hold", "--release", "feat-k", "--person-said-done", "the patch is in, go ahead"], t1).code).toBe(0);
    expect(ledger().worktrees["feat/k"].hold_by).toBeUndefined();
  });

  test("no answer in time: removed when idle, held when working", () => {
    const idle = session("feat/i", 1, "ti");
    lineRun();
    lineRun();
    expect(existsSync(idle)).toBe(true);
    askedLongAgo("feat/i");
    lineRun();
    expect(existsSync(idle)).toBe(false);
    expect(item("feat/i").why).toContain("no answer in 300 s");

    const busy = session("feat/w", 2, "tw");
    lineRun();
    tw("tw", "working", 3);
    askedLongAgo("feat/w");
    lineRun();
    expect(existsSync(busy)).toBe(true);
    expect(item("feat/w").state).toBe("done");
    const w = ledger().worktrees["feat/w"];
    expect(w.hold).toBe("no answer to the cleanup check in 300 s, and its session is working");
    expect(w.hold_talk).toMatchObject({ terminal: "tw", working: true });
    expect(inbox().some((m) => !m.worktree && m.text.startsWith("[cleanup held]") && m.text.includes("feat/w"))).toBe(true);
  });

  test("no live session: removed at once, nothing asked", () => {
    const wt = session("feat/n", 1, "tn");
    setFake((s) => Object.assign(s.terminals.find((t) => t.address === "tn")!, { state: "exited" }));
    lineRun();
    expect(existsSync(wt)).toBe(false);
    expect(item("feat/n").state).toBe("done");
    expect(sentTo("tn")).toEqual([]);
  });

  test("mergeLine.cleanupAsk 0: never asks", () => {
    lineConfig({ cleanupAsk: 0 });
    const wt = session("feat/z", 1, "tz");
    lineRun();
    expect(existsSync(wt)).toBe(false);
    expect(item("feat/z").state).toBe("done");
    expect(sentTo("tz").filter((t) => t.startsWith("[cleanup check]"))).toEqual([]);
  });

  test("lang ko: [정리 확인]", () => {
    lineConfig({}, { lang: "ko" });
    session("feat/ko", 1, "tko");
    lineRun();
    const ask = sentTo("tko").find((t) => t.startsWith("[정리 확인]"))!;
    expect(ask).toContain("PR #1 가 main 에 머지됐다");
    expect(ask).toContain("hwt cleanup --ok");
  });
});

describe("hwt rm asks a live session first", () => {
  test("asks and stops; waits; --ok tells the main; rm again removes", () => {
    const wt = session("feat/r", 1, "tr", false);
    const first = hwt(["rm", "-D", "--kill-agents", "feat-r"], t1);
    expect(first.code).toBe(0);
    expect(json(first)).toMatchObject({ removed: null, asked: true, worktree: "feat-r" });
    expect(json(first).hint).toContain("--no-ask");
    expect(existsSync(wt)).toBe(true);
    const ask = sentTo("tr").find((t) => t.startsWith("[cleanup check]"))!;
    expect(ask).toContain("removing this worktree (feat-r) with hwt rm");
    // Again before the answer: waits, doesn't ask twice.
    expect(json(hwt(["rm", "-D", "--kill-agents", "feat-r"], t1))).toMatchObject({ removed: null, asked: false });
    expect(sentTo("tr").filter((t) => t.startsWith("[cleanup check]"))).toHaveLength(1);
    // Without --kill-agents it still refuses as before.
    expect(hwt(["rm", "-D", "feat-r"], t1).code).not.toBe(0);

    const r = answer(wt, "tr", "--ok");
    expect(json(r).told).toBeTruthy();
    expect(inbox().some((m) => !m.worktree && m.text.startsWith("[cleanup check]") && m.text.includes("Run your hwt rm of feat-r again"))).toBe(true);
    const done = hwt(["rm", "-D", "--kill-agents", "--task", "done", "feat-r"], t1);
    expect(done.code).toBe(0);
    expect(json(done).removed).toBe(wt);
    expect(existsSync(wt)).toBe(false);
  });

  test("--no-ask removes at once; no session or cleanupAsk 0: no ask", () => {
    const a = session("feat/x", 1, "tx", false);
    expect(json(hwt(["rm", "-D", "--kill-agents", "--no-ask", "feat-x"], t1)).removed).toBe(a);
    expect(sentTo("tx")).toEqual([]);

    const b = session("feat/y", 2, "ty", false);
    setFake((s) => Object.assign(s.terminals.find((t) => t.address === "ty")!, { state: "exited" }));
    expect(json(hwt(["rm", "-D", "--kill-agents", "feat-y"], t1)).removed).toBe(b);

    lineConfig({ cleanupAsk: 0 });
    const c = session("feat/c", 3, "tc", false);
    expect(json(hwt(["rm", "-D", "--kill-agents", "feat-c"], t1)).removed).toBe(c);
    expect(sentTo("tc")).toEqual([]);
  });

  test("out of time: removes when idle, keeps waiting while working", () => {
    const wt = session("feat/t", 1, "tt", false);
    hwt(["rm", "-D", "--kill-agents", "feat-t"], t1);
    askedLongAgo("feat/t");
    tw("tt", "working", 3);
    expect(json(hwt(["rm", "-D", "--kill-agents", "feat-t"], t1))).toMatchObject({ removed: null, asked: false, working: true });
    tw("tt", "done", 4);
    expect(json(hwt(["rm", "-D", "--kill-agents", "feat-t"], t1)).removed).toBe(wt);
  });

  test("hwt cleanup with nothing asked is refused", () => {
    const wt = session("feat/q", 1, "tq", false);
    const r = answer(wt, "tq", "--ok");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("no [cleanup check]");
    expect(answer(wt, "tq", "--ok", "--keep", "x").code).not.toBe(0);
  });
});

describe("askState", () => {
  const t = (status: string): Terminal => ({ address: "t", status, turn: 1 }) as unknown as Terminal;
  const at = "2026-01-01T00:00:00Z";
  const now = Date.parse(at);
  test("where an ask stands", () => {
    expect(askState(undefined, t("done"), 300, now)).toBe("none");
    expect(askState({ at, terminal: "t", by: "line", answer: { at, ok: true } }, null, 300, now)).toBe("ok");
    expect(askState({ at, terminal: "t", by: "line", answer: { at, ok: false, reason: "x" } }, t("done"), 300, now)).toBe("kept");
    expect(askState({ at, terminal: "t", by: "rm" }, null, 300, now)).toBe("gone");
    expect(askState({ at, terminal: "t", by: "rm" }, t("working"), 300, now + 299_000)).toBe("waiting");
    expect(askState({ at, terminal: "t", by: "rm" }, t("done"), 300, now + 301_000)).toBe("over");
    expect(askState({ at, terminal: "t", by: "rm" }, t("working"), 300, now + 301_000)).toBe("over_working");
  });
});
