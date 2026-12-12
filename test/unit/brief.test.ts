// Unit tests of the session-start briefing's fit (fitBrief: under Claude Code's cap, --keep notes and the newest go
// in, the rest counted) and of how an agent is launched in a worktree (codexAdapter.plan, adapterFor).
import { describe, expect, test } from "bun:test";
import { adapterFor, codexAdapter } from "../../src/agents.ts";
import { BRIEF_MAX, BRIEF_NOTES, fitBrief } from "../../src/commands/tools.ts";

const at = (i: number) => new Date(Date.parse("2026-12-12T00:00:00Z") + i * 60_000).toISOString();
const size = (intro: string, b: object) => intro.length + 1 + JSON.stringify(b).length + 1;

describe("fitBrief", () => {
  const intro = "you are the main session";

  test("everything fits: the summary as it is, the newest notes first, notes last", () => {
    const b = fitBrief(intro, { tasks: [{ title: "ship it" }], worktrees: [] }, [{ text: "a", at: at(1) }, { text: "b", at: at(2) }]);
    expect(b).toEqual({ tasks: [{ title: "ship it" }], worktrees: [], notes: ["b", "a"] });
    expect(Object.keys(b).at(-1)).toBe("notes");
  });

  test("--keep notes first, then the newest few; the rest counted, with how to read them", () => {
    const notes = [{ text: "oldest rule", keep: true, at: at(0) }, ...Array.from({ length: 300 }, (_, i) => ({ text: `note ${i + 1} ${"x".repeat(60)}`, at: at(i + 1) }))];
    const b = fitBrief(intro, {}, notes);
    expect((b.notes as string[])[0]).toBe("oldest rule");
    expect((b.notes as string[])[1]).toStartWith("note 300 ");
    expect(b.notes).toHaveLength(1 + BRIEF_NOTES);
    expect(b.notes_omitted).toBe(300 - BRIEF_NOTES);
    expect(b.notes_hint).toContain("hwt note ls --grep");
  });

  test("over 30 notes: asks for a review", () => {
    const b = fitBrief(intro, {}, Array.from({ length: 31 }, (_, i) => ({ text: `n${i}`, at: at(i) })));
    expect(b.notes_hint).toContain("31 notes: drop the ones no longer true");
    expect(fitBrief(intro, {}, Array.from({ length: 30 }, (_, i) => ({ text: `n${i}`, at: at(i) }))).notes_hint ?? "").not.toContain("notes: drop");
  });

  test("a very long note is cut, pointing at hwt note ls", () => {
    const b = fitBrief(intro, {}, [{ text: "y".repeat(5000), at: at(0) }]);
    const n = (b.notes as string[])[0]!;
    expect(n.length).toBeLessThan(600);
    expect(n).toEndWith("… (hwt note ls)");
  });

  test("an oversized summary gives way, longest list first, counted; never over the cap", () => {
    const tasks = Array.from({ length: 150 }, (_, i) => ({ title: `task ${i} ${"z".repeat(80)}` }));
    const b = fitBrief(intro, { tasks, worktrees: [{ branch: "feat/live" }] }, [{ text: "a note", at: at(0) }]);
    expect(size(intro, b)).toBeLessThanOrEqual(BRIEF_MAX);
    expect(b.tasks_omitted).toBe(150 - (b.tasks as unknown[]).length);
    expect((b.tasks as { title: string }[])[0]!.title).toStartWith("task 0 ");
    expect(b.worktrees).toEqual([{ branch: "feat/live" }]);
    expect(b.hint).toBe("the briefing is cut to fit: hwt status shows everything");
    expect(b.notes).toEqual(["a note"]);
  });

  test("--keep notes too many for the cap: cut shorter, then the oldest give way, counted", () => {
    const keeps = Array.from({ length: 40 }, (_, i) => ({ text: `rule ${i} ${"k".repeat(900)}`, keep: true, at: at(i) }));
    const b = fitBrief(intro, {}, keeps);
    expect(size(intro, b)).toBeLessThanOrEqual(BRIEF_MAX);
    expect((b.notes as string[]).every((n) => n.length < 400)).toBe(true);
    expect(b.keep_omitted).toBe(40 - (b.notes as string[]).length);
    expect((b.notes as string[]).at(-1)).toStartWith("rule 39 ");
  });
});

describe("codexAdapter.plan: codex in a worktree", () => {
  const plan = (words: string[], o: { resume?: string; fork?: boolean } = {}) => codexAdapter.plan(words, { worktree: "/w/feat-cx", ...o });

  test("its own terminal, the checkout, the sandbox off and approval on request; the person's flags last", () => {
    expect(plan(["codex", "--model", "o5"])).toEqual({
      argv: ["codex", "--no-daemon", "-C", "/w/feat-cx", "-s", "danger-full-access", "-a", "on-request", "--model", "o5"],
      session: null,
    });
  });

  test("a sandbox or approval the person chose stays theirs", () => {
    expect(plan(["codex", "-s", "workspace-write"]).argv).not.toContain("danger-full-access");
    expect(plan(["codex", "--dangerously-bypass-approvals-and-sandbox"]).argv).not.toContain("danger-full-access");
    expect(plan(["codex", "--ask-for-approval=never"]).argv).not.toContain("on-request");
  });

  test("resume and fork are subcommands; only a resume keeps the session id", () => {
    expect(plan(["codex"], { resume: "th1" })).toMatchObject({ argv: ["codex", "resume", "th1", "--no-daemon", "-C", "/w/feat-cx", "-s", "danger-full-access", "-a", "on-request"], session: "th1" });
    expect(plan(["codex"], { resume: "th1", fork: true })).toMatchObject({ argv: ["codex", "fork", "th1", "--no-daemon", "-C", "/w/feat-cx", "-s", "danger-full-access", "-a", "on-request"], session: null });
  });
});

describe("adapterFor", () => {
  test("by the command's name, wherever it lives; anything else is generic", () => {
    expect(adapterFor(["/opt/bin/codex"]).kind).toBe("codex");
    expect(adapterFor(["claude", "--model", "x"]).kind).toBe("claude");
    expect(adapterFor(["aider"]).kind).toBe("aider");
  });
});
