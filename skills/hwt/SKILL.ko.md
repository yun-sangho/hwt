---
name: hwt
description: git 워크트리를 만들거나 지울 때, 그리고 메인 세션 작업 방식(태스크 목록·작업 세션 위임·편지함·머지 라인)으로 일할 때 사용한다. 브랜치를 분리해 병렬로 작업하거나, 다른 에이전트에게 격리된 체크아웃(git 이 아니면 같은 폴더)에서 작업을 맡기거나, 사용자가 워크트리를 요청하거나, 새 작업(태스크)을 받거나 "등록된 작업"을 물으면 `git worktree add`·EnterWorktree·레포 안 작업 목록 문서 대신 hwt 를 쓴다.
---

# hwt: Herdr 스페이스로 여는 git 워크트리

`hwt` 는 PATH 에 있다(`brew install yun-sangho/tap/hwt`). stdout 은 JSON, 진행 메시지는 stderr. 점검은 `hwt doctor`. 레포(어느 체크아웃이든)나 프로젝트 폴더 안에서 실행한다.

## 규칙

- **git 레포**: 자식 세션마다 자기 워크트리를 받는다. **일반 폴더**(git 아님): `hwt new <이름> --task …` 는 체크아웃 없이 같은 폴더(또는 `--dir <하위 폴더>`)에 Herdr 스페이스를 열어 자식을 띄운다. 폴더 자식들은 파일을 공유하므로 서로 다른 파일이나 하위 폴더를 맡긴다. PR·머지 라인이 없고, 끝나면 `hwt done "…"` 으로 알린다. 장부는 `~/.local/state/hwt/projects/` 에 있다. 일반 폴더는 `.hwt.json` 이 있을 때만 세션 시작 브리핑을 받는다(`hwt init` 도 거기서 된다)
- git 레포에서 워크트리는 hwt 로만 만들고 지운다. `git worktree add`, EnterWorktree, `.claude/worktrees/` 는 쓰지 않는다.
- 체크아웃 위치: `<워크트리 루트>/<repo>/<브랜치 slug>`(Herdr 의 New worktree 와 같은 규칙, 기본 `~/.herdr/worktrees`). 그래서 Herdr 사이드바에서 레포 아래에 보인다. 스페이스 이름은 작업 제목이고, `hwt line add --pr <n>` 뒤에는 `pr-<n> <제목>` 이 된다(`hwt title` 로 바꿔도 앞의 `pr-<n>` 은 남는다).
- Herdr 가 꺼져 있으면 `hwt new` 는 거부한다. `--no-space` 는 체크아웃만 만든다.

## 메인 세션 작업 방식 (메인 체크아웃 `.hwt.json` 에 `"mainSession": true`)

- **메인 세션은 여러 개이고, 각자 자기 작업 세션을 둔다.** 내가 유일한 메인이라고 가정하지 않는다.
- **메인 세션** = 사용자와 대화하고, 태스크를 판단하고, 워크트리를 만들고 지우고, 머지·배포 확인·정리를 하는 에이전트. 기본적으로 메인 체크아웃의 에이전트 세션은 모두 메인이다(SessionStart 훅이 claim 한다). 자기가 일하는 곳의 파일을 직접 고치지 않고 구현·조사·테스트는 작업 세션에 맡긴다.
- **작업 세션** = 워크트리 하나에서 일하는 독립 에이전트. 만든 메인이 주인이다(장부의 `owner`). 그 메인에게만 보고하고, 자기 워크트리만 고치고, 워크트리를 만들거나 지우지 않고, 머지하지 않는다.
- **작업 세션도 독립 메인이 될 수 있다**: 사용자가 원하면(작업을 더 쪼개야 할 때 등) 자기 워크트리에서 `hwt claim` 한다. 그 워크트리와 PR 을 스스로 맡고, 자기 브랜치에서 갈라진 작업 세션을 `hwt new` 로 만들 수 있다. 원래 메인은 `[메인 독립]` 기록을 받고 더는 관리하지 않는다.
- **메인의 신원**은 에이전트 세션 ID(resume 해도 유지), 없으면 hc 터미널이다. 메인의 터미널에서 새 세션이 시작되면 그 메인의 워크트리·태스크·메모를 넘겨받는다. 아주 사라진 메인의 워크트리는 다른 메인이 `hwt adopt <worktree>` 로 넘겨받는다.
- **내 것**: 내가 만들었거나 넘겨받은 워크트리와 그 태스크·메모·편지함·머지 요청. 주인 없는 기록은 모든 메인의 것이다. 다른 메인의 워크트리에 send·머지·삭제하지 않는다. 사용자에게 묻거나, 허락받고 `adopt` 한다.
- **상태는 대화가 아니라 장부에**: `<메인 체크아웃>/.git/hwt/`(`ledger.json`, `inbox.jsonl`, `acked`). 모든 체크아웃과 모든 메인이 같이 보고, 커밋되지 않는다. hwt 가 `ledger.json` 을 읽을 수 없다고 하면 멈추고 사용자에게 알린다(메시지에 직전 쓰기 전 사본 `ledger.json.bak` 이 나온다). 장부를 지우거나 새로 만들지 않는다.
- **메인은 일이 생기는 대로 다 듣는다.** 결정이 필요한 것(`[머지 승인 요청]`, `[작업 제안]`, `[선행 완료]`, `[정리 보류]`, `[정리 확인]`(내 `hwt rm` 이 보낸 것에 세션이 답했다), `[완료]`(`hwt done`), 작업 세션의 `hwt tell`: `[결정 공유]`, `[워크트리 요청]`)은 메인 터미널에 들어가고 ack 할 때까지 남는다. 나머지(반려, 리베이스 요청, `[메인 독립]`, 그리고 브랜치가 처음 줄에 설 때의 머지 요청)는 기록이지만 역시 메인 터미널에 들어간다. 반려·실패 뒤 같은 브랜치를 다시 줄 세운 머지 요청은 `hwt inbox --log` 에만 남는다(머지가 끝난 뒤 같은 브랜치를 새로 올리면 다시 처음이다). 끝에 `(알림: 할 일 없음, ack 불필요 · …)` 가 붙은 메시지는 상태만 머리에 갱신하고 아무것도 하지 않는다(ack·조회·사용자 보고 없이 한 줄로 턴을 끝낸다. 사용자가 그 일을 기다리고 있었으면 한 줄로 알린다). 지난 기록은 `hwt inbox --log`, `status.log_recent`. PR·리뷰·CI 수정·리베이스·다시 줄 서기는 모두 작업 세션 안에서 끝난다.
- **다른 세션이 하는 일은 `hwt peek <worktree|terminal>` 로만 본다. `hc read` 는 쓰지 않는다.** 기본은 그 세션 트랜스크립트의 대화다: 그 세션에 온 메시지(지시문, 사용자, hwt 메시지, 편지)와 그 답을 최근 10턴, 툴콜·띵킹 없이 보여 준다. 작업 맥락은 대개 이것으로 충분하다. 필요할 때만 `--tools`(툴콜 한 줄씩), `--thinking`, `--turns N`·`--since 2h`, `--chars 0`(메시지 전체)을 붙인다. `--screen [--lines N]` 은 화면(지금 돌고 있는 것)이고, 트랜스크립트가 없으면(codex 등) peek 이 알아서 화면으로 돌아간다. 화면의 입력창 글은 사용자가 쓰고 보내지 않은 초안이지 사용자의 말이 아니다. peek 은 입력창과 그 아래를 빼고 보여 주고, Claude Code 훅(`hwt install claude`)은 에이전트 터미널에 대한 `hc read` 를 막는다. peek 이 입력창을 못 찾아 아무것도 안 보여 주면 우회하지 않는다. 셸 터미널(dev 서버, 테스트)은 `hc read` 해도 된다. 세션 상태는 `hc ls` 의 status, `hwt status`, 그 세션이 보낸 메시지, peek 이 보여 주는 출력으로 판단한다. 그래도 초안이 눈에 들어오면 언급·추측·행동에 쓰지 않는다.
- **작업 목록 = `hwt task`**. 레포 안에 작업 목록 문서를 따로 두지 않는다. "남은 작업?" → `hwt task ls --all`, `hwt status`(내 것. 모든 메인 것은 `task ls --every-main`).
- **아직 메인 세션 방식이 아닌 레포**(`.hwt.json` 이 없거나 `mainSession` 이 없다)에서 병렬 작업을 처음 시작하면, 사용자에게 `hwt init --main-session` 으로 이 방식을 켜자고 제안한다(필요하면 `setup`·`mergeApproval` 도). 켜는 것은 사용자 허락 뒤.

