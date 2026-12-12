// hwt claim / adopt / main / tell / inbox / ack / note / status / wait
import { activeDelegations } from "../delegation.ts";
import { codexAdapter, sessionFromEnv } from "../agents.ts";
import { samePath, worktreeList } from "../git.ts";
import { childKey, findChild, isGit, projectRoot, workDir } from "../project.ts";
import * as herdr from "../herdr.ts";
import { ack, appendInbox, logInbox, markShown, readInbox, readLedger, shownIds, unackedInbox, updateLedger } from "../ledger.ts";
import {
  actsAsMain, claimMain, followBranch, liveTerminal, looksLikeApproval, mainOnly, myMain, noteAsksMerge, noteHidden, noteHideDays, ownerOf, owns, readsMessage, recipients, selfId, similarNotes, KEEP_BUDGET,
} from "../session.ts";
import type { InboxMessage, Ledger, Note, WorktreeRecord } from "../ledger.ts";
import type { Terminal } from "../herdr.ts";
import { turnsSinceHeld } from "../talk.ts";
import type { PrStates } from "../session.ts";
import { parse } from "../args.ts";
import { liveDaemon } from "../daemon.ts";
import { ledgerDrift, syncGitHub } from "../drift.ts";
import { heldSince } from "../hold.ts";
import { langFor } from "../config.ts";
import { messages } from "../messages.ts";
import { basename, die, has, inboxId, printJson, run, sleepMs, stamp } from "../util.ts";
import { factLine, myFacts } from "../facts.ts";
import { anyChild } from "./fact.ts";
import { cmdDone, doneSummary } from "./done.ts";

/**
 * hwt claim: this session is a main session. In the main checkout that is the default (the session-start hook
 * does it). In a worktree, its working session becomes a main of its own: it owns the worktree from then on and
 * may hand work to working sessions of its own.
 */
export function cmdClaim(): void {
  const main = projectRoot();
  const l = readLedger(main);
  const k = childKey(main, l);
  if (isGit(main) && !k && !samePath(workDir(main, l), main)) die("claim runs in the main checkout or a worktree hwt made");
  printJson(claimMain(main, k || null));
}

/** hwt adopt <worktree|branch>...: this main takes over worktrees whose main is gone (or another main's). */
export function cmdAdopt(args: string[]): void {
  if (!args.length) die("usage: hwt adopt <worktree|branch>...");
  const main = projectRoot();
  mainOnly(main, "adopt");
  const l0 = readLedger(main);
  const me = selfId(l0);
  if (!me) die("no agent session or hc terminal to own the worktrees by");
  if (!l0.mains[me]) claimMain(main, childKey(main, l0) || null, me);
  const adopted: { branch: string; from: string | null }[] = [];
  updateLedger(main, (l) => {
    for (const a of args) {
      const e = findChild(l, a);
      if (!e) die(`no worktree ${a} in the ledger`);
      const [b, w] = e;
      if (w.state !== "active") die(`${a} was removed`);
      if (w.self_main) die(`${a} is a main session of its own`);
      adopted.push({ branch: b, from: w.owner ?? null });
      w.owner = me;
      for (const t of l.tasks ?? []) if (t.branch === b) t.owner = me;
    }
  });
  printJson({ owner: me, adopted });
}

/** hwt main: the live terminal of the main this checkout reports to (a main: its own). */
export function cmdMain(): void {
  const main = projectRoot();
  const l = readLedger(main);
  const mine = myMain(main, l);
  const owner = mine ? mine.id : ownerOf(l, childKey(main, l));
  process.stdout.write((owner ? liveTerminal(l.mains[owner]) : "") + "\n");
}

/**
 * hwt tell TEXT: a working session's message to its main session (the worktree's owner). It always lands in
 * the inbox first, then goes to whichever terminal that main has now. Never addresses a fixed id. With
 * wake: false (hwt's own notes, like a merge request the runner reads from the line anyway) it is a log entry:
 * it reaches the main marked as needing nothing (no decision, no ack), so the main knows without being asked.
 */
