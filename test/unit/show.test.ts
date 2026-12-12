// Unit tests of hwt line show: one word and one line for where a merge stands (showMerge), with GitHub's PR, the
// deploy runs and the runner's plan given instead of read; and what runs add up to (deployResult, deployWords).
import { describe, expect, test } from "bun:test";
import type { Run } from "../../src/deploy.ts";
import type { Ledger, Merge } from "../../src/ledger.ts";
import type { PreviewEntry } from "../../src/mq.ts";
import { deployResult, deployWords, showMerge, type GhPr, type ShowReads, type Shown } from "../../src/show.ts";

const m = (x: Partial<Merge>): Merge => ({ id: "M1", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "now", state: "queued", why: null, seq: 1, ...x });
const l = (merges: Merge[], worktrees: Record<string, unknown> = {}) => ({ mains: {}, notes: [], worktrees, merges }) as unknown as Ledger;
const SHA = "abcdef1234567";
const noRuns: NonNullable<Shown["deploy"]> = { result: "none", runs: [] };
const reads = (x: Partial<ShowReads> & { prs?: Record<string, GhPr> } = {}): ShowReads & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    pr: (ref) => (asked.push(ref), x.prs?.[ref] ?? null),
    deploy: x.deploy ?? (() => noRuns),
    preview: x.preview ?? (() => []),
    cleanupAsk: x.cleanupAsk ?? (() => 300),
  };
};
const ghMerged = (n: number, branch: string, sha = SHA): GhPr => ({ number: n, state: "MERGED", sha, branch });
const show = (ledger: Ledger, ref: string, r = reads()) => showMerge("/nowhere", ledger, ref, r);

describe("showMerge: in line", () => {
  test("its place, and what the runner would do next", () => {
    const step: PreviewEntry = { id: "M1", branch: "feat/a", state: "queued", step: { act: "merge" } };
    const s = show(l([m({})]), "M1", reads({ preview: () => [step] }));
    expect(s).toMatchObject({ state: "queued", merged: false, id: "M1", branch: "feat/a", pr: 1, place: 1 });
    expect(s!.line).toBe("not merged: in line (place 1); next: merges on the runner's next pass");
  });

  test.each([
    [{ act: "update", why: "2 commit(s) behind origin/main" }, "updated with its base on the next pass (2 commit(s) behind origin/main)"],
    [{ act: "wait", why: "CI running" }, "wait: CI running"],
    [{ act: "merged_elsewhere" }, "merged on GitHub; the line records it on its next pass"],
    [{ act: "enqueue" }, "merges on the runner's next pass"],
  ] as const)("next: %o", (step, next) => {
    const s = show(l([m({})]), "M1", reads({ preview: () => [{ id: "M1", branch: "feat/a", state: "queued", step } as PreviewEntry] }));
    expect(s!.line).toEndWith(`next: ${next}`);
  });

  test("blocked by after: says so without asking the runner", () => {
    let previewed = false;
    const ledger = l([m({ id: "M0", branch: "feat/root", seq: 0 }), m({ after: ["feat/root"] })]);
    const s = show(ledger, "M1", reads({ preview: () => ((previewed = true), []) }));
    expect(s!.line).toBe("not merged: in line (place 2); next: blocked: after feat/root");
    expect(previewed).toBe(false);
  });

  test("waiting for the person: the approve command, and the why", () => {
    const s = show(l([m({ state: "waiting_user", why: "db/**: db/m.sql" })]), "1");
    expect(s).toMatchObject({ state: "waiting_user", merged: false });
    expect(s!.line).toBe("not merged: waits for the person's approval (hwt line approve M1): db/**: db/m.sql");
  });

  test("approved ahead while it waited for the person: in line, not asking again", () => {
    expect(show(l([m({ state: "waiting_user", approved: "now" })]), "M1")!.line).toStartWith("not merged: approved; in line (place 1)");
  });

  test("approved and brought up to date: says both", () => {
    expect(show(l([m({ state: "updating", approved: "now" })]), "M1")!.line).toStartWith("not merged: approved; brought up to date with its base, waiting for CI again");
  });

  test("merging: waiting for GitHub; a PR closed on GitHub is named", () => {
    const r = reads({ prs: { "1": { number: 1, state: "CLOSED", sha: null, branch: "feat/a" } } });
    expect(show(l([m({ state: "merging" })]), "1", r)!.line).toBe(
      "not merged yet: merge submitted to the GitHub merge queue or auto-merge, waiting for it to land; the PR is closed on GitHub (the line drops it)",
    );
  });
});