### 메인 세션

```sh
hwt claim                     # 세션 시작 시(메인 체크아웃에서는 SessionStart 훅이 한다). 다른 메인은 그대로 메인
hwt status [--prs] [--full]   # 한 장 복구: 메인 목록, 내 메모·태스크·안 읽은 메시지, 모든 머지와 워크트리(mine: true = 내 것), PR. 끝난 메모(그 브랜치, 또는 본문의 PR·브랜치가 모두 머지·취소됨)와 14일 지난 메모(`notes.hideAfterDays`)는 개수(notes_hidden)만 보이고, 긴 지시문도 뺀다. --full 은 전부. 본문의 태스크 ID·워크트리 폴더 이름이 모두 끝나면 그 메모도 끝난 것이다. --keep 메모는 숨기지 않는다(--drop·--replaces 만): 가리키는 것이 끝나면 ledger_drift 에 keep_note_over 로 나온다. 사용자에게 아직 유효한지 묻는다. 세션 시작 브리핑은 9,000자 안: 장부 요약이 먼저, 그다음 --keep 메모 전부, 나머지 메모는 최신 5개만(나머지는 notes_omitted 개수. 필요할 때 hwt note ls [--grep 단어] 로 읽는다). hwt new·task decide·line approve·[머지 승인 요청] 은 그 일과 관련된 메모(related_notes)와 fact(related_facts, 그 브랜치·태스크·PR 에서 이미 한 일)를 함께 준다: 그것과 맞는지 확인하고 행동한다. status 의 facts_recent 는 내 워크트리들의 최신 fact 10개(브리핑은 5개, 전체 개수는 facts_total). `ledger_drift`(status·브리핑 맨 앞)는 git·GitHub 와 맞지 않는 기록과 고칠 방법(`fix`)이다: 다른 일보다 먼저 처리한다
hwt adopt <worktree>...       # 사라진 메인의 워크트리 넘겨받기(안 읽은 메시지도 같이 온다)
hwt mains [ls]                # 모든 메인: live, owns
hwt mains prune [--release] [--dry-run]   # 사라진 메인 정리. 워크트리를 가진 메인은 --release 없이는 남긴다(주면 그 일은 주인 없음이 된다)
hwt note [--branch B] [--keep] "…"   # 사용자의 결정·허락은 받는 즉시 기록. --keep: 오래 가는 규칙, 기간이 지나도 보인다. 출력의 similar 는 비슷한 예전 메모: 새 메모가 그것을 바꾼 것이면 예전 것을 숨긴다(--drop <n>)
hwt note --replaces <n> "…"   # 메모 n 을 바꾸는 결정: n 은 숨기고(지우지 않는다) 새 메모가 대신한다
hwt sync                      # 지금 장부를 GitHub 와 맞춘다(머지 라인 데몬은 10분마다): 라인 밖에서 머지된 PR 의 태스크 → done, 닫힌 PR·머지됐는데 열린 워크트리 → ledger_drift. 머지된 브랜치에 머지된 head 뒤로 생긴 커밋(push 했든 안 했든)과 그 워크트리의 커밋 안 된 변경 → ledger_drift(commits_after_merge, dirty_after_merge): 그 PR 에 들어 있지 않다. 배포됐다고 보고하지 않는다
hwt note --branch B --ask-merge "…"  # 사용자가 B 의 머지를 직접 승인하고 싶을 때: 라인이 묻는다(그냥 --branch 메모는 머지를 막지 않는다)
hwt note ls [--all] [--grep 단어]   # status 에 보이는 메모. --all 은 숨긴 것까지 전부(메모는 지워지지 않는다). --grep: 그 단어가 든 것만. 메모가 다룰 만한 결정을 하기 전에 찾아본다
hwt note --from <worktree> "…"   # 작업 세션이 [결정 공유] 로 전한 사용자 결정: 출처(그 워크트리)를 남긴다. 여기서 사용자에게 들은 것과 구분된다(브리핑·승인 요청에 "(via <wt>)")
hwt fact ls [--worktree W] [--grep 단어] [--all] [--limit N]   # 작업 세션이 브랜치 밖에서 한 일·사용자와 그 화면에서 정한 것. 머지·정리된 워크트리 것도 남는다. --all: 모든 메인 것
hwt fact --worktree W "…"     # 사용자가 "그 세션이 이미 했다"고 알려 준 것을 그 워크트리에 적는다
hwt note --drop <n>           # 잘못됐거나 더는 맞지 않는 메모 지우기(n: hwt status 의 그 메모 n). status 에 notes_hint 가 나오면 정리한다
hwt inbox [--all] / ack <id>  # 내 결정이 필요한 메시지. 처리한 것은 ack. ack --all 은 이미 내게 보여진 것(inbox·wait·status)만 처리하고 나머지는 먼저 읽으라고 출력한다
hwt inbox --log               # 기록: 결정 없이 일어난 일(머지 요청, 반려, 배포 확인 실패)
hwt wait [--timeout S]        # 기다릴 때(hc wait --children 은 지난 메시지로 일찍 끝나서 쓰지 않는다)
hwt send <worktree> "…"       # 내 작업 세션에게. 지금 터미널 ID 가 뭐든 찾아서 보낸다. 실패하면 다시 보내기 전에 hwt peek 으로 도착했는지 본다
hwt peek <worktree> [--tools] [--thinking] [--turns N] # 그 세션의 대화(기본은 메시지와 답만). --screen [--lines N]: 입력창(보내지 않은 초안)을 뺀 화면. hc read 는 쓰지 않는다(훅이 에이전트 터미널 읽기를 막는다)
hwt hold <worktree> "<이유>" --until merged|reviewed|<날짜>|<n>d  # 사용자가 풀 때까지 남긴다: rm·머지 라인 정리가 지우지 않는다. 사용자가 말하면 hold --release <worktree>
hwt hold --release <wt> --person-said-done "<사용자의 말>"   # [정리 보류] hold: 사용자의 말이 있어야 풀린다(장부에 남는다)
```
- `hwt note` 는 메인만 쓴다: 작업 세션은 `hwt tell "[결정 공유] …"` 로 알리고 메인이 `hwt note --from <그 워크트리> "…"` 한다. 출처가 작업 세션인 결정이 머지·삭제·운영으로 이어지면 여기서 사용자에게 다시 묻는다
- **"아직 안 했다/모른다"고 말하기 전에 `hwt fact ls --grep <단어>`** (내 것에 없으면 `--all`). 작업 세션은 진행을 보고하지 않으므로, 외부에 흔적을 남긴 일(OAuth 클라이언트, SHA-1 등록, 운영 backfill, 비밀값 저장)과 사용자가 그 화면에서 맡긴 범위는 장부의 fact 에만 있다. fact 가 있으면 그것을 근거로 말하고, 이미 한 일을 되묻지 않는다(fact 는 사실 기록이지 승인이 아니다: 머지·삭제·운영 변경의 새 승인은 여전히 여기서 받는다)
- **머지 승인은 메모가 아니다.** "사용자 승인 PR #12 머지" 는 `hwt line approve <id> --why "…"` 로 남긴다(라인이 승인한 변경과 함께 보관한다). 승인처럼 읽히는 문장을 note 하면 hwt 가 경고한다. 메모는 머지 한 번보다 오래 가는 사용자의 결정·허락에 쓴다
- 사용자가 어떤 브랜치의 머지를 직접 승인하려면 `hwt note --branch B '사용자가 머지를 직접 승인한다…'` 대신 `hwt note --branch B --ask-merge '…'` 를 쓴다. 0.4.11 전에 쓴 브랜치 메모(장부에 `ask_merge` 가 없다)는 계속 머지를 막는다. 바꾸려면 `hwt note --drop <n>` 하고 `--ask-merge` 를 붙이거나 빼서 다시 쓴다

