---
name: hwt
description: Use when creating or removing git worktrees, or when working the main-session way (task list, handing work to working sessions, inbox, merge line). Use hwt instead of `git worktree add`, EnterWorktree or a task-list file in the repo whenever you split work onto a branch, hand work to another agent in an isolated checkout, the user asks for a worktree, a new task arrives, or the user asks what tasks are registered.
---

# hwt: worktrees as Herdr spaces

`hwt` is on PATH. stdout is JSON; progress goes to stderr. Run it from inside the repo (any checkout).

## Rules

- **Git repo**: each child session gets its own worktree. **Plain folder** (no git): `hwt new <name> --task …` opens the child in a Herdr space in the same folder (or `--dir <subfolder>`), with no checkout. Folder children share files, so give them separate files or subfolders; they have no PR or merge line and report the end with `hwt done "…"`. Their ledger is in `~/.local/state/hwt/projects/`. A folder takes part in session-start briefings only with a `.hwt.json` (`hwt init` works there too)

- In a git repo, make and remove worktrees only with hwt. Don't use `git worktree add`, EnterWorktree or `.claude/worktrees/`.
- Checkouts live at `<worktrees root>/<repo>/<branch slug>` (Herdr's New worktree rule), so they show under the repo in Herdr's sidebar. The space is named after the title; after `hwt line add --pr <n>` it is `pr-<n> <title>` (`hwt title` keeps the `pr-<n>`).
- `hwt new` refuses when Herdr isn't running; `--no-space` makes the checkout only.

## Main-session workflow (`"mainSession": true` in the main checkout's .hwt.json)

- **There are several main sessions, each with its own working sessions.** Don't assume you are the only main.
- **Main session** = an agent that talks with the person, decides tasks, creates and removes worktrees, merges, verifies deploys and cleans up. By default every agent session in the main checkout is a main (the session-start hook claims it). It doesn't edit files where it works; implementation, investigation and tests go to its working sessions.
- **Working session** = an independent agent in one worktree, owned by the main that made it (`owner` in the ledger). It reports only to that main, changes only its worktree, never creates/removes worktrees, never merges.
- **A working session can become a main of its own**: when the person wants it (e.g. its work should split further), it runs `hwt claim` in its worktree. It then owns that worktree and its PR, can `hwt new` its own working sessions (branched off its branch), and its old main gets a `[now a main]` message and stops managing it.
- **A main's identity** is its agent session id (survives resume), else its hc terminal. A new session in a main's terminal takes over that main's worktrees, tasks and notes. A main that is gone for good: another main takes its worktrees with `hwt adopt <worktree>`.
- **What is yours**: worktrees you made or adopted, their tasks, notes, inbox and merge requests. Records with no owner belong to every main. Don't send to, merge, or remove another main's worktrees; ask the person, or `adopt` with their OK.
- **State lives in the ledger, not in the conversation**: `<main checkout>/.git/hwt/` (`ledger.json`, `inbox.jsonl`, `acked`). Every checkout and every main sees it; it is never committed. If hwt says it can't read `ledger.json`, stop and tell the person (the message names the `ledger.json.bak` copy from before the last write); never delete or recreate the ledger.
- **A main hears everything as it happens.** What needs its decision reaches its terminal (a turn in its conversation) and waits for an ack: `[merge approval]`, `[task proposal]`, `[unblocked]`, `[cleanup held]`, `[done]` (`hwt done`), and a working session's `hwt tell` (`[decision]`, `[worktree request]`). The rest are log entries, and they reach its terminal too: returns, rebase requests, `[now a main]`, and a merge request when its branch first joins the line (re-queuing the same branch after a return or failure stays in `hwt inbox --log`; a branch queued again after its merge is done joins anew). One ending in `(FYI, nothing to do and no ack: …)` only updates your picture: don't ack, look anything up or act; end the turn in a line (tell the person in a line only if they were waiting on it). Past ones: `hwt inbox --log`, `status.log_recent`. The PR, its review, CI fixes, rebases and re-queuing all stay in the working session.
- **See what another session is doing only with `hwt peek <worktree|terminal>`, never `hc read`.** By default it is the conversation from the session's transcript: the messages to it (the task, the person, hwt's messages, letters) and its answers, the last 10 turns, without tool calls or thinking. That is usually enough to understand the work. Add `--tools` (tool calls, one line each), `--thinking`, `--turns N`/`--since 2h`, or `--chars 0` (whole messages) only when you need them. `--screen [--lines N]` shows the screen (what is running right now); peek falls back to it when there is no transcript (Codex). The screen's input box holds text the person typed but hasn't sent (a draft, not their words): peek leaves out the box and everything under it, and the Claude Code hook (`hwt install claude`) denies `hc read` of an agent terminal. When peek can't find the box it shows nothing: don't work around it. Shell terminals (dev servers, tests) can be `hc read`. Judge a session by `hc ls` status, `hwt status`, the messages it sent, and what peek shows. If a draft reaches you anyway, don't mention it, guess from it, or act on it.
- **The task list is `hwt task`.** Don't keep a task-list file in the repo. "What's left?" → `hwt task ls --all`, `hwt status` (yours; `task ls --every-main` for all mains').
- **A repo not yet on the main-session workflow** (no `.hwt.json`, or no `mainSession`): when parallel work starts there for the first time, suggest `hwt init --main-session` to the person (with `setup` and `mergeApproval` if needed). Turn it on only after they agree.

