// Words hwt puts in front of agents and people: the instructions appended to a working session's task,
// message tags, and the session-start briefings. English by default; `"lang": "ko"` in .hwt.json (or
// HWT_LANG / the user config) switches to Korean.
import { realpathSync } from "node:fs";
import type { Lang } from "./config.ts";
import type { AfterMerge } from "./aftermerge.ts";
import type { AskReason } from "./ledger.ts";

/** What [merge decision] tells the main about a PR the line has ready. */
export interface DecisionRequest {
  id: string;
  branch: string;
  pr: number | null;
  title: string | null;
  files: number | null;
  lines: number | null;
  /** The linked task: "T12 title". */
  task: string | null;
  /** checkList: "verify: a; post-deploy: b", or "". */
  checks: string;
  /** Notes on the branch. */
  notes: string[];
  /** Why the main is asked: mergeApproval paths or lines, a --ask-merge note, branch protection. */
  reasons: AskReason[];
  /** It was approved for another change. */
  changed: boolean;
}

/** Reasons the person is asked about too (mergeApproval, a --ask-merge note), not GitHub's. */
export const personReasons = (rs: AskReason[]) => rs.filter((r) => r.kind !== "protection");

export interface Messages {
  tags: {
    worktreeRequest: string;
    taskProposal: string;
    mergeRequest: string;
    decisionShare: string;
    rebaseRequest: string;
    returned: string;
    decision: string;
    baseUpdated: string;
    deployFailed: string;
    unblocked: string;
    merged: string;
    afterMerge: string;
  };
  /** In [merged]: what to check in production now (the main's verify, the working session's post_deploy). */
  checkInProduction(verify: string[], post: string[]): string;
  /** The criteria the main set at hwt new, appended to the task. */
  verifyInTask(verify: string[]): string;
  /** After the runner merged the base into a PR branch: what the working session does. */
  baseUpdated: string;
  /** In [merged] to the main: the worktree stays because its agent session is still open; ask the person, then remove it. */
  keptLive(wt: string, why: string): string;
  /** To the working session of a worktree cleanup kept (on hold, or its session still open): its PR merged; how to go on. */
  mergedKept(pr: number | null, sha: string | null, branch: string, base: string): string;
  /** To the working session: work on its branch after the merge isn't in it; how to put it in a new PR. */
  afterMergeWorker(pr: number | null, branch: string, a: AfterMerge, base: string): string;
  /** Why the person is asked too, by kind. */
  approvalReasons(rs: AskReason[]): string;
  /** [merge decision]: a PR ready to merge waits for its main's approve or return. */
  decisionRequest(d: DecisionRequest): string;
  /** hwt line approve without --why for a change the person is asked about too. */
  askPersonFirst(id: string, rs: AskReason[]): string;
  /** After a return: how to get back in line. */
  requeue: string;
  /** Appended to a log entry put in front of a main: it only keeps the main's picture current. */
  fyi(id: string): string;
  workerInstructions(self: string): string;
  taskProposal(id: string, title: string, touches: string): string;
  mainOnly(main: string, cmd: string, sessions: string): string;
  /** hwt tell from a main session: tell only reaches a main, never a working session. */
  tellFromMain(): string;
  /** hwt tell whose text starts with a terminal or worktree, as if it named where to go. */
  tellNamesTarget(word: string): string;
  sessionStartMain(repo: string, claimed: boolean): string;
  sessionStartWorker(repo: string, wt: string, branch: string, self: string): string;
}