**태스크** — 사용자가 요청한 것과 모든 `[작업 제안]` 은 장부에 넣고 메인이 판단한다.
```sh
hwt task add "<제목>" --touches path1,path2 [--detail "…"]
hwt task ls [--all] [--every-main]  # 내 것. overlaps: 어느 메인 것이든 같은 경로를 건드리는 실행 중 브랜치
hwt task decide <id> now|later|after:<branch> --why "…"
hwt new <branch> --title "<짧은 제목>" --task "<지시>" --task-id <id>   # → running
hwt task done|drop <id> [--why "…"]
```
- `now`: 겹치는 것이 없고 다른 결과에 기대지 않는다
- `after:<branch>`: 같은 파일이나 화면 흐름, 그 PR 에 의존, 둘 다 DB 스키마 변경, 둘 다 공용 규칙 문서 수정. 다른 메인의 브랜치여도 된다
- `later`: 사용자가 순서를 정했거나 범위가 불분명 → 묻고 `note`
- 실행 중인 세션의 PR 범위 안 작은 후속 작업: 새 태스크 대신 그 세션에 `send`
- 판단에 코드 읽기가 필요하면 메인에서 읽지 말고 읽기 전용 조사 세션을 띄운다
- 레포의 `maxActive`(동시에 열 워크트리 수)를 넘으면 `hwt new` 가 거부한다: `decide <id> later --why "maxActive"` 로 두고 하나가 머지되면 시작한다. 사용자가 "바로 시작해줘"처럼 지금 시작하라고 했으면 대기시키지 말고 `--over-limit` 로 띄운다
- dev 서버·테스트를 돌리지 않는 일(조사, 문서, 마케팅, 기획): `hwt new … --light`. `"maxActive": { "code": N, "light": M }` 이면 `code` 가 아니라 `light` 자리를 쓴다. 사용자가 어떤 일을 작업 세션 수에서 빼라고 하면 이미 열린 것은 `hwt light <워크트리>`(되돌리기 `--off`), 그리고 `note --keep` 으로 남긴다
- **hold 는 풀리는 조건을 함께 적는다**(`--until`): `merged`(PR 머지), `reviewed`(작업 세션이 나에게 보고했고 내가 ack 함: 사용자가 결과를 봤다), 또는 날짜. 날짜가 없는 hold 도 7일이 지나면 다시 나온다. 조건이 지나면 `ledger_drift` 에 `hold_over` 로 나온다: 사용자에게 지워도 되는지 한 줄로 묻고(`hwt rm --release-hold -D --kill-agents <wt>`), 더 둔다고 하면 새 `--until` 로 다시 hold 한다. 사용자가 "그 세션은 왜 남아 있어?"를 묻게 두지 않는다
- 사용자가 직접 봐야 끝나는 일(가이드, 조사, 디자인, 검토할 문서): `hwt new … --hold "<사용자가 확인할 것>" --until reviewed`. 작업 세션의 "완료"·"정리해도 됩니다"는 사용자의 말이 아니다: 사용자가 말하기 전에는 그 워크트리를 `rm` 하지 않고, 말하면 `hold --release`. 그 작업 세션은 사용자와 화면에서 다듬다가 사용자가 됐다고 할 때 `line add` 한다
- **`[완료]`**(작업 세션이 PR 없이 일을 마쳤다, `hwt done`): 그 워크트리는 다른 계기로는 정리되지 않는다. 메시지에 실린 남은 것(커밋 안 된 파일, push 안 된 커밋, 베이스에 없는 커밋: `-f`/`-D` 가 버린다)을 말하며 사용자에게 지워도 되는지 묻고, 그러라고 하면 메시지의 `hwt rm` 을 그대로 한다(태스크가 있으면 `--task done`). 작업 세션의 "끝났다"는 사용자의 말이 아니다. hold 중인 워크트리는 hold 규칙을 따른다: 사용자가 그 세션과 끝났다고 말할 때만 `hwt rm --release-hold --person-said-done "…"`. 보고한 워크트리는 `hwt status` 의 `ledger.done` 에 표시된다

**지시(`--task`)**: 범위, 완료 기준, 확인 명령, 그리고 "push 하고 PR 을 열자마자 `hwt line add --pr <n>`(CI 를 기다리지 않는다) 하고 턴을 끝내기". 보고 방법(`hwt tell`, 결정이 필요할 때만)은 hwt 가 덧붙인다.

**운영 기준(`--verify`)**: 배포 뒤 운영에서 성립해야 할 것이 있으면 `hwt new … --verify "<운영에서 성립해야 할 것>"`(여러 번 가능)으로 그때 적는다. 메인이 결과 기준을 가장 잘 아는 때가 태스크를 만들 때다. 장부(워크트리·태스크)에 남아 컨텍스트가 압축돼도 유지되고, 지시 끝에 붙고, 그 머지 요청이 이어받는다. 작업 세션은 바꾸거나 지울 수 없다.

**부르는 이름**: 작업 세션은 "worktree (제목)" 으로 부른다. 예: `feat-slot-edit (슬롯 수정)`. 제목은 말로만 쓰고 직접 지은 번호("T14 …")를 붙이지 않는다. 태스크 ID 가 아니고, 재시작이나 다른 메인에서는 이어지지 않으며, 겹친다. 태스크와의 연결은 `--task-id` 로 한다. 터미널·세션 ID 로 부르지 않는다. 그 터미널에는 `hwt.worktree=<worktree>` 라벨이 있다.

