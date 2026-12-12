# 하네스 어댑터: hwt 를 여러 에이전트 하네스에 붙이기

상태: 설계 (2026-12-12). 세 번째 하네스는 Pi 로 정함(§6.2). 코드 변경 없음. 기준 코드: `main` 의 0.4.21(260e3b3).

용어: 이 문서에서 hwt 의 merge queue 는 **머지 라인**(merge line), 명령은 `hwt line` 으로 쓴다(T0580695, chore/merge-line 에서 이름을 바꾸는 중). GitHub 의 기능은 항상 **GitHub merge queue** 로 쓴다. 코드 인용의 `mq`·`mergeQueue` 는 지금 이름 그대로다.

---

## 한 화면 요약

**무엇을 바꾸나.** 지금 하네스(Claude Code, Codex)에 대한 지식은 `src/` 의 10개 파일과 스킬·README 에 흩어져 있다: 실행 인자는 `src/agents.ts`, 대화 읽기는 `src/transcript.ts`(Claude 전용), 입력창 자르기는 `src/screen.ts`, 설치·훅은 `src/commands/install.ts`, 훅 입출력 형식은 `src/commands/peek.ts`·`src/commands/tools.ts`, 그리고 `/claude/i`·`/codex/`·`"claude" | "codex"` 같은 이름 비교가 `peek.ts`·`worktree.ts`·`session.ts`·`tools.ts` 곳곳에 있다. 이것을 **하네스 하나 = `src/harness/<name>.ts` 한 파일**로 모은다. 한 파일이 다섯 가지를 답한다: 어떻게 띄우나(launch), 대화를 어떻게 읽나(conversation), 화면에서 입력창이 어디인가(screen), 무엇을 어디에 설치하나(install), 무엇을 할 수 있나(capabilities). 나머지 hwt(장부·태스크·메모·편지함·머지 라인, 워크트리·폴더, Herdr)는 하네스 이름을 모르고 `harnessFor(...)` 만 부른다.

**Herdr 는 추상화하지 않는다.** 스페이스·터미널·`hc` 는 hwt 의 핵심이다. 지금도 거의 `src/herdr.ts` 에 모여 있고, 밖에서 직접 부르는 두 곳(`config.ts:159` Herdr 설정 읽기, `tools.ts:95-96` 버전 확인)만 옮긴다.

**왜.** (1) 세 번째 하네스를 붙이려면 지금은 10개 파일을 고쳐야 하고, 어디를 빠뜨렸는지 알 길이 없다. (2) hwt 의 규칙 중 무엇이 훅으로 *강제*되고 무엇이 문서로만 *부탁*되는지가 하네스마다 다른데, 지금은 이것이 코드 어디에도 선언돼 있지 않다(README 표와 Codex 용 AGENTS.md 블록 문장에만 있다). capabilities 로 선언하면 `hwt doctor` 가 하네스별로 "이 규칙은 훅이 막는다 / 문서뿐이다" 를 보여 줄 수 있다. (3) 스킬 문서가 Claude 와 Codex 에 같은 파일로 가고, Codex 에는 따로 손으로 쓴 AGENTS.md 블록이 있다. 원본 하나에서 하네스별로 만들면 훅이 있는 하네스는 훅이 강제하는 문장을 빼고, 없는 하네스는 그 문장을 넣는다.

**몇 단계로.**

| 단계 | 내용 | 기준 |
| --- | --- | --- |
| a0 | Herdr 호출 2곳을 `herdr.ts` 로 | 기존 테스트 그대로 |
| a1 | 실행·대화·화면·훅 입출력을 `src/harness/` 어댑터로 (Claude, Codex, generic) | 기존 테스트 그대로, 동작 변화 없음 |
| a2 | 설치·doctor 를 어댑터의 install 과 capabilities 로 | 기존 install 테스트 그대로(action 순서까지) |
| a3 | 스킬 문서를 원본 하나에서 하네스별로 생성 (처음엔 출력이 지금과 바이트 단위로 같게) | 생성 결과 = 지금 설치본 |
| b | 세 번째 하네스 하나: **Pi** (§6.2), 그다음 OpenCode | 새 하네스 테스트 + doctor 표시 |
| c | 방법론 묶음 연결: `integrations/pstack.md`, 묶음이 있을 때만 설치 | pstack 연결 규칙이 hwt 설치본이 됨 |

순서 제안: a0·a1·a2 는 코드만 건드리므로 머지 라인 이름 바꾸기(T0580695)와 나란히 가도 된다. 스킬 문서를 건드리는 a3·b·c 는 이름 바꾸기 **뒤**에, 그리고 문서 충돌 문제(T0685412)의 해법이 들어간 뒤에 한다(§6.4).

**하지 않는 것**: 터미널 백엔드 교체, 외부 플러그인 로딩, 공통 transcript 형식으로 변환·저장, 하네스별 `.hwt.json` 설정, 훅 없는 하네스에 셸 래퍼로 차단 흉내 등 (§7).

---

## 1. 지금 하네스 지식이 있는 곳

"하네스 지식" = 특정 에이전트 프로그램의 인자, 세션 ID, 저장 형식, 화면 모양, 훅·설정 파일, 환경 변수를 아는 코드. 줄 번호는 0.4.21 기준.

### 1.1 실행 (인자, 세션 ID, resume/fork)

| 파일:줄 | 아는 것 | 하네스 |
| --- | --- | --- |
| `src/agents.ts:9-23` | `LaunchPlan`·`Adapter` 인터페이스(이미 작은 어댑터가 있다: `plan`, `sessionFromEnv`, `findSession?`) | 공통 |
| `src/agents.ts:25-50` | `--session-id <uuid>` 미리 지정, `--resume <id>`, `--resume <id> --fork-session --session-id <new>`, 사용자가 이미 `--session-id`/`--resume` 를 줬으면 손대지 않음. resume 전에 `~/.claude/projects/*/<id>.jsonl` 이 있는지 확인 | Claude |
| `src/agents.ts:49` | `CLAUDE_CODE_SESSION_ID` 환경 변수 = 자기 세션 ID | Claude |
| `src/agents.ts:52-70` | `codex resume <id>` / `codex fork <id>` 서브커맨드, `--no-daemon -C <worktree>`, 샌드박스(`-s danger-full-access`)·승인(`-a on-request`) 기본값과 사용자가 준 플래그 감지 정규식. 이유: workspace-write 샌드박스가 연결 워크트리의 git 메타데이터(`.git/worktrees/`)를 못 씀 | Codex |
| `src/agents.ts:71` | `CODEX_THREAD_ID` = 자기 세션 ID | Codex |
| `src/agents.ts:72-96` | `findSession`: `~/.codex/sessions/**/rollout-*.jsonl` 중 7일 안 것, 첫 줄 `payload.cwd === worktree` 이면 `payload.id` | Codex |
| `src/agents.ts:99-106` | generic: 아무 명령이나 그대로, resume 거부 | 공통 |
| `src/agents.ts:108-113` | 이름 → 어댑터: `basename(argv[0])` 이 `claude`/`codex` 인지 | 등록표 |
| `src/agents.ts:116-118` | `sessionFromEnv()`: `CLAUDE_CODE_SESSION_ID \|\| CODEX_THREAD_ID` (어댑터를 거치지 않고 두 이름을 직접 나열) | Claude, Codex |
| `src/agents.ts:120` | `codexAdapter` 를 따로 내보냄(아래 `session.ts` 가 직접 씀) | Codex |
| `src/config.ts:173-175` | 기본 에이전트 `"claude"` (`HWT_AGENT`, `.hwt.json` `agent`, 사용자 설정) | Claude |
| `src/commands/worktree.ts:17` | usage 문자열 `--agent claude\|codex\|none\|<cmd>` | Claude, Codex |
| `src/commands/worktree.ts:159-188` | `adapterFor(words).plan(...)`, 태스크를 argv 마지막에 붙임(= 첫 프롬프트가 위치 인자라는 가정), 장부에 `agent: kind`, `session` 기록 | 공통(가정: 첫 프롬프트 = 마지막 위치 인자) |
| `src/commands/worktree.ts:422` | `git worktree remove` 실패 때 남은 프로세스 중 `ps comm` 이 `claude\|codex` 인 것을 에이전트로 봄 | Claude, Codex |
| `src/commands/session.ts:3,96-101` | `hwt tell` 이 보낸 쪽 `sessionFromEnv()` 로 장부의 빈 `session` 을 채움("Codex 의 ID 는 안에서만 안다") | Codex(주석), 공통 |
| `src/commands/session.ts:296-310,324` | `fillCodexSessions`: `w.agent === "codex" && !w.session` 인 워크트리에 `codexAdapter.findSession` | Codex |
| `src/session.ts:12,26-28,143,159` | 메인의 신원 = `sessionFromEnv() \|\| HC_TERMINAL_ID`; claim·inbox 에 session 기록 | 공통(환경 변수 이름은 agents.ts 경유) |
| `src/project.ts:11,76-81` | 폴더 자식 찾기에 `sessionFromEnv()` | 공통 |
| `src/commands/fact.ts:2,61` | fact 작성자 session | 공통 |
| `src/cli.ts:17,54` | 도움말의 `claude\|codex` | Claude, Codex |

### 1.2 대화 읽기 (transcript)

