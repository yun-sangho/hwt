# hwt

Git worktrees as Herdr spaces, plus a small ledger for running many coding agents in
parallel on one repo.

```sh
hwt new feat/login --title "Fix login" --task "Fix the login redirect loop; add a test"
```

makes a checkout at `~/.herdr/worktrees/<repo>/feat-login`, runs the repo's setup there, and opens a Herdr
space with an agent (Claude Code by default) working on the task. The branch starts from the fresh upstream when the checkout is behind it, else from HEAD. `hwt rm feat/login -D` closes the space
and removes the checkout and branch.

hwt needs a git repo; for a plain folder see [Plain folders](#plain-folders).

On top of that, hwt has an optional **main-session workflow**: main sessions talk to you, keep the task
list, hand work to agents in worktrees, and merge their PRs one at a time. There can be several mains, each
owning the worktrees it made: by default every agent in the main checkout is one, and a working session can
become a main of its own with `hwt claim` in its worktree. State lives in a ledger under `.git/hwt/`, so a
restarted session picks up where the last one stopped. Writes take a lock and keep the ledger they replace as
`ledger.json.bak`; a ledger hwt can't read stops the command rather than being read, and overwritten, as empty.

Mains hear everything as it happens. Decisions (merge approvals, task proposals, unblocked tasks, a working
session's `hwt tell`) wait for an ack; returns, rebase requests and a branch's first merge request are log
entries, put in front of the main marked "FYI, nothing to do" (and kept in `hwt inbox --log`). Re-queuing the same
branch after a return or failure stays in the log only. The PR, its review and fixes stay in the
working session.

## Requirements

- git 2.38+
- Herdr (`herdr-app` and `hc`), running, for `hwt new` (or pass `--no-space` for the checkout only)
- optional: `gh` (the merge line checks PRs and CI with it), `claude` / `codex`

`hwt doctor` checks all of it.

## Install

```sh
brew install yun-sangho/tap/hwt
```

Or download the binary for your platform from the releases page and put it on your PATH, or build it:

```sh
bun install && bun run build      # → dist/hwt
cp dist/hwt ~/.local/bin/
```

## Repo setup

```sh
hwt init                    # .hwt.json with a setup guessed from your lockfiles
hwt init --main-session     # …and the main-session workflow
```

`.hwt.json`:

```json
{
  "version": 1,
  "setup": "pnpm install",
  "mainSession": true,
  "mergeApproval": { "paths": ["db/migrations/**", ".github/workflows/**"], "maxLines": 400, "ignore": ["**/*.test.ts", "**/__snapshots__/**", "*.lock", "pnpm-lock.yaml"] },
  "mergeLine": { "method": "squash", "verify": "scripts/check-deploy", "gc": "make gc" },
  "agent": "claude",
  "lang": "en",
  "notes": { "hideAfterDays": 14 }
}
```

| key | meaning |
| --- | --- |
| `setup` | Runs once in a checkout `hwt new` creates, in the new space's terminal before the agent starts. Herdr starts that terminal through your login shell, so your PATH (nvm, …) is there. Failing setup is reported, never fatal. |
| `mainSession` | `new`/`rm` only from a main session (the main checkout, or a worktree that claimed); working sessions report to their own main with `hwt tell`. |
| `mergeApproval` | Merges touching these `paths` globs, or bigger than `maxLines`, need the person's yes. Files matching `ignore` (tests, snapshots, lockfiles; a glob without `/` also matches a file name in any folder) don't count toward `maxLines`; `paths` still applies to them. |
| `mergeLine` | How `hwt line run` drains the line: `method` (squash), `verify` (deploy check: see [Deploy check](#deploy-check)), `verifyTimeout`, `cleanup` (true), `gc`, `maxUpdates` (3), `dirtyGrace` (300: seconds a PR whose worktree is dirty or unpushed waits before it goes back; 0 = at once), `base`, `batch` (false; true or a number: merge every ready PR, then one deploy check for them all with `HWT_MQ_SHAS/_PRS/_IDS/_BRANCHES`, oldest first; a failure fails the whole batch. Needs a deploy that ships every merged commit, not only the last push's diff). A PR with no CI checks reported yet waits when the repo has `.github/workflows`, and every check counts. |
| `maxActive` | Most worktrees open at once (what the machine can run side by side). `hwt new` refuses past it unless `--over-limit`. It counts every worktree. |
| `agent` | Default agent command for `hwt new`. |
| `lang` | `en` or `ko`: the instructions hwt gives agents and its message tags. |
| `notes` | `hideAfterDays` (14; 0 = never): notes older than this leave `hwt status` (counted in `notes_hidden`), except `--keep` ones and ones holding a live branch's merge. |
| `holds` | `askAfterDays` (7; 0 = never): a hold with no date (no `--until`, or `merged`/`reviewed` not met yet) shows up as `hold_over` in `ledger_drift` after this many days. |

User defaults go in `~/.config/hwt/config.json` (`root`, `agent`, `lang`). Checkouts go where Herdr's own
*New worktree* puts them (`worktrees.directory` in Herdr's settings, default `~/.herdr/worktrees`), or
`root` / `HWT_ROOT`.

### What hwt expects from a repo

- **Setup is safe to run twice**, and the repo's own scripts cope with a checkout that never ran it
  (checkouts made from Herdr's sidebar or plain `git worktree add` don't run setup).
- **There is no teardown.** `hwt rm` only removes. (When the remove fails because something still works in
  the checkout, such as a dev server writing build output, hwt stops those processes and tries again.) Anything a checkout starts (databases, ports, dev
  servers) must be reclaimable after the checkout is gone: name resources after the checkout and give the
  repo a `gc` that removes the ones whose checkout no longer exists. The main session runs it after `rm`.
  This way the cleanup works however a checkout was removed.

### Deploy check

After a merge the line runs `mergeLine.verify` in the main checkout (`sh -c`, up to `verifyTimeout` seconds);
exit 0 passes, anything else marks the merge `failed`. It gets `HWT_MQ_ID`, `_BRANCH`, `_PR`, `_SHA`, and with
`batch` every merged commit, oldest first and space-separated, in `HWT_MQ_SHAS` (`_IDS`, `_BRANCHES`, `_PRS`).
To wait for a GitHub Actions deploy workflow:

```sh
#!/bin/sh
# scripts/check-deploy — .hwt.json: "mergeLine": { "verify": "scripts/check-deploy" }
# Waits for deploy.yml's push run on each merged commit to finish successfully.
set -e
for sha in ${HWT_MQ_SHAS:-$HWT_MQ_SHA}; do
  id=
  for _ in $(seq 20); do   # up to 5 minutes for the run to appear
    id=$(gh run list --commit "$sha" --workflow deploy.yml --event push --json databaseId -q '.[0].databaseId')
    [ -n "$id" ] && break; sleep 15
  done
  [ -n "$id" ] || { echo "no deploy run for $sha"; exit 1; }
  gh run watch "$id" --exit-status   # failed or cancelled: nonzero, and the line marks it failed
done
```

A run cancelled by a later push fails the check: its commit's changes may not have shipped. If the workflow
deploys everything since the last deploy (not only its own push's diff), the script can treat `cancelled` as
success.

### GitHub merge queue

A base branch that requires GitHub's merge queue works with the line as it is. The line asks for approval as
usual (`mergeApproval`), then `gh pr merge` hands the PR to GitHub's queue, which does the ordering, base
updates and CI from there. The line waits (the item stays `merging`, the rest of the line behind it) until
GitHub has merged it, then runs the deploy check and cleans up.

## Commands

Worktrees

```
hwt new <branch|name> [--agent claude|codex|none|<cmd>] [--task TEXT] [--title T]
                 [--task-id ID] [--verify CHECK]... [--hold REASON [--until U]] [--resume-from ID [--fork]]
                 [--no-space] [--no-hooks] [--over-limit]
hwt rm [<branch>] [-f] [-D] [--kill-agents] [--release-hold] [--task done|drop]
hwt hold <worktree|branch> REASON [--until merged|reviewed|YYYY-MM-DD|<n>d] | hold --release <worktree|branch>
hwt ls | send <worktree> TEXT | title <worktree> TEXT
hwt peek <worktree|terminal> [--turns N | --since 2h] [--tools] [--thinking] [--chars N] [--json]
hwt peek <worktree|terminal> --screen [--lines N] [--json]
```

`hwt peek` shows what another session is doing. By default it is the conversation, read from the Claude
session's transcript (`~/.claude/projects/<cwd>/<session>.jsonl`; the session id is the one `hwt new` gave it,
from the ledger): the messages to it and its answers, oldest first, without tool calls, tool output or thinking.
Each message says who it came from: the task (`hwt new --task`, the first prompt), the person, hwt (a tagged
message such as `[merge returned]`), a letter from another terminal (`<hc from=…>`: `hwt tell`, `hwt send`), or a
slash command. It shows the last 10 turns (a turn starts at each message to the agent) within about 12,000
characters, dropping older turns first; long messages are cut in the middle (`--chars N`, 0 for whole).
`--turns N` or `--since 30m|2h|1d|<date>` choose the range (no length limit then), `--tools` adds one line per
tool call (its name, what it was asked, and the result's size or error), `--thinking` adds thinking, `--json`
gives the entries. When the session moved on in the same worktree (`/clear`, a fork, a resume), peek follows the
newest transcript there; in a shared folder (the main checkout) it trusts only the ledger's id. The transcript
holds only what was sent, never the input box's draft.

When there is no transcript to read (Codex, a session the ledger has no id for) peek shows the screen instead,
as `--screen` (or `--lines N`) always does. Text in an agent's input box is a draft the person typed but hasn't
sent, so it is not theirs to read yet: the screen view cuts the box and everything under it
(Claude Code: from the rule above the `❯` box, or the top of a permission/question dialog, which can hold typed
text too; Codex: from its last `›` prompt line), squeezes blank lines, and prints the last N lines (default 40)
on stdout, with what was hidden on stderr. When it can't find an agent's input box it prints nothing and says
why: showing less beats showing a draft. A shell terminal (no agent in `hc ls`) is printed whole. Agents should
use it instead of `hc read`; the Claude Code hook below enforces that.

Main-session workflow

```
hwt claim | adopt <worktree>... | main | status [--prs] | sync | wait [--timeout S]
hwt mains [ls] | mains prune [--release] [--dry-run]
hwt tell TEXT | inbox [--all] [--log] | ack <id>...|--all
hwt note [--branch B [--ask-merge]] [--keep] [--replaces N] [--from W] TEXT | note ls [--all] [--grep WORD] | note --drop N
hwt fact [--worktree W] TEXT | fact ls [--worktree W] [--grep WORD] [--all] [--limit N]
hwt task add TITLE [--touches p1,p2] [--detail T] | ls [--all] [--every-main] | decide <id> now|later|after:<branch> --why T | done|drop <id>
hwt line add [--pr N] [--after b1,b2] [--priority N] [--post-deploy CHECK]... [TEXT] | ls [--all] | next | log <id> | show <id|pr|branch>
hwt line run [--watch] [--interval S] [--timeout S] [--dry-run]
hwt line daemon [--interval S] [--once] | daemon status | daemon install [--interval S] | daemon uninstall
hwt line approve <id>... | --all-waiting [--why T] | drop <id> [--why T] | prio <id> <n> | set <id> <state> [--why T] [--force]
hwt line edit <id> [--verify CHECK]... [--post-deploy CHECK]...
```

`hwt mq …` is the old name of `hwt line …` and still works as an alias; so does the old `.hwt.json` key `mergeQueue` (when `mergeLine` is there too, `mergeLine` wins and `hwt doctor` says so).

The person is asked only once a PR could merge as it is: no conflict and its own CI passed. A failing CI
returns it to its working session without a question, and CI still running waits, so an approval is never
followed by a return for CI. Being behind the base doesn't hold the question back: the PR is asked about as it
is, and if it needs an update, updated when its turn comes; the approval holds for its change across the update. `line approve` before the question (approving ahead) works too. Several at once:
`hwt line approve <id> <id>...`, or `--all-waiting` for every item of yours waiting for the person; the JSON
has one result per item.

Every `[merge approval]` says why it asks (`mergeApproval.paths` or `maxLines`, a `--ask-merge` note, branch
protection).

An approval holds for the change it was given to (its patch id): queued again after a rebase with the same
change, a PR is not asked about again; once its change differs, it is.

A PR that is only behind the base (no conflict) merges as it is, without an update: `gh pr update-branch` makes a
new commit and runs its CI from the start. The conflict check (`git merge-tree`) runs against the base as it is right
before each merge, so a base that moved meanwhile is checked again. It is updated only when GitHub requires branches
up to date (branch protection says BEHIND), and then only when its turn comes:
at the head of the line, the next to merge. The rest wait
("behind; updated when its turn comes"), so each PR is usually updated once, right before it merges, instead of
after every merge ahead of it. A PR already updated keeps its turn; one waiting for the person doesn't take one.
The update is a `[base updated]` record in the working session's own log (`hwt inbox --log` in its worktree),
not a message: there is nothing to do but `git pull` before committing more.

The runner reads each PR's head on every pass, so a fix pushed while the PR is in line needs nothing else:
`hwt line add` again for a branch that is still in line (queued, updating, waiting for the person) keeps the
request as it is (`already_in_line: true`; only the note and `--post-deploy`, if given, change). Queuing again
after a return or failure makes a new request that keeps the place in line, as before.
`--pr N` must be the PR of the worktree's own branch: `line add` refuses another branch's PR (it would queue the wrong branch).

The line doesn't check production itself: the main's criteria (`hwt new --verify`) and the working session's
risks (`line add --post-deploy`) are listed in the owning main's `[merged]` under "check in production". The main
checks them, hands them to a session, or records a task. `[merge approval]` lists them too; `hwt line edit <id> --verify … --post-deploy …`
(a main's) replaces the lists.

Cleanup after a merge, and `hwt rm`, remove a worktree only when nothing in it can be lost. They leave one with
uncommitted changes or unpushed commits (`rm -f` discards them), commits after the merged head (cleanup only:
`commits_after_merge` below), a hold, or a live agent session in its checkout. After a merge, cleanup closes a
session that has stopped (hc status not `working`) together with its worktree when nothing else above holds it;
a session that is working, or whose status hc can't read, keeps it: the person may still be talking with it, and
only the person says it can close. When cleanup keeps a worktree, the merge, deploy check, remote branch removal, gc,
fast-forward and task close happen as always, and the owning main's `[merged]` says why it stayed; a live
session there gets `[merged]` too (the PR, the merge commit, and that it may go on from the new base in a new
branch). For an open session the main asks the person whether to close it, and only then runs
`hwt rm -D --kill-agents <wt>`; `rm` refuses a live agent session without `--kill-agents`. Anything a working
session keeps outside its worktree (a scratchpad patch, a plan) is not protected: it commits it or tells the main.

A hold says when it ends: `hwt hold <wt> "<why>" --until merged|reviewed|<date>` (also `hwt new --hold … --until`).
`merged`: its branch merged (in the line, or outside it as `hwt sync` found). `reviewed`: its session reported to
the main after the hold (`hwt tell`) and the main acked every such report. A date (`YYYY-MM-DD`, or `3d` from now):
that day came. A hold with no date is also over after `holds.askAfterDays` (7) from when it was set, so none is
forgotten. hwt never releases a hold by itself: an over one is `hold_over` in `ledger_drift` (status and the
briefing), and its fix is to ask the person in one line whether it can go (`rm --release-hold`), or hold it
again with a new `--until`. `hold --release` and `rm --release-hold` release it and record it in the ledger
(`hold_released`).

A worktree with uncommitted changes or unpushed commits is most likely still being worked on: the PR waits
("uncommitted changes in the worktree; waiting") for `mergeLine.dirtyGrace` seconds (300) from the first pass
that saw it, and goes back only if it is still so. It never merges that way. Uncommitted changes count only while
the worktree is on the PR's branch (a session that started its next branch there works on something else), and a
PR already updated (`gh pr update-branch`, CI running) isn't held or sent back for its worktree.

While a PR waits in the GitHub merge queue, the runner checks the other PRs and sends approval requests; it
merges the next one once that PR has merged. The runner waits for dependencies declared with `--after`. Use
`hwt line next` or `hwt line run --dry-run` to inspect the plan.

`hwt line show <id|pr|branch>` says where one merge stands: `state` in one word (the ledger's: queued,
updating, waiting_user, merging, verifying, cleaning, done, returned, failed, dropped; or, from
GitHub, merged, open, closed), `merged` true or false, and a `line` on what it waits for next, its merge
commit and the push runs on it (every workflow). GitHub has the last word on the merge: a PR merged outside the line, or before
the line recorded it, is `merged`. A main answers the person's "is #340 merged?" by quoting it.

`hwt line daemon` is the same runner as one long-lived process for the whole computer: every round
(default 60 s) it takes each repo whose ledger hwt has written (remembered in
`~/.local/state/hwt/repos.json`) and starts a worker process for each repo with work, skipping a repo
whose line a main's `line run --watch` holds. Repos don't wait for each other: a long deploy check
(`verify`, up to `verifyTimeout`) holds only its own repo's worker, and a repo gets no second
worker while one runs, so its merges stay in order (one at a time with a deploy check). A check cut
off by a daemon restart runs again from the start on the next round; `verifyTimeout` ends the verify
script's whole process group. `hwt line daemon status` shows each repo's worker and the deploy checks
running now (`deploy_checks`: kind, how long, timeout). A worker merges every ready PR in one round: after
a merge GitHub recomputes the other PRs' mergeability for a few seconds, and the worker looks again every
few seconds (up to a minute after its last merge) rather than leaving them to the next round. The log
says why each item waits, once per change of reason. Only one daemon runs at a time. `hwt line daemon install` keeps it up with
launchd on macOS (log: `~/Library/Logs/hwt/mq-daemon.log`); it records your current `PATH`, so
`gh`, `hc` and your repos' `verify`/`gc` commands resolve the same as in your shell. Rerun install
after changing `PATH`.

Notes (`hwt note`) are the person's decisions and permissions a main must not lose. A merge approval is not
one: it goes in `hwt line approve <id> --why`, and `hwt note` warns when its text reads like one. A branch note
holds that branch's merge for the person's yes only with `--ask-merge`; branch notes written before 0.4.11 (no
`ask_merge` in the ledger) still hold it, as they did. `hwt status` leaves out notes that are over (their branch,
or every `#PR` and branch their text names, merged or dropped) and notes older than `notes.hideAfterDays`
(14), and counts them in `notes_hidden` / `notes_hidden_by`. Never a `--keep` note (the person's standing rule:
only `--drop` or `--replaces` takes one out), nor one holding a live merge.
Nothing is deleted: `hwt status --full` and `hwt note ls --all` show every note.

The session-start briefing a main gets (`hwt hook session-start`) stays under 9,000 characters: Claude Code puts
at most 10,000 characters of hook output into the session and keeps only the first 2,000 of anything longer.
Tasks, merges, unread messages and worktrees come first; notes come last. **Every `--keep` note goes in, whole**
(up to 1,000 characters each): to make room the summary's lists are cut (`<list>_omitted`). Of the other notes
only the 5 newest go in; the rest are counted in `notes_omitted` and read when needed (`hwt note ls`,
`hwt note ls --grep WORD`). The notes about what an action touches come with it: `hwt new`, `hwt task decide`
and `hwt line approve` list them in `related_notes`, and a `[merge approval]` request ends with them (notes on the
branch, or naming it, its task, its PR or its worktree folder). `hwt note --keep` warns past 5,000 characters of
`--keep` notes.

A note is also over when every task id and worktree folder name its text names is over (the task done or
dropped, the worktree removed), as with PRs and branches. A `--keep` note stays; when what it names is over,
`ledger_drift` lists it (`keep_note_over`) for the main to ask the person whether it still holds. A decision that changes an
earlier one goes in with `hwt note --replaces <n>`: the old note is hidden (`notes_hidden_by.replaced`), not
deleted. Without `--replaces`, `hwt note` lists earlier notes that read alike (`similar`) so the old one doesn't
stay next to the new one. Over 30 notes shown, the briefing asks for a review in `notes_hint`.

Facts (`hwt fact "…"`) are what a working session did that left a trace outside its branch (a console, a
production database, a store, a secret, an outside account) and what the person settled with it on its screen
(scope, decisions). Working sessions don't report progress, so without them a main only knows what reached it
by `hwt tell`, and tells the person "not done yet" about something done yesterday. A fact wakes no one: it is
appended to `facts.jsonl` next to the ledger with its worktree, branch, task, time and writer, and never rewritten,
so it outlives the worktree, the merge and the session. A working session writes about its own worktree; a main
writes with `--worktree W` (removed worktrees too). `hwt fact ls` lists this main's worktrees' facts (`--all`:
every main's; `--worktree`, `--grep`, `--limit`, default the newest 50). `hwt status` shows the 10 newest in
`facts_recent` (the briefing 5, each cut at 160 characters, and they give way like the other lists), and
`hwt new`, `hwt task decide`, `hwt line approve` and `[merge approval]` requests bring the facts about their branch,
task or PR (`related_facts`). A main checks `hwt fact ls --grep WORD` before saying something isn't done.

A working session whose work ends without a PR (an investigation, an ops task, getting a bundle ready) tells its
main once with `hwt tell "<what came of it>"`: nothing else would ever clean up its worktree. The main asks the
person before it removes the worktree, and a held worktree keeps its hold rule.

A decision a working session relays (`[decision]`) is noted with `hwt note --from <worktree> "…"`: the note
keeps `from_worktree`, and the briefing and `[merge approval]` show it as `(via <worktree>)`, so it isn't taken
for something the person said to the main.

The ledger is kept true to git and GitHub. `hwt status` and the briefing put `ledger_drift` first: records that
no longer match, each with its `fix`. `task_without_worktree`: a running task whose worktree is gone with no merge
on the way (merged by hand, or given up). `worktree_gone`: an active worktree whose folder was deleted.
`task_pr_closed` / `worktree_merged`: what `hwt sync` found on GitHub (a held worktree is `hold_over`'s instead).
`hold_over`: a hold whose `--until` is met, or held past `holds.askAfterDays`. `hwt sync` asks GitHub about every running
task and open worktree the line isn't handling: a PR merged outside the line closes its task (`done`); a closed
PR, or a merged one whose worktree is still open, is left for the person, as drift. It never removes a worktree
or drops a task. The line daemon runs it every 10 minutes. `hwt rm --task done|drop` closes the branch's task as it
removes the worktree; without it, `rm` says the task is still running (the line closes it after its own merge).
`commits_after_merge` / `dirty_after_merge`: work on a merged branch that isn't in the merge, because a squash
merge takes the PR's head at that moment. The line records the head it merged; its cleanup, and `hwt sync`
after it, compare the branch (local and origin's) and the worktree with it. Commits past it, or uncommitted
changes, keep the worktree and that branch (no `hwt rm` failure, nothing deleted), the working session hears
`[after merge]` with how to move them to a new PR (`git switch -c`, `git rebase --onto origin/<base> <head>`),
and the main gets a record. It clears once that work is gone, or the same worktree queues a new PR.

Setup: `hwt init`, `hwt doctor`, `hwt install` / `uninstall`, `hwt hook session-start`.

Optional, only without the main-session workflow (there `hwt rm` runs in the main checkout): run in
the checkout it removes, `hwt rm` leaves your shell in a deleted folder. `eval "$(hwt shell-init zsh)"`
(or bash / fish) in your shell's rc file adds a wrapper that moves you to the main checkout instead.

stdout is JSON; progress goes to stderr.

## Main-session workflow

The agent skill (`skills/hwt/SKILL.md`) holds the rules a session reads every time. This is the rest.

**Sessions.** A main talks with the person, keeps the task list, makes and removes worktrees and approves
merges; it doesn't edit files itself. Every agent session in the main checkout is a main (the session-start hook
claims it). A working session is an agent in one worktree, owned by the main that made it (`owner` in the
ledger): it reports only to that main, and `hwt new` / `rm` are refused in its worktree until it runs `hwt claim`
(`HWT_ANYWHERE=1` overrides). A main is known by its agent session id, else its hc terminal: a new session in a
main's terminal takes over its worktrees, tasks and notes. Yours are the worktrees you made or adopted, with their
tasks, notes, inbox and merges; records with no owner are every main's. Don't send to, merge or remove another
main's worktrees: ask the person, or `hwt adopt` them with their OK. A repo without `mainSession`: suggest
`hwt init --main-session` to the person when parallel work starts there.

**Restarting.** Resumed, or in the same terminal: your records are still yours. `hwt claim`, `hwt status --prs`,
check your items stuck in `merging`/`verifying`, handle and ack unread messages. An `active` worktree whose session
has no terminal: `hwt new <branch> --resume-from <session>` (`--fork` while the old terminal is alive). A fresh
session elsewhere: find the gone main in `status.mains` (`live: false`) and `hwt adopt` the worktrees the person
wants continued.

**Worktrees.** The space is named after `--title`, and `pr-<n> <title>` after `hwt line add --pr <n>`
(`hwt title` keeps the `pr-<n>`); its terminals carry the label `hwt.worktree=<worktree>`. Call a working
session "worktree (title)", never by terminal or session id. One agent per worktree; for a child agent of your
own use `hc run`. `hwt new` answers `created: false` when it reused a checkout and `reused_space: true` when the
space was already open (no new agent: `hwt send` it). `hwt rm` takes the branch the worktree is on now and
records a folder already deleted by hand as removed; never `rm -rf` a worktree or `hc kill` its terminals.

**Tasks.** `hwt task decide <id>`: `now` (no overlap, no dependency), `after:<branch>` (same files or screen
flow, both change the DB schema, or it needs that PR; the branch may be another main's), `later` (the person set
the order or the scope is unclear: ask, then `note`). `hwt task ls` shows overlaps: running branches of any main
touching the same paths. A small follow-up inside a running PR's scope goes to that session with `hwt send`.
Past `maxActive`, `hwt new` refuses: `decide <id> later --why maxActive`, or `--over-limit` when the person said
to start it now.

**Merge line steps.** Order: priority, then place in line (`--after` waits for those branches). The runner is
the daemon (`mq_daemon: "running"` in `hwt status`) or, when that is `"off"`, a main's `hwt line run --watch` in
the background. Per item, each pass it plans one step:

| step | when | then |
| --- | --- | --- |
| merge | CI passed, no conflict, approval not needed or given | `gh pr merge` (`mergeLine.method`), deploy check (`verify`), cleanup: `rm -D` (not a worktree kept as below), remote branch, `gc`, main checkout fast-forwarded, task `done` |
| update | GitHub requires branches up to date, behind, no conflict, head of the line | `gh pr update-branch`, CI again (up to `maxUpdates`, then return) |
| wait | CI running, mergeability being computed, worktree dirty or unpushed (up to `dirtyGrace`), behind but not its turn | nothing; looks again |
| blocked | an `--after` branch hasn't merged | nothing |
| ask | `mergeApproval` paths or lines, an `--ask-merge` note, branch protection | `waiting_user`, `[merge approval]` to the owning main |
| return | conflict, CI failed, still dirty after `dirtyGrace`, no PR | `returned`, `[rebase request]` / `[merge returned]` to the working session |

A failed deploy check makes the item `failed`, keeps the worktree and sends the log to the working session, which
fixes it there and runs `line add` again.

**Messages hwt sends.** Any other tag is free-form text from a session (`hwt tell`).

| tag | to | |
| --- | --- | --- |
| `[merge approval]` | owning main | waits for an ack |
| `[task proposal]` | main (a working session's `hwt task add`) | waits for an ack |
| `[unblocked]` | main (an `after:` task's branch merged) | waits for an ack |
| `[merged]` | owning main; the working session when cleanup kept its worktree | what to check in production, why a worktree stayed |
| `[merge returned]`, `[rebase request]`, `[deploy failed]` | working session (its main: a log line; a failed `batch` check wakes it) | fix and `line add` again |
| `[after merge]` | working session (its main: a record) | work past the merged head; how to move it to a new PR |
| `[now a main]` | the old main | a log line |
| `[merge request]` | owning main, as an FYI log entry (queued again after a return: log only) | a branch joined the line |
| `[base updated]` | the working session's log only | `git pull` before committing more |

With `"lang": "ko"` the tags are Korean (`src/messages.ts`).

## Agents

Any command works as `--agent`; the task goes in as its last argument. For agents hwt knows, it also
handles session ids, so a lost session can be reopened with `hwt new <branch> --resume-from <id>`:

| | Claude Code | Codex |
| --- | --- | --- |
| session id | chosen up front (`--session-id`) | found after start (`~/.codex/sessions`) or from `$CODEX_THREAD_ID` on the first `tell` |
| resume / fork | `--resume` / `--fork-session` | `resume` / `fork` subcommands |
| added options | — | `--no-daemon -C <worktree> -s danger-full-access -a on-request` (its sandbox can't write a linked worktree's git metadata) |

## Agent integration

```sh
hwt install claude --lang ko     # or en ("all" is the same as claude)
hwt install claude --dry-run     # show what would change
hwt uninstall claude
```

- **Claude Code**: writes the skill to `~/.claude/skills/hwt/SKILL.md` and adds two hooks to
  `~/.claude/settings.json` (other settings are kept; the old file is saved as `settings.json.hwt-backup`):
  - SessionStart, running `hwt hook session-start`. In a main-session repo it claims each session in the main
    checkout as a main, and tells each new session whether it is a main or a working session and what of the
    ledger is its own.
  - PreToolUse on Bash, running `hwt hook pre-tool-use`. A command that would `hc read` an agent terminal is
    denied, and Claude is told to use `hwt peek <worktree>` instead (the conversation; `--screen` for the screen). That covers another session's terminal and
    the session's own (the person may be typing its next message there), and a read whose terminal can't be
    known from the text (`hc read $t`, `xargs hc read`, a name hc doesn't list). Shell terminals (no agent in
    `hc ls`: dev servers, test runs) stay readable. Only `hc read` in command position counts (also inside
    `bash -c`, `eval`, `$(…)`, after `timeout`/`env`); `grep "hc read"` doesn't, and neither does a here-document's
    text (`hwt new --task "$(cat <<'EOF' … EOF)"`) unless a shell reads it (`bash <<EOF`). If the hook fails or hc doesn't
    answer, the command goes through.
- Running it again is safe; it changes only what differs. `CLAUDE_CONFIG_DIR` is honoured. `hwt doctor`
  reports whether it is installed.

## Codex

`hwt new <branch> --agent codex` works: the adapter turns off Codex's sandbox (it can't write a linked worktree's
git metadata), opens it in the worktree, and finds its session so `--resume-from` can reopen it. hwt doesn't
install anything into Codex. To give it the rules, copy the skill:

```sh
mkdir -p ~/.codex/skills && cp -R skills/hwt ~/.codex/skills/hwt   # SKILL.ko.md for Korean: rename it SKILL.md
```

and paste this block into `~/.codex/AGENTS.md`. Codex has no hooks, so the block stands in for the SessionStart
hook (and for the hook that turns `hc read` into `hwt peek`):

```md
## hwt (worktrees and the main-session workflow)

- Make and remove worktrees only with `hwt`, never `git worktree add`. Full usage: the `hwt` skill (`~/.codex/skills/hwt/SKILL.md`).
- When a session starts in a git repo, first run `hwt hook session-start`: it says whether this session is the main session or a working session and what the ledger holds. Follow it (no output: the repo doesn't use the hwt workflow).
- See what another session is doing with `hwt peek <worktree|terminal>`, never `hc read`: its conversation by default (messages and answers), `--tools`, `--thinking` or `--screen` only when needed (the screen leaves out the input box, an unsent draft).
- A working session reaches the main only with `hwt tell "[…] …"` and never works around the main checkout's git state (`GIT_DIR` …); if a commit is blocked, tell the person.
- Don't use `-f` (discard changes) or `-D` (delete the branch) on removal without the person's permission.
```

## Plain folders

hwt needs a git repo: in a plain folder its commands stop with `not a git repository` (the session-start hook
stays silent). For agents working side by side in a plain folder, start them with `hc` in the same folder (the
`hc-delegate` skill) and talk with `hc send`. They share the files, so give each a different file or subfolder.
Don't `git init` the folder unless the person asks for it; once it is a git repo, use `hwt new` as usual.

## Development

```sh
bun run test       # every test file in its own bun test, HWT_TEST_JOBS at a time, default 2 (bun test: one process)
bun test test/unit # the pure decisions alone (merge line plan, CI rollup, holds): under a second
bun run typecheck
bun run build      # or: bun scripts/build.ts --all
```

Releasing: bump `version` in package.json and push to main. `auto-tag` tags `v<version>`, and `release`
builds the binaries, publishes the GitHub release and bumps `Formula/hwt.rb` in the tap (with the
`TAP_TOKEN` secret; without it the job warns and the tap is updated by hand with
`bun scripts/brew-formula.ts <version>`).