**머지 라인** — 장부에 기록하며 러너가 처리한다. 레포마다 러너 하나가 모든 메인의 항목을 처리하고, 대응이 필요한 항목은 주인 메인에게 알린다(`hwt mq …` 는 예전 이름의 별칭, `.hwt.json` 의 예전 키 `mergeQueue` 도 계속 읽는다). 러너는 둘 중 하나다:
- **데몬**(`hwt status` 의 `mq_daemon: "running"`): 컴퓨터마다 프로세스 하나가 hwt 를 쓰는 모든 레포의 라인을 계속 돌린다. 레포마다 따로 워커를 띄워서 한 레포의 긴 배포 확인은 그 레포만 막는다. 메인은 `line run` 을 돌리지 않는다. 깨우는 것(승인 요청, `[선행 완료]`)에만 대응한다
- **데몬이 없으면**(`"off"`): 메인이 `hwt line run --watch` 를 백그라운드로 돌린다(대화 앞에서 돌리지 않는다). 계속 돌리고 싶으면 사용자에게 `hwt line daemon install` 을 제안한다(설치는 사용자 허락 뒤)
```sh
hwt line daemon status          # 데몬이 도는지, 마지막 회차. 레포별 열린 항목, 그 레포의 워커, 지금 도는 배포 확인(deploy_checks)
hwt line daemon install [--interval S]   # launchd(macOS)로 로그인할 때 켜고 죽으면 다시 띄운다. uninstall 로 뺀다
hwt line daemon [--interval S] [--once]  # 터미널에서 직접(macOS 밖에서도)
hwt line run [--watch] [--interval S] [--timeout S]   # --watch는 CI와 GitHub merge queue 상태를 계속 확인한다
hwt line run --dry-run          # 항목마다 무엇을 할지만 보여 준다. 아무것도 바꾸지 않는다
hwt line ls [--all] / line next   # 줄 순서, 주인, blocked_by, 체크. next = 내 다음 항목과 그 계획
hwt line show <id|pr|branch>    # 머지 하나의 정본 상태: 한 단어(state), merged true/false, 한 줄(line: 다음에 기다리는 것, 머지 커밋, 배포 run 결과). GitHub 와 맞춰 본다: 라인 밖에서(또는 라인이 기록하기 전에) 머지된 PR 도 merged
hwt line approve <id> [<id>...] # 사용자가 승인(waiting_user → queued). 승인은 그 변경(patch id)에 대한 것: 리베이스 뒤 같은 변경으로 다시 줄 서면 다시 묻지 않고, 변경이 달라지면 다시 묻는다
hwt line approve --all-waiting  # 내 것 중 승인을 기다리는 것 전부("다 머지해"). 결과 JSON 에 항목별 결과
hwt line policy add --branch B | --pr N | --all [--until 날짜|3d] "사용자가 한 말"   # 사용자가 맡긴 머지 승인(위임). ls [--all] / drop <id>
hwt line edit <id> [--verify C]... [--post-deploy C]...   # 배포 뒤 점검 목록 바꾸기(메인만)
hwt line prio <id> <n> / line drop <id> / line log <id>   # 순서 바꾸기(클수록 먼저), 빼기, 상태 이력
hwt line set <id> <state> [--force]   # 수동 이동. 허용된 이동만, --force 는 사용자가 덮어쓸 때만
```
- 순서: 우선순위, 그다음 들어온 순서. 반려 뒤 다시 넣은 브랜치는 자리를 유지한다. `line add --after b1,b2` 는 그 브랜치들이 머지될 때까지 기다린다
- GitHub merge queue 대기 중에도 다른 PR의 체크를 확인하고 승인 요청을 보낸다. 조건을 충족한 독립 PR은 그 GitHub merge queue 의 동시 빌드 한도 내에서 제출한다. 진행 중인 PR이 정리된 뒤 직접 머지와 브랜치 갱신을 실행한다. `mergeLine.verify` 또는 `mergeLine.gc`를 설정한 레포는 한 건씩 제출한다.
- 러너는 항목마다 한 단계를 정한다: **merge**(CI 통과, 승인 auto 또는 승인됨. 베이스보다 뒤처지기만 했으면(충돌 없음) 갱신하지 않고 그대로 머지한다: 갱신은 CI 를 처음부터 다시 돌린다. 충돌은 머지 직전 지금 베이스로 다시 확인한다) → `gh pr merge --squash`(`mergeLine.method`) → 배포 확인(`mergeLine.verify`) → 정리: `hwt rm -D --kill-agents`, 원격 브랜치 삭제, 레포 gc(`mergeLine.gc`), 메인 체크아웃 fast-forward, 태스크 `done`. **update**(GitHub 가 최신 브랜치를 요구할 때(브랜치 보호, BEHIND), 또는 `mergeLine.updateBehind: true` 일 때만: 베이스보다 뒤처짐, 충돌 없음, 그리고 차례: 줄 맨 앞, GitHub merge queue 가 있으면 동시 빌드 한도만큼) → `gh pr update-branch` 후 CI 를 다시 기다린다(`maxUpdates` 까지, 넘으면 반려). 차례가 아니면 wait("behind; updated when its turn comes"): PR 은 머지 직전에 한 번 갱신된다. **wait**(CI 실행 중. GitHub 가 머지 가능 여부를 아직 계산 중: 머지 직후 몇 초 그렇다. 러너는 마지막 머지 뒤 최대 1분까지 몇 초마다 다시 봐서 한 회차에 준비된 PR 을 다 머지한다. 또는 워크트리에 커밋 안 된 변경(워크트리가 그 PR 의 브랜치에 있을 때만)·push 안 된 커밋이 있을 때 `mergeLine.dirtyGrace`(300초)까지: 작업 세션이 아직 일하는 중일 가능성이 크다. 그 상태로는 머지하지 않는다. 이미 갱신한 PR 은 워크트리 때문에 기다리거나 반려하지 않는다) / **blocked**(`after`). **ask**(mergeApproval 경로·줄 수, 그 브랜치에 대한 `note --ask-merge`, 브랜치 보호. 충돌 없고 PR 자신의 CI 가 통과한 뒤에만. 뒤처진 것은 괜찮다: 지금 변경으로 묻고, 갱신이 필요하면 승인 뒤 차례가 올 때 갱신한다) → `waiting_user` + 주인 메인에게 `[머지 승인 요청]`. **return**(충돌, CI 실패, `dirtyGrace` 뒤에도 커밋 안 된 변경·push 안 된 커밋, PR 없음) → `returned` + 작업 세션에 `[리베이스 요청]`/`[머지 반려]`(메인에는 기록 한 줄)
- 배포 확인 실패 → `failed`, 워크트리는 남기고 로그를 작업 세션에 보낸다. 같은 워크트리에서 고치고 다시 `line add`
- **배포 뒤 점검**: 항목에 `verify`(메인 기준) 또는 `post_deploy`(작업 세션이 `line add --post-deploy` 로 덧붙인 구현 위험)가 있으면, 배포 확인 통과 뒤 정리하지 않고 `checking` 으로 둔다. 메인 체크아웃 fast-forward 는 먼저 하고, 작업 세션에 `[배포 점검]` 을 보내며, 라인은 다음 건으로 간다. 작업 세션이 운영을 읽기 전용·테스트 계정으로 점검하고 `hwt line release --result "…"` 하면 다음 회차에 정리되고 메인에 `[머지 완료]`. 지금 확인할 수 없는 점검(밤 자동 작업, 다음 앱 릴리스 뒤)은 기다리지 않는다: release 에 `--defer "<무엇을, 언제>"`(여러 번 가능)를 붙이면 주인 메인의 태스크가 되고 `[머지 완료]` 에 실린다. 메인은 나중에 확인하고 `task done` 한다. `hwt line problem "…"` 이면 `failed`, 워크트리는 남고 메인에 `[배포 후 이상]`: revert 는 사용자와 정하고, 고침은 그 워크트리에서 새 PR. `mergeLine.checkTimeout`(기본 7200초) 안에 답이 없거나 살아 있는 작업 세션이 없으면 메인에 `[점검 미완료]`(자동 정리 없음). 배포 run 이 모두 skipped 인 커밋(배포된 것 없음)은 점검을 건너뛴다. 둘 다 없으면 지금처럼 바로 정리
- 승인 요청(`[머지 승인 요청]`)에는 배포 뒤 점검 목록이 같이 온다. 고칠 것이 있으면 그 턴에 `hwt line edit <id> --verify … --post-deploy …`(목록을 바꾼다)
- 세션이 독립 메인인 워크트리는 정리 때 지우지 않는다
- 반려·리베이스 요청·배포 로그는 작업 세션이 전부 받아서 스스로 고친다. 반려·리베이스 요청은 메인에 "할 일 없음" 알림 한 줄이 간다. `[베이스 반영]` 은 아무도 깨우지 않는다: 작업 세션 자신의 기록(그 워크트리에서 `hwt inbox --log`)에만 남고, 메인에는 가지 않는다
- **라인 때문에 막히지 않는다.** `line approve` 뒤에도, PR 이 줄에 있어도 다른 작업과 사용자 요청을 계속한다. 머지를 대화 앞에서 기다리지 않는다: `line ls` 반복·`sleep`·`gh pr view` 폴링·포그라운드 `line run` 금지. 결과는 메시지로 온다: `[머지 완료]`·`[배포 확인 실패]`·`[머지 반려]`·`[머지 승인 요청]`. 그때 사용자에게 알린다. 작업 세션도 같다: `line add` 뒤 턴을 끝내고, CI·머지·배포를 지켜보지 않는다
- **`[머지 승인 요청]` 은 CI 통과 뒤 온다**: CI 가 실패하면 묻지 않고 작업 세션에 반려하므로, 승인한 뒤 CI 로 반려되는 일이 없다. 뒤처지기만 한 PR 은 갱신하지 않고 지금 변경으로 묻는다. 승인은 차례가 와서 갱신한 뒤에도 유지된다. 미리 승인(묻기 전에 `line approve`)도 된다
- **여러 건은 한 번에 승인한다**: `[머지 승인 요청]` 이 여러 건 쌓여 있으면 사용자에게 함께 보여 주고, 승인한 것들을 `hwt line approve <id> <id>...` 한 번으로. 사용자가 "다 머지해" 하면 `hwt line approve --all-waiting`
- **사용자가 PR 상태를 물으면("340 머지됐어?", 그 PR 어떻게 됐어?) `hwt line show <pr>` 을 실행하고 그 `state` 와 `line` 을 인용해 답한다.** 기억·지난 메시지로 답하지 않고, 여러 상태를 섞지 않는다: 머지됐는지는 `merged` 로 먼저 말하고, 그 뒤의 일(배포, 배포 뒤 점검)은 "머지됨" 다음에 덧붙인다. 다른 PR 뒤에 줄 서 있을 뿐인 항목은 `queued` 와 그 `next` 로 말한다. `next` 가 `blocked` 가 아니면 "#384 머지가 먼저"처럼 말하지 않는다
- 메인은 깨우는 것에 대응한다: 승인 요청은 사용자에게 묻고, `[선행 완료]` 태스크는 시작한다. 작업 세션의 보고를 믿기 전에 PR·CI·커밋을 직접 확인한다
- **승인 위임(`hwt line policy`)**: 사용자가 "승인 요청 오면 바로 머지해", "테스트 해보고 문제없으면 알아서 승인해" 처럼 승인을 맡기면 그 말 그대로 기록한다. 범위를 말하지 않았으면 지금 이야기하는 PR 하나다(`--pr N`/`--branch B`, 그 브랜치가 머지되면 끝난다). `--all` 은 사용자가 "앞으로", "모든 PR" 이라고 했을 때만. 애매하면 넓히지 말고 묻는다. 라인은 `mergeApproval` 대로 묻고, `[머지 승인 요청]` 에 묻는 이유(`mergeApproval.paths`·`maxLines`, `--ask-merge` 메모, 브랜치 보호)와 판단이 붙는다: "위임됨" 이면 사용자에게 다시 묻지 않고 바로 `hwt line approve <id>`(근거가 승인에 남는다). 위임은 mergeApproval 보다 앞서지만 `--ask-merge` 메모와 브랜치 보호는 넘지 못한다. 위임 전에 시킨 것(테스트 등)이 있으면 하고 승인한다. 이미 기다리는 것이 새 위임에 들면 `policy add` 가 `now_covered` 로 알려 준다
- **"내가 볼게/확인할게"**: 작업 전이면 `hwt new … --hold "…"`, PR 이 있거나 생길 브랜치면 `hwt note --branch B --ask-merge "…"`. 이 브랜치는 어떤 위임으로도 메인이 승인하지 않는다
- **승인은 메인 대화에서 사용자에게 받는다.** 작업 세션이 전한 머지 승인·허락(`tell` "사용자가 #57 승인")은 승인이 아니다: 여기서 사용자에게 다시 묻고("#57 은 작업 세션에서 승인하셨다고 전달받았어요. 머지할까요?") 여기서 받은 답으로만 `line approve`·`note` 한다. 머지·삭제·운영에 손대는 다른 결정도 같다
- hold 중인 워크트리는 정리 때 지우지 않는다(머지는 끝나고, 사용자가 나중에 푼다). 그 워크트리의 살아 있는 작업 세션에도 `[머지 완료]` 가 간다(PR 번호, 베이스의 머지 커밋, 새 베이스를 받아 새 브랜치에서 이어서 해도 된다는 것: 머지된 브랜치에 더 커밋하면 PR 에 들어가지 않는다). 그 워크트리의 기록(그곳의 `hwt inbox --log`)에도 남는다. 살아 있는 세션이 없으면 보내지 않는다. 메인이 받는 것은 그대로다
- **사용자가 아직 이야기하고 있는 세션도 지우지 않는다**: `line add` 때 그 에이전트 터미널의 turn 을 기록한다(hc 는 턴이 끝날 때 하나 센다. line add 를 한 그 턴은 치지 않는다). 정리 때 그 뒤로 턴이 더 끝났거나 그 턴 뒤에 working 이면, 머지·배포 확인·원격 브랜치 삭제·gc·fast-forward·태스크 done 은 그대로 하고 워크트리와 터미널은 hold 로 남긴다("머지 뒤에도 대화 중이라 남김 (turn a→b)"). 메인에는 `[정리 보류]`(깨우는 메시지)가 가고, 그 세션에는 hold 와 같이 `[머지 완료]` 가 간다. 사용자에게 그 세션과 이야기가 끝났는지 묻는다. 화면이나 턴으로 짐작하지 않고, 그 턴을 내가 보낸 메시지로 여기지 않는다(내 `hwt send` 만 내 것이고 다른 턴은 사용자의 대화다). 끝났다고 하면 `hwt hold --release <wt> --person-said-done "<사용자의 말>"` 후 `hwt rm -D --kill-agents <wt>`. turn 을 읽을 수 없으면(hc 없음, Herdr 꺼짐) 지금처럼 정리한다
- **살아 있는 작업 세션이 있는 워크트리는 지우기 전에 그 세션에 묻는다(`[정리 확인]`)**: hwt 는 커밋 안 한 변경·push 안 한 커밋·대화 중을 직접 보지만, 세션이 워크트리 밖에 둔 것(scratchpad 의 다음 PR 패치, 남은 계획, 돌고 있는 측정·백그라운드 작업)은 못 본다. 라인의 정리는 그 세션에 무엇이 머지됐는지(PR, 머지 커밋. 남는 세션이 받는 `[머지 완료]` 를 대신한다)를 보내고 워크트리 말고는 다 한다: 메인은 `[머지 완료]` 를 지금 받고, 항목은 `cleanup_asked` 로 기다린다(`hwt line show`: "waits for its answer …". 라인의 다른 항목은 막지 않는다). `hwt cleanup --ok` → 다음 회차에 지운다. `hwt cleanup --keep "이유"` → hold(작업 세션이 건 것)와 메인에 `[정리 보류]`. `mergeLine.cleanupAsk`(기본 300초, 0 이면 묻지 않음) 안에 답이 없으면 평소 검사대로 지우고, 그때 세션이 작업 중이면 hold 로 남기고 `[정리 보류]`. 살아 있는 세션이 없으면 지금처럼 지운다
- **`--keep` 은 세션의 답이지 사용자의 말이 아니다**: 무엇을 남기는지 사용자에게 알리고 지워도 되는지 묻는다. 사용자가 말했을 때만 `hwt hold --release <wt> --person-said-done "<사용자의 말>"`(그 말 없이는 hwt 가 거부한다) 후 `hwt rm -D --kill-agents <wt>`
- **hwt 가 이것을 막는다**: `[정리 보류]` hold 를 `hold --release`·`rm --release-hold` 하면 그 터미널을 다시 읽어, hold 뒤로 내 `hwt send` 말고 턴이 더 끝났거나, 지금 working 이거나, 읽을 수 없으면(hc 응답 없음, 세션 재시작, 0.4.18 전 hold 인데 세션이 살아 있음) 거부한다. 그러면 사용자에게 묻고, 그 답만 `--person-said-done` 으로 넘긴다(장부에 남는다). 작업 세션의 "완료", 내 짐작, 사용자가 하지 않은 말은 넣지 않는다. 세션이 이미 살아 있지 않으면 그 말 없이 풀린다
- **hold·남긴 세션의 상태를 사용자에게 말하기 전에 `hwt peek` 으로 확인한다.** 장부의 hold 이유는 만들 때의 것이라 낡을 수 있다: 그 뒤 사용자가 그 화면에서 범위를 정하거나 새 일을 맡겼을 수 있다. `hwt status` 에서 hold 중인 워크트리의 `ledger.talk_since_hold`(`{turns: n}`, 일하는 중이면 `working: true`)는 hold 뒤 사용자가 그 세션과 나눈 턴 수다(내 `hwt send`, hwt 자신의 알림은 빼고). `turns` 가 0 보다 크면 그 세션에서 사용자와 이야기가 있었던 것이다. 턴을 읽을 수 없으면(턴 없음, 세션 재시작, 예전 hwt 나 `hwt new --hold` 로 건 hold) 빠진다. 드리프트가 아니라 정보다
- **머지 뒤 작업은 머지에 들어 있지 않다**: squash 머지는 그 순간의 PR head 를 가져간다. 그 뒤 커밋(push 했든 안 했든)이나 워크트리의 커밋 안 된 변경이 정리 때나 나중에 `hwt sync` 에서 보이면, 워크트리와 그 브랜치를 남기고 작업 세션에 `[머지 뒤 변경]`(새 PR 로 옮기는 방법)을 보내고 `ledger_drift`(`commits_after_merge`, `dirty_after_merge`)에 남는다. `[머지 완료]` 에는 "not in the merge: …" 가 붙는다. 그 작업을 PR 에 들어 있다거나 배포됐다고 보고하지 않는다. 작업 세션이 같은 워크트리에서 새 PR 로 올리면 풀린다. 살아 있는 세션이 없으면 사용자에게 묻는다: 새 워크트리로 올릴지, 버릴지

