// Unit tests of the message texts in both languages (messages(lang)): a kept merge, a
// worktree kept for its open session, a main-only refusal and a working session's instructions tell their reader to do.
import { describe, expect, test } from "bun:test";
import { messages } from "../../src/messages.ts";

const en = messages("en");
const ko = messages("ko");

describe("both languages", () => {
  test("every message has its Korean text, and the same tags", () => {
    expect(Object.keys(ko).sort()).toEqual(Object.keys(en).sort());
    expect(Object.keys(ko.tags).sort()).toEqual(Object.keys(en.tags).sort());
    for (const [k, v] of Object.entries(ko.tags)) expect(v, k).not.toBe(en.tags[k as keyof typeof en.tags]);
  });
});

describe("after the merge", () => {
  test("mergedKept: merged, the worktree stays, new work in a new branch, more commits miss the PR", () => {
    expect(ko.mergedKept(1, "abcdef1234567890", "docs/k", "main")).toBe(
      "PR #1 가 main 에 머지됐다(abcdef123456). 이 워크트리와 세션은 남는다. 이어서 해도 된다: 새 main 를 받아(git fetch origin 후 git switch -c <새 브랜치> origin/main, 또는 main 에서 git pull) 새 브랜치에서 한다. docs/k 에 더 커밋하면 PR 에 들어가지 않는다",
    );
    expect(en.mergedKept(null, null, "docs/k", "main")).toStartWith("docs/k is merged into main; this worktree and session stay.");
  });

  test("keptLive: the worktree stays for its open session; ask the person, then rm --kill-agents", () => {
    for (const m of [ko, en]) expect(m.keptLive("feat-a", "working")).toEndWith("hwt rm -D --kill-agents feat-a");
    expect(en.keptLive("feat-a", "working")).toContain("ask the person whether to close it");
  });
});

describe("a working session's words", () => {
  test("mainOnly: where it runs, and that a working session tells and ends its turn", () => {
    expect(ko.mainOnly("/repo", "inbox", "")).toContain("hwt tell");
    expect(ko.mainOnly("/repo", "inbox", "")).toContain("턴을 끝낸다");
    expect(en.mainOnly("/repo", "inbox", "t1")).toEndWith("(main session now: t1)");
    for (const m of [ko, en]) expect(m.mainOnly("/repo", "inbox", "")).not.toContain("gh pr view");
  });

  test("workerInstructions: end the turn after line add, don't poll, how fixes and late commits go", () => {
    const t = en.workerInstructions("hwt");
    for (const s of ["After line add, end your turn: don't wait for or poll CI, the merge or the deploy", "don't wait for CI", "--post-deploy", "[rebase request]", "in the PR only if it was pushed before the merge", "[after merge]", "hwt fact"]) {
      expect(t).toContain(s);
    }
    expect(t).not.toContain("--json state");
    expect(ko.workerInstructions("hwt")).toContain("턴을 끝낸다");
  });

  test("verifyInTask: the main's criteria, one per line", () => {
    expect(en.verifyInTask(["signup works", "login works"])).toBe("After the deploy, these must hold in production (the main checks them once [merged] lists them):\n- signup works\n- login works");
    expect(ko.verifyInTask(["signup works"])).toEndWith("\n- signup works");
  });

  test("checkInProduction: the main's criteria and the working session's risks, labeled", () => {
    expect(en.checkInProduction(["page loads"], ["migration ran"])).toBe(
      "check in production (the line doesn't; check it, hand it to a session, or record a task):\n- (main's criterion) page loads\n- (implementation risk) migration ran",
    );
    expect(ko.checkInProduction([], ["migration ran"])).toEndWith("\n- (구현 위험) migration ran");
  });
});