| 파일:줄 | 아는 것 | 하네스 |
| --- | --- | --- |
| `src/transcript.ts:8-21` | `From`·`Entry` 타입(user/assistant/thinking/tool/compacted). 이 타입 자체는 하네스 중립이다 | 공통 |
| `src/transcript.ts:24-26` | `~/.claude/projects/<cwd 의 영숫자 아닌 문자→'-'>/`, `CLAUDE_CONFIG_DIR` | Claude |
| `src/transcript.ts:49-79` | `<session>.jsonl` 찾기, 긴 경로는 폴더 이름이 줄어드니 전체에서 찾기, 혼자 쓰는 체크아웃은 가장 새 jsonl 을 따라감(/clear·fork·resume) | Claude |
| `src/transcript.ts:82-88` | `"type":"(user\|assistant)"` 로 대화가 있는 파일 판정 | Claude |
| `src/transcript.ts:90-93` | Claude 가 user 줄에 넣는 내부 태그(`<system-reminder>`, `<local-command-stdout>`, `<task-notification>` …), 압축 요약 문장 | Claude |
| `src/transcript.ts:93,104-106` | hwt 메시지 판정(`[태그] … (hwt inbox …)`), `<hc from="t3">` 편지 | 공통(hwt·Herdr 의 형식) |
| `src/transcript.ts:99-103` | `<command-name>` 슬래시 명령 | Claude |
| `src/transcript.ts:111-119` | 도구 입력 요약 키(`command`, `file_path`, `Grep` …) | Claude(도구 이름) |
| `src/transcript.ts:145-201` | jsonl 줄 형식: `type`, `isSidechain`, `isMeta`, `isCompactSummary`, `origin.kind`, `message.content[]` 의 `text`/`thinking`/`tool_use`/`tool_result` | Claude |
| `src/transcript.ts:203-311` | 턴 나누기·자르기·예산·렌더링·`--since` | 공통 |
| `src/commands/peek.ts:111-112` | `agent && !/claude/i.test(agent)` 이면 "읽을 transcript 없음" → 화면으로 | Claude |
| `src/commands/peek.ts:131` | 렌더링 이름 `/claude/i` → `"claude"` | Claude |

### 1.3 화면 읽기 (입력창, 턴)

| 파일:줄 | 아는 것 | 하네스 |
| --- | --- | --- |
| `src/screen.ts:6-10` | `Cut` 종류: `input-box`·`dialog`(Claude), `prompt`(Codex), `none` | Claude, Codex |
| `src/screen.ts:14-19,25-42` | Claude 입력창: `─` 20개 이상 줄 두 개 사이, 첫 줄 `❯ ! # & >`, 오른쪽 힌트 줄, 대화상자(권한·질문·trust)는 위 줄부터 | Claude |
| `src/screen.ts:21,44-47` | Codex 입력: 마지막 `›` 줄부터 아래 | Codex |
| `src/screen.ts:66-69` | `hc ls` 의 agent 이름이 `/codex/i` 면 Codex 먼저, 아니면 Claude 먼저, 하나가 안 되면 다른 것 | Claude, Codex |
| `src/screen.ts:49-87` | 정리(tidy), 못 찾으면 거부(초안 보호) | 공통 |
| `src/commands/peek.ts:176-180` | 잘린 방식 설명 문구(input-box/dialog/prompt) | Claude, Codex |
| `src/herdr.ts:16-17,176-205` | 턴 수(`turn`)·상태(`status`)는 **Herdr(`hc`)가** 센다. hwt 는 하네스를 모른다. `AGENT_NAMES` 정규식(claude, codex, gemini, opencode, aider, amp, cursor …)은 "입력창이 있는 터미널인가" 판정용 | Herdr |
| `src/commands/worktree.ts:252-275`, `src/mq.ts:764,926,980`, `src/drift.ts:223` | 턴·working 으로 "아직 대화 중" 판정(`talkMark`, `talkSinceHold`) | Herdr 경유, 하네스 무관 |

턴 수와 working 상태는 하네스가 아니라 Herdr 가 아는 것이다. 지금 이 컴퓨터의 `hc ls` 에서 Claude 터미널은 `agent: "claude-code"`, `status: working|done`, `turn: N` 으로 나온다. 다른 하네스를 hc 가 인식하는지는 하네스마다 확인해야 한다(§3).

### 1.4 훅 입출력 형식

| 파일:줄 | 아는 것 | 하네스 |
| --- | --- | --- |
| `src/commands/peek.ts:182-196` | 차단 사유 문구 "for Claude (permissionDecisionReason)" | Claude |
| `src/commands/peek.ts:198-227` | PreToolUse stdin `{tool_name: "Bash", tool_input: {command}}`, 출력 `{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason}}` | Claude |
| `src/commands/tools.ts:189-194` | 훅 출력 10,000자 한도 → 브리핑 `BRIEF_MAX = 9000` | Claude(한도) |
| `src/commands/tools.ts:280-357` | SessionStart stdin `{cwd, session_id}`, stdout 이 그대로 세션에 들어간다는 가정 | Claude (Codex 는 AGENTS.md 가 직접 실행시킴) |
| `src/guard.ts` 전체 | 셸 명령에서 `hc read <t>` 찾기. **하네스 무관**(셸 문법과 hc 만 안다). 어느 하네스든 "셸 명령 실행 전" 훅이 있으면 그대로 쓴다 | 공통 |

### 1.5 설치 (스킬, 브리핑, 차단 훅, 규칙 파일)

| 파일:줄 | 아는 것 | 하네스 |
| --- | --- | --- |
| `src/commands/install.ts:1-6` | 무엇을 어디에: Claude 는 skill + settings.json 훅 둘, Codex 는 skill + AGENTS.md 블록 | Claude, Codex |
| `src/commands/install.ts:10-11,32` | 스킬 원본 `skills/hwt/SKILL.md`·`SKILL.ko.md` 를 빌드에 텍스트로 묶음, 두 하네스에 같은 파일 | 공통 |
| `src/commands/install.ts:17,22,260-264` | 대상 `claude\|codex\|all` | Claude, Codex |
| `src/commands/install.ts:29-30` | `CLAUDE_CONFIG_DIR`·`~/.claude`, `CODEX_HOME`·`~/.codex` | Claude, Codex |
| `src/commands/install.ts:43-57` | 훅 정의: `SessionStart`(timeout 20, 예전 `hwt-session-start` 대체), `PreToolUse` matcher `Bash`(timeout 10) | Claude |
| `src/commands/install.ts:94-197` | `settings.json` 의 `hooks.<Event>[].hooks[]` 구조, 중복·다른 matcher 정리, 백업, 제거, doctor 용 누락 검사 | Claude |
| `src/commands/install.ts:199-256` | AGENTS.md 의 `<!-- hwt:begin … -->`/`<!-- hwt:end -->` 블록과 그 **손으로 쓴 본문**(ko/en): "세션 시작 때 `hwt hook session-start` 를 직접 실행", "`hc read` 대신 `hwt peek`", "`hwt tell` 로만", "`-f`/`-D` 는 허락 뒤" | Codex |
| `src/commands/install.ts:79-90` | `name: hwt` 인 SKILL.md 만 우리 것 | 공통 |
| `src/commands/tools.ts:16,104-119` | doctor: `claude`/`codex` 실행 파일, Claude 는 skill+훅 둘, Codex 는 skill+블록 | Claude, Codex |
| `skills/hwt/SKILL.md:14,28,53,157,165` (ko 도 같은 줄) | `.claude/worktrees/`·EnterWorktree(Claude 기능 이름), "Claude Code 훅(`hwt install claude`)이 `hc read` 를 막는다", "트랜스크립트가 없으면(codex 등) 화면으로", `--agent codex`, "Claude 는 미리 정한 `--session-id`" | Claude, Codex |
| `README.md:35,105,117-133,322-358` | 에이전트 표, 설치 설명 | Claude, Codex |

### 1.6 Herdr 를 `herdr.ts` 밖에서 직접 부르는 곳

`hc`/`herdr-app` 실행과 `HC_TERMINAL_ID` 는 `src/herdr.ts` 에만 있다. 밖에 있는 것은 둘이다.

| 파일:줄 | 무엇 | 옮길 곳 |
| --- | --- | --- |
| `src/config.ts:157-161` `herdrWorktreesDir()` | `HERDR_APP_HOME`·`~/.config/herdr-app/settings.json` 의 `worktrees.directory` 를 직접 읽음 | `herdr.worktreesDir()` |
| `src/commands/tools.ts:95-97` | `herdr-app --version`, `hc --version`, `herdr.herdrUp()` | `herdr.versions()` 가 `{app, hc, up}` 을 돌려줌 |

문구 속 "hc read"·"hc send" 언급(`messages.ts:177,216,222,302,338,342`, `install.ts:212,219`, `peek.ts:191`)은 호출이 아니라 규칙 문장이므로 그대로 둔다. `guard.ts` 는 `hc read` 라는 **명령 문법**을 아는 것이고 Herdr 를 부르지 않는다.

---

## 2. 어댑터 인터페이스 초안

### 2.1 파일 배치

```
src/harness/
  types.ts        // 아래 타입들
  index.ts        // 등록표: harnessFor(program), harnessOfKind(kind), all(), sessionFromEnv()
  claude.ts       // Claude Code
  claude-transcript.ts   // 지금 transcript.ts 의 Claude jsonl 부분 (findTranscript, parseTranscript)
  codex.ts        // Codex
  generic.ts      // 모르는 명령
src/conversation.ts      // 지금 transcript.ts 의 공통 부분: Entry, select, clip, render, parseSince, userText 의 hwt/hc 판정
src/screen.ts            // 공통 부분만: tidy, peekScreen(cutters 를 받는다)
```