**메인 재시작**: resume(같은 세션 ID)했거나 같은 터미널이면 내 기록은 그대로 내 것이다. `hwt claim` → `hwt status --prs` → 메모는 그대로 따르고, `merging`/`verifying` 에 멈춘 내 항목을 확인하고, 안 읽은 메시지를 처리하고 ack 한다. 장부에 `active` 인데 터미널이 없는 내 세션 → `hwt new <branch> --resume-from <session>`(원래 터미널이 살아 있으면 `--fork`). 다른 곳에서 새로 시작한 세션 → `status.mains` 에서 사라진 메인(`live: false`)을 찾고, 사용자가 이어 가길 원하는 워크트리를 `hwt adopt` 한다.

### 작업 세션

```sh
hwt tell "[…] …"              # 내 메인(워크트리 주인)에게: 편지함에 먼저 넣고 살아 있는 터미널로. hc send 는 쓰지 않는다
hwt fact "무엇을 어디에"        # 사실 기록: 아무도 깨우지 않고 장부의 이 워크트리·태스크에 시간·작성자와 함께 붙는다. 머지·정리 뒤에도 남는다
hwt claim                     # 사용자가 이 세션을 독립 메인으로 만들자고 할 때만
hwt task add "<제목>" --touches …   # 따로 할 후속 작업은 직접 하지 말고 제안한다
hwt done "결과 한 줄"          # PR 없이 끝나는 일(조사, 운영 작업, 준비 작업): 이 워크트리에만 남은 것과 함께 메인을 깨운다. 그 뒤 턴을 끝낸다. hwt tell "[완료] …" 도 같다
hwt line add --pr <n> "요약"    # PR 을 열자마자(CI 는 라인이 기다린다). 그 뒤 턴을 끝낸다: gh pr view/checks 반복 금지. [리베이스 요청]·[머지 반려]·[배포 확인 실패] 는 메시지로 온다. [베이스 반영] 은 기록만 남는다(여기서 hwt inbox --log): 더 커밋하기 전에 git pull
hwt line add --pr <n> --post-deploy "…"   # 운영에서만 드러나는 위험(마이그레이션, 배포·인프라, 네이티브 server.url, 운영 연동)을 배포 뒤 점검할 것으로 덧붙인다
hwt line release --result "항목별 결과"   # [배포 점검] 에 이상 없음 → 라인이 정리한다
hwt line release --result "…" --defer "<무엇을, 언제>"   # 지금 볼 수 없는 것(밤 작업, 다음 앱 릴리스): 기다리지 말고 메인 태스크로 넘긴다. 정리는 그대로
hwt line problem "무엇이 어떻게"          # [배포 점검] 에 이상 있음 → failed, 워크트리 유지, 메인에 [배포 후 이상]
hwt cleanup --ok                         # [정리 확인]: 이 작업의 것이 워크트리 밖에 없다 → 지운다(이 세션도)
hwt cleanup --keep "무엇을, 왜"           # [정리 확인]: 있다(scratchpad 의 패치·메모, 남은 계획, 돌고 있는 작업) → 남기고, 메인이 사용자에게 묻는다
```
- 진행 상황·상태·완료를 보고하지 않는다: `tell` 하나하나가 메인 대화의 한 턴이다. 메인이 판단할 것만 보낸다: `[워크트리 요청]`, `[작업 제안]`, `[결정 공유]`(다른 작업이 기대는 사용자의 답), 다른 작업에 영향을 주는 일. 짧게, 긴 내용은 파일이나 PR 본문에
- **보고는 아니지만 사실은 남긴다(`hwt fact`)**: 브랜치 밖에 흔적을 남긴 일(콘솔·운영 DB·스토어·비밀값·외부 계정. 예: "Google OAuth 클라이언트 web/android/ios 생성, ID 는 1Password 'x' 와 env 파일", "운영 backfill 실행 412건")과 사용자가 이 화면에서 직접 정한 범위·결정은 그 즉시 `hwt fact` 로 적는다. 메인은 이것을 보고 "아직 안 했다"고 말하지 않는다. 비밀값 자체는 적지 않는다(어디에 있는지만). 코드 진행·완료는 fact 가 아니다(커밋·PR 이 기록이다). 사용자의 결정이 다른 작업에도 걸리면 fact 와 함께 `[결정 공유]` 도 보낸다
- **PR 없이 끝나는 일**(조사, 운영 작업, 번들 준비): `hwt done "결과 한 줄"` 하고 턴을 끝낸다. 유일한 완료 보고다: 이것이 없으면 이 워크트리를 정리할 계기가 없다. 함께 사라질 것(커밋 안 된 파일, push 안 된 커밋, 베이스에 없는 커밋)이 실리고, 지울지는 메인이 사용자에게 묻는다. 브랜치가 머지 라인에 있으면 쓰지 않는다(머지 뒤 라인이 정리한다)
- PR·리뷰·CI·머지는 작업 세션 몫이다: `line add` 가 보고의 전부다. `[리베이스 요청]`·`[머지 반려]`·`[배포 확인 실패]` 가 오면 메인에 알리지 말고 여기서 고쳐 다시 `line add`
- `line add --pr <n>` 은 이 워크트리 자신의 PR 만 받는다. 다른 브랜치의 PR 은 거절한다(그 브랜치의 워크트리에서 실행). `--pr` 없이 실행하면 이 브랜치의 열린 PR 을 찾는다
- **줄에 있는 동안 고친 것은 commit·push 만 하면 된다**: 라인이 회차마다 PR 의 최신 커밋을 읽는다. 줄에 있는 동안 다시 `line add` 하지 않고(`already_in_line` 만 답한다), 다시 넣으려고 `line drop` 하지 않는다. 승인이 필요한 변경이 달라지면 라인이 알아서 다시 묻는다. **`line add` 뒤 커밋은 머지 전에 push 됐을 때만 PR 에 들어간다**: push 한 뒤 PR 이 아직 열려 있었는지 한 번(`gh pr view <n>`, 반복 금지) 확인하고 나서 "PR 에 들어 있다"고 말한다. 이미 머지됐으면 들어 있지 않다: 그렇게 말하고 새 PR 로 올린다. 머지 뒤 작업이 남은 워크트리는 라인이 지우지 않고 `[머지 뒤 변경]` 으로 방법을 보낸다
- **사용자와 다듬는 중**(`--hold` 작업, 사용자가 이 화면에서 계속 수정을 요청): 그때그때 commit·push 하되 `line add` 는 사용자가 됐다고 할 때 한다. `line add` 하나하나가 머지 요청이다
- 이 작업 안에서만 필요한 질문은 내 화면에서 사용자에게 직접 묻는다
- `line add` 뒤에도 사용자가 이 화면에서 계속 이야기해도 된다: 머지 뒤 정리가 대화 중인 이 워크트리와 세션을 닫지 않고 hold 로 남기고 `[머지 완료]` 를 보내며, 언제 지울지는 메인이 사용자에게 묻는다
- **이 세션이 받는 메시지**(이것이 전부다): `[리베이스 요청]`, `[머지 반려]`, `[배포 확인 실패]`, `[배포 점검]`, `[머지 뒤 변경]`, 정리가 이 워크트리를 남길 때(hold, 또는 사용자와 대화 중)만의 `[머지 완료]`, 이 워크트리를 지우기 전(머지 뒤, 또는 메인의 `hwt rm`)의 `[정리 확인]`, 그리고 메인의 `hwt send`. `[베이스 반영]` 은 여기서 `hwt inbox --log` 의 기록일 뿐이다. 목록에 없는 것을 기다리겠다고 약속하지 않는다("머지 메시지가 오면 PR2 시작"): 이 세션이 살아 있지 않을 때 이 워크트리를 지우는 머지는 아무것도 보내지 않는다. 머지 여부는 `git fetch`(PR head 가 `origin/<베이스>` 에 들어갔나) 나 `hwt line show <pr>` 로 직접 확인한다
- **`[정리 확인]`**(이 워크트리를 곧 지운다): 이 작업의 것이 워크트리 밖에만 있으면(scratchpad 의 다음 PR 패치·메모, 아직 안 한 계획, 돌고 있는 측정·백그라운드 작업) `hwt cleanup --keep "무엇을, 왜"`, 없으면 `hwt cleanup --ok`. 그리고 턴을 끝낸다. 답이 없으면 `mergeLine.cleanupAsk`(300초) 뒤에 지운다(그때 작업 중이면 남긴다). `--keep` 은 사용자를 대신한 결정이 아니다: 메인이 사용자에게 묻는다
- claim 전에는 작업 워크트리에서 `hwt new` / `hwt rm` 이 거부된다(정상). 사용자가 `HWT_ANYWHERE=1` 로 덮어쓸 수 있다