const en: Messages = {
  tags: {
    worktreeRequest: "[worktree request]",
    taskProposal: "[task proposal]",
    mergeRequest: "[merge request]",
    decisionShare: "[decision]",
    rebaseRequest: "[rebase request]",
    returned: "[merge returned]",
    decision: "[merge decision]",
    baseUpdated: "[base updated]",
    deployFailed: "[deploy failed]",
    unblocked: "[unblocked]",
    merged: "[merged]",
    afterMerge: "[after merge]",
  },
  checkInProduction: (verify, post) =>
    `check in production (the line doesn't; check it, hand it to a session, or record a task):\n` +
    [...verify.map((v) => `- (main's criterion) ${v}`), ...post.map((v) => `- (implementation risk) ${v}`)].join("\n"),
  verifyInTask: (verify) =>
    `After the deploy, these must hold in production (the main checks them once [merged] lists them):\n${verify.map((v) => `- ${v}`).join("\n")}`,
  fyi: (id) => `(FYI, nothing to do and no ack: hwt inbox --log ${id})`,
  baseUpdated: "its turn came and the merge line merged the base into the PR branch; git pull before committing more. CI runs again, nothing else to do",
  approvalReasons: (rs) =>
    `why it asks: ${rs.map((r) => ({
      path: `mergeApproval.paths ${r.text}`,
      lines: `mergeApproval.maxLines (${r.text})`,
      note: `--ask-merge note (${r.text.replace(/^note: /, "")})`,
      protection: "branch protection (GitHub wants its own review)",
    })[r.kind]).join(" · ")}`,
  decisionRequest: (d) => {
    const person = personReasons(d.reasons);
    const blocked = d.reasons.some((r) => r.kind === "protection");
    return [
      `${en.tags.decision} ${d.id} ${d.branch}${d.pr ? ` PR #${d.pr}` : ""}${d.title ? ` "${d.title}"` : ""}: ready to merge; the line merges it only once you approve.`,
      `- change: ${d.files ?? "?"} file(s), ${d.lines ?? "?"} line(s)${d.changed ? " (changed since it was approved)" : ""}; task: ${d.task ?? "none"}`,
      `- check in production after the deploy: ${d.checks || "none"}${d.checks ? ` (change with hwt line edit ${d.id} --verify … --post-deploy …)` : ""}`,
      ...(d.notes.length ? [`- notes: ${d.notes.join(" | ")}`] : []),
      person.length
        ? `- mergeApproval: yes (${en.approvalReasons(person)}): ASK THE PERSON FIRST; approve only with their yes, and put it in --why`
        : "- mergeApproval: no: you decide",
      ...(blocked ? ["- GitHub: branch protection blocks the merge (its review first)"] : []),
      `Check: the diff (gh pr diff${d.pr ? ` ${d.pr}` : ""}) stays in the task's scope, agrees with the notes, and is fine to run in production.`,
      `Approve: hwt line approve ${d.id} --why "…"  ·  send back: hwt line return ${d.id} "what to fix"`,
    ].join("\n");
  },
  askPersonFirst: (id, rs) =>
    `${id} is under mergeApproval (${en.approvalReasons(rs)}): ask the person first, then hwt line approve ${id} --why "<their yes>"`,
  requeue: "Fix it, push, then hwt line add --pr <n> again (you keep your place in line)",
  afterMergeWorker: (pr, branch, a, base) => {
    const h = a.merged_head.slice(0, 7);
    const what = [a.commits ? `${a.commits} commit(s) after it${a.pushed ? " (pushed to origin)" : ""}` : "", a.dirty ? "the uncommitted changes in this worktree" : ""].filter(Boolean).join(" and ");
    return `${pr ? `PR #${pr}` : branch} was merged at ${h}; ${what} are NOT in it and won't reach ${base} by themselves. Don't say they are in ${pr ? `PR #${pr}` : "the merge"}. ` +
      `Put them in a new PR from here: git switch -c <new branch> (uncommitted changes come along; commit them), git rebase --onto origin/${base} ${h}, ` +
      `git push -u origin <new branch>, gh pr create, then hwt line add --pr <n>. If the person says to drop them instead, ask them and tell the main with hwt tell.`;
  },
  workerInstructions: (self) =>
    `[hwt] Follow the hwt skill: change only this worktree, and reach your main session only with \`${self} tell "…"\` for what it has to decide (no progress reports). ` +
    `When you open the PR, run \`${self} line add --pr <n>\` right away and end your turn: the merge line messages you if something needs fixing.`,
  taskProposal: (id, title, touches) =>
    `[task proposal] ${id} ${title}${touches ? ` (touches: ${touches})` : ""} — please decide with hwt task ls`,
  keptLive: (wt, why) => `worktree kept: its agent session is still open (${why}) — ask the person whether to close it, then hwt rm -D --kill-agents ${wt}`,
  mergedKept: (pr, sha, branch, base) =>
    `${pr ? `PR #${pr}` : branch} is merged into ${base}${sha ? ` as ${sha.slice(0, 12)}` : ""}; this worktree and session stay. ` +
    `You may go on: get the new ${base} (git fetch origin, then git switch -c <new branch> origin/${base}, or git pull on ${base}) and work in a new branch. ` +
    `More commits on ${branch} don't go into the PR`,
  mainOnly: (main, cmd, now) =>
    `hwt ${cmd} runs only from a main session: in ${main} (this repo's .hwt.json has mainSession).\n` +
    `A working session reports with: hwt tell "[worktree request|task proposal|merge request|decision] ..." ` +
    `(merge: hwt line add --pr <n> right after opening the PR, then end your turn; the line messages you if needed)${now ? `  (main session now: ${now})` : ""}`,
  tellFromMain: () =>
    `hwt tell is a working session's message to its main; this is a main session, so nothing was sent. ` +
    `To a working session: hwt send <worktree> <text>`,
  tellNamesTarget: (word) =>
    `hwt tell takes no target: it always goes to this worktree's main, and "${word}" reads like one, so nothing was sent. ` +
    `Naming where a message goes is the main's hwt send <worktree> <text>. To your main, start with what you want: hwt tell "[decision] …"`,
  sessionStartMain: (repo, claimed) =>
    `[hwt] This session is a main session of ${repo}${claimed ? " (claimed: the worktrees it makes report here with hwt tell)" : ""}; other mains may have their own. ` +
    `Follow the hwt skill: hand work to working sessions (hwt new), note the person's decisions (hwt note), merge through hwt line, see other sessions with hwt peek (not hc read). ` +
    `Before saying something isn't done, hwt note ls --grep <word>. Below is the ledger (hwt status) in short.`,
  sessionStartWorker: (repo, wt, branch, self) =>
    `[hwt] This session is a working session of ${repo} (worktree ${wt}, branch ${branch}). Follow the hwt skill: change only this worktree; ` +
    `don't create or remove worktrees and don't merge; reach the main only with ${self} tell "…" for what it decides. ` +
    `When you open the PR, ${self} line add --pr <n> and end your turn.`,
};