### 2.2 타입

```ts
// src/harness/types.ts
import type { Entry } from "../conversation.ts";
import type { Lang } from "../config.ts";

/** 할 수 있는 것. "unknown" 은 확인하지 못한 것: 할 수 없는 것으로 다룬다. */
export interface Capabilities {
  /** 새 세션의 ID 를 hwt 가 정해서 넘길 수 있다 (Claude --session-id). */
  presetSession: boolean;
  /** 세션 ID 로 이어 열기 / 그 세션에서 갈라진 새 세션. */
  resume: boolean;
  fork: boolean;
  /** 툴콜·띵킹을 뺀 대화를 hwt 가 읽을 수 있다. */
  transcript: boolean;
  /** 화면에서 입력창(보내지 않은 초안)을 찾아 자를 수 있다. */
  inputBox: boolean;
  /** 셸 명령을 실행 전에 막는 훅: `hc read` 차단에 쓴다. */
  blockingHook: boolean;
  /** 세션 시작 때 hwt 출력이 컨텍스트로 들어가는 훅: claim 과 브리핑에 쓴다. */
  startHook: boolean;
  /** 스킬 문서 형식. */
  skills: "skill-md" | "agents-md-only";
}

export interface LaunchPlan {
  argv: string[];          // 첫 프롬프트(태스크)는 hwt 가 promptArgs 로 붙인다
  session: string | null;  // 미리 알거나 이어 여는 세션 ID. 하네스만 아는 경우 null
}

export interface Launch {
  plan(words: string[], o: { worktree: string; resume?: string; fork?: boolean }): LaunchPlan;
  /** 첫 프롬프트를 argv 에 넣는 방법. 기본: 마지막 위치 인자로. */
  promptArgs?(task: string): string[];
  /** 이 하네스 안에서 돌고 있을 때 자기 세션 ID (환경 변수). */
  sessionFromEnv(): string | undefined;
  /** ID 를 미리 정할 수 없는 하네스: 시작 뒤 <worktree> 에서 시작된 세션 찾기. */
  findSession?(worktree: string): string | null;
}

export interface Found { path: string; session: string; via: "ledger" | "latest" }

export interface Conversation {
  find(cwds: string[], session: string | null, follow: boolean): Found | null;
  /** 오래된 것부터. user 는 hwt/편지/사람/태스크/명령으로 나눈 것, 툴콜·띵킹은 kind 로 구분. */
  read(path: string): Entry[];
}

export type Cut = "input-box" | "dialog" | "prompt";
export interface Screen {
  /** 입력창(과 그 아래)이 시작하는 줄. 못 찾으면 null. */
  cut(lines: string[]): { at: number; cut: Cut } | null;
  /** peek 이 stderr 에 쓰는 설명. */
  describe(cut: Cut): string;
}

/** 설치 한 단위. 지금 install.ts 의 Action 하나에 해당. */
export interface InstallUnit {
  what: "skill" | "briefing" | "guard" | "rules" | `integration:${string}`;
  path: string;
  /** 파일 통째(skill), 표시된 블록(AGENTS.md), 설정 JSON 병합(settings.json 훅). */
  how: "file" | "block" | "settings-hooks" | "plugin-file";
}
export interface Install {
  /** 설정 폴더 (CLAUDE_CONFIG_DIR, CODEX_HOME …). */
  dir(): string;
  /** 이 하네스가 이 컴퓨터에 있는가 (doctor 와 install all). */
  present(): boolean;
  units(lang: Lang): InstallUnit[];
  apply(lang: Lang, dry: boolean): Action[];   // 지금 install.ts 의 Action 그대로
  remove(dry: boolean): Action[];
  /** doctor: 빠진 것 (없으면 []). */
  missing(): string[];
}

/** 훅이 hwt 를 부를 때의 입출력 형식. 훅이 없는 하네스는 없다. */
export interface Hooks {
  /** session-start 입력에서 cwd 와 세션 ID. */
  startInput?(stdin: string): { cwd?: string; session?: string };
  /** 셸 실행 전 입력에서 명령. 셸이 아닌 도구면 null. */
  shellCommand?(stdin: string): string | null;
  /** 막을 때 stdout 에 쓸 것. */
  deny?(reason: string): string;
  /** 훅 출력이 세션에 들어가는 한도 (Claude 10,000자). 브리핑 크기를 정한다. */
  outputLimit?: number;
}

export interface Harness {
  kind: string;                    // 장부의 worktrees[].agent 값 그대로: "claude", "codex"
  /** argv[0] 의 basename, hc ls 의 agent, ps comm 중 이 하네스를 뜻하는 이름. */
  names: { program: string[]; hcAgent: RegExp; process: RegExp };
  caps: Capabilities;
  launch: Launch;
  conversation?: Conversation;     // caps.transcript 일 때만
  screen?: Screen;                 // caps.inputBox 일 때만
  install?: Install;               // generic 은 없음
  hooks?: Hooks;
}
```

등록표:

```ts
// src/harness/index.ts
const known: Harness[] = [claude, codex];
export const all = () => known;
export function harnessFor(program: string): Harness      // argv[0] basename → 없으면 generic(kind)
export function harnessOfKind(kind: string | null): Harness | null   // 장부의 agent 값으로
export function harnessOfTerminal(hcAgent: string | null): Harness | null   // hc ls 의 agent 로
export function sessionFromEnv(): string { for (const h of known) { const s = h.launch.sessionFromEnv(); if (s) return s; } return ""; }
```

순서가 중요한 곳: `sessionFromEnv` 는 지금 Claude → Codex 순서다. 등록표 순서가 그 순서를 정한다(테스트로 고정).

### 2.3 지금 코드 → 메서드 매핑

| 메서드 | Claude (지금 코드) | Codex (지금 코드) | generic |
| --- | --- | --- | --- |
| `launch.plan` | `agents.ts:27-48` 그대로 | `agents.ts:58-70` 그대로 | `agents.ts:101-104` |
| `launch.promptArgs` | 기본(마지막 위치 인자, `worktree.ts:187`) | 기본 | 기본 |
| `launch.sessionFromEnv` | `CLAUDE_CODE_SESSION_ID` (`agents.ts:49`) | `CODEX_THREAD_ID` (`agents.ts:71`) | 없음 |
| `launch.findSession` | 없음(미리 정함) | `agents.ts:72-96` | 없음 |
| `conversation.find` | `transcript.ts:49-79` (+ `claudeProjects`, `projectDirName`) | 없음 → peek 이 화면으로 (`peek.ts:111`) | 없음 |
| `conversation.read` | `transcript.ts:145-201` + Claude 전용 판정(`SKIP_USER`, `COMPACTED`, `<command-name>`, `toolInput` 키) | 없음 | 없음 |
| `screen.cut` | `screen.ts:25-42` (`input-box`, `dialog`) | `screen.ts:44-47` (`prompt`) | 없음 |
| `screen.describe` | `peek.ts:176-177` | `peek.ts:178` | — |
| `install.units` | skill(file) + SessionStart(settings-hooks) + PreToolUse(settings-hooks) — `install.ts:273-274` | skill(file) + AGENTS.md 블록(block) — `install.ts:276-277` | — |
| `install.missing` | `claudeHooksMissing` + `ourSkill` (`tools.ts:109-114`) | `codexBlockInstalled` + `ourSkill` (`tools.ts:116-118`) | — |
| `hooks.startInput` | `tools.ts:291-297` (`{cwd, session_id}`) | 없음(AGENTS.md 가 직접 실행: stdin 없음, cwd = 프로세스 cwd) | — |
| `hooks.shellCommand` | `peek.ts:208-210` (`tool_name === "Bash"`, `tool_input.command`) | 없음 | — |
| `hooks.deny` | `peek.ts:222` (`hookSpecificOutput…`) | 없음 | — |
| `hooks.outputLimit` | 10,000 → `BRIEF_MAX` 9000 (`tools.ts:189-194`) | 없음(직접 실행한 명령 출력: 한도는 Codex 의 셸 출력 한도) | — |
| `names.process` | `/^claude$/` (`worktree.ts:422`) | `/^codex$/` | — |
| `names.hcAgent` | `/claude/i` (`peek.ts:111,131`, hc 는 `claude-code`) | `/codex/i` (`screen.ts:68`) | — |

이 매핑으로 바뀌는 호출부:

- `worktree.ts:178` `adapterFor` → `harnessFor`. `worktree.ts:422` 의 정규식 → `all().some(h => h.names.process.test(comm))`.
- `session.ts:296-310` `fillCodexSessions` → `fillFoundSessions`: `!h.caps.presetSession && h.launch.findSession` 인 모든 하네스. 이름 비교 `w.agent === "codex"` 가 사라진다.
- `peek.ts:111` 의 `/claude/i` → `harnessOfKind(agent)?.conversation` 이 없으면 화면으로. 문구 "no transcript hwt can read for codex" 는 그대로(테스트 `hwt.test.ts:3697` 가 본다).
- `screen.ts:66-69` → `peekScreen(text, harness, max)`: 그 하네스의 `cut` 을 먼저, 그다음 **알려진 모든 하네스의 cut** 을 차례로(지금의 "하나가 안 되면 다른 것" 을 일반화. 모르는 에이전트도 지금처럼 Claude·Codex 모양으로 한 번 찾아 본다), 다 안 되면 거부.
- `peek.ts:hookPreToolUse`, `tools.ts:cmdHook` → `hwt hook <sub> [--harness <kind>]`. 인자가 없으면 `claude`(지금 설치된 훅 명령 문자열이 그대로 동작해야 한다: `install.ts:61` 의 `isOurs` 가 `hwt hook pre-tool-use` 를 찾는다). 하네스별 `hooks.*` 가 입력을 풀고 출력을 만든다. 판정 로직(`hcReads` + `isCodingAgent` + 자기 터미널)은 공통.
- `tools.ts:104-119` doctor → `all().map(h => h.install?.missing())` + capabilities 표(§3.4).
- `herdr.ts:176` `isCodingAgent` → `AGENT_NAMES` 에 더해 등록표의 `names.hcAgent` 에 맞으면 에이전트. 등록표에 하네스를 넣는 것만으로 "입력창이 있는 터미널" 이 된다(§3.1 주의 1). `herdr.ts` 가 `harness/` 를 import 하지 않도록 `isCodingAgent(t, extra?: (agent) => boolean)` 로 받는다.