## hwt new

```sh
hwt new feat/x --title "로그인 수정" --task "<지시>" [--task-id <id>]
hwt new feat/x --agent codex --task "…"
hwt new feat/x --resume-from <session id> [--fork]   # 재시작 뒤 에이전트 없이 스페이스만 열려 있어도 된다
hwt new feat/x --agent none        # 셸만
hwt new feat/x --no-space          # 체크아웃만
hwt new docs --task "…" [--dir sub] # 일반 폴더: 체크아웃 없이 이 폴더(또는 sub)에 자식
```
- 새 브랜치는 HEAD 에서 시작한다. HEAD 가 upstream 보다 뒤처졌으면 방금 fetch 한 upstream 에서 시작한다(stderr 에 알린다). 로컬 커밋이 있거나 upstream 이 없거나 fetch 가 실패하면 HEAD 그대로. 체크아웃 자체는 움직이지 않는다
- 새 워크트리는 내 것(`owner`)이다. 그 `hwt tell` 은 나에게만 온다
- 태스크가 에이전트의 첫 프롬프트가 된다. Claude 는 미리 정한 `--session-id` 를 받고 장부에 기록된다
- 작업 세션은 항상 독립 에이전트다(부모 없음). 내 자식 에이전트가 필요하면 `hc run` 을 쓴다
- `created: false` = 기존 체크아웃 재사용. `reused_space: true` = 스페이스가 이미 열려 있었다(새 에이전트 없음 → `hwt send`)
- 워크트리 하나에 에이전트 하나