### Main session

```sh
hwt claim                     # at session start (the session-start hook does it in the main checkout); other mains stay mains
hwt status [--prs] [--full]   # one-page restore: mains, your notes/tasks/unread messages, all merges and worktrees (mine: true = yours), PRs. Notes that are over (their branch, or every PR/branch they name, merged or dropped) or older than 14 days (`notes.hideAfterDays`) are counted in notes_hidden, not shown; so are long task texts; --full shows all. A note naming task ids or worktree folders is over when they all are. A --keep note is never hidden (only --drop/--replaces); when what it names is over, ledger_drift lists it (keep_note_over): ask the person whether it still holds. The session-start briefing fits in 9,000 characters: ledger first, then every --keep note, then only the 5 newest others (notes_omitted counts the rest: read them when needed with hwt note ls [--grep WORD]). hwt new, task decide, line approve and [merge approval] requests bring the notes about what they touch (related_notes) and its facts (related_facts: what was already done for that branch, task or PR): check your action against them. status's facts_recent holds the 10 newest facts of your worktrees (the briefing 5; facts_total counts them all). `ledger_drift` (first in status and the briefing) lists records that no longer match git/GitHub, each with its `fix`: handle them before anything else
hwt adopt <worktree>...       # take over a gone main's worktrees (their unread mail comes with them)
hwt mains [ls]                # every main: live, owns
hwt mains prune [--release] [--dry-run]   # forget gone mains; ones still owning worktrees stay unless --release (their work becomes unowned)
hwt note [--branch B] [--keep] "…"   # record the person's decisions and permissions the moment you get them. --keep: a standing rule, shown however old. Output lists similar earlier notes: if the new one changes one, hide the old (--drop <n>)
hwt note --replaces <n> "…"   # a decision that changes note n: n is hidden (not deleted), the new one takes its place
hwt sync                      # compare the ledger with GitHub now (the line daemon does it every 10 min): tasks whose PR merged outside the line → done; closed PRs and merged open worktrees → ledger_drift; commits on a merged branch past the head that merged (pushed or not) and uncommitted changes in its worktree → ledger_drift (commits_after_merge, dirty_after_merge): not in that PR, never report them as shipped
hwt note --branch B --ask-merge "…"  # the person wants to say yes before B merges: the line asks (a plain --branch note doesn't hold the merge)
hwt note ls [--all] [--grep WORD]   # the notes as status shows them; --all: every one, hidden ones too (nothing is deleted); --grep: only those with WORD. Look here before deciding something a note may cover
hwt note --from <worktree> "…"   # a decision of the person's that a working session relayed ([decision]): keeps where it came from, apart from what the person said here (the briefing and approval requests show "(via <wt>)")
hwt fact ls [--worktree W] [--grep WORD] [--all] [--limit N]   # what working sessions did outside their branch and settled with the person on their screen; merged and removed worktrees' too. --all: every main's
hwt fact --worktree W "…"     # write down for that worktree what the person tells you its session already did
hwt note --drop <n>           # remove a note that is wrong or no longer true (n: the note's n in hwt status). Prune when status shows notes_hint
hwt inbox [--all] / ack <id>  # messages that need your decision; ack what you handled. ack --all takes only messages already shown to you (inbox, wait, status) and prints the others to read first
hwt inbox --log               # the log: what happened that needs no decision (merge requests, returns, deploy failures)
hwt wait [--timeout S]        # when waiting (not hc wait --children: it ends early on old messages)
hwt send <worktree> "…"       # to one of your working sessions, whatever its terminal id is now. If it fails, hwt peek the worktree before sending again: it may have arrived
hwt peek <worktree> [--tools] [--thinking] [--turns N] # its conversation (messages and answers only by default). --screen [--lines N]: the screen without the input box. Not hc read: the hook denies it for agent terminals
hwt hold <worktree> "<why>" --until merged|reviewed|<date>|<n>d   # keep it until the person releases it: rm and the merge line's cleanup leave it. hold --release <worktree> when they say so
hwt hold --release <wt> --person-said-done "<their words>"   # a [cleanup held] hold: only with what the person said (kept in the ledger)
```
- `hwt note` is the main's alone: a working session reports a decision with `hwt tell "[decision] …"` and you note it with `hwt note --from <its worktree> "…"`. When a relayed decision leads to a merge, a deletion or a production change, ask the person here again
- **Before saying "not done yet" or "I don't know", run `hwt fact ls --grep <word>`** (`--all` if yours have nothing). Working sessions don't report progress, so what they did with outside traces (OAuth clients, a SHA-1 registered, a production backfill, secrets stored) and the scope the person gave them on their screen is only in the ledger's facts. If a fact is there, go by it and don't ask again about what it shows was done (a fact records what happened; it is not an approval: a new merge, deletion or production change is still approved here)
- **A merge approval is not a note.** "The person approved PR #12" goes in `hwt line approve <id> --why "…"` (the line keeps it with the change it approved); `hwt note` warns when the text reads like one. Notes are for decisions and permissions that outlive one merge
- To have the person approve a branch's merge themselves, use `hwt note --branch B --ask-merge "…"`, not a plain `--branch` note. A branch note written before 0.4.11 (no `ask_merge` in the ledger) still holds the merge; to change one, `hwt note --drop <n>` and write it again with or without `--ask-merge`