`Entry`·`From` 의 "hwt 메시지"·"`<hc from>` 편지" 판정은 hwt 와 Herdr 의 형식이라 공통(`conversation.ts`)에 둔다. 다른 하네스의 transcript 도 user 텍스트를 이 판정에 넘긴다.

---

## 3. capability 표

### 3.1 하네스 × 기능

표기: ✅ 됨, ❌ 안 됨, ❓ unknown(공식 문서·코드로 확인 못 함). Claude·Codex 는 hwt 코드가 쓰는 것 기준, 나머지는 공식 문서 기준(출처는 §3.3).

| 기능 | Claude Code | Codex | Cursor CLI → Grok Build | OpenCode (V2) | Pi |
| --- | --- | --- | --- | --- | --- |
| 세션 ID 미리 지정 | ✅ `--session-id` | ❌ 시작 뒤 `~/.codex/sessions` 에서 찾음 | [grok] ✅ `-s/--session-id <UUID>`. [pkg] `--new-session-id` 문자열만 | ✅ `--session <id>`(없으면 그 ID 로 만듦: 바이너리 help·소스. ID 형식 ❓) | ✅ `--session-id <id>` |
| 자기 세션 ID 환경 변수 | `CLAUDE_CODE_SESSION_ID` | `CODEX_THREAD_ID` | [grok] 훅에만 `GROK_SESSION_ID`. 셸 도구 ❓ | `OPENCODE_SESSION_ID`(소스만, 문서 없음) | `PI_SESSION_ID`, `PI_SESSION_FILE` |
| resume | ✅ `--resume` | ✅ `resume` 서브커맨드 | [grok] ✅ `-r/--resume [ID]`. [pkg] `--resume [chatId]` | ✅ `--session <id>`, `-c` | ✅ `--session <path\|id>`, `-c` |
| fork | ✅ `--fork-session` | ✅ `fork` 서브커맨드 | [grok] ✅ `--fork-session`. cursor-agent ❓ | △ `run`·`mini` 만 `--fork`, TUI ❌ | ✅ `--fork <id>` (+ `--session-id` 로 새 ID) |
| TUI 첫 프롬프트 | 마지막 위치 인자 | 마지막 위치 인자 | [grok] ❓. [pkg] 위치 인자 | `--prompt "<text>"`(위치 인자 아님) | 위치 인자 |
| transcript (툴콜·띵킹 구분) | ✅ JSONL `~/.claude/projects/<cwd>/<id>.jsonl` | 파일은 있음(rollout JSONL). hwt 는 첫 줄(cwd, id)만 읽고 대화는 안 읽음 → ❌ | [grok] 저장 위치·형식 ❓(`grok export` 는 Markdown). [AW] 훅 입력의 `transcript_path`, 형식 ❓ | SQLite `~/.local/share/opencode/opencode.db`, 메시지·파트 스키마 ❓. `opencode session export <id>` 는 JSON | ✅ JSONL `~/.pi/agent/sessions/--<path>--/<ts>_<id>.jsonl`, 형식 문서화(`text`/`thinking`/`toolCall` 블록, `id`/`parentId` 트리) |
| 입력창 인식 (peek 화면) | ✅ `screen.ts` | ✅ `›` 줄 | ❓ 화면 모양 문서 없음 | ❓ | ❓ |
| 턴 수·상태 (Herdr `hc`) | ✅ `claude-code`, `turn` | ❓ (테스트는 가짜 hc) | ❓ | ❓ (`AGENT_NAMES` 에 `opencode` 는 있다) | ❓ **`AGENT_NAMES` 에 `pi` 가 없다** (아래) |
| 차단 훅 (셸 실행 전) | ✅ PreToolUse | ❌ (hwt 코드·README 의 가정) | [grok] ✅ PreToolUse(`{"decision":"deny"}`/exit 2, 기본 fail-open). [AW] `beforeShellExecution` | ✅ 플러그인 `ctx.permission.hook("evaluate")` 가 `deny`. 설정의 정적 deny 규칙도 있음. V1 플러그인은 V2 에서 안 돎 | ✅ 확장 `pi.on("tool_call")` → `{block: true, reason}` |
| 시작 훅 (컨텍스트 주입) | ✅ SessionStart (stdout 10,000자) | ❌ → AGENTS.md 가 직접 실행시킴 | [grok] ❌ SessionStart 는 있지만 stdout 무시. [AW] `sessionStart` 의 `additional_context` | △ 이름 있는 시작 훅 없음. instructions·model request 훅으로 될 수도 ❓ | ✅ `session_start`, `before_agent_start`(메시지 주입) |
| 스킬 형식·위치 | SKILL.md `~/.claude/skills` | SKILL.md `~/.codex/skills` | SKILL.md `~/.grok/skills`, `~/.agents/skills` ([AW] `~/.cursor/skills`) | SKILL.md `~/.config/opencode/skills`, **`~/.claude/skills`**, `~/.agents/skills` | SKILL.md `~/.pi/agent/skills`, `~/.agents/skills` |
| 늘 읽히는 규칙 파일 | `~/.claude/rules/*.md`, `CLAUDE.md` | `~/.codex/AGENTS.md` | [grok] `~/.grok/` 의 AGENTS.md 등, `.claude/rules/*.md`. `.mdc` 는 안 읽음. [AW] `.cursor/rules/*.mdc` | `~/.config/opencode/AGENTS.md` (없으면 `~/.claude/CLAUDE.md`) | `~/.pi/agent/AGENTS.md`, `APPEND_SYSTEM.md` |
| 승인 우회 (워크트리에서 필요하면) | hwt 는 붙이지 않음 | `-s danger-full-access -a on-request` | `--always-approve` | `--auto` | 없음(도구 승인 단계가 없다) |
| 이 컴퓨터에 설치 | 2.1.346 | 없음 | 없음 | v2.0.27 | 없음 |

Cursor 칸의 표시: **[grok]** = Grok Build 문서, **[AW]** = "Agents Window" 문서(예전 Cursor 에이전트 문서, `.cursor/` 경로), **[pkg]** = 공식 `agent-cli-package.tar.gz` 의 문자열을 grep 한 것(실행해 보지 않았다. 문서가 아니므로 확인된 것이 아니다). 2026-12 현재 `cursor.com/docs/cli/*` 는 모두 `docs.grok.com` 으로 308 리다이렉트되고 cursor.com 은 "Cursor is now Grok Build" 라고 한다. `cursor-agent`(지금 이름 `agent`) 바이너리는 아직 배포되지만 그 플래그를 설명하는 문서는 없다. **Cursor 칸은 어느 CLI 를 대상으로 할지 정하기 전에는 설계 입력으로 쓰지 않는다.**

표에서 나온 주의점 셋:

1. **`AGENT_NAMES` 에 `pi` 가 없다** (`herdr.ts:176`). `isCodingAgent` 는 hc 가 상태를 주거나 이름이 이 정규식에 맞아야 참이다. hc 가 Pi 에 상태를 주지 않으면 Pi 터미널은 셸로 취급된다. 그러면 peek 이 화면을 **자르지 않고**(`cut: "none"`) 초안까지 보여 주고, PreToolUse 훅도 그 터미널의 `hc read` 를 허락한다. 그래서 하네스 이름은 등록표(`names.hcAgent`)에서 이 판정에 더해져야 한다. 이것은 a1 에서 한다. `pi` 처럼 짧은 이름은 `api`·`pip` 에도 맞으므로 정규식이 아니라 basename 이 같은지로 본다.
2. **OpenCode 는 `~/.claude/skills` 도 읽는다.** Claude 와 OpenCode 가 함께 있으면 OpenCode 가 Claude 용으로 생성된 hwt 스킬(훅이 있다고 말하는 판)을 읽을 수 있다. 같은 이름의 스킬이 두 곳에 있을 때 무엇이 이기는지는 ❓. OpenCode 어댑터는 자기 위치(`~/.config/opencode/skills/hwt`)에 설치하고, 실제로 어느 것이 읽히는지 확인하는 것을 그 PR 의 완료 기준에 넣는다.
3. **Grok Build 는 `.claude/settings.json` 의 훅과 `.claude/rules/` 를 읽는다.** Claude 용으로 설치한 hwt 훅이 Grok 안에서도 돌 수 있다. 입력 형식이 Claude 와 같은지는 ❓. Cursor/Grok 어댑터를 만들기 전에 이것부터 확인해야 한다. 지금도 크게 위험하지는 않다. `hwt hook pre-tool-use` 는 `tool_name` 이 `"Bash"` 가 아니면 아무것도 하지 않는다(`peek.ts:209`). `hwt hook session-start` 는 `session_id` 가 없으면 hc 터미널 ID 로 claim 하고 브리핑을 찍는데, Grok 은 SessionStart 의 stdout 을 무시한다. 메인 체크아웃에서 Grok 을 띄우면 그 터미널이 메인으로 장부에 남는 부작용은 있다.

