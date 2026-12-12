// Words hwt puts in front of agents and people: the instructions appended to a working session's task,
// message tags, and the session-start briefings. English by default; `"lang": "ko"` in .hwt.json (or
// HWT_LANG / the user config) switches to Korean.
import { realpathSync } from "node:fs";
import type { Lang } from "./config.ts";
import type { AfterMerge } from "./aftermerge.ts";
import type { AskReason, Delegation, Verdict } from "./delegation.ts";

/** A working session's end without a PR (hwt done): what is still only in its worktree, and what keeps it. */
export interface DoneState {
  wt: string;
  /** A plain-folder child: no checkout, nothing of its own to lose. */
  folder: boolean;
  /** Uncommitted files. */
  dirty: number;
  /** Commits not pushed; null: the branch was never pushed. */
  unpushed: number | null;
  /** Commits not in the base branch. */
  ahead: number;
  base: string;
  hold: string | null;
  task: string | null;
  pr: number | null;
  /** A merge item left behind (returned, failed): dropped with the worktree. */
  merge: { id: string; state: string } | null;
}

/** The hwt rm a [done] report proposes: -f/-D only for what is there to lose, the task closed as done. */
function doneRm(s: DoneState): string {
  const f = [
    ...(s.hold ? ["--release-hold", '--person-said-done "<…>"'] : []),
    ...(s.dirty ? ["-f"] : []),
    ...(s.folder ? [] : ["-D"]),
    "--kill-agents",
    ...(s.task ? ["--task", "done"] : []),
  ];
  return `hwt rm ${f.join(" ")} ${s.wt}`;
}

export interface Messages {
  tags: {
    worktreeRequest: string;
    stopRequest: string;
    taskProposal: string;
    mergeRequest: string;
    decisionShare: string;
    rebaseRequest: string;
    promoted: string;
    returned: string;
    approval: string;
    baseUpdated: string;
    deployFailed: string;
    unblocked: string;
    merged: string;
    postDeploy: string;
    postDeployProblem: string;
    checkOverdue: string;
    cleanupHeld: string;
    cleanupCheck: string;
    done: string;
    afterMerge: string;
  };
  /** After a [done] tell: what is still only in the worktree, and asking the person whether it can go. */
  doneReport(s: DoneState): string;
  /** To the working session after hwt done. */
  doneHint: string;
  /** To the working session once its PR is deployed: what to check, and how to answer. */
  postDeployCheck(id: string, verify: string[], post: string[]): string;
  /** [merged] after a release that deferred checks: what now waits as the main's tasks. */
  deferredChecks(deferred: { check: string; task: string }[]): string;
  /** The criteria the main set at hwt new, appended to the task. */
  verifyInTask(verify: string[]): string;
  /** After the runner merged the base into a PR branch: what the working session does. */
  baseUpdated: string;
  /** Why cleanup kept a merged worktree whose session the person is still talking with (its hold reason). */
  stillTalking(how: string): string;
  /** To the owning main: the worktree stayed for that talk; ask the person, then remove it. */
  cleanupHeld(wt: string, why: string): string;
  /** [cleanup check] to a live working session before its worktree goes: what happened (what), how to answer. */
  cleanupAsk(what: string, secs: number): string;
  /** What [cleanup check] says happened: its PR merged (the line's cleanup). */
  cleanupMerged(pr: number | null, sha: string | null, branch: string, base: string): string;
  /** What [cleanup check] says happened: the main removes the worktree (hwt rm). */
  cleanupRemoving(wt: string): string;
  /** In [merged] to the main: the worktree waits for its session's answer. */
  cleanupAskNote(secs: number): string;
  /** To the main ([cleanup held]): its session answered --keep. Not the person's word. */
  cleanupKept(wt: string, reason: string): string;
  /** The hold reason a --keep answer sets. */
  cleanupKeptHold(reason: string): string;
  /** The hold reason when the time ran out while its session works. */
  cleanupNoAnswer(secs: number): string;
  /** To the main ([cleanup check]), after hwt rm asked: its session answered --ok; run hwt rm again. */
  cleanupOkRm(wt: string): string;
  /** hwt rm's output once it asked, or while it waits: run it again after the answer. */
  cleanupRmWait(wt: string, since: string, secs: number, working: boolean, first: boolean): string;
  /** To the working session of a worktree cleanup kept (on hold, still talking): its PR merged; how to go on. */
  mergedKept(pr: number | null, sha: string | null, branch: string, base: string): string;
  /** To the working session: work on its branch after the merge isn't in it; how to put it in a new PR. */
  afterMergeWorker(pr: number | null, branch: string, a: AfterMerge, base: string): string;
  /** [merge approval]: why the line asks, by kind. */
  approvalReasons(rs: AskReason[]): string;
  /** [merge approval]: whether a delegation (hwt line policy) lets the main say yes itself. */
  approvalVerdict(v: Verdict, id: string): string;
  /** After a return: how to get back in line. */
  requeue: string;
  /** Appended to a log entry put in front of a main: it only keeps the main's picture current. */
  fyi(id: string): string;
  workerInstructions(self: string): string;
  taskProposal(id: string, title: string, touches: string): string;
  mainOnly(main: string, cmd: string, sessions: string): string;
  promoted(wt: string, branch: string): string;
  /** Added to a folder child's task: it shares the folder, and has no PR or merge line. */
  folderChild(name: string, folder: string): string;
  sessionStartMain(repo: string, claimed: boolean): string;
  sessionStartWorker(repo: string, wt: string, branch: string, self: string): string;
}