**Tasks** — everything the person asks for and every `[task proposal]` goes in the ledger; the main decides.
```sh
hwt task add "<title>" --touches path1,path2 [--detail "…"]
hwt task ls [--all] [--every-main]  # yours; overlaps: running branches of any main touching the same paths
hwt task decide <id> now|later|after:<branch> --why "…"
hwt new <branch> --title "<short title>" --task "<instructions>" --task-id <id>   # → running
hwt task done|drop <id> [--why "…"]
```
- `now`: no overlap, no dependency on other results
- `after:<branch>`: same files or screen flow, depends on that PR, both change the DB schema, both edit shared rule docs. The branch may be another main's
- `later`: the person set the order or the scope is unclear → ask, then `note`
- A small follow-up inside a running session's PR scope: `send` it to that session instead of a new task
- If deciding needs code reading, start a read-only investigation session instead of reading in the main
- `hwt new` refuses past the repo's `maxActive` (worktrees open at once): `decide <id> later --why "maxActive"` and start it when one is merged. When the person said to start it now ("start it right away"), pass `--over-limit` instead of queueing it
- Work that runs no dev server or tests (research, docs, marketing, planning): `hwt new … --light`. With `"maxActive": { "code": N, "light": M }` it counts against `light`, not `code`. The person says some work shouldn't count toward the limit: `hwt light <worktree>` for one already open (`--off` to undo), and `note --keep` it
- **Every hold says when it ends** (`--until`): `merged` (its PR merged), `reviewed` (its session reported to you and you acked it: the person saw the result), or a date. A hold with no date comes up after 7 days anyway. Once it is over, `ledger_drift` lists it as `hold_over`: ask the person in one line whether it can go (`hwt rm --release-hold -D --kill-agents <wt>`), or hold again with a new `--until`. Never leave the person to ask why a session is still there
- Work the person has to look at before it goes (a guide, research, a design, docs to review): `hwt new … --hold "<what they will check>" --until reviewed`. A working session's "done" or "can be cleaned up" is not the person's word: never `rm` such a worktree until the person tells you, then `hold --release`. Its working session polishes with the person on its screen and `line add`s only when the person says it is done
- **`[done]`** (a working session's work ended without a PR, `hwt done`): its worktree is never cleaned up otherwise. Ask the person whether it can go, naming what the message says is left in it (uncommitted files, unpushed commits, commits not in the base: `-f`/`-D` drop them); on their yes run the `hwt rm` it gives (`--task done` when it has a task). The session's "done" isn't the person's word. A held worktree keeps the hold rule: only once the person says they are done with it, `hwt rm --release-hold --person-said-done "…"`. `ledger.done` in `hwt status` marks the ones that reported

**Instructions (`--task`)**: scope, done criteria, verification commands, and "push, open a PR, right away run `hwt line add --pr <n>` (don't wait for CI), then end the turn". hwt appends how to report (`hwt tell`, only for decisions) itself.

**Production criteria (`--verify`)**: what must hold in production after the deploy goes in at `hwt new … --verify "<what must hold>"` (repeatable). The main knows the result it wants best when it makes the task. It is kept in the ledger (worktree, task) through context compaction, appended to the instructions, and carried by the merge request. The working session can't change or remove it.

**Naming**: call working sessions "worktree (title)", e.g. `feat-slot-edit (edit slot)`; never by terminal or session id. Titles are plain words: no numbers of your own ("T14 …"). They aren't the task's id, don't survive a restart or another main, and collide; the task is linked by `--task-id`. Their terminals carry the label `hwt.worktree=<worktree>`.

**Merge line** — a line of merges in the ledger, drained by a runner. One runner per repo processes every main's items and tells each owner what needs attention. (`hwt mq …` is the old name, an alias; the old `.hwt.json` key `mergeQueue` is still read.) The runner is either:
- **the daemon** (`hwt status` shows `mq_daemon: "running"`): one process per computer keeps the line of every repo hwt uses moving, each repo in a worker of its own (a long deploy check holds only its repo). Mains don't run `line run`; they act on what wakes them (approvals, `[unblocked]`)
- **without it** (`"off"`): the main runs `hwt line run --watch` in the background (never in the foreground of its conversation). To keep one up, suggest `hwt line daemon install` to the person (install only with their OK)
```sh
hwt line daemon status          # running or not, last round; per repo: open items, its worker, deploy checks running now (deploy_checks)
hwt line daemon install [--interval S]   # a launchd agent (macOS): starts at login, restarted if it dies; uninstall removes it
hwt line daemon [--interval S] [--once]  # in a terminal yourself (also off macOS)
hwt line run [--watch] [--interval S] [--timeout S]   # --watch keeps checking CI and GitHub merge queue status
hwt line run --dry-run          # what it would do for each item, changing nothing
hwt line ls [--all] / line next   # place in line, owner, blocked_by, checks; next = your next item and its plan
hwt line show <id|pr|branch>    # where one merge stands: one word (state), merged true/false, one line (what it waits for, merge commit, deploy runs). Checked against GitHub: a PR merged outside the line (or before the line saw it) is merged
hwt line approve <id> [<id>...] # the person said yes (waiting_user → queued). It holds for that change (its patch id): queued again after a rebase with the same change, no new question; a changed one is asked again
hwt line approve --all-waiting  # every item of mine waiting for the person ("merge them all"). The JSON has a result per item
hwt line policy add --branch B | --pr N | --all [--until DATE|3d] "the person's words"   # merge approvals the person handed you (a delegation). ls [--all] / drop <id>
hwt line edit <id> [--verify C]... [--post-deploy C]...   # change the post-deploy checks (main only)
hwt line prio <id> <n> / line drop <id> / line log <id>   # reorder (higher first), take out, history of moves
hwt line set <id> <state> [--force]   # manual move; only allowed moves unless --force (the person's override)
```
- Order: priority, then place in line. A branch queued again after a return keeps its place. `line add --after b1,b2` waits for those branches to merge
- While a PR waits in the GitHub merge queue, the runner checks the rest of the list and sends approval requests. It submits eligible independent PRs up to each GitHub merge queue's reported build limit. Direct merges and branch updates wait for in-flight PRs. Repos with `mergeLine.verify` or `mergeLine.gc` submit one PR at a time.
- Per item the runner plans one step: **merge** (CI passed, approval auto or approved; a PR that is only behind the base, no conflict, merges as it is: an update would start its CI over. The conflict check runs again against the base as it is right before the merge) → `gh pr merge --squash` (`mergeLine.method`) → deploy check (`mergeLine.verify`) → cleanup: `hwt rm -D --kill-agents`, remote branch deleted, the repo's gc (`mergeLine.gc`), main checkout fast-forwarded, the task `done`. **update** (only when GitHub requires branches up to date (branch protection, BEHIND) or with `mergeLine.updateBehind: true`: behind base, no conflict, and its turn: the head of the line, or as many as a GitHub merge queue builds at once) → `gh pr update-branch`, wait for CI again (up to `maxUpdates`, then return); not its turn → wait ("behind; updated when its turn comes"), so a PR is updated once, right before it merges. **wait** (CI running; GitHub still computing mergeability, as it does for a few seconds after each merge: the run looks again every few seconds, up to a minute after its last merge, so one round merges every ready PR; or the worktree is dirty or has unpushed commits, up to `mergeLine.dirtyGrace`, 300 s: the session is likely still at it. Never merged so) / **blocked** (`after`). **ask** (mergeApproval path or lines, a `note --ask-merge` on the branch, branch protection; only once there is no conflict and its own CI passed; behind is fine: it is asked as it is, and if it needs an update, updated after the yes when its turn comes) → `waiting_user` + `[merge approval]` in the owning main's inbox. **return** (conflict, CI failed, still dirty or unpushed after `dirtyGrace`, no PR) → `returned` + `[rebase request]`/`[merge returned]` to the working session (its main: a log line)
- Deploy check failed → `failed`, worktree kept, log sent to the working session; fix in the same worktree and `line add` again
- **Post-deploy check**: an item with `verify` (the main's criteria) or `post_deploy` (implementation risks the working session added with `line add --post-deploy`) isn't cleaned up after a passed deploy check: it goes to `checking`. The main checkout is fast-forwarded first, the working session gets `[post-deploy check]`, and the line goes on. The working session checks production read-only with test accounts; `hwt line release --result "…"` → cleaned up on the next round, the main gets `[merged]`. A check that can't be made yet (a nightly job, the next app release) isn't waited for: `--defer "<what, when>"` (repeatable) on the release makes it a task of the owning main, listed in its `[merged]`; the main checks it later and `task done`s it. `hwt line problem "…"` → `failed`, worktree kept, the main gets `[post-deploy problem]`: revert is decided with the person, the fix is a new PR from that worktree. No answer within `mergeLine.checkTimeout` (default 7200 s), or no live working session → `[check overdue]` to the main (never cleaned up on its own). A commit whose deploy runs were all skipped deployed nothing and skips the check. Neither list → cleaned up right away, as before
- `[merge approval]` lists the post-deploy checks. To change them, in that turn: `hwt line edit <id> --verify … --post-deploy …` (replaces the lists)
- A worktree whose session is a main of its own isn't removed on cleanup
- The working session gets returns, rebase requests and deploy logs in full and fixes them itself; its main gets one line for a return or rebase request, marked as needing nothing. `[base updated]` wakes no one: it is a record in the working session's own log (`hwt inbox --log` in its worktree), and reaches no main
- **Never block on the line.** After `line approve`, or while PRs are in line, go on with other work and the person's requests. Don't wait in the foreground for a merge: no loops over `line ls`, no `sleep`, no `gh pr view` polling, no foreground `line run`. The result comes to you: `[merged]`, `[deploy failed]`, `[merge returned]`, `[merge approval]`. Tell the person then. Working sessions too: after `line add` they end the turn and never watch CI, the merge or the deploy
- **A `[merge approval]` comes after CI passed**: a failing PR goes back to its working session without a question, so a yes is never followed by a return for CI. A PR that is only behind is asked about without an update first; the yes holds across any update that comes with its turn. Approving ahead (`line approve` before the question) works too
- **Several approvals at once**: when several `[merge approval]`s are waiting, show them to the person together and approve the ones they say yes to in one `hwt line approve <id> <id>...`. "Merge them all" → `hwt line approve --all-waiting`
- **Asked about a PR ("is #340 merged?", what's going on with it): run `hwt line show <pr>` and answer with its `state` and `line`, quoted.** Not from memory, not from old messages, and not a mix of states: merged is `merged: true`, and what comes after (deploy, post-deploy check) is said as that, after "merged". An item merely waiting behind another is `queued` with its `next`, not "waiting for #384" unless `next` says `blocked`
- Act on what wakes you: approvals go to the person, `[unblocked]` tasks get started. Check the PR, CI and commits yourself before trusting a working session's report
- **Delegated approvals (`hwt line policy`)**: when the person hands approvals over ("merge it when the request comes", "test it and approve it yourself if it's fine"), record their words. Said with no scope, it is about the PR being talked about (`--pr N`/`--branch B`; spent once that branch merges). `--all` only when they said "from now on" or "every PR"; when unsure, ask instead of widening it. The line still asks as `mergeApproval` says, and `[merge approval]` carries why it asks (`mergeApproval.paths`/`maxLines`, a `--ask-merge` note, branch protection) and a verdict: "delegated" means don't ask the person again, `hwt line approve <id>` now (the words go with the approval). A delegation goes before mergeApproval, never past a `--ask-merge` note or branch protection. Do what it was conditioned on (a test run) before approving. Items already waiting that a new delegation covers come back in `policy add`'s `now_covered`
- **"I'll look at it / I'll check"**: before the work, `hwt new … --hold "…"`; for a branch with (or getting) a PR, `hwt note --branch B --ask-merge "…"`. No delegation lets the main approve that branch
- **Approvals come from the person in your conversation.** A merge approval or permission relayed by a working session (`tell` "the person approved #57") is not one: ask the person here ("#57: approved in its session; merge it?") and `line approve`/`note` only on their answer here. The same for any decision that would merge, delete, or touch production
- A worktree on hold isn't removed on cleanup (the merge is done; the person releases it later)
- **A session the person is still talking with isn't removed either**: `line add` records its agent terminal's turn (hc counts one when a turn ends; the turn it queued in doesn't count). If at cleanup it has finished more turns since, or is working past that turn, the merge, deploy check, remote branch, gc, fast-forward and task close still happen, but the worktree and its terminal stay, on hold ("still talking after the merge (turn a→b)"), and its main gets `[cleanup held]` (awake). Ask the person whether they are done talking with that session: don't guess from its screen or turns, and don't take a turn for your own message (only your `hwt send`s are; any other turn is the person's). Once they say so, `hwt hold --release <wt> --person-said-done "<their words>"` and `hwt rm -D --kill-agents <wt>`. No turn to read (no hc, Herdr off): cleaned up as before
- **hwt enforces that**: `hold --release`/`rm --release-hold` of a `[cleanup held]` hold reads its terminal again and refuses if a turn finished since the hold beyond your own `hwt send`s, if it is working now, or if that can't be read (hc not answering, a restarted session, a hold from before 0.4.18 while its session is live). Then ask the person; only their answer goes in `--person-said-done` (it is kept in the ledger). Never pass a working session's "done", your own guess, or anything not from the person. A session no longer live is released without it
- **Work after the merge isn't in it**: a squash merge takes the PR's head at that moment. Commits past it (pushed or not) or uncommitted changes in its worktree, found at cleanup or by `hwt sync` later, keep the worktree and that branch, go to the working session as `[after merge]` (how to move them to a new PR), and show in `ledger_drift` (`commits_after_merge`, `dirty_after_merge`); `[merged]` says "not in the merge: …". Never report that work as in the PR or deployed. Its session moves it to a new PR from the same worktree (that clears it); with no live session, ask the person: a new worktree for it, or drop it

**Restarted main**: resumed (same session id) or in the same terminal → your records are still yours. `hwt claim` → `hwt status --prs` → take the notes as given, check your items stuck in `merging`/`verifying`, handle and ack unread messages; one of your ledger-`active` sessions with no terminal → `hwt new <branch> --resume-from <session>` (`--fork` if the original terminal is still alive). A fresh session elsewhere → find the gone main in `status.mains` (`live: false`) and `hwt adopt` its worktrees the person wants continued.

### Working session

```sh
hwt tell "[…] …"              # to your main (the worktree's owner): inbox first, then its live terminal. Never hc send
hwt fact "what, where"        # a record, not a report: wakes no one; goes on this worktree and its task in the ledger with the time and the writer, and stays after the merge
hwt claim                     # only when the person wants this session to become a main of its own
hwt task add "<title>" --touches …   # propose separate follow-up work instead of doing it
hwt done "what came of it"    # the work ends without a PR (investigation, ops task, getting something ready): wakes the main with what is still only in this worktree; then end the turn. hwt tell "[done] …" does the same
hwt line add --pr <n> "summary" # right after opening the PR (the line waits for CI). Then end the turn: no gh pr view/checks loops. [rebase request]/[merge returned]/[deploy failed] come as messages; [base updated] is only a record (hwt inbox --log here): git pull before committing more
hwt line add --pr <n> --post-deploy "…"   # a risk only production shows (migration, deploy/infra, native server.url, live integration): check it after the deploy
hwt line release --result "per item"     # [post-deploy check] all fine → the line cleans up
hwt line release --result "…" --defer "<what, when>"   # can't be seen yet (nightly job, next app release): don't wait; it becomes the main's task, cleanup goes on
hwt line problem "what and how"          # [post-deploy check] found a problem → failed, worktree kept, [post-deploy problem] to the main
```
- Don't report progress, status or completion: every `tell` is a turn in the main's conversation. Send only what it decides: `[worktree request]`, `[task proposal]`, `[decision]` (an answer from the person that other work depends on), anything affecting other work. Short; long text goes in a file or the PR body
- **No reports, but facts (`hwt fact`)**: the moment you do something that leaves a trace outside this branch (a console, a production database, a store, a secret, an outside account; e.g. "made Google OAuth clients web/android/ios, ids in 1Password 'x' and the env file", "ran the production backfill, 412 rows"), or the person settles scope or a decision with you on this screen, write it down with `hwt fact`. The main reads these before it says something isn't done. Never the secret itself (only where it is). Code progress and completion are not facts (commits and the PR record them). If the person's decision matters to other work, send `[decision]` too
- **Work that ends without a PR** (an investigation, an ops task, a bundle got ready): `hwt done "what came of it"`, then end the turn. That is the one completion report: nothing else would ever clean up this worktree. It carries what would be lost with it (uncommitted files, unpushed commits, commits not in the base); the main asks the person whether to remove it. Not while the branch is in the merge line (the line cleans up after the merge)
- The PR, its review, CI and the merge are yours: `line add` is the whole report. When a `[rebase request]`, `[merge returned]` or `[deploy failed]` comes back, fix it here and `line add` again without telling the main
- `line add --pr <n>` takes only this worktree's own PR; another branch's PR is refused (run it in that branch's worktree). Without `--pr` it finds the branch's open PR
- **In line, a fix is just commit and push**: the line reads the PR's latest commits every pass. No `line add` again while it is in line (it would only answer `already_in_line`), and never `line drop` before queuing again. A changed change that needs approval is asked about again by itself. **A commit after `line add` is in the PR only if it merged later**: after pushing, look once (`gh pr view <n>`, not a loop) that the PR was still open before saying it is in. Merged already: it isn't; say so and put it in a new PR. The line's cleanup keeps a worktree with work after the merge and sends `[after merge]` with how
- **Polishing with the person** (a `--hold` task, or the person keeps asking for changes on this screen): commit and push as you go, but `line add` only when the person says it is done. Each `line add` is a request to merge
- Questions that only matter inside this task: ask the person directly on your screen
- After `line add` the person may keep talking with you here: once merged, cleanup leaves this worktree and session (on hold) instead of closing it mid-talk, and your main asks the person when to remove it
- `hwt new` / `hwt rm` are refused in a working worktree until it claims (expected). People can override with `HWT_ANYWHERE=1`

## hwt new

```sh
hwt new feat/x --title "login fix" --task "<instructions>" [--task-id <id>]
hwt new feat/x --agent codex --task "…"
hwt new feat/x --resume-from <session id> [--fork]   # also after a restart that left its space open with no agent
hwt new feat/x --agent none        # just a shell
hwt new feat/x --no-space          # checkout only
hwt new docs --task "…" [--dir sub] # plain folder: a child in this folder (or sub), no checkout
```
- A new branch starts from HEAD, or from the freshly fetched upstream when HEAD is behind it (stderr says so); local commits, no upstream, or a failed fetch keep HEAD. The checkout itself never moves
- The new worktree is yours (`owner`): its `hwt tell` comes to you only
- The task becomes the agent's first prompt. Claude gets a `--session-id` chosen up front and recorded in the ledger
- Working sessions are always independent agents (no parent). For a child agent of your own, use `hc run` instead
- `created: false` = existing checkout reused; `reused_space: true` = its space was already open (no new agent → `hwt send`)
- One agent per worktree

## .hwt.json

```json
{ "setup": "pnpm install", "mainSession": true, "maxActive": 4,
  "mergeApproval": { "paths": ["db/**", ".github/workflows/**", "AGENTS.md"], "maxLines": 400, "ignore": ["**/*.test.ts", "**/__snapshots__/**", "*.lock", "pnpm-lock.yaml"] },
  "mergeLine": { "method": "squash", "verify": "scripts/check-deploy", "gc": "make gc", "cleanup": true, "maxUpdates": 3 } }
```
- `setup`: once, only in checkouts `hwt new` creates, in the new space's terminal before the agent (with `--no-space`, right away). Failing setup only warns. `--no-hooks` skips it. Checkouts made elsewhere get no setup; the repo's scripts should prepare themselves
- No teardown: `rm` only removes. What a checkout leaves behind is reclaimed by the repo's gc, which the main runs after `rm`
- `mergeApproval`: matching `paths` or more than `maxLines` lines → the person approves the merge. Files matching `ignore` (tests, snapshots, lockfiles; a glob without `/` also matches a file name in any folder) don't count toward `maxLines`; `paths` still applies to them
- `maxActive`: most worktrees open at once (what the machine runs side by side: dev servers, test runs). `hwt new` refuses past it unless `--over-limit`. A number counts every worktree; `{ "code": 4, "light": 8 }` counts `--light` worktrees (no dev server or tests) apart, each against its own number (left out or 0: no limit for that kind)
- `mergeLine`: how `line run` merges (`method`), checks the deploy (`verify`, env `HWT_MQ_ID/_BRANCH/_PR/_SHA`, `verifyTimeout` s), cleans up (`cleanup`, `gc`), whether a PR that is only behind is updated before it merges (`updateBehind`, default false: only when GitHub requires it), how often it updates a behind PR (`maxUpdates`), how long a PR whose worktree is dirty or unpushed waits before it goes back (`dirtyGrace` s, default 300, 0 = at once), whether a PR with no CI checks reported waits (`requireChecks`, default: the repo has .github/workflows), check names to leave out of a PR's CI (`ignoreChecks`, globs: a bot check that is not required and never finishes; a check re-run on the same commit counts by its latest run), and the `base` branch when a PR doesn't say. `deploy` (`{"workflows": ["deploy.yml"], "cancelledOk": false}`, or just `{}`): a built-in deploy check, no script needed. The push runs on every merged commit must finish with success; a finished run is a finished deploy. `workflows` left out: every push run on the commit, and a commit with none deployed nothing. A run cancelled by a later push fails the check (its changes may not have shipped) unless `cancelledOk` (the workflow deploys everything since the last deploy). If you list workflows, list only ones that run on every push. `batch` (true or a number): merge every ready PR first, then one deploy check for them all; a PR that is only behind merges without an update (unless GitHub requires branches up to date); the check gets the newest in `HWT_MQ_SHA/_PR/…` and all, oldest first, in `HWT_MQ_SHAS/_PRS/_IDS/_BRANCHES`; a failed check fails every PR in the batch and wakes the owning main. Only safe when the repo's deploy covers every merged commit (not just the last push's diff)

## hwt rm

```sh
hwt rm feat/x [-D] [--kill-agents] [--release-hold [--person-said-done "<their words>"]] [--task done|drop]
hwt rm docs --kill-agents          # plain folder: closes only that child's space and terminal; files stay
```
- Refuses while an agent terminal is live in the checkout: `hwt peek <id>` to check it isn't working, then `--kill-agents`
- Refuses with uncommitted changes. `-f` (discard them) only with the person's explicit permission
- `-D` only when the branch is merged or the person allowed it
- Removing a worktree yourself (not the line): close its task with `--task done` (its work landed) or `--task drop` (given up). Without it the task stays running and shows in `ledger_drift`
- Takes the branch the worktree is on now, even if its session switched branches. Something still writing into the checkout (a dev server) is stopped and the remove tried again. A worktree already deleted by hand is recorded as removed
- If it still fails, fix what it names and run `hwt rm` again. Never `rm -rf` a worktree or `hc kill` its terminals by hand: the ledger keeps it as active
- Don't remove worktrees you didn't make (the person's or another agent's) without asking