Codex 칸은 hwt 코드가 가정하는 것이다. 최신 Codex 문서에 훅이 생겼는지는 이 문서에서 확인하지 않았다(조사 범위가 Cursor·OpenCode·Pi). Codex 어댑터를 손볼 때 다시 확인한다.

### 3.2 hwt 규칙: 무엇이 무엇으로 지켜지나

hwt 의 규칙은 세 가지 방식으로 지켜진다.

- **hwt 코드**: 하네스와 상관없이 hwt 가 거부한다(예: 작업 세션의 `hwt new` 거부, 커밋 안 된 변경이 있으면 `rm` 거부, `[정리 보류]` hold 는 사용자의 말 없이 안 풀림). 어댑터와 무관.
- **훅**: 하네스의 훅이 막거나 넣는다. 하네스마다 다르다.
- **문서**: 스킬·AGENTS.md 문장으로만 부탁한다. 에이전트가 따르기를 바랄 뿐이다.

| 규칙 | 지금 지키는 방식 | Claude | Codex | Cursor CLI | OpenCode | Pi |
| --- | --- | --- | --- | --- | --- | --- |
| 에이전트 터미널을 `hc read` 하지 않는다 (입력창 = 초안) | 훅(셸 실행 전) | 훅 (PreToolUse) | 문서 | 지금 없음. [grok] 훅으로 될 수 있음 | 지금 없음. 플러그인 훅으로 될 수 있음 | 지금 없음. 확장 훅으로 될 수 있음 |
| peek 은 입력창과 그 아래를 빼고 보여 준다 | hwt 코드(화면 자르기) | 코드 | 코드 | ❓ (화면 fixture 필요) | ❓ (화면 fixture 필요) | ❓, 그리고 셸로 오인될 위험(§3.1 주의 1) |
| 세션 시작 때 역할 확인·메인 claim·브리핑 | 훅(세션 시작) | 훅 (SessionStart) | 문서 (AGENTS.md 가 `hwt hook session-start` 를 직접 실행하라고 함) | 문서 ([grok] SessionStart stdout 무시) | 문서, 플러그인으로 될 수도 ❓ | 훅으로 될 수 있음 (`before_agent_start`) |
| 워크트리는 hwt 로만 (`git worktree add`·EnterWorktree 금지) | 문서 | 문서 | 문서 | 문서 | 문서 | 문서 |
| 메인에게는 `hwt tell` 로만 (`hc send` 금지) | 문서 | 문서 | 문서 | 문서 | 문서 | 문서 |
| 메인은 자기 체크아웃 파일을 직접 고치지 않는다 | 문서 | 문서 | 문서 | 문서 | 문서 | 문서 |
| 작업 세션은 claim 전 `hwt new`/`rm` 못 함 | hwt 코드 | 코드 | 코드 | 코드 | 코드 | 코드 |
| `-f`·`-D` 는 사용자 허락 뒤 | 문서 + hwt 코드(커밋 안 된 변경이 있으면 `-f` 없이 거부) | 문서+코드 | 문서+코드 | 문서+코드 | 문서+코드 | 문서+코드 |
| 다른 세션의 초안을 언급·행동에 쓰지 않는다 | 문서 (peek·훅이 초안을 덜 보이게 할 뿐) | 문서 | 문서 | 문서 | 문서 | 문서 |
| 대화 중인 세션은 머지 뒤에도 지우지 않는다 | hwt 코드 + Herdr 턴 수(턴을 못 읽으면 "대화 중일 수 있음" 으로 남긴다. `[정리 보류]` hold 해제도 같다) | 코드 (hc 턴) | 코드, 단 hc 턴 ❓ | 코드, 단 hc 턴 ❓ | 코드, 단 hc 턴 ❓ | 코드, 단 hc 턴 ❓ |

"지금 없음. …으로 될 수 있음" 칸은 그 하네스의 어댑터가 생기기 전 상태다. 지금 hwt 는 Cursor·OpenCode·Pi 에 아무것도 설치하지 않으므로 스킬 문서조차 없다(`--agent opencode` 로 띄우면, 메인 세션 레포에서는 태스크 끝에 붙는 hwt 지시문만 받는다: `worktree.ts:185`).

"훅으로 강제할 수 있지만 지금은 문서뿐" 인 것(`git worktree add` 차단 등)은 §7 에서 다룬다: 이 설계는 훅 대상을 늘리지 않는다.

### 3.3 출처

모두 2026-12-12 에 읽었다. Pi 는 `main` 브랜치 문서(npm `@earendil-works/pi-coding-agent` 1.10.0, `badlogic/pi-mono` 는 `earendil-works/pi` 로 옮겨짐). OpenCode 는 V2 문서(`sst/opencode` 는 `anomalyco/opencode` 로 옮겨짐), 일부는 공식 바이너리 v2.0.27 의 `--help` 와 공식 레포 소스(표에 표시).

- Grok Build (구 Cursor CLI): https://docs.grok.com/build/cli/reference , https://docs.grok.com/build/features/sessions , https://docs.grok.com/build/cli/headless-scripting , https://docs.grok.com/build/features/hooks , https://docs.grok.com/build/features/skills-plugins-marketplaces , https://docs.grok.com/build/features/project-rules
- Agents Window (구 Cursor 에이전트): https://docs.grok.com/build/agents-window/hooks , https://docs.grok.com/build/agents-window/skills , https://docs.grok.com/build/agents-window/rules
- OpenCode: https://opencode.ai/docs/cli/commands/ , https://opencode.ai/docs/cli/tui/ , https://opencode.ai/docs/troubleshooting/ , https://opencode.ai/docs/permissions/ , https://opencode.ai/docs/build/plugins/server/ , https://opencode.ai/docs/migrate-v1/ , https://opencode.ai/docs/skills/ , https://opencode.ai/docs/instructions/ , https://opencode.ai/docs/config/ ; 소스: https://github.com/anomalyco/opencode/blob/dev/packages/cli/src/commands/handlers/default.ts (`--session` 이 없는 ID 를 만듦), https://github.com/anomalyco/opencode/blob/dev/packages/core/src/tool/plugin/shell.ts (`OPENCODE_SESSION_ID`)
- Pi: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md , …/docs/sessions.md , …/docs/session-format.md , …/docs/message-types.md , …/docs/environment-variables.md , …/docs/extensions.md , …/docs/skills.md , …/docs/configuration.md , …/docs/security.md
- Claude Code·Codex: hwt 코드(§1). Claude 훅 출력 한도는 `tools.ts:190` 이 인용한 https://code.claude.com/docs/en/hooks

### 3.4 `hwt doctor` 에서

지금 doctor 는 하네스마다 "integration ok / run: hwt install X" 한 줄이다(`tools.ts:104-119`). 바뀐 뒤에는 이 컴퓨터에 있는 하네스(`install.present()`)마다 한 줄, 그리고 JSON 에 capabilities 와 규칙별 지키는 방식을 싣는다.

사람이 보는 줄:

```
✓ claude 2.x        installed: skill, SessionStart hook, PreToolUse hook
                    hooks enforce: no hc read of agent terminals, session-start briefing
                    peek: transcript, screen
! codex 0.x         installed: skill, AGENTS.md block
                    docs only (no hook): no hc read of agent terminals, session-start briefing
                    peek: screen only (no transcript)
✗ opencode 1.x      not installed: run hwt install opencode
```

JSON (`hwt doctor --json` 의 `harnesses`):

```json
{ "kind": "codex", "present": true, "version": "0.x", "installed": true, "missing": [],
  "caps": { "presetSession": false, "resume": true, "fork": true, "transcript": false, "inputBox": true,
            "blockingHook": false, "startHook": false, "skills": "skill-md" },
  "rules": { "no-hc-read": "docs", "session-start": "docs", "peek-cuts-input-box": "code" } }
```

- `!` 는 실패가 아니라 경고다: 설치는 다 됐지만 훅으로 지킬 수 없는 규칙이 있다. 사람이 그 하네스를 메인으로 쓰기 전에 알 수 있게 한다.
- `rules` 의 값은 `"hook" | "docs" | "code"`. §3.2 표가 데이터로 `src/harness/rules.ts` 에 있고, 표의 "훅" 칸은 `caps.blockingHook`·`caps.startHook` 에서 계산한다. 같은 데이터가 스킬 생성(§4)에도 쓰인다. 한 곳에서 정하고 두 곳이 읽는다.
- 메인 체크아웃에서 쓰는 기본 에이전트(`defaultAgent`)가 `startHook` 없는 하네스면 한 줄 더: "main sessions here start without the session-start hook: the agent must run `hwt hook session-start` itself (AGENTS.md block)".

---

## 4. 스킬 문서를 원본 하나에서 하네스별로

### 4.1 지금

- `skills/hwt/SKILL.md`, `SKILL.ko.md` 두 파일이 원본이고, Claude 와 Codex 에 **같은 내용**이 설치된다(`install.ts:273,276`). 그래서 문서 안에 "Claude Code 훅이 막는다", "codex 등은 화면으로" 처럼 하네스를 가리키는 문장이 섞여 있다.
- Codex 에는 그 위에 `install.ts:204-223` 에 문자열로 박힌 AGENTS.md 블록이 따로 간다. 이 문장들은 SKILL.md 의 규칙과 같은 내용을 다르게 쓴 것이라, 규칙이 바뀌면 두 곳을 고쳐야 한다.

