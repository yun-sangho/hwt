// Unit tests of the message texts in both languages (messages(lang)): what a [done] report, a kept merge, a
// cleanup check, a main-only refusal and a working session's instructions tell their reader to do.
import { describe, expect, test } from "bun:test";
import { messages, type DoneState } from "../../src/messages.ts";

const en = messages("en");
const ko = messages("ko");
const done = (x: Partial<DoneState> = {}): DoneState => ({ wt: "feat-k", folder: false, dirty: 0, unpushed: 0, ahead: 0, base: "main", hold: null, task: null, pr: null, merge: null, ...x });

describe("both languages", () => {
  test("every message has its Korean text, and the same tags", () => {
    expect(Object.keys(ko).sort()).toEqual(Object.keys(en).sort());
    expect(Object.keys(ko.tags).sort()).toEqual(Object.keys(en.tags).sort());
    for (const [k, v] of Object.entries(ko.tags)) expect(v, k).not.toBe(en.tags[k as keyof typeof en.tags]);
  });
});

describe("doneReport", () => {
  test("nothing left: ask the person, then the plain rm", () => {
    expect(ko.doneReport(done())).toBe("남은 것 없음(모두 커밋·push, main 밖 커밋 없음). 사용자에게 feat-k 와 그 세션을 지워도 되는지 묻는다. 그러라고 할 때만: hwt rm -D --kill-agents feat-k");
    expect(en.doneReport(done())).toBe("nothing left in it (committed, pushed, nothing beyond main). Ask the person whether feat-k and its session can go; only on their yes: hwt rm -D --kill-agents feat-k");
  });

  test("what is left, and what the rm would drop", () => {
    const r = en.doneReport(done({ dirty: 2, unpushed: null, ahead: 3, pr: 9, merge: { id: "M1", state: "returned" } }));
    expect(r).toStartWith("left in it: 2 uncommitted file(s), never pushed, 3 commit(s) not in main, PR #9, merge item M1 returned (hwt line drop M1). ");
    expect(r).toContain("(say what goes with it: -f drops the uncommitted files, -D the commits not in main)");
  });

  test("held: the hold comes first, with the person's words", () => {
    expect(en.doneReport(done({ hold: "person reviews it" }))).toContain("It is held (person reviews it): the hold comes first.");
    expect(ko.doneReport(done({ hold: "사용자가 본다" }))).toContain("사용자가 본다");
  });

  test("a folder child: nothing of its own to list", () => {
    expect(en.doneReport(done({ folder: true, dirty: 5 }))).toStartWith("Ask the person whether feat-k");
  });
});

describe("after the merge", () => {
  test("mergedKept: merged, the worktree stays, new work in a new branch, more commits miss the PR", () => {
    expect(ko.mergedKept(1, "abcdef1234567890", "docs/k", "main")).toBe(
      "PR #1 가 main 에 머지됐다(abcdef123456). 이 워크트리와 세션은 남는다. 이어서 해도 된다: 새 main 를 받아(git fetch origin 후 git switch -c <새 브랜치> origin/main, 또는 main 에서 git pull) 새 브랜치에서 한다. docs/k 에 더 커밋하면 PR 에 들어가지 않는다",
    );
    expect(en.mergedKept(null, null, "docs/k", "main")).toStartWith("docs/k is merged into main; this worktree and session stay.");
  });

  test("cleanupAsk: what was merged, the two answers, how long", () => {
    for (const m of [ko, en]) {
      const t = m.cleanupAsk(m.cleanupMerged(1, null, "feat/ko", "main"), 300);
      expect(t).toContain("hwt cleanup --ok");
      expect(t).toContain("hwt cleanup --keep");
      expect(t).toContain("300");
    }
    expect(ko.cleanupAsk(ko.cleanupMerged(1, null, "feat/ko", "main"), 300)).toStartWith("PR #1 가 main 에 머지됐다.");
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
    expect(en.verifyInTask(["signup works", "login works"])).toBe("After the deploy, these must hold in production (you check them when the line sends [post-deploy check]):\n- signup works\n- login works");
    expect(ko.verifyInTask(["signup works"])).toEndWith("\n- signup works");
  });
});