export function tell(text: string, o: { wake?: boolean; logOnly?: boolean; after?: string } = {}): { id: string; main: string | null; owner: string | null; delivered: boolean; inbox: true } {
  const wake = o.wake ?? true;
  if (!text) die("usage: hwt tell <text>");
  const main = projectRoot();
  followBranch(main);
  const l0 = readLedger(main);
  const here = workDir(main, l0);
  const branch = childKey(main, l0);
  const me = herdr.myTerminal();
  const id = inboxId();
  let name = "";
  if (me) {
    const t = herdr.terminal(me);
    name = t?.name || t?.labels?.["hwt.worktree"] || "";
  }
  const session = sessionFromEnv();
  // after: what follows the sender's name (a [done] report's state and what the main does about it).
  const full = o.after ? `${text} — ${o.after}` : text;
  appendInbox(main, { id, at: stamp(), from: me, name, branch, path: here, session, text: full, ...(wake ? {} : { wake: false }) });
  // The sender's own session id fills a gap in the ledger (Codex's id is only known from inside).
  if (session) {
    updateLedger(main, (l) => {
      const w = l.worktrees[branch];
      if (w && !w.session) w.session = session;
    });
  }
  const l = readLedger(main);
  // logOnly: a log entry the main doesn't need to hear of now (it stays in hwt inbox --log).
  const to = o.logOnly ? [] : recipients(main, branch, l).filter((t) => t !== me);
  const w = l.worktrees[branch];
  const title = w?.title ?? "";
  const who = w ? (w.kind === "folder" ? branch : basename(w.path)) : samePath(here, main) ? "" : basename(here);
  let shown = text;
  if (who) shown += ` — ${who}${title ? `: ${title}` : ""}`;
  if (o.after) shown += ` — ${o.after}`;
  let delivered = false;
  // A log entry (wake false) reaches the main too, marked as needing nothing, so the main always knows.
  const tail = wake ? `(hwt inbox ${id})` : messages(langFor(main)).fyi(id);
  for (const t of to) if (herdr.send(t, `${shown} ${tail}`)) delivered = true;
  return { id, main: to[0] ?? null, owner: ownerOf(l, branch), delivered, inbox: true };
}

export function cmdTell(args: string[]): void {
  const text = args.join(" ");
  // A working session's "[done] …" is the end of its work without a PR: hwt done carries its state with it.
  const done = doneSummary(text);
  if (done !== null) return cmdDone(done ? [done] : []);
  printJson(tell(text));
}

/** This main's messages: addressed to it, from worktrees it owns, or from worktrees nobody owns. */
function myMessages(main: string, list: InboxMessage[], l: Ledger = readLedger(main)): InboxMessage[] {
  const me = selfId(l);
  return list.filter((m) => readsMessage(l, me, m));
}

/**
 * hwt inbox [--all] [--log]: this main's messages that need it, not yet acked (--all: acked ones too), one JSON
 * object per line. --log: the log entries instead (what happened that needs no decision: merge requests,
 * returns, deploy failures, promotions). In a working session, --log is its own worktree's log.
 */
export function cmdInbox(args: string[]): void {
  const main = projectRoot();
  const log = args.includes("--log");
  // A working session reads its own worktree's log (what the line did to its branch, like [base updated]).
  if (log && !process.env.HWT_ANYWHERE && !actsAsMain(main)) {
    const branch = childKey(main, readLedger(main));
    if (branch) {
      for (const m of logInbox(main).filter((x) => x.branch === branch)) process.stdout.write(JSON.stringify(m) + "\n");
      return;
    }
  }
  mainOnly(main, "inbox");
  const all = args.includes("--all");
  const list = myMessages(main, log ? logInbox(main) : all ? readInbox(main).filter((m) => m.wake !== false) : unackedInbox(main));
  for (const m of list) process.stdout.write(JSON.stringify(m) + "\n");
  if (!log) markShown(main, list.map((m) => m.id));
}

/**
 * hwt ack <id>...|--all: mark messages handled. --all takes only the ones hwt has already shown this main
 * (inbox, wait, status); any others are printed instead, to be read before they can be acked.
 */