## .hwt.json

```json
{ "setup": "pnpm install", "mainSession": true, "maxActive": 4,
  "mergeApproval": { "paths": ["db/**", ".github/workflows/**", "AGENTS.md"], "maxLines": 400, "ignore": ["**/*.test.ts", "**/__snapshots__/**", "*.lock", "pnpm-lock.yaml"] },
  "mergeLine": { "method": "squash", "verify": "scripts/check-deploy", "gc": "make gc", "cleanup": true, "maxUpdates": 3 } }
```
- `setup`: `hwt new` 가 만든 체크아웃에서만 한 번, 새 스페이스 터미널에서 에이전트보다 먼저 돈다(`--no-space` 면 바로). 실패해도 경고만 한다. `--no-hooks` 로 건너뛴다. 다른 방법으로 만든 체크아웃에는 setup 이 없으니 레포 스크립트가 스스로 준비해야 한다
- teardown 은 없다: `rm` 은 지우기만 한다. 체크아웃이 남긴 것은 메인이 `rm` 뒤에 돌리는 레포 gc 가 회수한다
- `mergeApproval`: `paths` 가 맞거나 줄 수가 `maxLines` 를 넘으면 사용자가 머지를 승인한다. `ignore` 에 맞는 파일(테스트·스냅샷·lockfile. `/` 없는 glob 은 어느 폴더의 파일 이름에도 맞는다)은 줄 수에서 뺀다. `paths` 는 그 파일에도 적용된다
- `maxActive`: 동시에 열어 둘 워크트리 수(이 컴퓨터가 dev 서버·테스트를 나란히 돌릴 수 있는 만큼). 넘으면 `hwt new` 가 거부한다(`--over-limit` 로 넘김). 숫자는 모든 워크트리를 센다. `{ "code": 4, "light": 8 }` 은 `--light` 워크트리(dev 서버·테스트 없음)를 따로 세어 각자의 수와 비교한다(빠지거나 0 인 종류는 한도 없음)
- `mergeLine`: `line run` 의 머지 방식(`method`), 배포 확인(`verify`, 환경 변수 `HWT_MQ_ID/_BRANCH/_PR/_SHA`, `verifyTimeout` 초), 정리(`cleanup`, `gc`), 뒤처지기만 한 PR 도 머지 전에 갱신할지(`updateBehind`, 기본 false: GitHub 가 요구할 때만 갱신), 뒤처진 PR 갱신 최대 횟수(`maxUpdates`), 워크트리에 커밋 안 된 변경·push 안 된 커밋이 있는 PR 을 반려 전에 기다릴 시간(`dirtyGrace` 초, 기본 300, 0 이면 바로), 정리 전 살아 있는 세션의 `[정리 확인]` 답을 기다릴 시간(`cleanupAsk` 초, 기본 300, 0 이면 묻지 않음. hwt rm 도), CI 체크가 아직 없는 PR 을 기다릴지(`requireChecks`, 기본: 레포에 .github/workflows 가 있으면), PR 의 CI 에서 뺄 체크 이름(`ignoreChecks`, glob: 필수가 아니고 끝나지 않는 봇 체크. 같은 커밋에서 다시 돈 체크는 가장 최근 run 만 본다), PR 에 베이스가 없을 때의 `base` 브랜치. `deploy`(`{"workflows": ["deploy.yml"], "cancelledOk": false}`, 그냥 `{}` 도 된다): 스크립트 없이 hwt 가 배포를 확인한다. 머지된 커밋마다 push run 이 성공으로 끝나야 한다. run 이 끝난 때가 배포가 끝난 때다. `workflows` 를 생략하면 그 커밋의 push run 전부를 보고, run 이 하나도 없는 커밋은 배포된 것이 없다고 본다. 뒤 push 에 밀려 취소된 run 이 있으면 그 변경이 배포되지 않았을 수 있어 실패로 본다. 워크플로가 마지막 배포 이후 전부를 배포하게 바꿨다면 `cancelledOk`. `workflows` 를 적는다면 모든 push 에 도는 워크플로만 넣는다. `batch`(true 또는 숫자): 준비된 PR 을 먼저 모두 머지하고 배포 확인은 한 번만. 뒤처지기만 한 PR 은 갱신 없이 머지한다(GitHub 가 최신 브랜치를 요구하면 갱신). 확인 스크립트는 가장 최근 것을 `HWT_MQ_SHA/_PR/…` 로, 전부를 오래된 순서로 `HWT_MQ_SHAS/_PRS/_IDS/_BRANCHES` 로 받는다. 실패하면 묶음의 PR 이 모두 `failed` 가 되고 주인 메인을 깨운다. 레포의 배포가 마지막 push 의 변경만이 아니라 머지된 커밋 전부를 배포할 때만 켠다
- 메시지 태그는 `lang` 을 따른다. 이 문서는 `"lang": "ko"` 기준이고, 기본(en)이면 `[task proposal]`, `[merge approval]` 처럼 영어로 나온다