const words = (d: Delegation) => `"${d.words.length > 160 ? `${d.words.slice(0, 160)}…` : d.words}"`;
const scopeEn = (d: Delegation) => `delegation ${d.id} (${d.branch ? `for ${d.branch}` : "every PR"}: ${words(d)})`;
const scopeKo = (d: Delegation) => `위임 ${d.id} (${d.branch ? `${d.branch} 에 대한 것` : "모든 PR"}: ${words(d)})`;

const en: Messages = {
  tags: {
    worktreeRequest: "[worktree request]",
    stopRequest: "[stop request]",
    taskProposal: "[task proposal]",
    mergeRequest: "[merge request]",
    decisionShare: "[decision]",
    rebaseRequest: "[rebase request]",
    promoted: "[now a main]",
    returned: "[merge returned]",
    approval: "[merge approval]",
    baseUpdated: "[base updated]",
    deployFailed: "[deploy failed]",
    unblocked: "[unblocked]",
    merged: "[merged]",
    postDeploy: "[post-deploy check]",
    postDeployProblem: "[post-deploy problem]",
    checkOverdue: "[check overdue]",
    cleanupHeld: "[cleanup held]",
    cleanupCheck: "[cleanup check]",
    done: "[done]",
    afterMerge: "[after merge]",
  },
  doneReport: (s) => {
    const left = s.folder
      ? []
      : [
          ...(s.dirty ? [`${s.dirty} uncommitted file(s)`] : []),
          ...(s.unpushed === null ? (s.ahead ? ["never pushed"] : []) : s.unpushed ? [`${s.unpushed} commit(s) not pushed`] : []),
          ...(s.ahead ? [`${s.ahead} commit(s) not in ${s.base}`] : []),
          ...(s.pr ? [`PR #${s.pr}`] : []),
          ...(s.merge ? [`merge item ${s.merge.id} ${s.merge.state} (hwt line drop ${s.merge.id})`] : []),
        ];
    const state = s.folder ? "" : left.length ? `left in it: ${left.join(", ")}. ` : `nothing left in it (committed, pushed, nothing beyond ${s.base}). `;
    const lose = s.dirty || s.ahead ? ` (say what goes with it: ${[s.dirty ? "-f drops the uncommitted files" : "", s.ahead ? `-D the commits not in ${s.base}` : ""].filter(Boolean).join(", ")})` : "";
    return s.hold
      ? `${state}It is held (${s.hold}): the hold comes first. Remove it only once the person says they are done with it, passing their words: ${doneRm(s)}`
      : `${state}Ask the person whether ${s.wt} and its session can go${lose}; only on their yes: ${doneRm(s)}`;
  },
  doneHint: "told the main; end your turn. The main asks the person whether to remove this worktree. If the person keeps talking with you here, keep going: nothing is removed without their yes",
  postDeployCheck: (id, verify, post) =>
    `deployed. Check production now, read-only and with test accounts only:\n` +
    [...verify.map((v) => `- (main's criterion) ${v}`), ...post.map((v) => `- (implementation risk) ${v}`)].join("\n") +
    `\nAll fine: hwt line release ${id} --result "what you saw, per item" (the line then cleans up this worktree). ` +
    `An item that can't be seen yet (a nightly job, the next app release): don't wait for it, add --defer "<what to check, and when>" per item; it goes to the main as a task and the worktree is still cleaned up. ` +
    `Something wrong: hwt line problem ${id} "what and how" (the worktree stays, the main hears it and decides with the person whether to revert; fixes go in a new PR from here)`,
  deferredChecks: (d) =>
    `Deferred post-deploy checks, now your tasks (check each once it can be seen, then hwt task done <id>):\n${d.map((x) => `- ${x.task}: ${x.check}`).join("\n")}`,
  verifyInTask: (verify) =>
    `After the deploy, these must hold in production (you check them when the line sends [post-deploy check]):\n${verify.map((v) => `- ${v}`).join("\n")}`,
  fyi: (id) => `(FYI, nothing to do and no ack: hwt inbox --log ${id})`,
  baseUpdated: "its turn came and the merge line merged the base into the PR branch; git pull before committing more. CI runs again, nothing else to do",
  approvalReasons: (rs) =>
    `why it asks: ${rs.map((r) => ({
      path: `mergeApproval.paths ${r.text}`,
      lines: `mergeApproval.maxLines (${r.text})`,
      note: `--ask-merge note (${r.text.replace(/^note: /, "")})`,
      protection: "branch protection (GitHub wants its own review)",
    })[r.kind]).join(" · ")}`,
  approvalVerdict: (v, id) => {
    if (v.delegated) {
      return `delegated: ${scopeEn(v.by)} — the person handed this approval to you, don't ask again: hwt line approve ${id} now`;
    }
    if (!v.by) return "no delegation: ask the person";
    return `${scopeEn(v.by)} doesn't cover it: ${v.why === "note" ? "a --ask-merge note says the person looks at this one themselves" : "GitHub branch protection wants its own review"}; ask the person`;
  },
  requeue: "Fix it, push, then hwt line add --pr <n> again (you keep your place in line)",
  afterMergeWorker: (pr, branch, a, base) => {
    const h = a.merged_head.slice(0, 7);
    const what = [a.commits ? `${a.commits} commit(s) after it${a.pushed ? " (pushed to origin)" : ""}` : "", a.dirty ? "the uncommitted changes in this worktree" : ""].filter(Boolean).join(" and ");
    return `${pr ? `PR #${pr}` : branch} was merged at ${h}; ${what} are NOT in it and won't reach ${base} by themselves. Don't say they are in ${pr ? `PR #${pr}` : "the merge"}. ` +
      `Put them in a new PR from here: git switch -c <new branch> (uncommitted changes come along; commit them), git rebase --onto origin/${base} ${h}, ` +
      `git push -u origin <new branch>, gh pr create, then hwt line add --pr <n>. If the person says to drop them instead, ask them and tell the main with hwt tell.`;
  },
  workerInstructions: (self) =>
    `[hwt] Don't report progress, status or completion to the main session: every tell is a turn in its conversation. ` +
    `Tell it only what it has to decide, with \`${self} tell "..."\` (never hc send): ` +
    `[worktree request], [task proposal] (\`${self} task add\`), and anything that affects other work. ` +
    `To merge, push, open the PR and right away run \`${self} line add --pr <n>\` (don't wait for CI: the line waits for it): that is the whole report. Questions that only matter inside this task go straight to the person ` +
    `on this screen, not through the main session. If their answer is a decision other work depends on, tell the main session with [decision]. ` +
    `Not a report, but a record: the moment you do something that leaves a trace outside this branch (a console, a production database, a store, a secret or env file value, an outside account) or the person settles scope or a decision with you here, write it down with \`${self} fact "what, where"\` (no secret values). It wakes no one and the main reads it before saying something isn't done. ` +
    `After line add, end your turn: don't wait for or poll CI, the merge or the deploy (no gh pr view/checks loops, no sleep; ${self} wait, ack and inbox are the main session's, except inbox --log for this worktree's log). ` +
    `The merge line does all of that and sends you a message only when you have something to do; when merged, it removes this worktree. ` +
    `If your change carries a risk only production shows (a migration, deploy or infra, native server.url, a live integration), add what to check: line add --post-deploy "…" (repeatable); after the deploy you get [post-deploy check]. ` +
    `If the work ends without a PR (an investigation, an ops task, getting something ready), run \`${self} done "what came of it"\` and end your turn: it tells the main what is still only in this worktree, and the main asks the person whether to remove it. ` +
    `If a [rebase request], [merge returned] or [deploy failed] comes back, fix it here and line add again, without telling the main; ` +
    `while the PR is in line, a change is just commit and push: the line reads the PR's latest commits (no line add again, no line drop). ` +
    `But a commit is in the PR only if it was pushed before the merge: after pushing, look once (gh pr view <n>, not a loop) that the PR was still open before saying it is in; merged already, it isn't: say so and put it in a new PR ([after merge] tells you how). ` +
    `If the person is still polishing it with you on this screen (a held task, or they keep asking for changes), line add when they say it is done. ` +
    `When its turn comes the line may merge the base into your PR branch without a message (a [base updated] record in ${self} inbox --log): after line add, git pull before committing more. ` +
    `If the person wants this session to become a main session of its own (to split its work further), run \`${self} claim\` here.`,
  taskProposal: (id, title, touches) =>
    `[task proposal] ${id} ${title}${touches ? ` (touches: ${touches})` : ""} — please decide with hwt task ls`,
  folderChild: (name, folder) =>
    `[hwt] You are child session "${name}" in ${folder}, a plain folder (no git): other sessions work in the same folder, ` +
    `so change only the files your task is about and say in hwt tell which ones you changed. There is no PR or merge line here; ` +
    `report the end with hwt done "what came of it".`,
  stillTalking: (how) => `still talking after the merge (${how})`,
  cleanupHeld: (wt, why) =>
    `merged, but the worktree ${wt} and its session stay: ${why}. Ask the person whether they are done talking with that session ` +
    `(don't guess from its screen or its turns: a turn that isn't from your own hwt send is theirs). Only once they say so, pass their words: ` +
    `hwt hold --release ${wt} --person-said-done "<what they said>", then hwt rm -D --kill-agents ${wt} ` +
    `(or hwt rm --release-hold --person-said-done "…" -D --kill-agents ${wt}). Without their words hwt refuses while the session has talked since`,
  cleanupAsk: (what, secs) =>
    `${what}. Before this worktree and session go: is anything of this work kept outside the worktree (a patch or notes in a scratchpad, ` +
    `a plan not done yet, a measurement or a background job still running)? If so: hwt cleanup --keep "<what, and why>" (the worktree stays; ` +
    `your main asks the person). If not: hwt cleanup --ok. Then end your turn. No answer in ${secs} s: it goes after the usual checks ` +
    `(uncommitted changes, unpushed commits), or stays if you are working then`,
  cleanupMerged: (pr, sha, branch, base) => `${pr ? `PR #${pr}` : branch} is merged into ${base}${sha ? ` as ${sha.slice(0, 12)}` : ""}`,
  cleanupRemoving: (wt) => `your main is removing this worktree (${wt}) with hwt rm`,
  cleanupAskNote: (secs) => `worktree: its session was asked first ([cleanup check]); it goes once it answers hwt cleanup --ok, or after ${secs} s`,
  cleanupKept: (wt, reason) =>
    `its session answered the cleanup check with --keep: ${reason}. The worktree ${wt} and its session stay, on hold. ` +
    `That answer is the session's, not the person's: tell the person what it keeps and ask whether it can go. Only on their words: ` +
    `hwt hold --release ${wt} --person-said-done "<what they said>", then hwt rm -D --kill-agents ${wt}`,
  cleanupKeptHold: (reason) => `kept by its session at cleanup: ${reason}`,
  cleanupNoAnswer: (secs) => `no answer to the cleanup check in ${secs} s, and its session is working`,
  cleanupOkRm: (wt) =>
    `its session answered the cleanup check with --ok: nothing of its work is left outside ${wt}. Run your hwt rm of ${wt} again`,
  cleanupRmWait: (wt, since, secs, working, first) =>
    (first ? `asked its session first ([cleanup check]); nothing removed. ` : `its session was asked at ${since} and hasn't answered${working ? " (it is working)" : ""}; nothing removed. `) +
    `Run this hwt rm again once it answers hwt cleanup --ok (hwt tells you), or after ${secs} s` +
    `${working ? " if it is no longer working" : ""}. An answer --keep holds it: ask the person. ` +
    `hwt rm --no-ask … ${wt} removes it without asking, only when the person said so`,
  mergedKept: (pr, sha, branch, base) =>
    `${pr ? `PR #${pr}` : branch} is merged into ${base}${sha ? ` as ${sha.slice(0, 12)}` : ""}; this worktree and session stay. ` +
    `You may go on: get the new ${base} (git fetch origin, then git switch -c <new branch> origin/${base}, or git pull on ${base}) and work in a new branch. ` +
    `More commits on ${branch} don't go into the PR`,
  promoted: (wt, branch) =>
    `[now a main] ${wt} (${branch}) is a main session of its own now: it owns this worktree and its PR, and no longer reports to you`,
  mainOnly: (main, cmd, now) =>
    `hwt ${cmd} runs only from a main session: in ${main}, or in a worktree whose session ran hwt claim (this repo's .hwt.json has mainSession).\n` +
    `A working session reports with: hwt tell "[worktree request|task proposal|merge request|decision] ..." ` +
    `(merge: hwt line add --pr <n> right after opening the PR, then end your turn; the line messages you if needed)${now ? `  (main session now: ${now})` : ""}`,
  sessionStartMain: (repo, claimed) =>
    `[hwt] This session is a main session of ${repo}${claimed ? " (claimed: the worktrees it makes report here with hwt tell)" : ""}. ` +
    `There can be other main sessions, each with its own working sessions: hwt status, task, inbox and line next show this one's; ` +
    `take over a gone main's worktrees with hwt adopt. ` +
    `Work the hwt way: the task list is hwt task, record the person's decisions and permissions right away with hwt note, ` +
    `hand implementation to working sessions with hwt new, merge one at a time through hwt line, and run the repo's gc after hwt rm. ` +
    `To see what another session is doing use hwt peek <worktree> (not hc read): its conversation, messages and answers only (--tools, --thinking, --screen when you need more). ` +
    `Working sessions don't report progress; what they did outside their branch or settled with the person is in hwt fact ls: before saying something isn't done or you don't know, hwt fact ls --grep <word> (--all: every main's). ` +
    `Below is the ledger (hwt status) in short.`,
  sessionStartWorker: (repo, wt, branch, self) =>
    `[hwt] This session is a working session of ${repo} (worktree ${wt}, branch ${branch}). Change only this worktree; ` +
    `don't create or remove worktrees and don't merge. Don't report progress or completion to the main session. Reach it only for ` +
    `what it decides, with ${self} tell "[…] …" (never hc send): [worktree request], [task proposal] (${self} task add), [decision]. What you do outside this branch (consoles, production data, stores, secrets, outside accounts) and what the person settles with you here: ${self} fact "…" right away (wakes no one). ` +
    `To merge: push, open the PR, ${self} line add --pr <n> (that is the report), then end your turn without waiting or polling: what needs fixing comes to you as a message. Work that ends without a PR: ${self} done "what came of it", then end your turn. Questions that only matter inside this task go straight to the person. ` +
    `If the person wants this session to become a main session of its own, run ${self} claim here.`,
};