export function cmdAck(args: string[]): void {
  const main = projectRoot();
  mainOnly(main, "ack");
  if (args[0] === "--all") {
    const shown = shownIds(main);
    const open = myMessages(main, unackedInbox(main));
    const acked = open.filter((m) => shown.has(m.id));
    const unread = open.filter((m) => !shown.has(m.id));
    ack(main, acked.map((m) => m.id));
    markShown(main, unread.map((m) => m.id));
    return printJson({
      acked: acked.map((m) => m.id),
      ...(unread.length ? { not_acked_unread: unread, hint: "read these first; then hwt ack them (or ack --all again)" } : {}),
    });
  }
  if (!args.length) die("usage: hwt ack <id>...|--all");
  ack(main, args);
  printJson({ acked: args });
}

const NOTE_USAGE =
  "hwt note [--branch B [--ask-merge]] [--keep] [--replaces <n>] [--from <worktree>] <text> | note ls [--all] | note --drop <n>  (n: the note's n in hwt status / note ls)";

/** The notes this main keeps: its own and the ones nobody owns, oldest first (what hwt status shows). */
function myNotes(l: Ledger, me = selfId(l)) {
  return l.notes.filter((n) => owns(me, n.owner));
}

/**
 * This main's notes, each with n (what --drop takes, so hiding some doesn't shift them) and asks_merge when it
 * holds its branch's merge. Without all, the ones over or old are left out and counted by why.
 */
export function shownNotes(main: string, l: Ledger, o: { all: boolean; prs?: PrStates; me?: string }) {
  const days = noteHideDays(main);
  const every = myNotes(l, o.me ?? selfId(l)).map((n, i) => ({ n: i + 1, ...n, ...(noteAsksMerge(n) ? { asks_merge: true } : {}) }));
  const hidden = { done: 0, old: 0, replaced: 0 };
  const notes = every.filter((n) => {
    const why = o.all ? null : noteHidden(l, n, { days, prs: o.prs });
    if (why) hidden[why]++;
    return !why;
  });
  return { notes, hidden, hiddenCount: hidden.done + hidden.old + hidden.replaced, total: every.length };
}

/**
 * hwt note [--branch B [--ask-merge]] [--keep] TEXT: a user decision or standing permission this main session
 * must not lose. A merge approval is not one: it goes in hwt line approve <id> --why, and text that reads like
 * one gets a warning. hwt note ls --grep WORD: only notes with WORD (case ignored). --ask-merge: the line asks the person before merging B. --keep: a standing rule that
 * status shows however old it is. --replaces <n>: the new note takes the place of note n, which is hidden (not
 * deleted). Without it, notes that read alike are listed (similar) so a changed decision doesn't leave the old
 * one standing. hwt note ls [--all]: the notes as status shows them (--all: every one).
 */