describe("showMerge: GitHub over the ledger", () => {
  test("merged on GitHub before the line saw it: merged, the ledger's state kept, the deploy read", () => {
    const r = reads({ prs: { "1": ghMerged(1, "feat/a") }, deploy: () => ({ result: "success", runs: [{ workflow: "deploy.yml", status: "completed", conclusion: "success", url: "u" }] }) });
    const s = show(l([m({})]), "1", r);
    expect(s).toMatchObject({ state: "merged", merged: true, ledger_state: "queued", id: "M1", sha: SHA });
    expect(s!.line).toBe("merged on GitHub (abcdef1); the line records it on its next pass; deployed (deploy.yml success)");
  });

  test("merged outside the line after a return", () => {
    const s = show(l([m({ state: "returned" })]), "1", reads({ prs: { "1": ghMerged(1, "feat/a") } }));
    expect(s!.line).toStartWith("merged on GitHub (abcdef1); merged outside the line after it was returned");
  });

  test("a PR the ledger never had: merged, open or closed as GitHub has it; nothing: null", () => {
    const r = reads({
      prs: {
        "7": ghMerged(7, "feat/out"),
        "8": { number: 8, state: "OPEN", sha: null, branch: "feat/open" },
        "9": { number: 9, state: "CLOSED", sha: null, branch: "feat/gone" },
      },
    });
    expect(show(l([]), "7", r)).toMatchObject({ state: "merged", merged: true, id: null, pr: 7, branch: "feat/out", sha: SHA, deploy: noRuns });
    expect(show(l([]), "7", r)!.line).toBe("merged outside the merge line (abcdef1); no deploy runs on it");
    expect(show(l([]), "8", r)).toMatchObject({ state: "open", merged: false });
    expect(show(l([]), "9", r)).toMatchObject({ state: "closed", merged: false });
    expect(show(l([]), "feat/nothing", r)).toBeNull();
  });

  test("a branch the ledger never had is asked of GitHub by name", () => {
    const r = reads();
    show(l([]), "feat/out", r);
    expect(r.asked).toEqual(["feat/out"]);
  });

  test("past the merge, GitHub isn't asked: the ledger says merged", () => {
    const r = reads();
    show(l([m({ state: "done", sha: SHA })]), "1", r);
    expect(r.asked).toEqual([]);
  });
});

