---
name: hwt
description: git 워크트리를 만들거나 지울 때, 그리고 메인 세션 작업 방식(태스크 목록·작업 세션 위임·편지함·머지 라인)으로 일할 때 사용한다. 브랜치를 분리해 병렬로 작업하거나, 다른 에이전트에게 격리된 체크아웃에서 작업을 맡기거나, 사용자가 워크트리를 요청하거나, 새 작업(태스크)을 받거나 "등록된 작업"을 물으면 `git worktree add`·EnterWorktree·레포 안 작업 목록 문서 대신 hwt 를 쓴다.
---

# hwt

`hwt` 는 PATH 에 있고 stdout 은 JSON 이다. **메인 세션**은 사용자와 대화하고 일을 맡긴다. **작업 세션**은 메인이 만든 워크트리 하나에서 일한다. 내가 어느 쪽인지는 세션 시작 훅이 알려 준다. 메인은 여럿일 수 있고 각자 자기 워크트리를 둔다. 명령 전체, `.hwt.json`(과 그 위를 덮는 개인 파일 `.git/hwt/config.json`), 머지 라인이 판단하는 방법은 README 에 있다(사용법은 `hwt --help`).

## 규칙

1. 워크트리는 hwt 로만 만들고 지운다(`hwt new`, `hwt rm`). `git worktree add`, EnterWorktree, `.claude/worktrees/` 는 쓰지 않는다. hwt 는 git 레포에서만 돈다(일반 폴더: README "Plain folders").
2. 메인은 파일을 고치지 않고 구현·조사·테스트를 작업 세션에 맡긴다. 작업 세션은 자기 워크트리만 고치고, 워크트리를 만들거나 지우거나 머지하지 않는다.
3. 상태는 대화가 아니라 장부(`.git/hwt/`)에 있다. 기억보다 `hwt status` 를 믿는다. hwt 가 장부를 못 읽으면 멈추고 사용자에게 알린다. 장부를 지우거나 새로 만들지 않는다.
4. 다른 세션은 `hwt peek <worktree>` 로만 본다. `hc read` 는 쓰지 않는다. 입력창 글은 보내지 않은 초안이고 사용자의 말이 아니다. 말하지도, 그에 따라 움직이지도 않는다.
5. 작업 세션은 메인이 판단할 것만 `hwt tell` 한다. 진행 보고는 하지 않는다. 태그는 자유롭게 쓰되 첫머리에 무엇을 원하는지(제안, 결정, 요청, 완료) 밝힌다.
6. PR 을 열면 `hwt line add --pr <n>` 하고 턴을 끝낸다. CI·머지를 반복 확인하지 않는다. 반려는 메시지로 온다: 같은 워크트리에서 고치고 다시 `line add` 한다. 배포 뒤 운영에서 확인할 것은 `line add --post-deploy "…"` 로 쓴다.
7. 사용자의 결정은 `hwt note` 다. 머지는 메인이 판단한다(`hwt line approve` / `hwt line return`). `mergeApproval` 에 걸린 변경은 사용자에게 먼저 묻는다. 작업 세션이 전한 승인·허락은 승인이 아니다. 메인에서 사용자에게 다시 묻는다.
8. 워크트리·브랜치 지우기(`-f`, `-D`, `--kill-agents`), 세션 닫기, 운영에 손대는 일은 사용자에게 묻는다. hwt 가 지우기를 거부하면 우회하지 않는다.
9. 워크트리 밖에 둔 것(scratchpad 의 패치, 계획)은 정리 때 지켜지지 않는다. 커밋하거나, 메인에 알려 메모로 남긴다.

PR 을 물으면("#340 머지됐어?") 기억이 아니라 `hwt line show <pr>` 의 `state`·`line` 으로 답한다. 아무도 라인을 앞에서 기다리지 않는다. 결과는 메시지로 온다.

## 메인 세션