export function cmdNote(args: string[]): void {
  if (args[0] === "ls") {
    const a = parse(args.slice(1), { opts: ["grep"], flags: ["all"] }, "hwt note ls [--all] [--grep WORD]");
    const main = projectRoot();
    const r = shownNotes(main, readLedger(main), { all: !!a.flag.all });
    const g = a.opt.grep?.toLowerCase();
    if (g) r.notes = r.notes.filter((x) => x.text.toLowerCase().includes(g));
    const n = r.hiddenCount;
    return printJson({ notes: r.notes, ...(n ? { notes_hidden: n, notes_hidden_by: r.hidden, hint: "hwt note ls --all shows them" } : {}) }, true);
  }
  const a = parse(args, { opts: ["branch", "drop", "replaces", "from"], flags: ["ask-merge", "keep"] }, NOTE_USAGE);
  mainOnly(projectRoot(), "note");
  if (a.opt.drop !== undefined) {
    const main = projectRoot();
    const n = Number(a.opt.drop);
    const notes = myNotes(readLedger(main));
    const want = notes[n - 1];
    if (!Number.isInteger(n) || !want) die(`no note ${a.opt.drop} (there are ${notes.length})`);
    // Drop by identity, not position, in case another note landed in between.
    updateLedger(main, (l) => {
      l.notes = l.notes.filter((x) => !(x.at === want.at && x.text === want.text));
    });
    return printJson({ dropped: want });
  }
  if (!a.pos.length) die(`usage: ${NOTE_USAGE}`);
  const branch = a.opt.branch ?? null;
  const ask = !!a.flag["ask-merge"];
  if (ask && !branch) die("--ask-merge holds a branch's merge: give it --branch B");
  const text = a.pos.join(" ");
  const main = projectRoot();
  const asMain = actsAsMain(main);
  // The note it replaces, found by its n as status shows it, and later by identity.
  let old: Note | undefined;
  if (a.opt.replaces !== undefined) {
    const k = Number(a.opt.replaces);
    const mineNow = myNotes(readLedger(main));
    old = mineNow[k - 1];
    if (!Number.isInteger(k) || !old) die(`no note ${a.opt.replaces} (there are ${mineNow.length})`);
  }
  // A decision a working session relayed ([decision]): where it came from, so it isn't taken for the person's own words here.
  let from: string | undefined;
  if (a.opt.from !== undefined) {
    const hit = anyChild(readLedger(main), a.opt.from);
    if (!hit) die(`no worktree ${a.opt.from} in the ledger`);
    from = hit[1].kind === "folder" ? hit[0] : basename(hit[1].path);
  }
  const before = old ? [] : shownNotes(main, readLedger(main), { all: false }).notes;
  const note: Note = {
    at: stamp(), owner: null, branch, text,
    // Every branch note says whether it holds the merge, so only notes from before 0.4.11 hold it by default.
    ...(branch ? { ask_merge: ask } : {}),
    ...(a.flag.keep ? { keep: true } : {}),
    ...(from ? { from_worktree: from } : {}),
  };
  updateLedger(main, (l) => {
    // A working session's note belongs to its main.
    const owner = asMain ? selfId(l) : ownerOf(l, childKey(main, l));
    note.owner = owner || null;
    if (old) for (const x of l.notes) if (x.at === old.at && x.text === old.text) x.replaced = note.at;
    l.notes.push(note);
  });
  const similar = similarNotes(text, before).slice(0, 3).map((x) => ({ n: x.n, text: x.text }));
  let warning: string | undefined;
  const keepChars = a.flag.keep ? shownNotes(main, readLedger(main), { all: false }).notes.filter((x) => x.keep).reduce((s, x) => s + x.text.length, 0) : 0;
  if (keepChars > KEEP_BUDGET) {
    warning = `--keep notes now hold ${keepChars} characters; every one goes into each session-start briefing (about ${KEEP_BUDGET} fit with the rest of the ledger), so tasks and other notes get cut: ask the person which no longer hold (hwt note --drop <n>), or merge some with --replaces`;
  } else if (!ask && looksLikeApproval(text)) {
    warning = branch
      ? `this note doesn't hold ${branch}'s merge. For the person to approve it in the line: hwt note --branch ${branch} --ask-merge "…"; for an approval already given: hwt line approve <id> --why "…" (then hwt note --drop this one)`
      : `a merge approval goes in hwt line approve <id> --why "…", not in a note: the line keeps it with the change it approved. hwt note --drop this one if that is what it was`;
  }
  printJson({
    noted: note,
    ...(old ? { replaced: { at: old.at, text: old.text } } : {}),
    ...(similar.length
      ? { similar, hint: "if the new note changes one of these, hide the old one: hwt note --drop <n>, or next time hwt note --replaces <n> \"…\"" }
      : {}),
    ...(warning ? { warning } : {}),
    ...(from
      ? { from_hint: `relayed by ${from}, not said here: before it leads to a merge, a deletion or a production change, ask the person here (hwt fact ls --worktree ${from} shows what that session recorded)` }
      : {}),
  });
}