const ko: Messages = {
  tags: {
    worktreeRequest: "[워크트리 요청]",
    stopRequest: "[종료 요청]",
    taskProposal: "[작업 제안]",
    mergeRequest: "[머지 요청]",
    decisionShare: "[결정 공유]",
    rebaseRequest: "[리베이스 요청]",
    promoted: "[메인 독립]",
    returned: "[머지 반려]",
    approval: "[머지 승인 요청]",
    baseUpdated: "[베이스 반영]",
    deployFailed: "[배포 확인 실패]",
    unblocked: "[선행 완료]",
    merged: "[머지 완료]",
    postDeploy: "[배포 점검]",
    postDeployProblem: "[배포 후 이상]",
    checkOverdue: "[점검 미완료]",
    cleanupHeld: "[정리 보류]",
    cleanupCheck: "[정리 확인]",
    done: "[완료]",
    afterMerge: "[머지 뒤 변경]",
  },
  doneReport: (s) => {
    const left = s.folder
      ? []
      : [
          ...(s.dirty ? [`커밋 안 된 파일 ${s.dirty}개`] : []),
          ...(s.unpushed === null ? (s.ahead ? ["한 번도 push 안 함"] : []) : s.unpushed ? [`push 안 된 커밋 ${s.unpushed}개`] : []),
          ...(s.ahead ? [`${s.base} 에 없는 커밋 ${s.ahead}개`] : []),
          ...(s.pr ? [`PR #${s.pr}`] : []),
          ...(s.merge ? [`머지 항목 ${s.merge.id} ${s.merge.state} (hwt line drop ${s.merge.id})`] : []),
        ];
    const state = s.folder ? "" : left.length ? `남은 것: ${left.join(", ")}. ` : `남은 것 없음(모두 커밋·push, ${s.base} 밖 커밋 없음). `;
    const lose = s.dirty || s.ahead ? `(함께 사라지는 것을 말한다: ${[s.dirty ? "-f 는 커밋 안 된 파일을" : "", s.ahead ? `-D 는 ${s.base} 에 없는 커밋을` : ""].filter(Boolean).join(", ")} 버린다)` : "";
    return s.hold
      ? `${state}hold 중이다(${s.hold}): hold 규칙이 먼저다. 사용자가 그 세션과 끝났다고 말할 때만 그 말을 넘겨 지운다: ${doneRm(s)}`
      : `${state}사용자에게 ${s.wt} 와 그 세션을 지워도 되는지 묻는다${lose}. 그러라고 할 때만: ${doneRm(s)}`;
  },
  doneHint: "메인에 알렸다. 턴을 끝낸다. 이 워크트리를 지울지는 메인이 사용자에게 묻는다. 사용자가 여기서 계속 이야기하면 이어서 한다: 사용자가 허락하기 전에는 지워지지 않는다",
  postDeployCheck: (id, verify, post) =>
    `배포됐다. 지금 운영에서 아래를 점검한다(읽기 전용, 테스트 계정만):\n` +
    [...verify.map((v) => `- (메인 기준) ${v}`), ...post.map((v) => `- (구현 위험) ${v}`)].join("\n") +
    `\n이상 없으면: hwt line release ${id} --result "항목별로 본 것" (그 뒤 라인이 이 워크트리를 정리한다). ` +
    `지금 확인할 수 없는 항목(밤 작업, 다음 앱 릴리스 뒤 등)은 기다리지 말고 항목마다 --defer "<무엇을, 언제 볼지>" 를 붙인다: 메인의 태스크로 넘어가고 워크트리는 그대로 정리된다. ` +
    `이상 있으면: hwt line problem ${id} "무엇이 어떻게" (워크트리는 남고 메인에 알려진다. revert 는 메인이 사용자와 정하고, 고침은 여기서 새 PR)`,
  deferredChecks: (d) =>
    `미룬 배포 뒤 점검, 태스크로 넘어왔다(볼 수 있게 되면 점검하고 hwt task done <id>):\n${d.map((x) => `- ${x.task}: ${x.check}`).join("\n")}`,
  verifyInTask: (verify) =>
    `배포 뒤 운영에서 성립해야 할 것(라인이 [배포 점검] 을 보내면 점검한다):\n${verify.map((v) => `- ${v}`).join("\n")}`,
  fyi: (id) => `(알림: 할 일 없음, ack 불필요 · hwt inbox --log ${id})`,
  baseUpdated: "차례가 와서 머지 라인이 베이스 브랜치를 PR 브랜치에 반영했다. 더 커밋하기 전에 git pull 한다. CI 는 다시 돌고, 따로 할 일은 없다",
  approvalReasons: (rs) =>
    `묻는 이유: ${rs.map((r) => ({
      path: `mergeApproval.paths ${r.text}`,
      lines: `mergeApproval.maxLines (${r.text})`,
      note: `--ask-merge 메모 (${r.text.replace(/^note: /, "")})`,
      protection: "브랜치 보호(GitHub 리뷰가 필요하다)",
    })[r.kind]).join(" · ")}`,
  approvalVerdict: (v, id) => {
    if (v.delegated) {
      return `위임됨: ${scopeKo(v.by)} — 사용자가 이 승인을 맡겼다. 다시 묻지 말고 바로 hwt line approve ${id}`;
    }
    if (!v.by) return "위임 없음: 사용자에게 묻는다";
    return `${scopeKo(v.by)} 은 이것을 덮지 않는다: ${v.why === "note" ? "--ask-merge 메모가 있다(사용자가 직접 본다)" : "GitHub 브랜치 보호가 리뷰를 요구한다"}. 사용자에게 묻는다`;
  },
  requeue: "고쳐서 push 한 뒤 hwt line add --pr <n> 을 다시 한다(줄 순서는 유지된다)",
  afterMergeWorker: (pr, branch, a, base) => {
    const h = a.merged_head.slice(0, 7);
    const what = [a.commits ? `그 뒤 커밋 ${a.commits}개${a.pushed ? "(origin 에 push 됨)" : ""}` : "", a.dirty ? "이 워크트리의 커밋 안 된 변경" : ""].filter(Boolean).join(", ");
    return `${pr ? `PR #${pr}` : branch} 는 ${h} 에서 머지됐다. 그 뒤의 것은 거기에 들어 있지 않고 저절로 ${base} 에 가지 않는다: ${what}. ${pr ? `PR #${pr}` : "머지"}에 들어 있다고 말하지 않는다. ` +
      `여기서 새 PR 로 올린다: git switch -c <새 브랜치>(커밋 안 된 변경도 따라온다. 커밋한다), git rebase --onto origin/${base} ${h}, ` +
      `git push -u origin <새 브랜치>, gh pr create, 그다음 hwt line add --pr <n>. 사용자가 버리자고 하면 사용자에게 확인하고 hwt tell 로 메인에 알린다.`;
  },
  workerInstructions: (self) =>
    `[hwt] 메인 세션에 진행 상황·완료를 보고하지 않는다(tell 하나하나가 메인 대화의 한 턴이 된다). ` +
    `메인이 판단할 것만 \`${self} tell "..."\` 로 보낸다(hc send 금지): [워크트리 요청]·[작업 제안](\`${self} task add\`)·다른 작업에 영향을 주는 일. ` +
    `머지는 push 하고 PR 을 열자마자 \`${self} line add --pr <n>\` 만 하면 된다(CI 를 기다리지 않는다, 라인이 기다린다. 그게 보고 전부다). 이 작업 안에서만 필요한 질문은 메인을 거치지 않고 이 화면에서 ` +
    `사용자에게 직접 묻는다. 그 답이 다른 작업에도 걸리는 결정이면 [결정 공유] 로 메인에 알린다. ` +
    `보고가 아니라 기록: 이 브랜치 밖에 흔적을 남긴 일(콘솔, 운영 DB, 스토어, 비밀값·env 파일, 외부 계정)을 했거나 사용자가 이 화면에서 범위·결정을 정하면 그 즉시 \`${self} fact "무엇을 어디에"\` 로 남긴다(비밀값 자체는 적지 않는다). 메인을 깨우지 않고, 메인은 "아직 안 했다"고 말하기 전에 이것을 본다. ` +
    `line add 뒤에는 턴을 끝낸다. CI·머지·배포를 기다리거나 반복 확인하지 않는다(gh pr view/checks 반복, sleep 금지. ${self} wait·ack·inbox 는 메인 전용, 이 워크트리의 기록을 보는 inbox --log 만 된다). ` +
    `그건 머지 라인이 다 하고, 할 일이 생길 때만 이 세션에 메시지가 온다. 머지되면 이 워크트리는 라인이 정리한다. ` +
    `운영에서만 드러나는 위험(마이그레이션, 배포·인프라, 네이티브 server.url, 운영 연동)이 있는 변경이면 line add --post-deploy "…"(여러 번 가능)로 점검할 것을 덧붙인다. 배포 뒤 [배포 점검] 이 온다. ` +
    `PR 없이 끝나는 일(조사, 운영 작업, 준비 작업)이면 끝났을 때 \`${self} done "결과 한 줄"\` 하고 턴을 끝낸다: 이 워크트리에만 남은 것을 메인에 알리고, 지울지는 메인이 사용자에게 묻는다. ` +
    `[리베이스 요청]·[머지 반려]·[배포 확인 실패] 가 오면 메인에 알리지 말고 여기서 고쳐 다시 line add 한다. ` +
    `줄에 있는 동안 고친 것은 commit·push 만 하면 된다(라인이 PR 의 최신 커밋을 읽는다. 다시 line add·line drop 하지 않는다). ` +
    `단 커밋은 머지 전에 push 됐을 때만 PR 에 들어간다: push 한 뒤 PR 이 아직 열려 있었는지 한 번(gh pr view <n>, 반복 금지) 확인하고 나서 들어 있다고 말한다. 이미 머지됐으면 들어 있지 않다: 그렇게 말하고 새 PR 로 올린다([머지 뒤 변경] 이 방법을 알려 준다). ` +
    `사용자가 이 화면에서 계속 다듬는 중이면(hold 작업, 계속 수정 요청) 사용자가 됐다고 할 때 line add 한다. 차례가 오면 라인이 메시지 없이 베이스를 PR 브랜치에 반영할 수 있다(${self} inbox --log 의 [베이스 반영] 기록). line add 뒤에 더 커밋하려면 먼저 git pull 한다. ` +
    `사용자가 이 세션을 독립된 메인 세션으로 만들자고 하면(작업을 더 나눠 맡기려고) 여기서 \`${self} claim\` 한다.`,
  taskProposal: (id, title, touches) =>
    `[작업 제안] ${id} ${title}${touches ? ` (touches: ${touches})` : ""} — hwt task ls 로 판단해 주세요`,
  folderChild: (name, folder) =>
    `[hwt] 이 세션은 ${folder} 의 자식 세션 "${name}" 이다. git 이 아닌 일반 폴더라 다른 세션도 같은 폴더에서 일한다. ` +
    `맡은 작업의 파일만 고치고, 바꾼 파일을 hwt tell 로 알린다. 여기엔 PR·머지 라인이 없으니 끝나면 hwt done "결과 한 줄" 로 알린다.`,
  stillTalking: (how) => `머지 뒤에도 대화 중이라 남김 (${how})`,
  cleanupHeld: (wt, why) =>
    `머지는 끝났지만 워크트리 ${wt} 와 그 세션을 남겼다: ${why}. 사용자에게 그 세션과 이야기가 끝났는지 묻는다` +
    `(화면이나 턴으로 짐작하지 않는다: 내 hwt send 가 아닌 턴은 사용자의 대화다). 사용자가 끝났다고 했을 때만 그 말을 넘긴다: ` +
    `hwt hold --release ${wt} --person-said-done "<사용자의 말>" 후 hwt rm -D --kill-agents ${wt} ` +
    `(또는 hwt rm --release-hold --person-said-done "…" -D --kill-agents ${wt}). 그 말 없이는 그 뒤로 대화가 있었으면 hwt 가 거부한다`,
  cleanupAsk: (what, secs) =>
    `${what}. 이 워크트리와 세션을 지우기 전에 묻는다: 이 작업의 것이 워크트리 밖에 남아 있는가(scratchpad 의 패치·메모, 아직 남은 계획, ` +
    `돌고 있는 측정·백그라운드 작업)? 있으면 hwt cleanup --keep "<무엇을, 왜>"(워크트리가 남고 메인이 사용자에게 묻는다). ` +
    `없으면 hwt cleanup --ok. 그리고 턴을 끝낸다. ${secs}초 안에 답이 없으면 평소 검사(커밋 안 한 변경, push 안 한 커밋)대로 지운다. 그때 작업 중이면 남긴다`,
  cleanupMerged: (pr, sha, branch, base) => `${pr ? `PR #${pr}` : branch} 가 ${base} 에 머지됐다${sha ? `(${sha.slice(0, 12)})` : ""}`,
  cleanupRemoving: (wt) => `메인이 이 워크트리(${wt})를 hwt rm 으로 지우려 한다`,
  cleanupAskNote: (secs) => `워크트리: 먼저 그 세션에 물었다([정리 확인]). hwt cleanup --ok 답이 오거나 ${secs}초가 지나면 지운다`,
  cleanupKept: (wt, reason) =>
    `그 세션이 정리 확인에 --keep 으로 답했다: ${reason}. 워크트리 ${wt} 와 그 세션은 hold 로 남는다. ` +
    `그 답은 세션의 말이지 사용자의 말이 아니다: 무엇을 남기는지 사용자에게 알리고 지워도 되는지 묻는다. 사용자가 말했을 때만: ` +
    `hwt hold --release ${wt} --person-said-done "<사용자의 말>" 후 hwt rm -D --kill-agents ${wt}`,
  cleanupKeptHold: (reason) => `정리 때 세션이 남김: ${reason}`,
  cleanupNoAnswer: (secs) => `정리 확인에 ${secs}초 동안 답이 없고 세션이 작업 중`,
  cleanupOkRm: (wt) => `그 세션이 정리 확인에 --ok 로 답했다: 워크트리 밖에 남은 것이 없다. ${wt} 의 hwt rm 을 다시 실행한다`,
  cleanupRmWait: (wt, since, secs, working, first) =>
    (first ? `먼저 그 세션에 물었다([정리 확인]). 아무것도 지우지 않았다. ` : `${since} 에 물었고 아직 답이 없다${working ? "(작업 중)" : ""}. 아무것도 지우지 않았다. `) +
    `hwt cleanup --ok 답이 오면(hwt 가 알린다) 또는 ${secs}초 뒤${working ? " 작업이 끝났으면" : ""} 이 hwt rm 을 다시 실행한다. ` +
    `--keep 답이면 hold 로 남는다: 사용자에게 묻는다. hwt rm --no-ask … ${wt} 는 묻지 않고 지운다(사용자가 그렇게 하라고 했을 때만)`,
  mergedKept: (pr, sha, branch, base) =>
    `${pr ? `PR #${pr}` : branch} 가 ${base} 에 머지됐다${sha ? `(${sha.slice(0, 12)})` : ""}. 이 워크트리와 세션은 남는다. ` +
    `이어서 해도 된다: 새 ${base} 를 받아(git fetch origin 후 git switch -c <새 브랜치> origin/${base}, 또는 ${base} 에서 git pull) 새 브랜치에서 한다. ` +
    `${branch} 에 더 커밋하면 PR 에 들어가지 않는다`,
  promoted: (wt, branch) =>
    `[메인 독립] ${wt} (${branch}) 는 이제 독립된 메인 세션이다: 이 워크트리와 PR 을 스스로 맡고, 더는 이쪽에 보고하지 않는다`,
  mainOnly: (main, cmd, now) =>
    `hwt ${cmd} 는 메인 세션에서만 돈다: ${main}, 또는 세션이 hwt claim 한 워크트리(.hwt.json 의 mainSession).\n` +
    `작업 세션은 hwt tell "[워크트리 요청|작업 제안|머지 요청|결정 공유] ..." 로 보고한다 ` +
    `(머지: PR 을 열자마자 hwt line add --pr <n> 하고 턴을 끝낸다. 할 일이 생기면 라인이 메시지를 보낸다)${now ? `  (지금 메인 세션: ${now})` : ""}`,
  sessionStartMain: (repo, claimed) =>
    `[hwt] 이 세션은 ${repo} 의 메인 세션 중 하나다${claimed ? " (hwt claim 완료, 이 세션이 만든 워크트리의 hwt tell 이 여기로 온다)" : ""}. ` +
    `메인 세션은 여럿일 수 있고 각자 자기 작업 세션을 둔다: hwt status·task·inbox·line next 는 이 세션 것만 보여 준다. ` +
    `사라진 메인의 워크트리는 hwt adopt 로 넘겨받는다. ` +
    `작업 방식은 hwt 를 따른다: 작업 목록은 hwt task, 사용자 결정·허락은 받는 즉시 hwt note, 구현은 hwt new 로 작업 세션에 맡기고 ` +
    `머지는 hwt line 으로 하나씩, hwt rm 뒤에는 레포의 gc. ` +
    `다른 세션이 하는 일은 hc read 가 아니라 hwt peek <worktree> 로 본다: 대화(메시지와 답)만 보여 준다(더 필요할 때만 --tools·--thinking·--screen). ` +
    `작업 세션은 진행을 보고하지 않는다. 브랜치 밖에서 한 일과 사용자와 정한 것은 hwt fact ls 에 있다: "아직 안 했다/모른다"고 말하기 전에 hwt fact ls --grep <단어>(--all: 모든 메인 것)부터 본다. 아래는 장부(hwt status) 요약이다.`,
  sessionStartWorker: (repo, wt, branch, self) =>
    `[hwt] 이 세션은 ${repo} 의 작업 세션이다(워크트리 ${wt}, 브랜치 ${branch}). 자기 워크트리만 고치고, 워크트리를 만들거나 지우거나 ` +
    `머지하지 않는다. 메인에 진행 상황·완료를 보고하지 않고, 메인이 판단할 것만 ${self} tell "[…] …" 로 보낸다(hc send 금지): ` +
    `[워크트리 요청]·[작업 제안](${self} task add)·[결정 공유]. 브랜치 밖에서 한 일(콘솔, 운영 데이터, 스토어, 비밀값, 외부 계정)과 사용자가 여기서 정한 범위·결정은 그 즉시 ${self} fact "…" 로 남긴다(아무도 깨우지 않는다). 머지는 push·PR 뒤 ${self} line add --pr <n> 이 보고 전부이고, 그 뒤에는 기다리거나 반복 확인하지 않고 턴을 끝낸다(고칠 것이 생기면 메시지가 온다). PR 없이 끝나는 일은 ${self} done "결과 한 줄" 뒤 턴을 끝낸다. 이 작업 안에서만 필요한 질문은 사용자에게 직접 묻는다. ` +
    `사용자가 이 세션을 독립된 메인 세션으로 만들자고 하면 여기서 ${self} claim 한다.`,
};

export function messages(lang: Lang): Messages {
  return lang === "ko" ? ko : en;
}

/**
 * How an agent should invoke this hwt: HWT_SELF, else the `hwt` on PATH when it is this binary (a stable path
 * such as Homebrew's /opt/homebrew/bin/hwt, not the versioned Cellar path an upgrade deletes), else this binary,
 * or `bun <cli.ts>` in development. Agents keep the path in their instructions for as long as they run.
 */
export function selfCommand(): string {
  if (process.env.HWT_SELF) return process.env.HWT_SELF;
  const exe = process.execPath;
  const onPath = Bun.which("hwt");
  if (!/\/bun(-\w+)?$/.test(exe)) {
    const real = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    };
    return onPath && real(onPath) === real(exe) ? onPath : exe;
  }
  return onPath ?? `${exe} ${process.argv[1]}`;
}