### 4.2 원본 형식

원본은 그대로 `skills/hwt/SKILL.md`(en)·`SKILL.ko.md`(ko). 하네스에 따라 달라지는 부분만 HTML 주석으로 표시한다. 마크다운으로 그대로 읽혀서 레포에서 원본을 읽어도 문서다.

```md
<!-- hwt:if !blockingHook -->
- `hc read` 는 에이전트 터미널에 쓰지 않는다. 이 하네스에는 그것을 막는 훅이 없다.
<!-- hwt:end -->
<!-- hwt:if blockingHook -->
- 에이전트 터미널에 대한 `hc read` 는 훅이 막는다(사유에 peek 사용법이 나온다).
<!-- hwt:end -->
- 스킬 위치: {{skillPath}}
```

- 조건은 `caps` 의 boolean 이름과 `!` 만 쓴다(`blockingHook`, `startHook`, `transcript`, `inputBox`, `presetSession`). 그 이상(and/or, 비교, 반복)은 넣지 않는다. 필요해지면 그때 문장을 둘로 나눈다.
- 치환은 `{{skillPath}}`, `{{self}}`(hwt 실행 경로), `{{harness}}`(사람이 읽는 이름) 셋.
- 생성기는 `src/harness/render.ts` 의 함수 하나: `renderSkill(source, caps, vars) → string`. 맨 위에 생성 표시를 넣는다: `<!-- generated by hwt install <kind> from the hwt repo's skills/hwt/; edits here are overwritten -->` (T3497666 의 "설치본 표시" 요구와 같은 것. 그 태스크에서 먼저 하면 여기서는 쓰기만 한다).

### 4.3 하네스별 출력

| 하네스 | 무엇을 | 어디에 | 형식 |
| --- | --- | --- | --- |
| Claude | 스킬 전체 | `<CLAUDE_CONFIG_DIR>/skills/hwt/SKILL.md` | SKILL.md (frontmatter `name`, `description`) |
| Codex | 스킬 전체 + 짧은 블록 | `<CODEX_HOME>/skills/hwt/SKILL.md` + `<CODEX_HOME>/AGENTS.md` 의 hwt 블록 | SKILL.md + AGENTS.md 블록 |
| Pi | 스킬 전체 | `~/.pi/agent/skills/hwt/SKILL.md` | SKILL.md |
| OpenCode | 스킬 전체 | `~/.config/opencode/skills/hwt/SKILL.md` (`~/.claude/skills` 와 겹침: §3.1 주의 2) | SKILL.md |
| Cursor/Grok | 보류 | (`~/.grok/skills` 또는 `~/.agents/skills`) | SKILL.md |
| SKILL.md 를 못 읽는 하네스 | AGENTS.md 블록만, 스킬 전체를 블록에 | 그 하네스의 전역 AGENTS.md | 블록 |

`~/.agents/skills/` 는 여러 하네스가 함께 읽는 공용 위치로 쓰이기 시작했다(이 컴퓨터에서도 pstack 스킬이 `~/.agents/skills/` 에 있고 `~/.claude/skills/` 는 그쪽을 가리키는 심볼릭 링크다). 하지만 hwt 스킬은 **하네스마다 다르게 생성**되므로(훅 문장이 다르다) 공용 위치 하나에 둘 수 없다. 원칙: 하네스 자기 위치가 있으면 거기에, 공용 위치만 읽는 하네스라면 거기에 그 하네스용을 둔다. 두 하네스가 같은 공용 위치만 읽고 caps 가 다르면 **훅 없는 쪽 문장**(더 많이 말하는 쪽)으로 생성한다: 훅이 있는 하네스에서 남는 문장은 해가 없고, 훅이 없는 하네스에서 빠진 문장은 규칙이 사라진 것이다.

AGENTS.md 블록 본문(지금 `install.ts:204-223`)은 `skills/hwt/agents-block.md`·`agents-block.ko.md` 원본으로 옮기고 같은 생성기를 쓴다. 블록에는 "스킬이 어디 있는지", "세션 시작 때 할 일(`!startHook` 일 때)", 그리고 §3.2 에서 "문서" 인 규칙 중 사고가 컸던 것만 둔다.

### 4.4 훅이 있는 하네스에서 문장 빼기

§3.2 의 규칙마다 원본에 두 판을 둔다: 훅이 있을 때(한 줄: "훅이 막는다, 사유를 따른다") / 없을 때(규칙 전체와 이유). 빼는 것은 **훅이 실제로 막는 행동을 설명하는 문장**뿐이다. 규칙의 이유(초안은 사용자의 말이 아니다)와, 훅이 막지 못하는 이웃 행동(초안을 언급하지 않기)은 어느 하네스에서도 남긴다. 훅은 `hc read` 를 막지만, 다른 길로 초안을 본 뒤의 행동은 막지 못하기 때문이다.

지금 SKILL.md 에서 해당하는 곳은 두 문단이다(§1.5): `hc read` 문단(28줄), 세션 시작(21·35줄의 "SessionStart 훅이 claim 한다"). 나머지 규칙은 모든 하네스에서 문서다.

### 4.5 이행

a3 의 첫 PR 은 생성기와 표시만 넣고 **조건 블록을 하나도 쓰지 않는다**: Claude·Codex 생성 결과가 지금 설치본과 바이트 단위로 같아야 한다(테스트: `renderSkill(SKILL.md, claude.caps) === SKILL.md`, Codex 블록 = 지금 `codexBlock(lang)`). 문장을 하네스별로 나누는 것은 그다음 PR 이고, 그것은 동작 변화(설치되는 문서가 바뀐다)라 따로 검토한다.

---

## 5. 방법론 묶음 연결 (integrations)

### 5.1 지금

pstack 과 hwt 의 연결 규칙은 사용자가 손으로 쓴 `~/.claude/rules/pstack-hwt.md` 에 있다. 내용: 상태·머지·삭제·워크트리·승인은 hwt 규칙, 일하는 방법은 pstack 규칙. 후보마다 워크트리를 요구하는 스킬(arena·swarm·interrogate·figure-it-out)은 `hwt new --scratch`(T3497666) 전까지 읽기 전용 체크아웃 + scratchpad. recall·ketchup 은 `hwt status --full`·`note ls`·`inbox --log`·`task ls --all` 을 먼저 읽음. 결정은 decisions.tsv 가 아니라 `hwt note`. 스킬 수정은 hwt 레포 원본에. 교차 심사는 돌지 않았다고 적음.

문제: Claude Code 에만 있다(`~/.claude/rules/` 는 Claude 가 자동으로 읽는 곳). 같은 사용자가 Codex·OpenCode 에서 pstack 을 쓰면 이 규칙이 없다. hwt 가 바뀌어도(예: `--scratch` 가 생겨도) 이 파일은 손으로 고쳐야 한다.

### 5.2 데이터 파일

```
integrations/
  pstack.md        // en
  pstack.ko.md     // ko
```

```md
---
name: pstack
# 묶음이 설치돼 있는지: 하나라도 맞으면 설치됨
detect:
  - skill-lock: { file: "~/.agents/.skill-lock.json", source: "backnotprop/pstack" }
  - skill: poteto-mode          # 어느 하네스의 스킬 폴더에든 이 이름의 스킬이 있으면
# hwt 의 어느 기능이 있어야 하는 문장인지 (없으면 그 블록을 뺀다)
needs: [scratch, status-human]
---
# pstack × hwt
(지금 pstack-hwt.md 본문. hwt 버전에 따라 달라지는 곳은 <!-- hwt:if scratch --> … 로)
```

- `detect` 는 두 종류만: skills CLI 의 잠금 파일에서 출처, 그리고 스킬 이름. 경로 패턴·명령 실행 같은 일반 감지는 넣지 않는다.
- 조건은 §4 와 같은 생성기를 쓴다. 조건 이름에 hwt 기능(`scratch`, `status-human`)이 더해진다. 이 기능 이름은 hwt 코드의 상수 목록(`src/harness/features.ts`)으로, 그 기능이 들어간 PR 이 목록에 넣는다. 그래서 T3497666 이 머지되면 그다음 `hwt install` 부터 pstack 연결 규칙에 `hwt new --scratch` 문장이 들어가고 "그 전에는 읽기 전용 + scratchpad" 문장이 빠진다. T3497605(`hwt status --human`)도 같다: recall·ketchup 이 사람에게 현황을 말할 때 이 출력에서 시작하라는 문장.

### 5.3 설치 위치

규칙 파일 위치는 하네스마다 다르다. pstack 의 `setup-pstack` 스킬이 이미 같은 문제를 풀었고(Cursor `~/.cursor/rules/*.mdc`, Claude `~/.claude/rules/*.md`, 나머지는 `~/.agents/`), hwt 도 같은 규칙을 따른다. 어댑터의 `install` 에 하나를 더한다:

```ts
interface Install {
  // …
  /** 늘 읽히는 규칙 파일을 둘 곳. 없으면 AGENTS.md 블록에 넣는다. */
  rulesFile?(name: string): { path: string; frontmatter?: string };
}
```

