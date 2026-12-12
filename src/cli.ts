#!/usr/bin/env bun
// hwt: git worktrees as Herdr spaces, and a ledger for running many coding agents in parallel.
import pkg from "../package.json" with { type: "json" };
import { cmdHold, cmdLight, cmdLs, cmdNew, cmdRm, cmdSend, cmdTitle } from "./commands/worktree.ts";
import { cmdAck, cmdAdopt, cmdClaim, cmdMains, cmdInbox, cmdMain, cmdNote, cmdStatus, cmdSync, cmdTell, cmdWait } from "./commands/session.ts";
import { cmdMq, cmdTask } from "./commands/queue.ts";
import { cmdDoctor, cmdHook, cmdInit, cmdShellInit } from "./commands/tools.ts";
import { cmdInstall, cmdUninstall } from "./commands/install.ts";
import { cmdPeek } from "./commands/peek.ts";
import { cmdFact } from "./commands/fact.ts";
import { cmdDone } from "./commands/done.ts";
import { cmdCleanup } from "./commands/cleanup.ts";
import { HwtError } from "./util.ts";

const HELP = `hwt ${pkg.version}: git worktrees as Herdr spaces

Worktrees
  hwt new <branch|name> [--agent claude|codex|none|<cmd>] [--task TEXT] [--title T]
                   [--task-id ID] [--hold REASON [--until U]] [--resume-from ID [--fork]] [--dir D] [--no-space]
                   [--no-hooks] [--light] [--over-limit]
                   (--light: no dev server or tests, e.g. research/docs; counts against maxActive.light)
                   (plain folder, no git: the child opens in the folder or --dir, no checkout)
  hwt rm [<branch>] [-f] [-D] [--kill-agents [--no-ask]] [--release-hold [--person-said-done TEXT]] [--task done|drop]
  hwt hold <worktree|branch> REASON [--until merged|reviewed|DATE|<n>d] | hold --release <worktree|branch> [--person-said-done TEXT]
  hwt light <worktree|branch> [--off [--over-limit]]   count it as light work (or not) for maxActive
  hwt ls
  hwt send <worktree|branch> TEXT        hwt title <worktree|branch> TEXT
  hwt peek <worktree|terminal> [--turns N|--since 2h] [--tools] [--thinking] [--chars N] [--json]
                   another session's conversation from its transcript: messages to it and its answers
                   (tool calls and thinking only when asked). Use it, not hc read
  hwt peek <worktree|terminal> --screen [--lines N]
                   its screen without the input box (the box is an unsent draft)

Main-session workflow ("mainSession": true in .hwt.json; several mains, each owning its worktrees)
  hwt claim | adopt <worktree>... | main | status [--prs] [--full] | sync | wait [--timeout S]
  hwt mains [ls] | mains prune [--release] [--dry-run]
  hwt tell TEXT | inbox [--all] [--log] | ack <id>...|--all | note [--branch B] [--replaces N] [--from W] TEXT|ls [--grep W]|--drop N
  hwt done [TEXT]  a working session's work ended without a PR: wakes its main with what is still only in the
                   worktree (uncommitted, unpushed, not in the base); the main asks the person whether to remove it.
                   hwt tell "[done] TEXT" does the same
  hwt cleanup --ok | --keep "WHY"
                   a working session's answer to [cleanup check] (sent before its worktree goes: the merge line's
                   cleanup, hwt rm --kill-agents): --keep when something of its work is outside the worktree
  hwt fact [--worktree W] TEXT | fact ls [--worktree W] [--grep W] [--all] [--limit N]
                   what a working session did outside its branch (console, prod DB, store, secrets, accounts) or
                   settled with the person on its screen; wakes no one, outlives the worktree
  hwt task add TITLE [--touches p1,p2] [--detail T] | ls [--all] [--every-main] | decide <id> now|later|after:<branch> --why T | done|drop <id>
  hwt line add [--pr N] [--after b1,b2] [--priority N] [TEXT] | ls [--all] | next | log <id> | show <id|pr|branch>
  hwt line run [--watch] [--interval S] [--timeout S] [--dry-run]
  hwt line daemon [--interval S] [--once] | daemon status | daemon install [--interval S] | daemon uninstall
                   (one process per computer that drains every repo's line; install = launchd, macOS)
  hwt line approve <id>... | --all-waiting | drop <id> | prio <id> <n> | set <id> <state> [--why T] [--force]
  hwt mq ...       the old name of hwt line (an alias)

Setup
  hwt init [--main-session] [--setup CMD] [--lang en|ko]
  hwt doctor
  hwt shell-init zsh|bash|fish
  hwt install|uninstall claude|codex|all [--lang en|ko] [--dry-run]   skill + hooks (session start; hc read → hwt peek)
  hwt hook session-start|pre-tool-use

stdout is JSON (status, ls-style lists pretty-printed); progress goes to stderr.
`;

async function main(argv: string[]): Promise<void> {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case "new": return cmdNew(args);
    case "rm": return cmdRm(args);
    case "ls": return cmdLs();
    case "send": return cmdSend(args);
    case "title": return cmdTitle(args);
    case "light": return cmdLight(args);
    case "peek": return cmdPeek(args);
    case "hold": return cmdHold(args);
    case "claim": return cmdClaim();
    case "adopt": return cmdAdopt(args);
    case "mains": return cmdMains(args);
    case "main": return cmdMain();
    case "tell": return cmdTell(args);
    case "done": return cmdDone(args);
    case "cleanup": return cmdCleanup(args);
    case "inbox": return cmdInbox(args);
    case "ack": return cmdAck(args);
    case "note": return cmdNote(args);
    case "fact": return cmdFact(args);
    case "status": return cmdStatus(args);
    case "sync": return cmdSync(args);
    case "wait": return cmdWait(args);
    case "task": return cmdTask(args);
    case "line":
    case "mq": return cmdMq(args); // mq: the old name, kept as an alias
    case "init": return cmdInit(args);
    case "doctor": return cmdDoctor();
    case "shell-init": return cmdShellInit(args);
    case "hook": return cmdHook(args);
    case "install": return cmdInstall(args);
    case "uninstall": return cmdUninstall(args);
    case "--version":
    case "-V":
      process.stdout.write(`${pkg.version}\n`);
      return;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return;
    default:
      process.stderr.write(`hwt: unknown command ${cmd}\n\n${HELP}`);
      process.exitCode = 2;
  }
}

try {
  await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof HwtError) {
    process.stderr.write(`hwt: ${e.message}\n`);
    process.exitCode = 1;
  } else throw e;
}