/** Codex sessions can't be named up front: find the ones the ledger is missing from Codex's own records. */
function fillCodexSessions(main: string): void {
  const missing = Object.entries(readLedger(main).worktrees).filter(
    ([, w]) => w.state === "active" && w.agent === "codex" && !w.session,
  );
  for (const [b, w] of missing) {
    const id = codexAdapter.findSession?.(w.path);
    if (id) {
      updateLedger(main, (l) => {
        const r = l.worktrees[b];
        if (r) r.session = id;
      });
    }
  }
}

/**
 * hwt status [--prs] [--full]: everything a restarted main session needs, in one JSON object. Every main and every
 * worktree is listed (with its owner, and mine: true for this main's); notes, tasks and the inbox are this main's.
 * It is read at every start, so by default it leaves out what is over: notes about a branch whose worktree was
 * removed or whose merge is done, notes whose PRs and branches are all over, notes older than notes.hideAfterDays
 * (not --keep ones, nor ones holding a live merge), all counted in notes_hidden; long task texts are cut. --full shows all.
 * ledger_drift lists the records that no longer match git or GitHub (see drift.ts), each with what fixes it.
 */
export function cmdStatus(args: string[]): void {
  const a = parse(args, { flags: ["prs", "full"] }, "hwt status [--prs] [--full]");
  const full = !!a.flag.full;
  const main = projectRoot();
  fillCodexSessions(main);
  const live = herdr.terminals();
  const git = isGit(main);
  // Git: the checkouts git knows. Folder: the children the ledger has (they share folders, so git can't list them).
  const wts = git
    ? worktreeList(main)
    : Object.entries(readLedger(main).worktrees).filter(([, w]) => w.state === "active").map(([b, w]) => ({ branch: b, path: w.path }));
  let prs: { number: number; headRefName: string; state: string }[] | null = null;
  if (a.flag.prs && git && has("gh")) {
    const r = run(["gh", "pr", "list", "--state", "all", "--limit", "40", "--json", "number,headRefName,state"], { cwd: main });
    try {
      prs = r.ok ? JSON.parse(r.out) : null;
    } catch {}
  }
  const l = readLedger(main);
  const me = selfId(l);
  const mine = (owner: string | null | undefined) => owns(me, owner);
  const under = (p: string | undefined, d: string) => !!p && (p === d || p.startsWith(d + "/"));
  // Notes carry n, the number hwt note --drop takes, so hiding some doesn't shift them.
  const shown = shownNotes(main, l, { all: full, prs });
  const notes = shown.notes;
  const hiddenCount = shown.hiddenCount;
  const cut = (t: string | undefined) => (full || !t || t.length <= 200 ? t : `${t.slice(0, 200)}… (hwt status --full)`);
  const unacked = myMessages(main, unackedInbox(main), l);
  markShown(main, unacked.map((m) => m.id));
  const drift = ledgerDrift(l, me, { git, main });
  printJson(
    {
      me: me || null,
      // Records that no longer match git or GitHub, each with its fix: handle these first.
      ...(drift.length ? { ledger_drift: drift } : {}),
      mains: Object.entries(l.mains).map(([id, r]) => ({
        id, terminal: r.terminal, session: r.session, path: r.path, claimed: r.claimed,
        live: !!liveTerminal(r), me: id === me,
      })),
      notes,
      // Notes are never deleted for this: over (done) or older than notes.hideAfterDays (old), counted here.
      ...(hiddenCount ? { notes_hidden: hiddenCount, notes_hidden_by: shown.hidden } : {}),
      ...(notes.length > 30 ? { notes_hint: `${notes.length} notes: drop the ones no longer true (hwt note --drop <n>)` } : {}),
      tasks: (l.tasks ?? []).filter((t) => ["queued", "decided", "running"].includes(t.state) && mine(t.owner)),
      // Merge approvals the person handed to this main (hwt line policy): [merge approval] says when they apply.
      ...activeDelegations(l, me),
      // One queue for the repo (merges go one at a time), each item marked with the main that handles it.
      merges: (l.merges ?? [])
        .filter((m) => !["done", "failed"].includes(m.state))
        .map((m) => ({ ...m, owner: ownerOf(l, m.branch), mine: mine(ownerOf(l, m.branch)) })),
      // Who drains the line: the daemon (hwt line daemon) if one runs on this computer, else a main's hwt line run.
      mq_daemon: liveDaemon() ? "running" : "off",
      inbox_unacked: unacked,
      // The latest log entries, one line each (hwt inbox --log has them all).
      log_recent: myMessages(main, logInbox(main), l).slice(-5).map((m) => `${m.at.slice(11, 16)} ${m.text.split("\n")[0]!.slice(0, 140)}`),
      // What working sessions did outside their branches or settled with the person on their screens, newest last.
      ...factsSummary(main, l, me, full ? 1000 : STATUS_FACTS),
      worktrees: wts
        .filter((w) => !git || w.path !== main)
        .map((w) => {
          // A session may have switched its worktree to another branch: the record is found by its path then.
          const r = l.worktrees[w.branch] ?? Object.values(l.worktrees).find((x) => x.state === "active" && x.path === w.path) ?? null;
          const name = git ? basename(w.path) : w.branch;
          const pr = prs?.find((p) => p.headRefName === w.branch);
          const owner = r?.owner ?? null;
          return {
            worktree: name,
            title: r?.title ?? null,
            label: name + (r?.title ? ` (${r.title})` : ""),
            branch: w.branch,
            kind: r?.kind ?? (git ? "worktree" : "folder"),
            path: w.path,
            owner,
            mine: !!r && mine(owner),
            main_of_its_own: !!r?.self_main,
            ledger: r
              ? { terminal: r.terminal, name: r.name, session: r.session, task: cut(r.task), created: r.created, state: r.state, ...(r.hold ? { hold: r.hold, hold_until: r.hold_until ?? null, held_since: heldSince(r), ...talkSinceHoldField(r, live) } : {}), ...(r.done ? { done: r.done } : {}), ...(r.light ? { light: true } : {}) }
              : null,
            // A folder child shares its folder: only its own terminal is its.
            terminals: live
              .filter((t) => (git ? under(t.cwd, w.path) : t.address === r?.terminal))
              .map((t) => ({ address: t.address, agent: t.agent ?? null, status: herdr.statusWord(t) })),
            pr: prs ? (pr ? { number: pr.number, state: pr.state } : null) : null,
          };
        }),
      ledger_only: Object.entries(l.worktrees)
        .filter(([b, w]) => w.state === "active" && !wts.some((x) => x.branch === b || x.path === w.path))
        .map(([b]) => b),
    },
    true,
  );
}

