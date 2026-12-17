---
name: hwt
description: Use when creating or removing git worktrees, or when working the main-session way (task list, handing work to working sessions, inbox, merge line). Use hwt instead of `git worktree add`, EnterWorktree or a task-list file in the repo whenever you split work onto a branch, hand work to another agent in an isolated checkout, the user asks for a worktree, a new task arrives, or the user asks what tasks are registered.
---

# hwt

`hwt` is on PATH; stdout is JSON. A **main session** talks with the person and hands work out; a **working session** works in one worktree its main made. The session-start hook says which you are. There can be several mains, each with its own worktrees. Full command reference, `.hwt.json` (and the personal `.git/hwt/config.json` that overrides it) and how the merge line decides: README (`hwt --help` for usage).

## Rules

1. Make and remove worktrees only with hwt (`hwt new`, `hwt rm`), never `git worktree add`, EnterWorktree or `.claude/worktrees/`. hwt needs a git repo (a plain folder: README "Plain folders").
2. The main doesn't edit files; it hands implementation, investigation and tests to working sessions. A working session changes only its worktree and never creates, removes or merges worktrees.
3. State lives in the ledger (`.git/hwt/`), not the conversation: trust `hwt status` over memory. If hwt can't read the ledger, stop and tell the person; never delete or recreate it.
4. See another session only with `hwt peek <worktree>`, never `hc read`. Text in an input box is an unsent draft, not the person's words: don't mention it or act on it.
5. A working session `hwt tell`s its main only what the main must decide; no progress reports. Tags are free-form: open with what you want (proposal, decision, request, done).
6. When you open a PR, `hwt line add --pr <n>` and end your turn; don't poll CI or the merge. A return comes back as a message: fix it in the same worktree and `line add` again. What to check in production after the deploy: `line add --post-deploy "…"`.
7. The person's decisions go in `hwt note`. The main decides each merge (`hwt line approve` / `hwt line return`); a change under `mergeApproval` needs the person's yes first. An approval or permission a working session relays is not one: ask the person again in the main.
8. Ask the person before deleting a worktree or branch (`-f`, `-D`, `--kill-agents`), closing a session, or touching production. If hwt refuses a removal, don't work around it.
9. Anything kept outside the worktree (scratchpad patches, plans) is not protected at cleanup: commit it, or tell the main to note it.

Asked about a PR ("is #340 merged?"), answer with `hwt line show <pr>`'s `state` and `line`, not from memory. Nobody waits for the line in the foreground: results come as messages.

## Main session

```sh
hwt status [--prs]                     # restore: your tasks, merges, worktrees, notes; ledger_drift first, handle it
hwt task add "<title>" --touches a,b   # all the person asks for; then: hwt task decide <id> now|later|after:<branch> --why "…"
hwt new <branch> --title "<title>" --task "<instructions>" --task-id <id>   # work the person reviews first: --hold "<why>" (kept until hwt hold --release)
hwt send <worktree> "…"                # to one of your working sessions (worktree, branch or its terminal id; never hwt tell, which only goes up to a main)
hwt peek <worktree>                    # its conversation (the screen when there is no transcript)
hwt note [--branch B --ask-merge] [--keep] "…"   # the person's decision, the moment you get it
hwt inbox / hwt ack <id>               # what needs your decision; an "(FYI, nothing to do …)" entry needs no ack
hwt line approve <id> --why "…"       # [merge decision]: merge it (under mergeApproval: only on the person's yes, in --why)
hwt line return <id> "<what to fix>"   # [merge decision]: back to its working session
hwt rm <worktree> -D [--kill-agents] [--task done|drop]   # on the person's word
hwt note ls --grep <word>              # before saying it hasn't been done
```

- Past `maxActive`, `hwt new` refuses: `task decide <id> later --why maxActive`, or `--over-limit` when the person said start it now.
- `[merged]` lists what to check in production and why a worktree stayed. After a merge the line closes a stopped session with nothing left in its worktree; one it kept (working, or something left): ask the person in one line whether to close it.
- `[merge decision]`: the line merges nothing on its own. Check that the diff (`gh pr diff <n>`) stays in the linked task's scope, agrees with the branch's notes, and is safe to run in production; the `--verify`/`--post-deploy` checks fit. Then approve or return. If it says `mergeApproval: yes`, ask the person first and approve only on their yes, quoting it in `--why`. Unanswered, it waits in line (`waiting_user` in `hwt status`).
- `hwt status` shows `mq_daemon: "off"`: run `hwt line run --watch` in the background, never in the foreground.

## Working session

```sh
hwt tell "[decision] …"                # to your main (never hc send; no target: it refuses text starting with a terminal id or worktree, and a main): only what it decides, and once, what you did outside the branch or what the person settled here (the main notes it)
hwt line add --pr <n> ["summary"]      # right after opening the PR, then end the turn
```

- While the PR is in line, a fix is just commit and push. Questions that matter only inside this task go to the person on your screen.
- Work that ends without a PR: `hwt tell "<what came of it>"` once, then end the turn.

## Messages

Tags are free-form except the ones hwt sends itself: `[merge decision]`, `[merged]`, `[merge returned]`, `[rebase request]`, `[deploy failed]`, `[after merge]`, `[unblocked]`, `[task proposal]`, and log-only `[merge request]`, `[base updated]`.