| 하네스 | 연결 규칙이 가는 곳 |
| --- | --- |
| Claude | `<CLAUDE_CONFIG_DIR>/rules/<pack>-hwt.md` (지금 위치와 같다) |
| Codex | `<CODEX_HOME>/AGENTS.md` 의 별도 블록 `<!-- hwt:integration pstack:begin -->` |
| Pi | `~/.pi/agent/AGENTS.md` 의 별도 블록 |
| OpenCode | `~/.config/opencode/AGENTS.md` 의 별도 블록 |
| Cursor/Grok | 보류. `setup-pstack` 은 Cursor 에 `~/.cursor/rules/*.mdc` 를 쓰지만 Grok 은 `.mdc` 를 읽지 않는다(§3.1) |

### 5.4 동작

- `hwt install <harness>` 는 그 하네스의 스킬·훅 다음에 `integrations/*.md` 를 훑어 `detect` 가 맞는 것만 설치한다. 결과 JSON 의 `actions` 에 `what: "integration:pstack"` 로 나온다. 맞지 않으면 아무것도 안 하고 `skipped: [{ pack: "pstack", why: "not installed" }]`.
- `hwt install --no-integrations` 로 끈다. 묶음을 고르는 다른 옵션은 두지 않는다.
- 이미 그 자리에 **hwt 표시가 없는** 파일이 있으면(지금 사용자의 `~/.claude/rules/pstack-hwt.md`) 덮어쓰지 않는다: `change: "unchanged", note: "your own file; hwt's version differs, see hwt install --show-integration pstack"`. 사용자가 지우거나 `--replace-own` 을 주면 그때 쓴다. 손으로 쓴 규칙이 사용자의 결정을 담고 있을 수 있다(지금 파일의 "hwt 규칙이 이긴다" 같은 문장).
- `hwt uninstall` 은 표시가 있는 것만 지운다. 묶음이 나중에 지워지면 `hwt doctor` 가 "integration pstack installed but pstack is gone" 을 보이고, 다음 `hwt install` 이 지운다.
- pstack 쪽 문서(pstack 레포)는 건드리지 않는다. 연결 규칙은 hwt 가 가진다: hwt 의 명령과 규칙을 말하는 문서이기 때문이다.

---

## 6. 단계별 이행 계획

모든 PR 은 작업 세션에서, 머지 라인으로 들어간다. 각 단계 끝의 기준은 `bun test` + `bun run typecheck`.

### 6.1 (a) 동작 변화 없이 어댑터 구조로

기준: **기존 테스트를 한 줄도 고치지 않고 통과**. 새 테스트는 더해도 된다(등록표 순서, 매핑).

**a0. Herdr 정리** (작은 PR)
- 파일: `src/herdr.ts`, `src/config.ts`, `src/commands/tools.ts`
- `herdrWorktreesDir` → `herdr.worktreesDir()`, doctor 의 버전 확인 → `herdr.versions()`.
- 위험: 거의 없음. `HERDR_APP_HOME` 처리 그대로 옮기기.

**a1. 런타임 어댑터** (중간 PR)
- 새 파일: `src/harness/{types,index,claude,claude-transcript,codex,generic}.ts`, `src/conversation.ts`
- 고치는 파일: `src/herdr.ts`(`isCodingAgent` 인자 하나), `src/agents.ts`(삭제하거나 `harness/index.ts` 재수출로 남김: 한 PR 에서 호출부를 다 옮기고 지운다), `src/transcript.ts`(→ `conversation.ts` + `harness/claude-transcript.ts`), `src/screen.ts`, `src/commands/peek.ts`, `src/commands/worktree.ts`(178, 422), `src/commands/session.ts`(3, 296-324), `src/session.ts`, `src/project.ts`, `src/commands/fact.ts`, `src/commands/tools.ts`(`cmdHook` 이 `hooks.startInput` 사용)
- 테스트가 import 하는 이름(`peekScreen`, `parseTranscript`, `hcReads`, `select` …)은 경로를 유지하거나 재수출한다. `test/hwt.test.ts` 를 고치지 않는다는 기준을 지키려면 이것이 필요하다.
- 위험:
  - `sessionFromEnv` 의 순서(Claude → Codex). 등록표 순서로 고정하고 테스트를 더한다.
  - 화면 자르기의 대체 순서(`screen.ts:68`). "그 하네스 먼저, 그다음 등록표 순서" 가 지금의 두 경우와 같은지 fixture 테스트(`hwt.test.ts:2952-3060`)가 지켜 준다.
  - `hwt hook pre-tool-use` 에 인자가 없을 때 Claude 로 보는 것: 이미 설치된 settings.json 의 명령 문자열이 바뀌지 않아야 한다.
  - `isCodingAgent` 판정이 넓어지기만 하고 좁아지지 않는지: 지금 Claude·Codex 이름은 `AGENT_NAMES` 에 이미 있으므로 a1 에서 결과가 바뀌는 터미널은 없다.
  - 장부의 `worktrees[].agent` 값(`"claude"`, `"codex"`, 그 밖의 basename)은 그대로. 장부 형식은 바꾸지 않는다.

**a2. 설치·doctor 어댑터** (중간 PR)
- 파일: `src/commands/install.ts`(공통 쓰기·백업·블록·settings 병합 함수는 남기고, 하네스별 목록은 `harness/claude.ts`·`codex.ts` 의 `install` 로), `src/commands/tools.ts`(doctor), `src/cli.ts`(usage 의 `claude|codex|all` 을 등록표에서)
- `install all` 은 지금처럼 Claude → Codex 순서. `targets()` 는 등록표에서 만든다.
- doctor 의 capabilities·rules 표시(§3.4)는 이 PR 에서 넣어도 된다. 기존 doctor 테스트(`hwt.test.ts:2817~`)가 보는 줄은 그대로 두고 더하기만.
- 위험: install 테스트가 `actions` 의 **순서와 개수**를 본다(`hwt.test.ts:3405,3413,3449`). Claude 는 skill → SessionStart → PreToolUse, Codex 는 skill → 블록 순서를 지킨다.

**a3. 스킬 생성기** (작은 PR + 문장 나누기 PR)
- 파일: `src/harness/render.ts`, `skills/hwt/agents-block{,.ko}.md`(install.ts 문자열에서 옮김), `src/commands/install.ts`
- 첫 PR: 출력 동일(§4.5). 둘째 PR: §4.4 의 두 문단을 조건 블록으로. 둘째는 설치되는 문서가 바뀌므로 동작 변화다. 검토 대상.
- 위험: `SKILL.md` 를 고치는 다른 PR 과 충돌(§6.4).

### 6.2 (b) 세 번째 하네스

**결정: Pi 를 먼저.** 다음은 OpenCode. Cursor/Grok 은 대상 CLI 가 정해질 때까지 보류(2026-12-12, 사용자가 판단을 맡겼다).

| 기준 | Pi | OpenCode | Cursor/Grok |
| --- | --- | --- | --- |
| 세션 ID 미리 지정 → 장부에 바로 기록, `findSession` 불필요 | ✅ | ✅ (문서가 아니라 소스 기준) | [grok] ✅ / cursor ❓ |
| resume·fork 가 TUI 에서 | ✅ 둘 다 | fork 는 `run`·`mini` 만 | [grok] ✅ |
| peek 대화 (transcript 를 문서화된 형식으로 읽기) | ✅ JSONL, Claude 와 같은 구조(블록 종류로 text/thinking/toolCall) | ❌ SQLite, 스키마 문서 없음. `session export` 를 매번 부르는 길은 있음 | ❓ |
| 첫 프롬프트가 위치 인자 (`promptArgs` 기본 그대로) | ✅ | ❌ `--prompt` | ❓ |
| 차단 훅 / 시작 주입 | ✅ / ✅ | ✅ / △ | ✅ / ❌ |
| 형식이 안정적인가 | 세션 형식에 `version: 3` 이 있다 | V2 로 플러그인 API 가 바뀐 직후(V1 플러그인 안 돎) | 제품 이름과 문서가 이번 달에 바뀜 |
| 이 컴퓨터에서 바로 써 볼 수 있나 | ❌ 설치 안 됨 | ✅ v2.0.27 | ❌ |

이유: Pi 는 hwt 가 Claude 에서 쓰는 것을 **모두 같은 모양으로** 준다. 그래서 세 번째 하네스가 인터페이스(§2)를 검증하는 데 가장 좋다. Claude 를 위해 만든 메서드가 Claude 모양에만 맞는지, 정말 일반적인지가 드러난다. 그러면서 Claude 와 다른 점(훅이 설정 JSON 이 아니라 TypeScript 확장 파일, 세션 파일 이름에 타임스탬프가 붙음, 승인 단계 없음)이 있어서 `Install`·`Conversation` 이 Claude 의 세부를 새어 내보내는지도 시험한다. OpenCode 는 transcript 를 못 읽고 첫 프롬프트 방식도 달라 `conversation` 없이 반쪽 어댑터가 된다. 그러면 peek 이 화면으로만 돌아가는 Codex 와 같은 처지라 새로 배우는 것이 적다. 단점은 Pi 가 이 컴퓨터에 없다는 것이다. b1 을 시작할 때 설치해서 실제 세션과 화면 fixture 를 받는다. OpenCode 는 Pi 다음에 한다. 그때는 `conversation` 없이(peek 은 화면으로) 시작하고, `session export` JSON 형식을 확인한 뒤 대화 읽기를 더한다.

PR 단위 (Pi 기준):