/** How many of the newest facts hwt status shows (--full: all). */
export const STATUS_FACTS = 10;

/** facts_recent (one line each, newest last) and, when some are left out, facts_total with where to read them. */
export function factsSummary(main: string, l: Ledger, me: string, max: number, width = 200): Record<string, unknown> {
  const all = myFacts(main, l, me);
  if (!all.length) return {};
  return {
    facts_recent: all.slice(-max).map((f) => factLine(f, width)),
    ...(all.length > max ? { facts_total: all.length, facts_hint: "hwt fact ls [--grep WORD] [--worktree W] has them all" } : {}),
  };
}

/**
 * hwt wait [--timeout S]: block until this main's inbox has something unacked or a child has news.
 * A wake-up for a message is only a hint (hc replays messages absorbed mid-turn); the inbox decides.
 */
export function cmdWait(args: string[]): void {
  const timeout = args[0] === "--timeout" ? Number(args[1] ?? 1800) : 1800;
  const main = projectRoot();
  mainOnly(main, "wait");
  const end = Date.now() + timeout * 1000;
  while (Date.now() < end) {
    const n = myMessages(main, unackedInbox(main));
    if (n.length) {
      markShown(main, n.map((m) => m.id));
      return printJson({ reason: "inbox", messages: n });
    }
    const left = Math.ceil((end - Date.now()) / 1000);
    const r = herdr.waitChildren(left < 60 ? left + 1 : 60);
    const reason = r?.reason;
    if (reason === "message" || reason === "timeout") continue;
    if (reason === "children") {
      if (Array.isArray(r?.children) && r.children.length === 0) {
        sleepMs(5000);
        continue;
      }
      return printJson(r);
    }
    if (!r) {
      sleepMs(5000);
      continue;
    }
    return printJson(r);
  }
  printJson({ reason: "timeout" });
}