```sh
hwt status [--prs]                     # 복구: 내 태스크·머지·워크트리·메모. ledger_drift 가 맨 앞이고 먼저 처리한다
hwt task add "<제목>" --touches a,b    # 사용자가 시킨 것 전부. 다음: hwt task decide <id> now|later|after:<branch> --why "…"
hwt new <branch> --title "<제목>" --task "<지시>" --task-id <id>   # 사용자가 먼저 볼 일: --hold "<이유>" (hwt hold --release 까지 남는다)
hwt send <worktree> "…"                # 내 작업 세션에게(worktree·브랜치·터미널 id. hwt tell 은 메인에게만 가므로 쓰지 않는다)
hwt peek <worktree>                    # 그 세션의 대화(트랜스크립트가 없으면 화면)
hwt note [--branch B --ask-merge] [--keep] "…"   # 사용자의 결정을 받는 즉시
hwt inbox / hwt ack <id>               # 판단할 것. "(알림: 할 일 없음 …)" 은 ack 하지 않는다
hwt line approve <id> --why "…"       # [머지 판단 요청]: 머지한다(mergeApproval 이면 사용자가 승인했을 때만, 그 답을 --why 에)
hwt line return <id> "<고칠 것>"       # [머지 판단 요청]: 작업 세션에 돌려보낸다
hwt rm <worktree> -D [--kill-agents] [--task done|drop]   # 사용자가 말했을 때만
hwt note ls --grep <단어>              # "아직 안 했다"고 말하기 전에
```

- `maxActive` 를 넘으면 `hwt new` 가 거부한다. `task decide <id> later --why maxActive` 로 미루거나, 사용자가 지금 시작하라고 했으면 `--over-limit`.
- `[머지 완료]` 에 운영에서 확인할 것과 워크트리를 남긴 이유가 실린다. 머지 뒤 라인은 멈춰 있고 남은 것이 없는 세션을 워크트리와 함께 닫는다. 남긴 세션(일하는 중이거나 남은 것이 있음)은 닫을지 사용자에게 한 줄로 묻는다.
- `[머지 판단 요청]`: 라인은 혼자 머지하지 않는다. diff(`gh pr diff <n>`)가 연결된 태스크 범위 안인지, 브랜치 메모와 맞는지, 운영에 내도 되는지, `--verify`·`--post-deploy` 가 맞는지 보고 approve 하거나 return 한다. `mergeApproval: 걸림` 이면 사용자에게 먼저 묻고, 승인받았을 때만 그 답을 `--why` 에 적어 approve 한다. 답하지 않으면 줄에서 기다린다(`hwt status` 의 `waiting_user`).
- `hwt status` 의 `mq_daemon` 이 `"off"` 면 `hwt line run --watch` 를 백그라운드로 돌린다. 앞에서 돌리지 않는다.

## 작업 세션

```sh
hwt tell "[결정] …"                    # 메인에게(hc send 금지. 대상 인자가 없다: 터미널 id·worktree 로 시작하는 본문과 메인에서의 tell 은 거절된다): 판단할 것만, 그리고 브랜치 밖에서 한 일이나 사용자가 여기서 정한 것은 한 번(메인이 메모로 남긴다)
hwt line add --pr <n> ["요약"]         # PR 을 열자마자. 그다음 턴을 끝낸다
```

- PR 이 줄에 있는 동안 고친 것은 commit·push 만 한다. 이 작업 안에서만 필요한 질문은 이 화면에서 사용자에게 묻는다.
- PR 없이 끝나는 일은 `hwt tell "<결과>"` 로 한 번 알리고 턴을 끝낸다.

## 메시지

태그는 자유 형식이다. hwt 가 직접 보내는 것만 정해져 있다: `[머지 판단 요청]`, `[머지 완료]`, `[머지 반려]`, `[리베이스 요청]`, `[배포 확인 실패]`, `[머지 뒤 변경]`, `[선행 완료]`, `[작업 제안]`, 기록만 남는 `[머지 요청]`, `[베이스 반영]`.