- **b1 `src/harness/pi.ts` 런타임**: `plan`(`--session-id <uuid>`, resume `--session <id>`, fork `--fork <id> --session-id <new>`), `sessionFromEnv`(`PI_SESSION_ID`), `names`(program `pi`, hcAgent 는 실제 `hc ls` 에서 확인한 값, process `pi`). `conversation`: `~/.pi/agent/sessions/--<path>--/*_<id>.jsonl`(`PI_CODING_AGENT_SESSION_DIR` 반영), `type:"message"` 의 `role`·블록을 `Entry` 로. 트리(`parentId`)는 **마지막 잎에서 루트까지의 가지**만 읽는다(`/tree` 로 갈라진 다른 가지는 지금 대화가 아니다). 테스트 fixture: 문서 예시로 만든 JSONL 이 아니라 실제 Pi 세션을 받아 개인 내용을 지운 것.
- **b2 화면**: 실제 Pi 화면 fixture(초안이 든 것, 대화상자, 빈 것)로 `screen.cut`. fixture 전까지는 `caps.inputBox = false`: peek 화면이 거부된다(초안 보호). `AGENT_NAMES` 판정에 등록표 이름을 더하는 일은 a1 에서 이미 했다는 전제.
- **b3 설치**: `~/.pi/agent/skills/hwt/SKILL.md`, 확장 `~/.pi/agent/extensions/hwt.ts`. 확장은 `tool_call` 에서 bash 명령이면 `hwt hook pre-tool-use --harness pi` 를 실행해 `{block, reason}` 을 돌려주고, `before_agent_start` 에서 `hwt hook session-start --harness pi` 의 출력을 넣는다. 확장 본문은 hwt 를 부르는 일만 한다. 판정은 hwt 에 둔다. 표시 주석과 `ourSkill` 같은 "우리 파일인가" 검사를 확장에도 둔다. doctor 표시.
- **b4 문서**: README 의 에이전트 표·설치 절, SKILL.md 의 `--agent` 예. 문서만 고치는 PR 로 따로 낸다(§6.4 충돌).

위험:
- Herdr 가 Pi 를 인식하는지(hc 의 status·turn). 인식하지 않으면 "대화 중인 세션은 지우지 않는다" 가 늘 "읽을 수 없음 → 남김" 이 된다. 안전한 쪽이지만, 정리가 사람에게 매번 묻게 된다. b1 전에 Pi 를 Herdr 터미널에서 띄워 `hc ls --json` 을 보고, 인식하지 않으면 Herdr 쪽 요청으로 따로 둔다(hwt 가 대신 세지 않는다: §7).
- 확장 API 가 바뀌면 훅이 조용히 안 돌 수 있다. doctor 가 확장 파일이 있는지만 보는 것으로는 부족하다. `hwt hook` 이 받은 호출을 `~/.local/state/hwt/hooks.log` 에 하네스별로 마지막 시각만 남기고, doctor 가 "pi guard last ran: never" 를 보여 주게 한다. 이것도 일반화가 아니라 b3 의 일부다.
- Pi 의 `--session-id` 는 문자 제한(영문자·숫자·`.`·`_`·`-`)이 있다. `crypto.randomUUID()` 는 이것에 맞는다.

### 6.3 (c) integrations

- **c1**: `integrations/pstack{,.ko}.md`, `src/harness/features.ts`, `install.ts` 에 integration 단계, doctor 표시. 본문은 지금 `~/.claude/rules/pstack-hwt.md` 를 옮긴 것.
- **c2**: T3497666(`--scratch`)·T3497605(`status --human`)가 들어간 뒤 그 기능 이름을 `features.ts` 에 넣고 연결 규칙의 조건 블록을 켠다. c1 을 먼저 하면 c2 는 각 기능 PR 안에서 한 줄 더하는 일이 된다.
- 위험: 사용자가 손으로 쓴 `~/.claude/rules/pstack-hwt.md` 와 겹침 → §5.4 대로 덮어쓰지 않음. 옮겨 갈지는 c1 머지 뒤 사용자에게 묻는다.
- 건드리는 파일: `integrations/`, `src/commands/install.ts`, `src/commands/tools.ts`, `src/harness/*`(rulesFile), `README.md`.

### 6.4 다른 태스크와의 순서

| 태스크 | 건드리는 곳 | 이 설계와 |
| --- | --- | --- |
| T0580695 머지 라인 이름 바꾸기 (`hwt mq` → `hwt line`) | `src/`(특히 `mq.ts`, `cli.ts`, `messages.ts`), `skills/hwt`, `README.md`. chore/merge-line 에서 진행 중 | a0·a1·a2 는 `mq.ts`·`messages.ts`·스킬을 건드리지 않는다: 나란히 가도 된다. `cli.ts` usage 줄은 둘 다 고칠 수 있으니 a2 의 `cli.ts` 변경은 한 줄로 작게. a3·b·c 는 이름 바꾸기 **뒤**: 이름 바꾸기가 SKILL.md 전체의 용어를 바꾸므로, 그 전에 SKILL.md 에 조건 블록을 넣으면 매번 충돌한다 |
| T0685412 같은 문서를 고치는 PR 들이 서로 반려 | 머지 라인(`mq.ts`), `skills/hwt`, `README.md` | a3·b·c 는 모두 `SKILL.md`·`SKILL.ko.md`·`README.md` 를 고친다. T0685412 의 해법(같은 파일을 고치는 항목을 차례로 리베이스 요청 등)이 먼저 들어가면 이 PR 들이 덜 반려된다. 그렇지 않으면 a3·b·c 를 `after:` 로 한 줄에 세워 하나씩 연다 |
| T3497666 `hwt new --scratch` | `worktree.ts`, `ledger.ts`, `drift.ts`, `install.ts`, `skills/hwt` | `install.ts` 를 a2 와 같이 고친다(설치본 표시). a2 뒤에 하면 표시는 `render.ts` 한 곳이다. c2 가 이것을 기다린다 |
| T3497605 `hwt status --human` | `commands/session.ts`, `show.ts`, `skills/hwt` | a1 이 `commands/session.ts` 의 `fillCodexSessions` 를 고친다: 겹치는 곳이 작다(다른 함수). 순서 무관. c2 가 이것을 기다린다 |

제안 순서:

```
a0 → a1 → a2 ─┐
T0580695 ─────┼→ (T0685412) → a3 → b → c1 → c2(각 기능 PR 안에서)
T3497666 ─────┘ (a2 뒤가 편함)
```

---

## 7. 하지 않는 것

| 하지 않는 것 | 이유 |
| --- | --- |
| 터미널 백엔드 교체(tmux, zellij, 일반 pty) | Herdr 는 hwt 의 핵심이다. 스페이스·라벨·`hc send`·턴 수·상태 없이 hwt 의 "대화 중인 세션은 지우지 않는다", `hwt send`, peek 화면이 성립하지 않는다. 다른 백엔드를 원하는 사용자가 아직 없다. `herdr.ts` 한 곳에 모으는 것으로 충분하다 |
| 외부 어댑터 플러그인 로딩(설정 파일로 JS 모듈 경로를 받아 불러오기) | 하네스는 다섯 개 안팎이고 hwt 는 단일 바이너리로 배포된다(`bun build`). 어댑터는 레포 안 한 파일이면 되고, 외부 로딩은 버전 호환·보안(훅 안에서 남의 코드 실행) 문제만 늘린다. generic 이 이미 "모르는 명령도 띄우고 tell·편지함은 된다" 를 준다 |
| 하네스 transcript 를 공통 형식으로 변환해 저장 | peek 은 읽을 때만 필요하고 `Entry` 로 바로 푼다. 사본은 원본과 어긋날 수 있다(초안이 사본에 들어갈 위험 포함) |
| `.hwt.json` 에 하네스별 옵션(어댑터 설정) | 필요한 플래그는 `--agent "codex --model …"` 로 이미 준다. 설정이 생기면 문서·검증·마이그레이션이 따라온다. 실제 요청이 생길 때까지 두지 않는다 |
| 훅 없는 하네스에서 셸 래퍼·`PATH` 의 가짜 `hc` 로 `hc read` 막기 | 우회가 쉽고(`command hc`, 절대 경로), 사람의 셸에도 영향을 준다. 막지 못하는 것을 막는 척하는 것보다 doctor 가 "docs only" 라고 정직하게 보여 주는 것이 낫다 |
| 훅 대상을 늘리기(`git worktree add`·`hc send` 차단 등) | 이 설계는 구조를 옮기는 일이다. 새 차단은 따로 태스크로: 하네스마다 훅이 생긴 뒤 그 규칙이 실제로 어겨지는지 보고 정한다 |
| hwt 가 하네스의 턴 수·working 상태를 직접 계산(transcript 를 읽어서) | Herdr 가 이미 센다. 두 곳이 세면 "대화 중" 판정이 어긋난다. Herdr 가 인식하지 못하는 하네스는 지금처럼 "읽을 수 없음 = 대화 중일 수 있음" 으로 둔다(§3.1 의 "턴 수" 칸) |
| 하네스 자동 감지로 `--agent` 기본값 바꾸기 | 기본값은 사람이 정한다(`HWT_AGENT`, `.hwt.json` `agent`). 감지가 틀리면 작업 세션이 엉뚱한 하네스로 뜬다 |
| 하네스마다 다른 문체·번역 | 문장 차이는 §4 의 조건 블록(훅 유무)뿐. 언어는 지금처럼 en/ko |
| MCP 서버로 hwt 를 노출 | 모든 하네스가 셸을 실행할 수 있고 hwt 는 JSON 을 내는 CLI 다. 셸이 공통 인터페이스다 |
| integrations 의 일반 감지(명령 실행, 임의 경로 패턴), 묶음 고르기 옵션 | 묶음은 지금 하나(pstack)다. 두 번째 묶음이 생길 때 그 묶음이 필요로 하는 만큼만 더한다 |