const MAINS_USAGE = "hwt mains [ls] | mains prune [--release] [--dry-run]";

/**
 * hwt mains [ls]: every main session in the ledger, live or not, with what it owns.
 * hwt mains prune: forget mains whose terminal is gone (never this one). A gone main that still owns active
 * worktrees is kept, since they would have no one to report to; --release forgets it anyway and leaves its
 * worktrees, tasks and notes unowned (every main sees them; one takes them with hwt adopt).
 */
export function cmdMains(args: string[]): void {
  const [sub = "ls", ...rest] = args[0]?.startsWith("-") ? ["ls", ...args] : args;
  if (sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
    return void process.stdout.write(`usage: ${MAINS_USAGE}\n`);
  }
  const main = projectRoot();
  const l = readLedger(main);
  const me = selfId(l);
  const rows = Object.entries(l.mains).map(([id, r]) => {
    const owned = Object.entries(l.worktrees).filter(([, w]) => w.state === "active" && w.owner === id).map(([b]) => b);
    return { id, terminal: r.terminal, path: r.path, claimed: r.claimed, live: !!liveTerminal(r), me: id === me, owns: owned };
  });
  if (sub === "ls") return printJson(rows, true);
  if (sub !== "prune") die(`usage: ${MAINS_USAGE}`);
  const a = parse(rest, { flags: ["release", "dry-run"] }, MAINS_USAGE);
  const gone = rows.filter((r) => !r.live && !r.me);
  const drop = gone.filter((r) => a.flag.release || r.owns.length === 0);
  const kept = gone.filter((r) => !drop.includes(r)).map((r) => ({ id: r.id, owns: r.owns }));
  const released = drop.flatMap((r) => r.owns);
  if (!a.flag["dry-run"] && drop.length) {
    const ids = new Set(drop.map((r) => r.id));
    updateLedger(main, (x) => {
      for (const id of ids) delete x.mains[id];
      for (const w of Object.values(x.worktrees)) {
        if (w.owner && ids.has(w.owner)) {
          w.owner = null;
          w.self_main = false;
        }
      }
      for (const t of x.tasks ?? []) if (t.owner && ids.has(t.owner)) t.owner = null;
      for (const n of x.notes) if (n.owner && ids.has(n.owner)) n.owner = null;
    });
  }
  printJson(
    { pruned: drop.map((r) => r.id), released, kept_owning_worktrees: kept, dry_run: !!a.flag["dry-run"] },
    true,
  );
}

/**
 * hwt sync: compare the ledger with GitHub now (the line daemon does it every 10 minutes): running tasks whose PR
 * was merged outside the line are done; closed PRs and merged open worktrees are marked for ledger_drift.
 */
export function cmdSync(args: string[]): void {
  parse(args, {}, "hwt sync");
  const main = projectRoot();
  if (!isGit(main)) die("hwt sync compares a git repo with GitHub");
  const r = syncGitHub(main, { force: true });
  const l = readLedger(main);
  printJson({ ...r, ledger_drift: ledgerDrift(l, selfId(l), { git: true, main }) }, true);
}

/**
 * A held worktree: the turns the person had with its session since the hold (the latest hwt hold's mark, else
 * cleanup's "still talking" one), and whether it works now. The hold's reason was written when it was set; this says
 * whether there was talk since. Left out when it can't be told (no mark, no live agent, a restarted session).
 */
function talkSinceHoldField(r: WorktreeRecord, live: Terminal[]): { talk_since_hold?: { turns: number; working?: true } } {
  const t = live.find((x) => herdr.isLive(x) && herdr.isAgent(x) && herdr.inDir(x, r.path)) ?? null;
  const n = turnsSinceHeld(r.hold_mark ?? r.hold_talk, t);
  if (n === null) return {};
  return { talk_since_hold: { turns: n, ...(herdr.statusWord(t!) === "working" ? { working: true as const } : {}) } };
}
