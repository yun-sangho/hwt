// End-to-end tests of the ledger stays true (drift, sync) and relayed notes.
import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakePr } from "./fake/state.ts";
import { repo, env, hwt, json, fake, ledger, config, sandbox } from "./helpers.ts";

sandbox();
describe("ledger stays true", () => {
  const status = () => json(hwt(["status"]));
  const briefOf = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);
  const setFakePrs = (prs: Record<string, FakePr>) => {
    const s = fake();
    s.prs = prs;
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  };
  /** A running task on a new worktree. */
  const started = (branch: string, title = branch) => {
    const id = json(hwt(["task", "add", title])).task;
    const wt = json(hwt(["new", branch, "--no-space", "--task-id", id])).path;
    return { id, wt };
  };

  test("rm without --task leaves the task running and says so; status and the briefing list it in ledger_drift", () => {
    config({ mainSession: true });
    const { id } = started("chore/header");
    const r = json(hwt(["rm", "chore/header", "-D"]));
    expect(r.tasks_running).toEqual([id]);
    expect(r.hint).toContain(`hwt task done|drop ${id}`);
    const d = status().ledger_drift;
    expect(d).toEqual([expect.objectContaining({ kind: "task_without_worktree", task: id, branch: "chore/header" })]);
    expect(d[0].fix).toContain(`hwt task drop ${id}`);
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    const b = briefOf(out);
    expect(b.ledger_drift[0].task).toBe(id);
    expect(Object.keys(b).indexOf("ledger_drift")).toBeLessThan(Object.keys(b).indexOf("tasks"));
    hwt(["task", "done", id, "--why", "merged by hand"]);
    expect(status().ledger_drift).toBeUndefined();
  });

  test("rm --task done|drop closes the branch's task; a worktree deleted by hand is drift until hwt rm", () => {
    config({ mainSession: true });
    const a = started("feat/a");
    const b = started("feat/b");
    expect(json(hwt(["rm", "feat/a", "-D", "--task", "drop"])).tasks_closed).toEqual([a.id]);
    expect(hwt(["rm", "feat/b", "--task", "maybe"]).code).toBe(1);
    const task = (id: string) => ledger().tasks.find((t: { id: string }) => t.id === id);
    expect(task(a.id).state).toBe("dropped");
    rmSync(b.wt, { recursive: true, force: true });
    expect(status().ledger_drift).toEqual([expect.objectContaining({ kind: "worktree_gone", branch: "feat/b" })]);
    expect(json(hwt(["rm", "feat/b", "--task", "done"])).tasks_closed).toEqual([b.id]);
    expect(task(b.id).state).toBe("done");
    expect(status().ledger_drift).toBeUndefined();
  });


  test("hold --until (an old skill): warned and ignored, the hold kept until released; holds.askAfterDays warns once", () => {
    config({ mainSession: true, holds: { askAfterDays: 3 }, notes: { hideAfterDays: 14 } });
    const n = hwt(["new", "docs/r", "--no-space", "--hold", "the person reads the research", "--until", "reviewed"]);
    expect(n.code).toBe(0);
    expect(n.err).toContain("--until reviewed is ignored");
    expect(n.err).toContain(".hwt.json notes.hideAfterDays is no longer read");
    expect(n.err.match(/holds\.askAfterDays is no longer read/g)).toHaveLength(1);
    expect(ledger().worktrees["docs/r"]).toMatchObject({ hold: "the person reads the research", hold_at: expect.any(String) });
    const h = hwt(["hold", "docs-r", "until the demo", "--until", "2020-01-01"]);
    expect(h.code).toBe(0);
    expect(h.err).toContain("--until 2020-01-01 is ignored");
    expect(json(h)).toEqual({ worktree: "docs/r", hold: "until the demo" });
    // Long held: nothing comes up by itself; it stays until the person releases it.
    const l = ledger();
    l.worktrees["docs/r"].hold_at = "2020-01-01T00:00:00+0900";
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    expect(status().ledger_drift).toBeUndefined();
    expect(hwt(["rm", "docs-r"]).code).toBe(1);
    const r = json(hwt(["hold", "--release", "docs-r"]));
    expect(r.released).toMatchObject({ hold: "until the demo" });
    expect(ledger().worktrees["docs/r"].hold_at).toBeUndefined();
  });

  test("hwt sync: a PR merged outside the queue closes its task and marks its open worktree; a closed PR is drift", () => {
    config({ mainSession: true });
    const m = started("feat/merged");
    const c = started("feat/closed");
    const o = started("feat/open");
    setFakePrs({
      "5": { head: "feat/merged", base: "main", state: "MERGED", checks: "pass" },
      "6": { head: "feat/closed", base: "main", state: "CLOSED", checks: "pass" },
      "7": { head: "feat/open", base: "main", state: "OPEN", checks: "pass" },
    });
    const r = json(hwt(["sync"]));
    expect(r.tasks_done).toEqual([{ id: m.id, branch: "feat/merged", pr: 5 }]);
    expect(r.prs_closed).toEqual([{ id: c.id, branch: "feat/closed", pr: 6 }]);
    expect(r.worktrees_merged).toEqual([{ branch: "feat/merged", pr: 5 }]);
    const task = (id: string) => ledger().tasks.find((t: { id: string }) => t.id === id);
    expect(task(m.id)).toMatchObject({ state: "done", why: "PR #5 merged outside the line (hwt sync)" });
    expect(task(o.id).state).toBe("running");
    const kinds = status().ledger_drift.map((d: { kind: string; branch: string }) => [d.kind, d.branch]);
    expect(kinds).toEqual([["task_pr_closed", "feat/closed"], ["worktree_merged", "feat/merged"]]);
    expect(ledger().synced).toBeString();
    // It never removes a worktree or drops a task by itself.
    expect(existsSync(m.wt)).toBe(true);
    expect(task(c.id).state).toBe("running");
  });

  test("a note is not hidden when what it names is over; status shows every --keep note and the newest others", () => {
    config({ mainSession: true });
    const t = started("research/global-market");
    hwt(["note", "--keep", `order: ${t.id} goes first`]);
    hwt(["note", "--branch", "research/global-market", "the person reads research-global-market before deciding"]);
    hwt(["rm", "research/global-market", "-D", "--task", "done"]);
    const l = ledger();
    for (const x of l.notes) x.at = "2026-01-01T10:00:00+0900";
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const st = status();
    expect(st.notes.map((x: { n: number }) => x.n)).toEqual([1, 2]);
    expect(st.notes_omitted).toBeUndefined();
    expect(st.ledger_drift).toBeUndefined();
    for (let i = 0; i < 21; i++) hwt(["note", `plain ${i}`]);
    const more = status();
    expect(more.notes[0].n).toBe(1);
    expect(more.notes).toHaveLength(21);
    expect(more.notes_omitted).toBe(2);
    expect(json(hwt(["status", "--full"])).notes).toHaveLength(23);
    expect(json(hwt(["note", "ls"])).notes_omitted).toBe(2);
    expect(json(hwt(["note", "ls", "--all"])).notes).toHaveLength(23);
    expect(json(hwt(["note", "ls", "--grep", "research-global"])).notes.map((x: { n: number }) => x.n)).toEqual([2]);
  });

  test("every --keep note goes into the briefing, whatever else has to give; too many warns at hwt note --keep", () => {
    config({ mainSession: true });
    hwt(["note", "seed"]);
    const l = ledger();
    const now = Date.now();
    l.notes = [
      ...Array.from({ length: 300 }, (_, i) => ({ at: new Date(now - (400 - i) * 60_000).toISOString(), owner: null, branch: null, text: `plain ${i} ${"p".repeat(80)}` })),
      ...Array.from({ length: 12 }, (_, i) => ({ at: new Date(now - (900 - i) * 60_000).toISOString(), owner: null, branch: null, text: `rule ${i} ${"k".repeat(380)}`, keep: true })),
    ];
    l.tasks = Array.from({ length: 80 }, (_, i) => ({
      id: `T${i}`, title: `task ${i} ${"z".repeat(80)}`, detail: "", touches: [], from: "user", owner: null,
      added: new Date().toISOString(), state: "queued", decision: null, why: null, branch: null,
    }));
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    expect(out.length).toBeLessThanOrEqual(9000);
    const b = briefOf(out);
    // All twelve, whole (none cut).
    expect(b.notes.filter((t: string) => t.startsWith("rule "))).toEqual(Array.from({ length: 12 }, (_, i) => `rule ${i} ${"k".repeat(380)}`));
    expect(b.tasks_omitted).toBeGreaterThan(0);
    expect(b.notes_omitted).toBeGreaterThan(0);
    const w = json(hwt(["note", "--keep", `rule 12 ${"k".repeat(1200)}`]));
    expect(w.warning).toContain("--keep notes");
    expect(json(hwt(["note", "plain one more"])).warning).toBeUndefined();
  });

  test("hwt new, task decide and line approve no longer bring notes; --replaces is gone", () => {
    config({ mainSession: true });
    const id = json(hwt(["task", "add", "rebalancing cards"])).task;
    hwt(["note", `${id} waits for the design review`]);
    expect(json(hwt(["task", "decide", id, "after:feat/cards", "--why", "same screen"]))).toEqual({ decided: id, decision: "after:feat/cards" });
    expect(json(hwt(["new", "feat/cards", "--no-space", "--task-id", id])).related_notes).toBeUndefined();
    const r = json(hwt(["note", "the same decision again", "--keep"]));
    expect(r.similar).toBeUndefined();
    expect(hwt(["note", "--replaces", "1", "x"]).code).toBe(1);
  });
});

describe("a decision a working session relayed", () => {
  const briefOf = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);

  test("hwt note --from: a decision a working session relayed keeps where it came from", () => {
    config({ mainSession: true });
    hwt(["new", "feat/scope", "--no-space"]);
    const r = json(hwt(["note", "--from", "feat-scope", "the person gave feat/scope the store listing too"]));
    expect(r.noted.from_worktree).toBe("feat-scope");
    expect(r.from_hint).toContain("ask the person here");
    expect(json(hwt(["status"])).notes[0].from_worktree).toBe("feat-scope");
    const b = briefOf(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.notes[0]).toStartWith("(via feat-scope) ");
    expect(hwt(["note", "--from", "feat-nope", "x"]).code).toBe(1);
  });
});
