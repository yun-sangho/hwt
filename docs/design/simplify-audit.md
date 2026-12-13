# hwt 덜어내기 조사

이 문서는 조사 결과다. 코드·테스트·스킬·README 는 고치지 않았다. 사용자가 무엇을 빼거나 합칠지 정할 수 있도록 근거를 모았다.

## 0. 요약

### 뺄 후보 상위 10개 (줄 수 순)

src·test 줄 수는 그 기능을 빼면 함께 사라지는 줄을 코드를 읽어 어림한 값이다(키워드 개수가 아니다). 기능끼리 겹치는 줄이 있어 합계는 대략이다. 분류: (c) 안 씀·설정 안 됨, (d) 다른 것과 겹침.

| # | 후보 | src | test | 분류 | 사용 증거 (11-20 ~ 12-12) | 빼면 누가 무엇을 잃나 |
|---|---|---|---|---|---|---|
| 1 | 정리 확인 `[정리 확인]`·`hwt cleanup --ok/--keep`·`cleanup_asked`·`mergeLine.cleanupAsk` | ~320 | ~250 | (d) | 정리 확인을 31번 보냈다. 답은 모두 `--ok` 이거나 시간 초과였고 `--keep` 은 0번(장부의 `cleanup_ask.answer.ok=false` 0건). 12-12 오후(#62)에 생겨 쓴 기간이 반나절이다: 판단하기 이르다 | 작업 세션이 워크트리 밖(scratchpad 의 패치, 돌고 있는 측정)에 둔 것이 정리 때 사라질 수 있다. "대화 중이면 남김"(대화 보호, 아래 3번)이 같은 경우를 일부 막는다 |
| 2 | 승인 위임 `hwt line policy`·`delegation.ts` | ~240 | ~185 | (c) | 세 장부 모두 `delegations` 0건, `merge.delegated` 0건. `line policy` 호출 10번은 모두 hwt 레포 개발 세션에서 나왔다 | "알아서 승인해"를 장부에 남기는 길이 없어진다. 메인이 그 말을 `hwt note` 로 남기고 `line approve --why` 하면 된다 |
| 3 | GitHub merge queue 대응 (`nativeAdmission`, 동시 빌드 한도) → **가이드로** | ~95 | ~200 | (c) | 데몬 로그에 GitHub merge queue 를 탄 항목이 없다. seedbook 은 비공개 무료 레포라 rulesets API 가 403 이다 | 잃는 사람은 거의 없다. GitHub merge queue 가 이미 줄 세우기·갱신·CI 를 하므로, 그 레포는 승인 뒤 `gh pr merge --auto` 로 넘기라고 README 에 적는다. 라인은 PR 이 merged 가 된 것을 보고 정리만 한다(이미 있는 라인 밖 머지 감지). 시험 안 함: 큐가 필수인 브랜치에서 `gh pr merge --squash` 가 큐로 들어가는지 거부되는지 |
| 4 | `hwt done` (`commands/done.ts`, `doneReport`, `worktree.done`) | ~165 | ~65 | (c)(d) | 편지함 `[완료]` 0건, 장부 `done` 0건. 호출 15번은 모두 hwt 레포 개발 세션. 실제 세션들은 `[작업 완료]`·`[조사 완료]`·`[결론 보고]` 같은 태그를 직접 만들어 `tell` 했다 | PR 없이 끝난 워크트리가 "남은 것" 목록과 함께 메인을 깨우는 길. `--hold … --until reviewed` 와 `tell` 이 같은 일을 하고 있다 |
| 5 | 일반 폴더 모드 (git 아님: `kind: "folder"`, `--dir`, `~/.local/state/hwt/projects`) → **가이드로** | ~140 | ~90 | (c) | 프로젝트 장부 1개(`teum-face-blur-poc-…`)에 워크트리·태스크 0건. `new --dir` 호출 0번 | git 이 아닌 폴더에서는 README 안내대로 `hc` 로 자식을 띄운다. `git init` 은 사용자가 지시했을 때만(8절). 그 자식이 hwt 장부에 남지 않는다. `isGit()` 분기 약 30곳이 함께 사라진다 |
| 6 | 내장 배포 확인 `mergeLine.deploy` (`deploy.ts` 의 확인 부분) → **가이드로** | ~95 | ~100 | (c) | 어느 `.hwt.json` 에도 없다. seedbook·teum 은 `verify` 스크립트를 쓴다 | 같은 일을 하는 `verify` 스크립트 예시(~12줄, `gh run list --commit` + `gh run watch --exit-status`)를 README 에 둔다(8절). `findRuns` 등은 `line show` 가 쓰므로 남는다 |
| 7 | 예전 이름·예전 장부 호환 코드 (`mergeQueue` 키, `hwt mq`, 0.4.11 이전 메모, `wt_created`, `seq` 없는 항목, `discoverRepos`, 옛 훅 이름 등) | ~85 | ~95 (이름 바꾸기 별도) | (d) | **`mergeQueue` 키는 seedbook·teum 둘 다 쓴다**(`mergeLine` 은 아무도 안 씀). **`hwt mq` 도 실제로 많이 쓴다**(작업 세션이 전체 경로로 부른 `…/hwt mq add` 458번 등). `daemon.ts:110` 이 워커를 `mq` 로 띄운다 | 두 레포 `.hwt.json` 을 고치고 설치된 스킬·AGENTS.md 의 `hwt mq` 를 바꾸기 전에 빼면 그 레포가 멈춘다. 순서만 지키면 위험은 낮다 |
| 8 | `hwt install codex` (`install.ts` 199-258: `~/.codex/AGENTS.md` 블록과 스킬 복사) → **가이드로**. Codex 어댑터(`agents.ts` 52-97)는 **남긴다** | ~70 | ~20 | (c) | 세 장부 워크트리 478개 중 codex 0개(claude 472, 빈 값 5, none 1). `--agent codex`·`install codex` 호출 0번 | Codex 를 쓰는 사람은 README 의 블록을 `~/.codex/AGENTS.md` 에 붙이고 스킬을 복사한다. `hwt new --agent codex` 는 그대로 된다. 어댑터를 남기는 이유: Codex 의 기본 샌드박스는 워크트리의 git 정보(메인 `.git/worktrees/`)에 쓰지 못해 커밋이 막힌다. 어댑터가 `-s danger-full-access`·`--no-daemon -C <워크트리>` 를 붙이고, 세션을 찾아 `--resume-from` 을 가능하게 한다(~45줄, 가이드로 각자 알아내게 하는 것보다 싸다) |
| 9 | `maxActive {code, light}` 나누기, `hwt light`, `--light` | ~55 | ~40 | (c) | 어느 `.hwt.json` 도 객체로 쓰지 않는다(seedbook 5, teum 4, 숫자). **숫자로 쓰면 `--light` 는 아무 효과가 없다.** light 워크트리 3개는 모두 hwt 레포(`.hwt.json` 없음) | 조사·문서 세션을 dev 서버 세션과 따로 세는 기능 |
| 10 | `requireChecks`·`ignoreChecks`·`updateBehind` 설정 | ~25 | ~50 | (c) | 어느 레포에도 없다. 기본값만 돈다 | 끝나지 않는 봇 체크가 있는 레포에서 그 체크를 뺄 방법. 기본 동작은 그대로 남긴다 |

더 큰 덩어리지만 위 표에 넣지 않은 것:

- **대화 보호**(`talk.ts`, `hold_talk`, `--person-said-done`, 머지 뒤 대화 중이면 남김): src ~250, test ~420. 실제로 쓰였다(seedbook "머지 뒤에도 대화 중이라 남김" hold 4건, `[정리 보류]` 8건, `--person-said-done` 호출 22번). 사용자가 이야기하던 세션을 지우지 않게 막는 **안전장치**다. 1번(정리 확인)과 겹치므로, 둘 중 하나로 합치는 것이 질문 Q1 이다.
- **머지 뒤 변경 감지**(`aftermerge.ts`, `after_merge`, drift 의 `commits_after_merge`·`dirty_after_merge`): src ~260, test ~140. 2주 동안 `[머지 뒤 변경]` 1번(seedbook, 12-12 PR #400). 드물지만 머지에 안 들어간 작업이 조용히 사라지는 것을 막는 **안전장치**다.
- **peek / transcript / hc read 차단 훅**: src ~880, test ~350(+고정 화면·대화 파일 ~700). `peek` 호출 98번이라 (b)다. 다만 `--screen`·`--tools`·`--thinking` 호출은 0번이다(`--screen` 만 ~110줄).
- **한 언어로 줄이기**: `messages.ts` 441줄 중 ko 가 142줄, en 이 150줄이고, `SKILL.ko.md` 203줄(50,426자)이 따로 있다. 모든 레포와 사용자 설정이 `"lang": "ko"` 다. 하지만 hwt 는 brew tap 으로 배포되므로 다른 사용자가 en 을 쓸 수 있다. 질문 Q4.

### 예상 감소량 (상위 10개를 모두 뺄 때, 대략)

| | 지금 | 줄어드는 양 | 뒤 |
|---|---|---|---|
| src | 9,043 | ~1,300 | ~7,750 (−14%) |
| test (.ts) | 5,544 | ~1,070 | ~4,450 (−20%) |
| `.hwt.json` 설정값 | 35개 (아래 3절) | 13개 | 22개 |
| SKILL.md | 203줄 / 43,564자 | 기능 제거로 ~25줄, README 로 옮기기로 ~90줄 더 (4절) | ~90줄 / ~15,000자 |

Q1 에서 대화 보호와 정리 확인을 하나로 합치고 Q4 에서 한 언어만 남기면 src 가 ~400줄, SKILL 사본 하나(203줄)가 더 준다.

### 사용자가 정할 질문

- **Q1. 정리 확인(`[정리 확인]`, `cleanup --keep`)과 대화 보호(hold_talk) 중 하나만 둘까?** 둘 다 "아직 살아 있는 세션의 워크트리를 지우지 않기"다. 정리 확인은 12-12 오후에 생겨 31번 물었고 `--keep` 은 한 번도 안 나왔다(기간이 반나절이라 근거가 약하다). 대화 보호는 그 전부터 4번 실제로 막았다.
- **Q2. hwt 를 나 혼자 쓰는 도구로 볼까, 다른 사람도 쓰는 도구로 볼까?** 3(GitHub merge queue)·5(폴더)·6(내장 배포 확인)·8(Codex)·영어 문구는 "다른 사람의 레포"를 위한 것이다. 내 레포 세 개만 보면 모두 (c) 다. **3·5·6·8 은 답이 정해졌다(12-13)**: 다른 사람의 환경에 맞추는 것은 README 안내로 옮기고, 코드에는 아무도 깨어 있지 않을 때 돌아야 하는 것(머지를 보고 정리)과 터미널에 쳐야 하는 명령(Codex 어댑터)만 둔다. 그래서 3·5·6·8 은 이 질문과 상관없이 뺄 수 있다. 이 질문에 남은 것은 영어 문구(Q4)뿐이다.
- **Q3. 승인 위임(`line policy`)을 빼고, "알아서 승인해"는 메모(`note --keep`) + `line approve --why` 로 할까?**
- **Q4. 메시지·스킬을 한국어만 남길까?** 아니면 en 을 정본으로 두고 ko 는 생성할까? 지금은 같은 규칙이 SKILL.md, SKILL.ko.md, `messages.ts` en, `messages.ts` ko 네 곳에 있다.
- **Q5. `mergeApproval.maxLines: 400` 을 유지할까?** seedbook 승인 요청 301번 중 215번이 "줄 수 > 400" 이었다(경로 때문은 나머지). 사용자 승인 대부분이 줄 수에서 나온다. 이것은 hwt 코드가 아니라 레포 설정의 문제지만, 메인 세션의 턴과 `ack` 호출 수에 가장 크게 영향을 준다.
- **Q6. `mergeQueue`→`mergeLine`, `hwt mq`→`hwt line` 이름 바꾸기를 끝낼까?** 끝내려면 seedbook·teum 의 `.hwt.json` 과 그 레포들 AGENTS.md·스킬의 `hwt mq` 를 먼저 바꾸고 다음 릴리스에서 별칭을 뺀다. 아니면 반대로 새 이름을 되돌린다(지금은 두 이름 다 코드·테스트·문서에 있다).
- **Q7. 메인이 받는 "할 일 없음" 기록(`[머지 요청]` 첫 줄 서기 등)을 메인 터미널에 계속 보낼까?** 편지함에 `[머지 요청]` 681건이 있고, 메인 세션의 `ack` 호출이 945번 + `inbox ack` 241번이다. 0.4.2 에 "기록도 메인에 간다"를 넣은 뒤 줄지 않았다.

## 1. 조사 방법과 한계

- **기간**: 데몬 로그 2026-11-27 ~ 12-12 (15일, 데몬 시작 24번). 대화 기록 11-20 ~ 12-12. 장부: seedbook 11-24 ~, teum 11-22 ~ 11-29 (그 뒤 새 워크트리 없음), hwt 12-02 ~.
- **데몬 로그** `~/Library/Logs/hwt/mq-daemon.log` 2,827줄: 상태 이동을 레포·종류별로 셌다.
- **장부·편지함** `<repo>/.git/hwt/{ledger.json,inbox.jsonl,facts.jsonl}`: jq·python 으로 읽기만 했다. hwt 쓰기 명령, `hc read` 는 쓰지 않았다. 읽은 hwt 명령은 `hwt line daemon status` 하나다.
- **대화 기록** `~/.claude/projects/*/*.jsonl` (11-20 뒤 수정된 파일 660개): assistant 의 Bash 툴콜에서 `hwt <명령>` 을 셌다. 한계:
  - hwt 레포 세션의 호출에는 hwt 를 개발하며 시험한 것이 섞여 있다. 그래서 표에 레포별로 나눴다.
  - `--task "…"` 문구 안의 `hwt …` 도 일부 세어졌다(플래그 수가 부풀 수 있다).
  - 사용자가 `!` 로 직접 친 것, 훅이 부른 것(`hwt hook session-start`)은 없다.
  - codex 세션 기록은 보지 않았다(codex 워크트리 자체가 0개).
- **줄 수**: 기능별로 빼면 사라질 줄을 읽기 전용 서브에이전트가 코드를 읽어 어림했다(위치는 5절). 테스트 줄 수는 테스트 블록의 범위다. 공유 코드에 퍼진 기능(여러 메인, 메모, 설치, 승인)이 가장 거칠다.
- **증거 없음**: hwt 외 레포(`/private/tmp/…/seed-copy` 는 다른 세션의 시험용 복사본이라 제외), GitHub 쪽 브랜치 보호 설정(seedbook 은 API 가 403), 다른 사용자의 사용.

## 2. 명령 목록과 사용

호출 수 = 대화 기록의 Bash 툴콜 수, 세션 = 그 명령이 나온 대화 파일 수. 레포 열은 낮은 사용 명령만 나눴다.

| 명령 | 구현 위치 | 호출 / 세션 | 분류 | 메모 |
|---|---|---|---|---|
| `new` | `commands/worktree.ts` cmdNew | 744 / 49 | (a) | `--title`·`--task`·`--task-id` 거의 항상. `--hold` 83, `--over-limit` 80, `--verify` 36, `--resume-from` 12, `--agent` 4, `--no-space` 8, `--light` 5(hwt 만), `--dir` 0 |
| `rm` | worktree.ts cmdRm | 408 / 59 | (a) | `-D` 186, `--kill-agents` 171, `--release-hold` 81, `--person-said-done` 15, `-f` 13, `--task` 7, `--no-ask` 0 |
| `hold` | worktree.ts cmdHold, `hold.ts` | 74 / 13 | (b) | seedbook 19, hwt 47. `--until` 8. 장부에 `hold_until` 이 남은 워크트리 0개 |
| `light` | worktree.ts cmdLight | 9 / 2 | (c) | hwt 레포만 |
| `ls` | worktree.ts | 44 / 23 | (b) | |
| `send` | worktree.ts | 388 / 20 | (a) | |
| `title` | worktree.ts | 22 / 5 | (b) | |
| `peek` | `commands/peek.ts`, `transcript.ts`, `screen.ts` | 98 / 9 | (b) | seedbook 9, hwt 89. `--screen`·`--tools`·`--thinking` 0 |
| `claim` | `commands/session.ts` | 21 / 10 | (b) | 메인 체크아웃에서는 훅이 한다. 작업 워크트리에서 claim(독립 메인)한 기록 0(`self_main` 0, `[메인 독립]` 0) |
| `adopt` | session.ts | 3 | (b) | seedbook 2, hwt 1 |
| `mains [ls\|prune]` | session.ts | 7 / 3 | (b) | hwt·seedbook 장부에 메인 2개 |
| `main` | session.ts cmdMain | 0 | (c) | HELP 에만 있다 |
| `tell` | session.ts | 368 / 158 | (a) | |
| `done` | `commands/done.ts` | 15 / 2 | (c) | 모두 hwt 레포 |
| `cleanup --ok\|--keep` | `commands/cleanup.ts`, `cleanup.ts` | 37 / 27 | (b)/(d) | `--ok` 만. `--keep` 0 |
| `inbox [--all\|--log]` | session.ts | 268 + `inbox ack` 241 | (a) | `--log` 36 |
| `ack` | session.ts | 945 / 15 | (a) | 메인 세션 하나가 수백 번 |
| `note …` | session.ts cmdNote | 996 / 26 | (a) | `--branch` 79, `--drop` 40, `--keep` 29, `--grep` 24, `--replaces` 20, `--ask-merge` 19, `--from` 14(hwt 만, 장부 `from_worktree` 0) |
| `note ls` | session.ts | 56 / 8 | (b) | |
| `fact [ls]` | `commands/fact.ts`, `facts.ts` | 64+28 / 19 | (b) | 12-12 에 생김. seedbook `facts.jsonl` 22건 |
| `status` | session.ts | 392 / 43 | (a) | `--prs` 46, `--full` 18 |
| `sync` | session.ts | 56 / 9 | (b) | 모두 hwt 레포. 데몬이 10분마다 한다 |
| `wait` | session.ts | 124 / 12 | (b) | |
| `task add\|ls\|decide\|done\|drop` | `commands/queue.ts` cmdTask | 539 / 418 / 768 / 128 / 66 | (a) | `decide` 의 결정: now 435, after 61, later 40. `--every-main` 11. `task show`(없는 명령)를 14번 시도했다 |
| `line add` | queue.ts cmdMq | 881 / 452 | (a) | `--post-deploy` 58, `--after` 8 |
| `line ls\|next\|log\|show` | queue.ts | 377 / 15 / 71 / 9 | (a)/(b) | SKILL 은 PR 상태를 `line show` 로 답하라고 하지만 9번(hwt 만) |
| `line approve` | queue.ts | 377 / 18 | (a) | `--all-waiting` 호출 기록은 적다 |
| `line release\|problem\|edit` | queue.ts | 142 / 12 / 25 | (a)/(b) | seedbook 이 쓴다. `--defer` 5(hwt 만) — 장부에는 deferred 6건(작업 세션의 전체 경로 호출) |
| `line drop\|prio\|set` | queue.ts | 36 / 3 / 234 | (b)/(c)/(b) | `set` 은 거의 다 데몬 전 11-24 ~ 11-28 두 세션이 손으로 라인을 돌린 것 |
| `line run` | queue.ts, `mq.ts` runQueue | 64 / 14 | (b) | 데몬 뒤로는 드묾 |
| `line daemon …` | queue.ts cmdDaemon, `daemon.ts` | status 54, install 14, uninstall 11 | (b) | 데몬이 실제 러너다 |
| `line policy` | queue.ts cmdPolicy, `delegation.ts` | 10 / 2 | (c) | hwt 만 |
| `mq …` (별칭) | `cli.ts:92` | 별칭 그대로 1,600번 이상 | (a) | seedbook 966, teum 210. 전체 경로 호출 `…/hwt mq add` 458, `mq release` 122 |
| `init` / `doctor` / `shell-init` | `commands/tools.ts` | 16 / 42 / 17 | (b)/(b)/(c) | shell-init 은 홈 디렉터리 세션 12, teum 1 |
| `install\|uninstall` | `commands/install.ts` | ~34 | (b) | `install codex` 기록 없음 |
| `hook session-start\|pre-tool-use` | tools.ts, `guard.ts` | 훅이 부름 | (a) | |

데몬 로그의 상태 이동 (11-27 ~ 12-12, 항목 553개):

| 이동 | seedbook | hwt | teum |
|---|---|---|---|
| queued → merging / updating / waiting_user / returned | 199 / 156 / 301 / 81 | 46 / 0 / 10 / 14 | 4 / 1 / 5 / 0 |
| merging → verifying | 339 | 46 | 5 |
| verifying → checking (배포 뒤 점검) | 105 | 0 | 0 |
| verifying → failed | 8 | 0 | 0 |
| cleaning → cleanup_asked | 15 | 2 | 0 |

- 반려 이유: 충돌 52, 커밋 안 된 변경 23, CI 실패 24, update 뒤에도 뒤처짐 2, push 안 된 커밋 2, `gh pr update-branch` 권한 오류 2.
- `updating` 은 12-09(0.4.15 "뒤처지기만 했으면 갱신 없이 머지") 뒤 0번이다. `maxUpdates`·`updating` 상태는 이제 브랜치 보호(BEHIND)가 있을 때만 돈다. seedbook 에 그것이 있는지는 확인 못 했다.

## 3. `.hwt.json` 설정값

레포 설정 35개(최상위 11, `mergeApproval` 3, `mergeLine` 15 + `deploy` 안 2, `maxActive` 객체 2, `notes` 1, `holds` 1), 사용자 설정(`~/.config/hwt/config.json`) 3개, 환경 변수 22개(테스트용 `HWT_*_MS` 6개 포함).

| 키 | seedbook | teum | hwt 레포 | 분류 | 빼면 |
|---|---|---|---|---|---|
| `setup` | `pnpm install` | env 복사 + install | — | (a) | |
| `mainSession` | true | true | 없음(`.hwt.json` 이 없는데 장부·라인은 돈다) | (a) | |
| `lang` | ko | ko | 사용자 설정 ko | (a) | Q4 |
| `maxActive` 숫자 | 5 | 4 | — | (a) | |
| `maxActive.{code,light}` | — | — | — | (c) | 후보 9 |
| `mergeApproval.paths/maxLines/ignore` | 29개 / 400 / 8개 | 20개 / 400 / — | — | (a) | Q5 |
| `mergeQueue` (예전 이름) | 씀 | 씀 | — | (a) | Q6 |
| `mergeLine` (새 이름) | — | — | — | (d) | Q6 |
| `method` | squash | merge | — | (a) | |
| `verify` / `verifyTimeout` | 스크립트 / 3600 | 스크립트 / 2700 | — | (a) | |
| `batch` | true | — | — | (b) | |
| `gc` / `cleanup` | 씀 | 씀 | — | (a) | |
| `maxUpdates` | 3 | — | — | (b) | |
| `deploy` (+`workflows`, `cancelledOk`) | — | — | — | (c) | 후보 6 |
| `checkTimeout` | — | — | — | 기본값만 | 상수로 |
| `dirtyGrace` | — | — | — | 기본값만 | 상수로 (반려 23번이 이 기다림 뒤였다: 동작은 필요) |
| `cleanupAsk` | — | — | — | 기본값만 | 후보 1 |
| `ignoreChecks` / `requireChecks` / `updateBehind` | — | — | — | (c) | 후보 10 |
| `base` | — | — | — | 기본값만 | |
| `agent` (레포) | — | — | — | (c) | 사용자 설정·환경 변수로 충분 |
| `version` | — | — | — | (c) | 읽는 곳 없음 |
| `notes.hideAfterDays` | — | — | — | 기본값만 | 상수로 |
| `holds.askAfterDays` | — | — | — | 기본값만 | 상수로 |
| 사용자 `root` / `agent` | — | — | — | (c) | `root` 는 Herdr 설정을 따르므로 남겨도 싸다 |

35개 중 어느 레포에서든 값을 준 것은 15개다(`mergeQueue` 를 하나로 세고, 그 안 7개 포함). 나머지 20개는 기본값으로만 돈다. 13개(`maxActive.code/light`, `deploy` 3개, `cleanupAsk`, `ignoreChecks`, `requireChecks`, `updateBehind`, `agent`, `version`, `notes.hideAfterDays`, `holds.askAfterDays`)는 빼거나 상수로 바꿔도 지금 레포의 동작이 같다. `mergeQueue`/`mergeLine` 을 하나로 합치면 하나 더 준다.

## 4. 메시지 종류

`messages.ts` 의 태그 20개. 세 레포 편지함(`inbox.jsonl`, 2,235건)에서 그 태그로 시작하는 메시지 수.

| 태그 | 건수 | 깨우나 | 분류 |
|---|---|---|---|
| `[머지 요청]` | 681 | 아니오(기록) | (a) — Q7 |
| `[머지 완료]` | 375 | 예 | (a) |
| `[머지 승인 요청]` | 317 | 예 | (a) |
| `[작업 제안]` | 231 | 예 | (a) |
| `[결정 공유]` | 157 | 예 | (a) |
| `[선행 완료]` | 107 | 예 | (a) |
| `[배포 점검]` | 106 | 작업 세션 | (b) seedbook 만 |
| `[리베이스 요청]` / `[머지 반려]` | 59 / 48 | 작업 세션 | (a) |
| `[베이스 반영]` | 44 | 아무도 | (b) 12-09 뒤 updating 이 없어 새로 안 생긴다 |
| `[정리 확인]` | 31 | 작업 세션 | (d) 후보 1 |
| `[정리 보류]` | 8 | 예 | (b) |
| `[워크트리 요청]` | 8 | 예 | (b) |
| `[배포 확인 실패]` | 8 | 작업 세션 | (b) 안전장치 |
| `[점검 미완료]` | 3 | 예 | (b) |
| `[배포 후 이상]` | 1 | 예 | (b) 안전장치 |
| `[머지 뒤 변경]` | 1 | 작업 세션 | (b) 안전장치 |
| `[완료]` | 0 | — | (c) 후보 4 |
| `[메인 독립]` | 0 | — | (c) |
| `[종료 요청]` | 0 | — | (c) **코드가 쓰지 않는 태그**(`messages.ts` 에만 있다) |

세션이 직접 만든 태그도 있다: `[결정 필요]` 6, `[작업 완료]`·`[조사 완료]`·`[T8]` 등 약 20건. 정해진 태그로 다 못 담는 보고가 `tell` 로 그냥 간다. `[완료]` 대신 이런 것들이 쓰였다.

## 5. 기능별 분류 (줄 수·위치·위험)

줄 수는 서브에이전트가 코드를 읽어 어림한 값이다. 행끼리 겹친다(2·3 은 4 위에, 12 는 13 안에). 더하지 않는다.

| 기능 | src | test | 분류 | 주요 위치 | 결합·위험 |
|---|---|---|---|---|---|
| 배포 뒤 점검 (`checking`, release/problem/edit, `--verify`) | ~220 | ~120 | (b) | `mq.ts` 997-1026, `queue.ts` 416-471, `messages.ts` 163-172·314-323 | seedbook 이 매일 쓴다(점검 105번, deferred 6). 남긴다 |
| 정리 확인 | ~320 | ~250 | (d) | `cleanup.ts`, `commands/cleanup.ts`, `mq.ts` 1150-1189, `worktree.ts` 262-279·603-622 | 후보 1 |
| 대화 보호 (hold_talk, person-said-done) | ~250 | ~420 | (b) 안전장치 | `talk.ts`, `mq.ts` 1028-1047·1084-1103, `worktree.ts` 281-339 | Q1 |
| hold 전반 (`--until`, askAfterDays, hold_over) | ~230 | ~110 | (a) hold / (c) `--until` | `hold.ts`, `worktree.ts` 293-359·643-692, `drift.ts` 74-84 | hold 는 seedbook 52개 워크트리가 썼다. `--until` 은 장부에 0건: `--until` 과 askAfterDays 만 빼면 ~60줄 |
| 승인 위임 | ~240 | ~185 | (c) | `delegation.ts`, `queue.ts` 577-661 | 후보 2. `AskReason` 타입은 옮겨야 한다 |
| 내장 배포 확인 `deploy` | ~95 | ~100 | (c) → 가이드 | `deploy.ts` 62-123, `mq.ts` 899-903 | 후보 6. `verify` 스크립트 예시로 |
| `batch` | ~55 | ~75 | (b) | `mq.ts` 939-965 | seedbook 이 쓴다 |
| fact | ~235 | ~130 | (b) | `facts.ts`, `commands/fact.ts` | 12-12 에 생겨 판단하기 이르다 |
| `hwt done` | ~165 | ~65 | (c)(d) | `done.ts`, `messages.ts` 9-38·146-162·297-313 | 후보 4. 폴더 모드의 유일한 끝 보고이므로 5 와 같이 뺀다 |
| 폴더 모드 | ~140 | ~90 | (c) → 가이드 | `worktree.ts` 90-116·378-408, `project.ts` | 후보 5. `hc` 안내로(`git init` 은 사용자 지시 때만) |
| 여러 메인 (owner, claim, adopt, mains prune, self_main) | ~250-350 | ~180 | (b), 독립 메인만 (c) | `session.ts` 30-185, `commands/session.ts` 26-62·463-508 | 메인 2개인 장부가 있어 owner 는 필요. 작업 세션 claim(독립 메인, `[메인 독립]`)만 빼면 대략 60-100줄(거친 값) |
| light / maxActive 나누기 | ~55 | ~40 | (c) | `worktree.ts` 52-59·756-781, `config.ts` 201-205 | 후보 9 |
| 머지 뒤 변경 감지 | ~260 | ~140 | (b) 안전장치 | `aftermerge.ts`, `drift.ts` 105-230 | `uid`/`wt_uid` 는 주로 이것 때문 |
| drift 전체 + `sync` | ~335 | ~60 더 | (a) 안전장치 | `drift.ts` | 장부가 git·GitHub 와 어긋날 때의 유일한 알림 |
| 메모 기능 (keep, replaces, from, ask-merge, similar, 9,000자 브리핑) | ~340 | ~380 | (a) 대부분, `--from`·similar (c) | `session.ts` 187-360, `tools.ts` 195-283 | 브리핑 한도는 Claude 훅 한도라 단순한 자르기는 남겨야 한다 |
| 호환 코드 | ~85 | ~95 | (d) | 6절 | 후보 7, Q6 |
| dirtyGrace | ~35 | ~50 | (a) 동작 | `mq.ts` 655-666 | 설정만 상수로 |
| updating / maxUpdates / updateBehind | ~85 (updateBehind ~5) | ~150 | (b) | `mq.ts` 686-714·1240-1256 | BEHIND 경로는 남긴다 |
| GitHub merge queue | ~95 | ~200 | (c) → 가이드 | `mq.ts` 286-308·628-642·734-754 | 후보 3. 승인 뒤 `gh pr merge --auto` 로 넘기는 안내로 |
| requireChecks / ignoreChecks | ~20 | ~45 | (c) | `config.ts` 58-75, `mq.ts` 178-182 | 후보 10 |
| 머지 직후 다시 보기(settling) | ~30 | ~30 | (b) | `mq.ts` 1306-1390 | 한 회차에 여러 건 머지 |
| peek / transcript / guard | ~880 | ~350 (+~700 고정 파일) | (b) | `transcript.ts`, `screen.ts`, `peek.ts`, `guard.ts` | `--screen` 만 ~110 |
| install / doctor / init / shell-init | 299 + ~200 | ~170 | (b) | `install.ts`, `tools.ts` | shell-init(~28)·setup 추측(~25)만 싸게 뺄 수 있다 |
| mergeApproval + patch id 재질문 | ~90 | ~210 | (a) | `mq.ts` 151-164·322-361 | 남긴다 |
| 데몬 + repos.json + mq-waits | ~490 | ~165 | (a) | `daemon.ts`, `repos.ts` | 남긴다. `discoverRepos`(72-98)는 호환 코드 |
| `install codex` | ~70 | ~20 | (c) → 가이드 | `install.ts` 199-258 | 후보 8. 어댑터 `agents.ts` 52-97(~45, test ~30)은 남긴다: 샌드박스·`-C`·세션 찾기 |
| `--resume-from` / `--fork` | ~40 | ~35 | (b) | `agents.ts` 28-42 | 12번 썼다 |
| `messages.ts` 한 언어 | ~150 | ~10 | Q4 | ko 274-415 | 반이 되지는 않는다: 441 → ~295. `doneSummary`·`looksLikeApproval`·`transcript.ts:93`·`hold.ts` 에도 한국어 문자열이 있다 |

### 장부 필드

`ledger.ts` 의 타입: `WorktreeRecord` 32필드, `Merge` 44필드(+상태별 시각), `Task` 17, `Note` 8. 세 장부에서 한 번도 값이 없는 필드:

- 워크트리: `self_main`, `kind: "folder"`, `done`, `hold_until`, `hold_by`, `after_merge`, `hold_talk`(풀리면 지워져서 지금 0일 수 있다)
- 머지: `delegated`, `after_merge`
- 노트: `from_worktree`
- 장부: `delegations`, `main`(예전 단일 메인)

장부 크기: seedbook `ledger.json` 2.4MB(워크트리 390, 머지 542, 머지마다 `history`), 편지함 1MB, `shown` 661KB. 쓸 때마다 락을 잡고 통째로 다시 쓰고, `.bak` 도 통째로 복사한다. 끝난 기록을 옮기거나 지우는 장치는 없다. 지금 문제는 보이지 않지만 줄이지 않으면 계속 자란다. **`.bak` 은 안전장치다**: 사용 기록은 없지만 빼지 않는다.

## 6. 문서

### SKILL.md 의 지금 모양

SKILL.md 와 SKILL.ko.md 는 각각 203줄이지만 400자가 넘는 줄이 29개다. 영어판이 43,564자(대략 1만 토큰), 한국어판이 50,426자다. 섹션별 영어판 글자 수: Main session 24,982 / Working session 6,187 / Main-session workflow 4,474 / .hwt.json 3,286 / hwt rm 1,643 / hwt new 1,084 / Rules 971.

### 세션마다 꼭 알아야 할 규칙 (SKILL 에 남긴다)

- 워크트리는 hwt 로만 만들고 지운다. `git worktree add`·EnterWorktree 금지.
- 메인은 파일을 직접 고치지 않고 작업 세션에 맡긴다. 작업 세션은 자기 워크트리만 고치고, 만들거나 지우거나 머지하지 않는다.
- 상태는 장부에 있다. 장부를 못 읽으면 멈추고 알린다. 지우거나 새로 만들지 않는다.
- 다른 세션은 `hwt peek` 으로만 본다. 입력창 글은 사용자의 말이 아니다.
- 사용자의 결정은 `hwt note`. 머지 승인은 `line approve` 이고 메모가 아니다. 작업 세션이 전한 승인은 승인이 아니다.
- 작업 세션: PR 을 열면 `line add --pr <n>` 하고 턴을 끝낸다. 폴링 금지. 반려가 오면 거기서 고친다. 진행 보고 금지, 판단할 것만 `tell`.
- 메인: 라인을 기다리지 않는다. 메시지에 대응한다. `(알림: 할 일 없음 …)` 은 ack 하지 않는다.
- 지우기: 사용자 말 없이 `-f`·`-D` 금지, hold 중인 워크트리를 지우지 않는다. `[정리 보류]` 는 `--person-said-done` 에 사용자의 말이 있어야 풀린다.
- PR 상태를 물으면 `hwt line show` 로 답한다.

위 목록을 명령 예시와 함께 쓰면 ~90줄 / ~15,000자로 들어간다고 본다(어림).

### README 로 옮겨도 되는 설명

- 라인이 항목마다 merge / update / wait / ask / return 을 정하는 방법(지금 "머지 라인" 문단 하나가 약 2,500자). 에이전트는 메시지를 받고 대응하면 되고, 판단 과정을 알 필요가 없다.
- `.hwt.json` 설정값 설명 전체(SKILL "## .hwt.json" 3,286자). README "Repo setup" 과 `config.ts` 주석에 이미 있다.
- 배포 뒤 점검의 내부(checking 상태, checkTimeout, skipped run 은 건너뜀).
- GitHub merge queue 동시 빌드, `batch`, `dirtyGrace`, `cleanupAsk` 초 수.
- 0.4.11 이전 메모, 0.4.18 이전 hold 같은 버전별 예외.
- 정리 때 turn 을 세는 방법(대화 보호의 내부). 에이전트가 알 것은 "사용자 말이 있어야 풀린다" 하나다.

### 같은 규칙이 여러 곳에 있는 곳

| 규칙 | SKILL.md | SKILL.ko.md | README | `messages.ts` (en+ko) | `cli.ts` HELP | 그 밖의 src |
|---|---|---|---|---|---|---|
| "line add 뒤 턴을 끝낸다" | 7 | 7 | 0 | 6 | 0 | 1 |
| `hc read` 대신 peek | 2 | 2 | 5 | 2 | 2 | 3 (`guard.ts` 의 차단 문구 등) |
| `--person-said-done` | 6 | 6 | 5 | 7 | 2 | 3 |
| post-deploy | 8 | 8 | 3 | 6 | 0 | 6 |
| `--ask-merge` | 5 | 5 | 4 | 4 | 0 | 6 |
| `hwt done` | 5 | 5 | 2 | 4 | 1 | 3 |
| `gh pr view` 한 번만 | 3 | 3 | 0 | 4 | 0 | 0 |

- **작업 세션 규칙은 네 번 있다**: SKILL "Working session" 섹션(en·ko), 그리고 `hwt new` 가 지시 끝에 붙이는 `workerInstructions`(en 6,872자, ko 7,552자). 작업 세션은 둘 다 읽는다. 하나만 두면 된다. 짧은 `workerInstructions` 에 "자세한 것은 hwt 스킬" 을 붙이거나, 그 반대로 한다.
- **README "Commands" 섹션(226줄, 19,305자)** 은 `cli.ts` HELP 와 SKILL 의 명령 블록을 다시 설명한다.
- **설정값 설명**은 `config.ts` 주석, README "Repo setup", SKILL ".hwt.json" 세 곳에 있다.
- **세션 시작 브리핑**(`sessionStartMain`·`sessionStartWorker`)도 규칙 일부를 다시 말한다.

## 7. 그 밖에 찾은 것

### 호환 코드 (~85줄)

- `mq` 별칭: `cli.ts:53,92`, `queue.ts:140`. `daemon.ts:110` 이 이것으로 워커를 띄운다.
- `mergeQueue` 키: `config.ts:99-100,155-160`, `tools.ts:142-147`.
- 장부 `main` 필드: `ledger.ts:283-284`. "원래 zsh hwt 와 같은 형식"(`ledger.ts:10`)은 주석뿐이고, zsh 형식을 읽는 코드는 없다.
- `wt_created` 대체: `drift.ts:133-135`, `ledger.ts:199-203`, `queue.ts:242`.
- 0.4.11 이전 메모가 머지를 막음: `session.ts:198-200`.
- `seq` 없는 항목 `mq.ts:80-83`, patch id 없는 승인 `mq.ts:162-163`, `ask_reasons` 없는 항목 `delegation.ts:101-112`.
- 0.4.13-0.4.17 대화 hold: `hold.ts:18-22`, `talk.ts:35`.
- `discoverRepos`(repos.json 이전 레포 찾기): `daemon.ts:72-98`.
- 옛 `hwt-session-start` 훅: `install.ts:50-62,134`.
- 옛 플래그 무시: `worktree.ts:71-73`, `worktree.ts:627`. 남은 teardown 경고: `tools.ts:136-141`.

### 죽은 코드·중복

- 안 쓰는 것: `herdrInstalled`(`herdr.ts:27`), `export { mainConfig }`(`worktree.ts:812`), `export { mainConfig, gitOut }`(`tools.ts:364`), 태그 `stopRequest`/`[종료 요청]`.
- `pidAlive` 세 벌: `mq.ts:547`, `daemon.ts:44`, `worktree.ts:440`.
- `readJson` 두 벌: `config.ts:136`, `repos.ts:10`.
- id 만드는 같은 반복문: `queue.ts:51,146,616`.
- "updateLedger 안에서 id 로 머지 찾기"가 `mq.ts` 에 약 열 번(918, 1004, 1020, 1077, 1337 …).
- `hold_talk` 객체를 세 곳에서 손으로 만든다: `mq.ts:1098,1177`, `worktree.ts:671`.
- 줄 목록 파싱 `split("\n").map(trim).filter(Boolean)` 다섯 번: `queue.ts` 217·235·433·465, `worktree.ts:85`.
- `under()` 두 벌: `herdr.ts:50`, `commands/session.ts:343`.
- 자리가 틀린 주석: `session.ts:47`, `queue.ts:142`, `mq.ts:686-690`, `mq.ts:967-968`.

이 정리는 줄 수로는 작지만(~50줄) 동작을 바꾸지 않아 먼저 하기 좋다.

### 릴리스 흐름

0.3.6(11-27, 데몬) ~ 0.4.24(12-12) 사이 릴리스 제목은 거의 모두 기능이나 규칙을 더한 것이다: 0.3.7 batch, 0.3.8 내장 배포 확인, 0.4.0 배포 뒤 점검, 0.4.13 대화 중이면 남김, 0.4.16 peek 과 hc read 차단, 0.4.18 fact·정리 보류 가드, 0.4.20 레포별 워커·light·hold --until·위임·머지 뒤 변경, 0.4.23 정리 확인. 뺀 것은 0.4.15(뒤처진 PR 을 갱신하지 않음: 동작을 줄였지만 `updateBehind` 설정이 새로 생겼다)뿐이다. 상위 10개 중 2(위임)·9(light)·10(`--until`) 는 0.4.20 에, 1(정리 확인)은 12-12 #62 에 들어왔다.

## 8. 최소 구성안

위 조사 뒤 사용자가 물었다: 에이전트끼리 메시지와 메모로 상황과 규칙을 나눌 수 있는데, 규칙을 하나하나 코드로 정의해야 하나? 이 절은 그 물음에 대한 안이다. 아직 정한 것은 없다.

### 기준: 코드로 남기는 것은 셋뿐

1. **아무 에이전트도 깨어 있지 않을 때 일어나야 하는 일**: CI 기다리기, 차례대로 머지, 배포 확인 스크립트. 데몬 전에는 메인 세션이 `line set` 을 234번 불러 손으로 라인을 돌렸다. 되긴 했지만 메인의 턴을 다 썼다.
2. **여러 세션이 같은 것을 동시에 바꾸는 일**: 장부·편지함 쓰기(락), 워크트리·브랜치 만들기, 지금 터미널이 무엇이든 그 세션을 찾아 보내기.
3. **판단이 틀리면 작업이 사라지는 일**: 지우기 전의 기계적 검사(커밋 안 된 변경, push 안 된 커밋, 머지된 head 뒤의 커밋, hold), 그리고 사용자가 정한 안전선(`mergeApproval` 경로·줄 수).

이 셋에 들지 않는 것, 곧 누가 언제 무엇을 보고하는지, 어떤 태그를 쓰는지, 언제 사용자에게 묻는지는 산문 규칙(스킬)과 자유 형식 메시지·메모로 둔다. 근거: 정해진 `[완료]` 는 0번 쓰였고 세션들은 스스로 만든 태그로 잘 보고했다. 사고 뒤 더한 규칙 코드 가운데 정리 확인 `--keep`, 승인 위임, `--until` 은 한 번도 돌지 않았다.

### 남는 명령

| 무리 | 명령 | 빠지는 플래그·명령 |
|---|---|---|
| 워크트리 | `new` (`--title --task --task-id --hold --agent --resume-from --no-space --over-limit`), `rm` (`-f -D --kill-agents --task`), `hold <wt> "이유"` / `hold --release`, `ls`, `title`, `send`, `peek` (대화만) | `light`, `new --light --dir --verify`, `rm --no-ask --release-hold --person-said-done`, `hold --until`, `peek --screen --tools --thinking` |
| 메인 | `claim`, `adopt`, `mains [prune]`, `status`, `inbox`/`ack`/`wait`, `note` (`--branch --keep --ask-merge --drop`, `ls --grep`), `task add/ls/decide/done/drop`, `sync` | `main`, `note --replaces --from`, similar·숨김 규칙, `fact`, 작업 세션의 `claim`(독립 메인) |
| 작업 세션 | `tell "…"` (자유 형식), `line add --pr <n> ["메모"]` | `done`, `cleanup --ok/--keep`, `line release/problem/edit`, `line add --post-deploy` |
| 머지 라인 | `line ls/show/log/approve/drop/prio/set/run`, `line daemon …` | `line policy`, `line next`(`ls` 에 합침), `hwt mq` 별칭(두 레포를 옮긴 뒤) |
| 설치 | `init`, `doctor`, `install`/`uninstall`, `hook` | `shell-init` |

배포 뒤 점검은 상태(`checking`)와 명령을 빼고 메시지 한 줄로 바꾼다: `hwt new … --task` 지시나 `line add` 메모에 "배포 뒤 확인할 것"을 쓰면, `[머지 완료]` 가 그 문구를 주인 메인과 (살아 있으면) 작업 세션에 그대로 싣는다. 확인과 후속 태스크는 메인이 한다.

### 남는 상태·메시지·설정

- **머지 상태 10개**: queued, updating, waiting_user, merging, verifying, cleaning, done, returned, failed, dropped. `checking`·`cleanup_asked` 가 빠진다.
- **hwt 가 만드는 메시지 7종**: `[머지 승인 요청]`, `[머지 완료]`(확인할 것, 남긴 워크트리와 그 이유를 싣는다), `[머지 반려]`, `[리베이스 요청]`, `[배포 확인 실패]`, `[선행 완료]`, `[정리 보류]`. `[작업 제안]`·`[결정 공유]`·`[워크트리 요청]` 은 코드가 뜻을 두지 않는 자유 태그가 된다(스킬에 예시로만). `[머지 요청]` 기록은 메인 터미널로 보내지 않고 `inbox --log` 에만 둔다(Q7).
- **설정 ~16개**: `setup`, `mainSession`, `lang`, `maxActive`(숫자), `mergeApproval.paths/maxLines/ignore`, `mergeLine.method/base/verify/verifyTimeout/batch/gc/cleanup/maxUpdates`. `dirtyGrace`·`checkTimeout`·숨김 일수 같은 값은 상수로 둔다.

### 지우기 검사: 대화 보호와 정리 확인을 하나로

대화 보호(턴 세기, `--person-said-done`)와 정리 확인(`[정리 확인]`, `cleanup --ok/--keep`)을 빼고 검사 하나로 바꾼다.

- 정리(라인)와 `rm` 은 워크트리에 커밋 안 된 변경, push 안 된 커밋, 머지된 head 뒤의 커밋이 있거나 hold 가 걸려 있으면 그 워크트리를 지우지 않는다. 지우지 않은 이유는 `[머지 완료]`·`[정리 보류]` 에 싣는다.
- **살아 있는 에이전트 터미널이 있으면 지우지 않는다**(`--kill-agents` 는 사용자가 말했을 때만). 지금의 "대화 중이면 남김"보다 거칠다: 일이 끝난 세션도 남는다. 그래서 메인이 `[머지 완료]` 를 받으면 사용자에게 "이 세션 닫을까요?"를 한 줄로 묻는다. 턴 수로 사용자의 대화를 짐작하는 코드가 필요 없어진다.
- 워크트리 밖(scratchpad)에 둔 것은 hwt 가 볼 수 없다. 그래서 스킬에 "다음 PR 로 이어질 것은 워크트리 안에 커밋하거나 메모로 남긴다"를 둔다.

### 줄어드는 양 (대략)

아래 값은 5절의 기능별 어림에서 빠지는 부분만 더한 것이다. 기능끼리 겹쳐 실제 값은 이보다 작을 수 있다.

| 빠지는 것 | src | test |
|---|---|---|
| 정리 확인 + 대화 보호 → 지우기 검사 하나 | ~520 | ~620 |
| hold 의 `--until`·풀기 가드 | ~150 | ~80 |
| 배포 뒤 점검 → 메시지 한 줄 | ~200 | ~120 |
| 승인 위임 | ~240 | ~185 |
| fact (메모로) | ~235 | ~130 |
| `hwt done` + 폴더 모드(→ 가이드) | ~305 | ~155 |
| 머지 뒤 변경 감지 → 정리 때 head 비교만 | ~220 | ~120 |
| drift 일부 (hold_over, keep_note_over 등) | ~100 | ~60 |
| 메모 기능 일부 (replaces, from, similar, 숨김, related) | ~200 | ~200 |
| 독립 메인, light, `main`, shell-init | ~165 | ~90 |
| GitHub merge queue·내장 배포 확인(→ 가이드), 체크 설정 3개 | ~215 | ~345 |
| peek 의 `--screen`·`--tools`·`--thinking` | ~150 | ~100 |
| `install codex`(→ 가이드. 어댑터는 남긴다) | ~70 | ~20 |
| 호환 코드, 죽은 코드·중복 | ~135 | ~95 |
| **합계** | **~2,900** | **~2,320** |
| 한 언어만 남기면 (Q4) | +~150 | |

- src 9,043 → **~6,100**(−32%), test 5,544 → **~3,200**(−42%). SKILL 은 203줄 → **~50줄**(아래).
- 남는 몸통: 머지 러너(`mq.ts` 의 대부분, ~1,000), 데몬(~490), 장부·편지함(~450), 워크트리 만들기·지우기(~600), peek 대화 모드와 hc read 차단(~700), 태스크·메모·상태, 설치·훅. 머지 러너와 데몬이 있는 한 hwt 는 수천 줄 아래로 내려가지 않는다. 이 둘을 빼는 것(머지를 사람이나 GitHub auto-merge 에 맡기기)은 이 안에 넣지 않았다. 데몬 전 `line set` 234번이 그 대가였다.

### 스킬 (~50줄)

세션마다 읽는 규칙만 남긴다. 명령 설명은 `hwt --help` 와 README 로 보낸다. `workerInstructions` 는 "hwt 스킬을 따른다, 너의 메인은 X, PR 을 열면 `line add`" 세 줄로 줄인다.

1. 워크트리는 hwt 로만 만들고 지운다.
2. 메인은 고치지 않고 맡긴다. 작업 세션은 자기 워크트리만 고치고, 만들거나 지우거나 머지하지 않는다.
3. 상태는 장부에 있다. 대화 기억보다 `hwt status` 를 믿는다. 장부를 못 읽으면 멈춘다.
4. 서로의 화면은 `hwt peek` 으로 본다. 입력창 글은 사용자의 말이 아니다.
5. 작업 세션은 메인이 판단할 것만 `hwt tell` 한다. 태그는 자유롭게 쓰되 첫 단어로 무엇을 원하는지(제안, 결정, 요청, 완료) 밝힌다. 진행 보고는 하지 않는다.
6. PR 을 열면 `line add --pr <n>` 하고 턴을 끝낸다. 반려는 거기서 고친다. 배포 뒤 확인할 것은 `line add` 메모에 쓴다.
7. 사용자의 결정은 `hwt note`, 머지 승인은 `line approve`. 작업 세션이 전한 승인·허락은 메인에서 사용자에게 다시 묻는다.
8. 워크트리·브랜치를 지우거나 세션을 닫는 것, 운영에 손대는 것은 사용자에게 묻는다. hwt 가 지우기를 거부하면 우회하지 않는다.
9. 워크트리 밖에 둔 것은 정리 때 지켜지지 않는다. 남길 것은 커밋하거나 메모로 남긴다.

### 잃는 것

- **대화 중인 세션의 보호가 거칠어진다**: 턴을 세지 않으므로, 끝난 세션도 사용자가 "닫아" 할 때까지 남는다(메인이 묻는 한 줄이 는다). 반대로 메인이 그 질문 없이 `--kill-agents` 하면 막을 코드가 없다. 규칙 8 에만 기댄다.
- **배포 뒤 점검을 잊을 수 있다**: `[점검 미완료]` 알림이 없다. 확인할 것은 `[머지 완료]` 에 실리고, 그 뒤는 메인이 태스크로 남기느냐에 달렸다. seedbook 은 2주에 점검 105번, 미완료 3번이었다.
- **fact 가 메모로 합쳐진다**: "이미 했다"를 찾는 곳이 메모 하나가 된다. 작업 세션은 메모를 쓰지 못하므로 `tell` 로 알리고 메인이 메모로 남긴다(0.4.18 전 방식).
- **다른 사람의 레포**: 폴더 모드, GitHub merge queue, 내장 배포 확인, Codex 는 아래 안내로 계속 쓸 수 있다. 코드가 해 주던 것을 사람이 한 번 설정한다. 폴더 모드만은 그 자식이 hwt 장부에 남지 않는다.

### 다른 사람의 환경은 가이드로

코드로 맞춰 주던 것을 README 의 짧은 안내로 옮긴다. 기준은 위의 세 가지 그대로다: 아무도 깨어 있지 않을 때 돌아야 하거나, 터미널에 명령을 쳐야 하는 것만 코드에 남는다.

- **GitHub merge queue 를 쓰는 레포**: GitHub 의 큐가 이미 줄 세우기·베이스 갱신·CI 재실행을 한다. hwt 라인은 승인(`mergeApproval`)까지만 맡고, 승인 뒤 `gh pr merge --auto` 로 GitHub 큐에 넘긴다. 머지되면 라인이 merged 를 보고 정리한다. 동시 빌드 한도를 세는 코드는 필요 없다. 시험할 것: 큐가 필수인 브랜치에서 지금 러너의 `gh pr merge --squash` 가 큐로 들어가는지, 거부되는지(거부되면 그 경우에만 `--auto` 를 붙이는 몇 줄이 남는다).
- **Codex**: `hwt new --agent codex` 는 그대로 된다(어댑터가 샌드박스 끄기, 워크트리 폴더, 세션 찾기를 맡는다). `hwt install codex` 가 하던 일은 안내로: `skills/hwt` 를 `~/.codex/skills/hwt` 에 복사하고, `~/.codex/AGENTS.md` 에 다섯 줄 블록(세션 시작 때 `hwt hook session-start` 실행, `hc read` 대신 `hwt peek`, `-f`·`-D` 는 사용자 허락 뒤)을 붙인다. Codex 에는 훅이 없어서 이 블록이 SessionStart 훅을 대신한다.
- **git 이 아닌 폴더**(지금의 폴더 모드): 기본은 `hc` 다. 같은 폴더에 에이전트 터미널을 띄우고(`hc-delegate` 스킬) `hc send` 로 주고받는다. 자식들이 파일을 공유하므로 서로 다른 파일이나 하위 폴더를 맡긴다(지금 폴더 모드와 같은 규칙). 에이전트가 그 폴더에 `git init` 하지 않는다: 사용자가 git 으로 만들라고 했을 때만 하고, 그 뒤로는 평소대로 `hwt new` 한다(12-13 사용자 결정). 잃는 것: 그 자식이 hwt 장부·편지함에 남지 않고, 그 폴더에서 세션 시작 브리핑이 없다.
- **내장 배포 확인**(`mergeLine.deploy`): `verify` 스크립트 예시를 README 에 둔다. seedbook·teum 이 이미 이 방식이다. `HWT_MQ_SHAS`(`batch` 때 머지된 커밋 전부)를 돌므로 묶음 머지도 된다. 내장 확인과 다른 점: 취소된 run 을 실패로 보는 것은 같고(`gh run watch --exit-status`), `cancelledOk`(뒤 run 이 앞의 변경까지 배포하는 워크플로)는 스크립트에서 `cancelled` 를 성공으로 바꾸면 된다. `line show` 가 배포 run 결과를 보여 주는 코드(`findRuns`)는 남는다.
  ```sh
  #!/bin/sh
  # scripts/check-deploy — .hwt.json: "mergeLine": { "verify": "scripts/check-deploy" }
  # 머지된 커밋마다 deploy.yml 의 push run 이 성공으로 끝날 때까지 기다린다.
  set -e
  for sha in ${HWT_MQ_SHAS:-$HWT_MQ_SHA}; do
    id=
    for _ in $(seq 20); do   # run 이 뜰 때까지 최대 5분
      id=$(gh run list --commit "$sha" --workflow deploy.yml --event push --json databaseId -q '.[0].databaseId')
      [ -n "$id" ] && break; sleep 15
    done
    [ -n "$id" ] || { echo "no deploy run for $sha"; exit 1; }
    gh run watch "$id" --exit-status   # 실패·취소면 0 이 아닌 값 → 라인이 failed 로 둔다
  done
  ```

### git·gh 를 어댑터로?

지금 hwt 는 git 레포의 git worktree 위에서만 돈다(폴더 모드를 `hc` 안내로 넘기면 예외가 없다). 작업 세션을 나누는 단위, 장부의 워크트리 기록, 지우기 전 검사가 모두 git 이다. src 28개 파일 중 12개가 git 헬퍼를 쓰고, 폴더 모드의 `isGit()` 분기가 30곳 있다. 머지 라인과 `sync`·`line show`·`status --prs`·doctor 는 gh 를 부른다.

- **작업 공간 어댑터(git worktree, 폴더, jj …)는 만들지 않는다.** 폴더를 `hc` 로 보낸 뒤에는 구현이 git worktree 하나뿐이다. 구현이 하나인 어댑터는 이 문서가 줄이려는 종류의 코드다. 두 번째 구현이 실제로 필요해질 때 만든다.
- **forge 어댑터(GitHub, GitLab …)는 경계만 다듬어 둔다.** #78 의 `LineIO`(`src/mq.ts:496`)가 라인의 git·gh 호출을 이미 한 인터페이스로 모았다. 목적이 테스트라 GitHub 전용 개념(`admission`·`enqueue`)이 들어 있다. merge queue 코드를 뺄 때 이 둘도 빼면 `fetch`, `base`, `checks`, `status`, `merge`, `updateBranch`, `isAncestor`, `fastForward`, `deleteRemoteBranch` 가 남아 거의 forge 중립적인 모양이 된다. GitLab 구현과 `sync`·`line show` 의 gh 호출을 이 경계로 옮기는 일은 쓸 사람이 생길 때 한다.

### 순서

1. 동작을 바꾸지 않는 것: 죽은 코드·중복 정리.
2. seedbook·teum 의 `.hwt.json` 을 `mergeLine` 으로, 그 레포 스킬·AGENTS.md 의 `hwt mq` 를 `hwt line` 으로 바꾼다. 그다음 릴리스에서 호환 코드를 뺀다.
3. 쓰이지 않은 것(c)을 뺀다: 위임, done, 폴더, light, `install codex`, merge queue, 내장 배포 확인, 체크 설정. 각각의 README 안내(merge queue, 폴더, 배포 확인 스크립트, Codex)를 그 코드를 빼는 PR 에 같이 넣는다. merge queue 를 뺄 때 `LineIO` 의 `admission`·`enqueue` 도 뺀다.
4. 겹치는 안전장치를 합친다: 지우기 검사 하나, 배포 뒤 점검은 메시지로. 이 단계가 동작을 바꾸므로 한 릴리스로 따로 낸다.
5. 스킬을 ~50줄로 다시 쓰고, `workerInstructions`·README 를 맞춘다.