const ko: Messages = {
  tags: {
    worktreeRequest: "[워크트리 요청]",
    taskProposal: "[작업 제안]",
    mergeRequest: "[머지 요청]",
    decisionShare: "[결정 공유]",
    rebaseRequest: "[리베이스 요청]",
    returned: "[머지 반려]",
    decision: "[머지 판단 요청]",
    baseUpdated: "[베이스 반영]",
    deployFailed: "[배포 확인 실패]",
    unblocked: "[선행 완료]",
    merged: "[머지 완료]",
    afterMerge: "[머지 뒤 변경]",
  },
  checkInProduction: (verify, post) =>
    `운영에서 확인할 것(라인은 하지 않는다. 직접 보거나, 세션에 맡기거나, 태스크로 남긴다):\n` +
    [...verify.map((v) => `- (메인 기준) ${v}`), ...post.map((v) => `- (구현 위험) ${v}`)].join("\n"),
  verifyInTask: (verify) =>
    `배포 뒤 운영에서 성립해야 할 것([머지 완료] 에 실려 메인이 확인한다):\n${verify.map((v) => `- ${v}`).join("\n")}`,
  fyi: (id) => `(알림: 할 일 없음, ack 불필요 · hwt inbox --log ${id})`,
  baseUpdated: "차례가 와서 머지 라인이 베이스 브랜치를 PR 브랜치에 반영했다. 더 커밋하기 전에 git pull 한다. CI 는 다시 돌고, 따로 할 일은 없다",
  approvalReasons: (rs) =>
    `묻는 이유: ${rs.map((r) => ({
      path: `mergeApproval.paths ${r.text}`,
      lines: `mergeApproval.maxLines (${r.text})`,
      note: `--ask-merge 메모 (${r.text.replace(/^note: /, "")})`,
      protection: "브랜치 보호(GitHub 리뷰가 필요하다)",
    })[r.kind]).join(" · ")}`,
  decisionRequest: (d) => {
    const person = personReasons(d.reasons);
    const blocked = d.reasons.some((r) => r.kind === "protection");
    return [
      `${ko.tags.decision} ${d.id} ${d.branch}${d.pr ? ` PR #${d.pr}` : ""}${d.title ? ` "${d.title}"` : ""}: 머지할 준비가 됐다. 메인이 승인해야 라인이 머지한다.`,
      `- 변경: 파일 ${d.files ?? "?"}개, ${d.lines ?? "?"}줄${d.changed ? " (승인 뒤 바뀌었다)" : ""} · 태스크: ${d.task ?? "없음"}`,
      `- 배포 뒤 운영 확인: ${d.checks || "없음"}${d.checks ? ` (바꾸려면 hwt line edit ${d.id} --verify … --post-deploy …)` : ""}`,
      ...(d.notes.length ? [`- 메모: ${d.notes.join(" | ")}`] : []),
      person.length
        ? `- mergeApproval: 걸림 (${ko.approvalReasons(person)}). 사용자에게 먼저 묻는다. 사용자가 승인했을 때만 approve 하고 그 답을 --why 에 적는다`
        : "- mergeApproval: 안 걸림. 메인이 판단한다",
      ...(blocked ? ["- GitHub: 브랜치 보호가 머지를 막는다(GitHub 리뷰 먼저)"] : []),
      `확인: diff(gh pr diff${d.pr ? ` ${d.pr}` : ""})가 태스크 범위 안이고 메모와 맞고 운영에 내도 되는가.`,
      `승인: hwt line approve ${d.id} --why "…"  ·  돌려보내기: hwt line return ${d.id} "고칠 것"`,
    ].join("\n");
  },
  askPersonFirst: (id, rs) =>
    `${id} 는 mergeApproval 에 걸린다(${ko.approvalReasons(rs)}). 사용자에게 먼저 묻고, 승인받으면 hwt line approve ${id} --why "<사용자의 답>"`,
  requeue: "고쳐서 push 한 뒤 hwt line add --pr <n> 을 다시 한다(줄 순서는 유지된다)",
  afterMergeWorker: (pr, branch, a, base) => {
    const h = a.merged_head.slice(0, 7);
    const what = [a.commits ? `그 뒤 커밋 ${a.commits}개${a.pushed ? "(origin 에 push 됨)" : ""}` : "", a.dirty ? "이 워크트리의 커밋 안 된 변경" : ""].filter(Boolean).join(", ");
    return `${pr ? `PR #${pr}` : branch} 는 ${h} 에서 머지됐다. 그 뒤의 것은 거기에 들어 있지 않고 저절로 ${base} 에 가지 않는다: ${what}. ${pr ? `PR #${pr}` : "머지"}에 들어 있다고 말하지 않는다. ` +
      `여기서 새 PR 로 올린다: git switch -c <새 브랜치>(커밋 안 된 변경도 따라온다. 커밋한다), git rebase --onto origin/${base} ${h}, ` +
      `git push -u origin <새 브랜치>, gh pr create, 그다음 hwt line add --pr <n>. 사용자가 버리자고 하면 사용자에게 확인하고 hwt tell 로 메인에 알린다.`;
  },
  workerInstructions: (self) =>
    `[hwt] hwt 스킬을 따른다: 이 워크트리만 고치고, 메인 세션에는 판단할 것만 \`${self} tell "…"\` 로 보낸다(진행 보고는 하지 않는다). ` +
    `PR 을 열면 바로 \`${self} line add --pr <n>\` 하고 턴을 끝낸다. 고칠 것이 생기면 머지 라인이 메시지를 보낸다.`,
  taskProposal: (id, title, touches) =>
    `[작업 제안] ${id} ${title}${touches ? ` (touches: ${touches})` : ""} — hwt task ls 로 판단해 주세요`,
  keptLive: (wt, why) => `워크트리를 남겼다: 그 에이전트 세션이 아직 열려 있다(${why}) — 사용자에게 그 세션을 닫을지 묻고, 닫으라고 하면 hwt rm -D --kill-agents ${wt}`,
  mergedKept: (pr, sha, branch, base) =>
    `${pr ? `PR #${pr}` : branch} 가 ${base} 에 머지됐다${sha ? `(${sha.slice(0, 12)})` : ""}. 이 워크트리와 세션은 남는다. ` +
    `이어서 해도 된다: 새 ${base} 를 받아(git fetch origin 후 git switch -c <새 브랜치> origin/${base}, 또는 ${base} 에서 git pull) 새 브랜치에서 한다. ` +
    `${branch} 에 더 커밋하면 PR 에 들어가지 않는다`,
  mainOnly: (main, cmd, now) =>
    `hwt ${cmd} 는 메인 세션에서만 돈다: ${main}(.hwt.json 의 mainSession).\n` +
    `작업 세션은 hwt tell "[워크트리 요청|작업 제안|머지 요청|결정 공유] ..." 로 보고한다 ` +
    `(머지: PR 을 열자마자 hwt line add --pr <n> 하고 턴을 끝낸다. 할 일이 생기면 라인이 메시지를 보낸다)${now ? `  (지금 메인 세션: ${now})` : ""}`,
  tellFromMain: () =>
    `hwt tell 은 작업 세션이 자기 메인에게 보내는 메시지다. 여기는 메인 세션이라 아무것도 보내지 않았다. ` +
    `작업 세션에는 hwt send <worktree> <text>`,
  tellNamesTarget: (word) =>
    `hwt tell 에는 대상이 없다(늘 이 워크트리의 메인에게 간다). "${word}" 가 대상처럼 보여 아무것도 보내지 않았다. ` +
    `대상을 지정하는 건 메인의 hwt send <worktree> <text> 다. 메인에게는 원하는 것부터 쓴다: hwt tell "[결정 공유] …"`,
  sessionStartMain: (repo, claimed) =>
    `[hwt] 이 세션은 ${repo} 의 메인 세션 중 하나다${claimed ? " (hwt claim 완료, 이 세션이 만든 워크트리의 hwt tell 이 여기로 온다)" : ""}. 다른 메인도 자기 작업 세션을 둘 수 있다. ` +
    `hwt 스킬을 따른다: 구현은 작업 세션에 맡기고(hwt new), 사용자 결정은 hwt note, 머지는 hwt line, 다른 세션은 hwt peek 으로 본다(hc read 금지). ` +
    `"아직 안 했다"고 말하기 전에 hwt note ls --grep <단어> 를 본다. 아래는 장부(hwt status) 요약이다.`,
  sessionStartWorker: (repo, wt, branch, self) =>
    `[hwt] 이 세션은 ${repo} 의 작업 세션이다(워크트리 ${wt}, 브랜치 ${branch}). hwt 스킬을 따른다: 자기 워크트리만 고치고, ` +
    `워크트리를 만들거나 지우거나 머지하지 않는다. 메인에는 판단할 것만 ${self} tell "…" 로 보낸다. ` +
    `PR 을 열면 ${self} line add --pr <n> 하고 턴을 끝낸다.`,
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