describe("showMerge: past the merge", () => {
  const running = (): NonNullable<Shown["deploy"]> => ({ result: "running", runs: [{ workflow: "deploy.yml", status: "in_progress", conclusion: "", url: "u" }] });

  test.each([
    ["verifying", {}, running, "merged (abcdef1); deploy check running: deploy running (deploy.yml in_progress)"],
    ["done", {}, () => noRuns, "merged (abcdef1) and finished; no deploy runs on it"],
    ["done", { check_result: "page loads" }, () => noRuns, "merged (abcdef1) and finished; no deploy runs on it; post-deploy check: page loads"],
    ["cleaning", {}, () => noRuns, "merged (abcdef1) and deployed; cleaning up the worktree"],
    ["failed", { why: "deploy check failed (exit 3)" }, () => noRuns, "merged (abcdef1), but the deploy check failed: deploy check failed (exit 3); the worktree stays for a fix in a new PR"],
  ] as const)("%s %o", (state, extra, deploy, line) => {
    const s = show(l([m({ state, sha: SHA, ...extra })]), "1", reads({ deploy }));
    expect(s).toMatchObject({ state, merged: true, sha: SHA });
    expect(s!.line).toBe(line);
  });

  test("failed in the post-deploy check: says that, not the deploy", () => {
    const x = m({ state: "failed", sha: SHA, check_result: "login broken", why: "login broken", history: [{ at: "t", from: "checking", to: "failed", by: "w", why: "post-deploy check: login broken" }] });
    expect(show(l([x]), "1")!.line).toStartWith("merged (abcdef1), but the post-deploy check found a problem: login broken");
  });

  test("checking: what it waits for; released: cleaned up next", () => {
    const x = m({ state: "checking", sha: SHA, verify: ["page loads"], checking_since: "2026-12-12T10:00:00+0900" });
    expect(show(l([x]), "1")!.line).toBe("merged (abcdef1) and deployed; waits for its working session's post-deploy check (hwt line release) since 2026-12-12T10:00:00+0900: verify: page loads");
    expect(show(l([{ ...x, released: "now", check_result: "ok" }]), "1")!.line).toBe("merged (abcdef1) and deployed; post-deploy check released (ok); cleaned up on the line's next pass");
  });

  test("cleanup_asked: waits for the session's answer, at most mergeLine.cleanupAsk", () => {
    const x = m({ state: "cleanup_asked", sha: SHA });
    const ask = (answer?: object) => ({ "feat/a": { cleanup_ask: { at: "2026-12-12T10:00:00+0900", terminal: "t", by: "line", ...(answer ? { answer } : {}) } } });
    expect(show(l([x], ask()), "1", reads({ cleanupAsk: () => 120 }))!.line).toEndWith("waits for its answer (hwt cleanup --ok | --keep) since 2026-12-12T10:00:00+0900, at most 120 s");
    expect(show(l([x], ask({ at: "now", ok: true })), "1")!.line).toEndWith("it answered hwt cleanup --ok; removed on the line's next pass");
  });
});

describe("showMerge: not merged and out of the line", () => {
  test("returned: with why", () => {
    expect(show(l([m({ state: "returned", why: "CI failed: ci" })]), "1")!.line).toBe("not merged: returned to its working session: CI failed: ci; it queues again with hwt line add once fixed");
  });

  test("dropped: whether the PR is still open", () => {
    const r = reads({ prs: { "1": { number: 1, state: "OPEN", sha: null, branch: "feat/a" } } });
    expect(show(l([m({ state: "dropped", why: "by hand" })]), "1", r)!.line).toBe("not merged: taken out of the line: by hand; the PR is still open on GitHub");
  });
});

describe("deployResult and deployWords", () => {
  const r = (status: string, conclusion: string, workflowName = "deploy.yml"): Run => ({ databaseId: 1, status, conclusion, url: "u", workflowName });
  test.each([
    [[], "none", "no deploy runs on it"],
    [[r("completed", "success"), r("completed", "skipped", "docs")], "success", "deployed (deploy.yml success, docs skipped)"],
    [[r("completed", "neutral")], "success", "deployed (deploy.yml neutral)"],
    [[r("completed", "success"), r("in_progress", "", "api")], "running", "deploy running (deploy.yml success, api in_progress)"],
    [[r("completed", "failure"), r("in_progress", "", "api")], "failure", "deploy failed (deploy.yml failure, api in_progress)"],
  ] as const)("%o", (runs, result, words) => {
    const d = deployResult([...runs]);
    expect(d.result).toBe(result);
    expect(deployWords(d)).toBe(words);
  });

  test("unreadable and nothing", () => {
    expect(deployWords({ result: "unknown", runs: [] })).toBe("deploy runs unreadable (gh)");
    expect(deployWords(undefined)).toBe("");
  });
});
