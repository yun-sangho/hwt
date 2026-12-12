// End-to-end tests of the ledger stays true (drift, sync) and facts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellWords, slug } from "../src/util.ts";
import { peekScreen } from "../src/screen.ts";
import { hcReads } from "../src/guard.ts";
import { parseSince, parseTranscript, projectDirName, select, render, type Entry } from "../src/transcript.ts";
import { holdOver, parseUntil } from "../src/hold.ts";
import type { FakePr, FakeState } from "./fake/state.ts";
import { CLI, FAKE, dir, repo, env, sh, hwt, json, fake, ledger, config, sandbox } from "./helpers.ts";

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

  test("holdOver: --until merged, reviewed or a date ends a hold; a hold with no date comes up after the days", () => {
    const now = Date.parse("2026-12-12T12:00:00+0900");
    const w = (x: object) => ({ path: "/w", terminal: null, name: null, session: null, created: "2026-12-01T10:00:00+0900", state: "active" as const, hold: "the person reads it", hold_at: "2026-12-10T10:00:00+0900", ...x });
    const l = { mains: {}, notes: [], worktrees: {}, merges: [] as any[] };
    const c = { ledger: l, days: 7, now };
    expect(holdOver("b", w({}), c)).toBeNull();
    expect(holdOver("b", w({ hold_at: undefined }), c)).toContain("held 11 days (since 2026-12-01, no --until)");
    expect(holdOver("b", w({ hold_at: "2026-12-01T10:00:00+0900" }), { ...c, days: 0 })).toBeNull();
    expect(holdOver("b", w({ hold_until: "merged" }), c)).toBeNull();
    l.merges.push({ branch: "b", pr: 7, state: "cleaning" });
    expect(holdOver("b", w({ hold_until: "merged" }), c)).toBe("held until merged, and PR #7 merged");
    expect(holdOver("x", w({ hold_until: "merged", pr_merged: 9 }), c)).toBe("held until merged, and PR #9 merged");
    expect(holdOver("b", w({ hold_until: "reviewed" }), { ...c, reviewed: () => false })).toBeNull();
    expect(holdOver("b", w({ hold_until: "reviewed" }), { ...c, reviewed: (_b, since) => since === "2026-12-10T10:00:00+0900" })).toContain("reviewed");
    expect(holdOver("b", w({ hold_until: "2026-12-12" }), c)).toBe("held until 2026-12-12");
    // A date outlasts the default days.
    expect(holdOver("b", w({ hold_until: "2026-12-31", hold_at: "2026-11-01T10:00:00+0900" }), c)).toBeNull();
    // Merged or reviewed not met: still asked after the days.
    expect(holdOver("b", w({ hold_until: "reviewed", hold_at: "2026-12-01T10:00:00+0900" }), c)).toContain("until reviewed");
    expect(parseUntil(" merged ")).toBe("merged");
    expect(parseUntil("3d", new Date(now))).toBe("2026-12-15");
    expect(parseUntil("2027-01-05")).toBe("2027-01-05");
  });

  test("hold --until: an over hold is hold_over in status and the briefing, with a one-line question for the person", () => {
    config({ mainSession: true });
    const wt = json(hwt(["new", "docs/r", "--no-space", "--hold", "the person reads the research", "--until", "reviewed"])).path;
    expect(ledger().worktrees["docs/r"]).toMatchObject({ hold: "the person reads the research", hold_until: "reviewed", hold_at: expect.any(String) });
    expect(hwt(["new", "docs/x", "--no-space", "--until", "merged"]).code).toBe(1);
    expect(hwt(["hold", "docs-r", "x", "--until", "someday"]).err).toContain("--until takes");
    expect(hwt(["hold", "--release", "docs-r", "--until", "merged"]).code).toBe(1);
    expect(status().ledger_drift).toBeUndefined();
    expect(status().worktrees.find((w: { branch: string }) => w.branch === "docs/r").ledger).toMatchObject({ hold_until: "reviewed" });
    // Its session reports; once the main handled it, the hold is over.
    const id = json(hwt(["tell", "[done] research written up"], { cwd: wt })).id;
    expect(status().ledger_drift).toBeUndefined();
    hwt(["ack", id]);
    const d = status().ledger_drift;
    expect(d).toEqual([expect.objectContaining({ kind: "hold_over", branch: "docs/r", hold: "the person reads the research" })]);
    expect(d[0].fix).toContain("ask the person in one line whether docs-r can go");
    expect(d[0].fix).toContain("hwt rm --release-hold -D --kill-agents docs-r");
    const b = briefOf(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.ledger_drift[0]).toMatchObject({ kind: "hold_over", branch: "docs/r" });
    // The person wants it a while longer: holding again starts anew.
    const h = json(hwt(["hold", "docs-r", "until the demo", "--until", "2099-01-01"]));
    expect(h).toMatchObject({ until: "2099-01-01" });
    expect(h.hint).toBeUndefined();
    expect(status().ledger_drift).toBeUndefined();
    expect(json(hwt(["hold", "docs-r", "no end"])).hint).toContain("after 7 days");
    expect(ledger().worktrees["docs/r"].hold_until).toBeUndefined();
    // A past date, or no date and older than holds.askAfterDays.
    hwt(["hold", "docs-r", "until then", "--until", "2020-01-01"]);
    expect(status().ledger_drift[0].why).toBe("held until 2020-01-01");
    hwt(["hold", "docs-r", "kept"]);
    const l = ledger();
    l.worktrees["docs/r"].hold_at = "2020-01-01T00:00:00+0900";
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    expect(status().ledger_drift[0].why).toContain("no --until");
    config({ mainSession: true, holds: { askAfterDays: 0 } });
    expect(status().ledger_drift).toBeUndefined();
    const r = json(hwt(["hold", "--release", "docs-r"]));
    expect(r.released).toMatchObject({ hold: "kept" });
    expect(ledger().worktrees["docs/r"].hold_at).toBeUndefined();
  });

  test("a still-talking hold: only a date fits; when over, the fix asks for the person's words", () => {
    config({ mainSession: true });
    json(hwt(["new", "feat/st", "--no-space"]));
    const l = ledger();
    Object.assign(l.worktrees["feat/st"], { hold: "still talking after the merge (turn 4→6)", hold_talk: { terminal: "tw", turn: 6, working: false, at: "2020-01-01T00:00:00+0900" } });
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const d = status().ledger_drift;
    expect(d).toEqual([expect.objectContaining({ kind: "hold_over", branch: "feat/st" })]);
    expect(d[0].fix).toContain('hwt rm --release-hold --person-said-done "<their words>" -D --kill-agents feat-st');
    expect(hwt(["hold", "feat-st", "still talking", "--until", "merged"]).err).toContain("Give a date");
    expect(hwt(["hold", "feat-st", "still talking after the merge (turn 4→6)", "--until", "2099-01-01"]).code).toBe(0);
    expect(ledger().worktrees["feat/st"]).toMatchObject({ hold_until: "2099-01-01", hold_talk: { terminal: "tw" } });
    expect(status().ledger_drift).toBeUndefined();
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

  test("notes that name a task id or a worktree folder are over when those are; a --keep note stays and is drift", () => {
    config({ mainSession: true, notes: { hideAfterDays: 14 } });
    const t = started("research/global-market");
    hwt(["note", "--keep", `order: ${t.id} goes first`]);
    hwt(["note", "the person reads research-global-market before deciding"]);
    hwt(["note", "standing rule with no refs"]);
    hwt(["note", "--keep", "--branch", "research/global-market", "a rule that came from this branch"]);
    expect(status().notes).toHaveLength(4);
    hwt(["rm", "research/global-market", "-D", "--task", "done"]);
    // A month later: --keep notes are never hidden for being over or old.
    const l = ledger();
    for (const n of l.notes) n.at = "2026-01-01T10:00:00+0900";
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const st = status();
    expect(st.notes.map((n: { text: string }) => n.text)).toEqual([`order: ${t.id} goes first`, "a rule that came from this branch"]);
    expect(st.notes_hidden_by).toEqual({ done: 1, old: 1, replaced: 0 });
    // They still go to every start, flagged so the main asks whether they hold.
    const d = st.ledger_drift.filter((x: { kind: string }) => x.kind === "keep_note_over");
    expect(d.map((x: { note: number }) => x.note)).toEqual([1, 4]);
    expect(d[0].fix).toContain("hwt note --drop 1");
    const b = briefOf(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.notes).toEqual([`order: ${t.id} goes first`, "a rule that came from this branch"]);
    // Only --replaces or --drop takes a --keep note out.
    hwt(["note", "--replaces", "1", "--keep", "new order"]);
    expect(status().notes.map((n: { text: string }) => n.text)).toEqual(["a rule that came from this branch", "new order"]);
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

  test("note --replaces hides the old note (not deleted); a note like an earlier one lists it as similar", () => {
    config({ mainSession: true });
    hwt(["note", "사용자 결정(12-05): 하단 탭 순서 = 홈 · 포트폴리오 · 리밸런싱 · 계좌"]);
    hwt(["note", "사용자 결정(12-05): 배포는 금요일에 하지 않는다"]);
    const like = json(hwt(["note", "사용자 결정(12-09): 하단 탭 순서 = 홈 · 자산 · 포트폴리오 · 리밸런싱"]));
    expect(like.similar.map((x: { n: number }) => x.n)).toEqual([1]);
    expect(like.hint).toContain("--replaces");
    expect(json(hwt(["note", "사용자 결정(12-09): iOS 최소 버전은 16.2"])).similar).toBeUndefined();
    const r = json(hwt(["note", "--replaces", "2", "사용자 결정(12-09): 배포는 금요일에도 한다"]));
    expect(r.replaced.text).toContain("금요일에 하지 않는다");
    const st = status();
    expect(st.notes.map((n: { n: number }) => n.n)).toEqual([1, 3, 4, 5]);
    expect(st.notes_hidden_by.replaced).toBe(1);
    expect(json(hwt(["note", "ls", "--all"])).notes).toHaveLength(5);
    expect(ledger().notes[1].replaced).toBe(ledger().notes[4].at);
    expect(hwt(["note", "--replaces", "9", "x"]).code).toBe(1);
  });

  test("hwt new and task decide bring the notes about the branch and task; note ls --grep finds the rest", () => {
    config({ mainSession: true });
    const id = json(hwt(["task", "add", "rebalancing cards"])).task;
    hwt(["note", `${id} waits for the design review`]);
    hwt(["note", "feat/cards uses the SEED card"]);
    hwt(["note", "deploys never on Friday"]);
    const d = json(hwt(["task", "decide", id, "after:feat/cards", "--why", "same screen"]));
    expect(d.related_notes.map((x: { n: number }) => x.n)).toEqual([1, 2]);
    const n = json(hwt(["new", "feat/cards", "--no-space", "--task-id", id]));
    expect(n.related_notes.map((x: { text: string }) => x.text)).toEqual([`${id} waits for the design review`, "feat/cards uses the SEED card"]);
    expect(json(hwt(["new", "feat/other", "--no-space"])).related_notes).toBeUndefined();
    expect(json(hwt(["note", "ls", "--grep", "friday"])).notes.map((x: { n: number }) => x.n)).toEqual([3]);
  });

  test("the briefing asks for a review when more than 30 notes show", () => {
    config({ mainSession: true });
    hwt(["note", "seed"]);
    const l = ledger();
    l.notes = Array.from({ length: 31 }, (_, i) => ({ at: new Date().toISOString(), owner: null, branch: null, text: `n${i}` }));
    writeFileSync(join(repo, ".git", "hwt", "ledger.json"), JSON.stringify(l));
    const b = briefOf(hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out);
    expect(b.notes_hint).toContain("--replaces");
    // Only the five newest: the rest are read when needed.
    expect(b.notes).toEqual(["n30", "n29", "n28", "n27", "n26"]);
    expect(b.notes_omitted).toBe(26);
  });
});

describe("facts: what a working session did outside its branch, or settled with the person", () => {
  const terminal = (address: string, cwd: string) => {
    const s = fake();
    s.terminals.push({ address, name: null, agent: "claude-code", status: "done", state: "live", cwd, labels: {}, parent: null, created_ms: 1 });
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  };
  const as = (t: string) => ({ env: { HC_TERMINAL_ID: t } });
  const ls = (...a: string[]) => json(hwt(["fact", "ls", ...a])).facts;
  const briefOf = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);

  test("a working session writes one without waking anyone; it stays after the worktree is merged and removed", () => {
    config({ mainSession: true });
    const id = json(hwt(["task", "add", "google login"])).task;
    const wt = json(hwt(["new", "feat/oauth", "--no-space", "--task-id", id])).path;
    const r = hwt(["fact", "made Google OAuth clients (web, android, ios); ids in 1Password 'seedbook google'"], { cwd: wt });
    expect(r.code).toBe(0);
    expect(json(r).fact).toMatchObject({ branch: "feat/oauth", worktree: "feat-oauth", task: id, by: "worktree" });
    // Not a report: no message, nothing in the inbox.
    expect(fake().sent).toEqual([]);
    expect(hwt(["inbox"]).out).toBe("");
    expect(ls()).toHaveLength(1);
    expect(ls("--grep", "oauth")[0]).toMatchObject({ worktree: "feat-oauth", task: id, by: "worktree" });
    expect(ls("--grep", "SHA-1")).toEqual([]);
    // A working session writes only about its own worktree; a main has to say which.
    hwt(["new", "feat/other", "--no-space"]);
    expect(hwt(["fact", "--worktree", "feat/other", "x"], { cwd: wt }).code).toBe(1);
    expect(hwt(["fact", "something"]).err).toContain("--worktree");
    expect(hwt(["rm", "feat/oauth", "-D", "--task", "done"]).code).toBe(0);
    // Gone from the disk, still answerable; a main can still add to it.
    expect(ls("--worktree", "feat-oauth")).toHaveLength(1);
    const m = json(hwt(["fact", "--worktree", "feat-oauth", "the person says the SHA-1 was registered yesterday"]));
    expect(m.fact).toMatchObject({ branch: "feat/oauth", by: "main" });
    expect(ls("--worktree", "feat/oauth").map((f: { by: string }) => f.by)).toEqual(["worktree", "main"]);
    expect(ls("--grep", "sha-1")).toHaveLength(1);
    expect(hwt(["fact", "--worktree", "feat/nope", "x"]).code).toBe(1);
  });

  test("each main sees its worktrees' facts; --all every main's", () => {
    config({ mainSession: true });
    terminal("t1", repo);
    terminal("t2", repo);
    hwt(["claim"], as("t1"));
    hwt(["claim"], as("t2"));
    const a = json(hwt(["new", "feat/a", "--no-space"], as("t1"))).path;
    const b = json(hwt(["new", "feat/b", "--no-space"], as("t2"))).path;
    hwt(["fact", "a did it"], { cwd: a });
    hwt(["fact", "b did it"], { cwd: b });
    const mine = json(hwt(["fact", "ls"], as("t1")));
    expect(mine.facts.map((f: { text: string }) => f.text)).toEqual(["a did it"]);
    expect(json(hwt(["fact", "ls", "--all"], as("t1"))).facts).toHaveLength(2);
    const none = json(hwt(["fact", "ls", "--grep", "b did"], as("t1")));
    expect(none.facts).toEqual([]);
    expect(none.hint).toContain("--all");
    // A working session reads its main's.
    expect(json(hwt(["fact", "ls"], { cwd: a })).facts.map((f: { text: string }) => f.text)).toEqual(["a did it"]);
  });

  test("status and the session-start briefing carry the newest; the briefing stays under the cap", () => {
    config({ mainSession: true });
    const wt = json(hwt(["new", "feat/x", "--no-space"])).path;
    hwt(["fact", "one"], { cwd: wt });
    let st = json(hwt(["status"]));
    expect(st.facts_recent).toHaveLength(1);
    expect(st.facts_recent[0]).toMatch(/feat-x: one$/);
    expect(st.facts_total).toBeUndefined();
    const lines = Array.from({ length: 300 }, (_, i) => JSON.stringify({
      id: `f${i}`, at: new Date().toISOString(), branch: "feat/x", worktree: "feat-x", task: null, owner: null, by: "worktree",
      session: null, terminal: null, text: `fact ${i} ${"y".repeat(400)}`,
    })).join("\n");
    writeFileSync(join(repo, ".git", "hwt", "facts.jsonl"), readFileSync(join(repo, ".git", "hwt", "facts.jsonl"), "utf8") + lines + "\n");
    st = json(hwt(["status"]));
    expect(st.facts_recent).toHaveLength(10);
    expect(st.facts_total).toBe(301);
    expect(st.facts_recent.at(-1)).toContain("fact 299");
    expect(st.facts_recent[0].length).toBeLessThan(260);
    const out = hwt(["hook", "session-start"], { stdin: JSON.stringify({ cwd: repo, session_id: "s1" }) }).out;
    expect(out.length).toBeLessThanOrEqual(9000);
    expect(out).toContain("hwt fact ls --grep");
    const b = briefOf(out);
    expect(b.facts_recent).toHaveLength(5);
    expect(b.facts_recent.at(-1)).toContain("fact 299");
    expect(b.facts_total).toBe(301);
    expect(Object.keys(b).at(-1)).toBe("notes");
  });

  test("hwt new and task decide bring the facts about the branch and its task", () => {
    config({ mainSession: true });
    const id = json(hwt(["task", "add", "android release"])).task;
    const wt = json(hwt(["new", "feat/aab", "--no-space", "--task-id", id])).path;
    hwt(["fact", "SHA-1 of the upload key registered in the Google console"], { cwd: wt });
    hwt(["rm", "feat/aab", "-D"]);
    const d = json(hwt(["task", "decide", id, "now", "--why", "again"]));
    expect(d.related_facts[0]).toContain("SHA-1");
    expect(d.related_notes).toBeUndefined();
    const n = json(hwt(["new", "feat/aab", "--no-space", "--task-id", id]));
    expect(n.related_facts[0]).toContain("feat-aab: SHA-1");
    expect(json(hwt(["new", "feat/unrelated", "--no-space"])).related_facts).toBeUndefined();
  });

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