## hwt rm

```sh
hwt rm feat/x [-D] [--kill-agents [--no-ask]] [--release-hold [--person-said-done "<사용자의 말>"]] [--task done|drop]
hwt rm docs --kill-agents          # 일반 폴더: 그 자식의 스페이스와 터미널만 닫는다. 파일은 남는다
```
- 체크아웃 안에 에이전트 터미널이 살아 있으면 거부한다: `hwt peek <id>` 로 일하고 있지 않은지 확인한 뒤 `--kill-agents`
- `--kill-agents` 에 살아 있는 작업 세션이 있으면 먼저 그 세션에 `[정리 확인]` 을 보내고 아무것도 지우지 않은 채 그렇게 출력한다(`asked: true`). 대화 앞에서 기다리지 않는다. `--ok` 답이 오면(편지함의 `[정리 확인]`) 같은 `hwt rm` 을 다시 한다. `mergeLine.cleanupAsk` 동안 답이 없으면 다시 실행할 때 지운다(세션이 작업 중이면 아직 안 지운다). `--keep` 이면 hold 로 남는다: 사용자에게 묻는다. `--no-ask` 는 묻지 않고 바로 지운다: 사용자가 그렇게 하라고 했을 때만
- 커밋 안 된 변경이 있으면 거부한다. `-f`(변경 버리기)는 사용자가 명시적으로 허락했을 때만
- `-D` 는 브랜치가 머지됐거나 사용자가 허락했을 때만
- 라인이 아니라 직접 지울 때는 그 태스크를 닫는다: `--task done`(작업이 반영됨) 또는 `--task drop`(접음). 없으면 태스크가 running 으로 남고 `ledger_drift` 에 나온다
- 작업 세션이 브랜치를 바꿨어도 지금 브랜치 이름으로 찾는다. 체크아웃에 계속 쓰는 프로세스(dev 서버)가 있으면 멈추고 다시 지운다. 손으로 이미 지운 워크트리는 지운 것으로 기록한다
- 그래도 실패하면 메시지가 말하는 것을 고치고 `hwt rm` 을 다시 한다. 워크트리를 손으로 `rm -rf` 하거나 터미널을 `hc kill` 하지 않는다: 장부에 active 로 남는다
- 내가 만들지 않은 워크트리(사용자나 다른 에이전트 것)는 묻지 않고 지우지 않는다
