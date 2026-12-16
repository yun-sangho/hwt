// hwt task … (ledger.tasks) and hwt line … (ledger.merges)
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { parse } from "../args.ts";
import { langFor } from "../config.ts";
import { currentBranch, samePath, toplevel, touchedPaths } from "../git.ts";
import { childKey, isGit, projectRoot } from "../project.ts";
import * as herdr from "../herdr.ts";
import { appendInbox, readLedger, updateLedger, type MergeState } from "../ledger.ts";
import { messages, personReasons } from "../messages.ts";
import { basename, die, freshId, inboxId, lines, pidAlive, printJson, shortId, stamp } from "../util.ts";
import { tell } from "./session.ts";
import { followBranch } from "../session.ts";
import { removeWorktree } from "./worktree.ts";
import {
  approvalHolds, blockedBy, checkList, IN_FLIGHT, leaseLive, move, mqChecks, nextSeq, OPEN, openPrFor, ordered, prHeadBranch, previewQueue, runQueue, STATES, uniqueId, WAITING, type PreviewEntry,
} from "../mq.ts";
import type { Merge } from "../ledger.ts";
import { actsAsMain, mainOnly, ownerOf, owns, selfId } from "../session.ts";
import { showMerge } from "../show.ts";
import { daemonLog, installService, liveDaemon, runDaemon, runWorker, serviceInstalled, uninstallService } from "../daemon.ts";
import { knownRepos } from "../repos.ts";

// ---- Tasks ------------------------------------------------------------------------------
// Anyone may add (the person via a main session, or a working session that found more work); a task belongs
// to the main that added it, or to the proposing worktree's main. Only that main decides (now / later /
// after:<branch>) and starts it (hwt new --task-id). `ls` shows this main's tasks; overlaps are checked against
// every running worktree, whichever main it belongs to.

const TASK_USAGE = "hwt task add|ls [--all] [--every-main]|decide|done|drop";

export function cmdTask(args: string[]): void {
  const [sub = "ls", ...rest] = args;
  switch (sub) {
    case "--help":
    case "-h":
      return void process.stdout.write(`usage: ${TASK_USAGE}\n`);
    case "add": {
      const a = parse(rest, { opts: ["touches", "detail"] }, "hwt task add <title> [--touches p1,p2] [--detail TEXT]");
      const main = projectRoot();
      const title = a.pos.join(" ");
      if (!title) die("usage: hwt task add <title> [--touches p1,p2] [--detail TEXT]");
      const touches = a.opt.touches ?? "";
      let id = "";
      const asMain = actsAsMain(main);
      const from = asMain ? "user" : childKey(main) || currentBranch();
      updateLedger(main, (l) => {
        id = freshId("T", l.tasks ?? []);
        const owner = (asMain ? selfId(l) : ownerOf(l, from)) || null;
        l.tasks = [
          ...(l.tasks ?? []),
          {
            id, title, detail: a.opt.detail ?? "", touches: touches.split(",").filter(Boolean), from, owner, added: stamp(),
            state: "queued", decision: null, why: null, branch: null,
          },
        ];
      });
      // From a working session: also put it in front of the main session.
      if (from !== "user") tell(messages(langFor(main)).taskProposal(id, title, touches));
      return printJson({ task: id, from, state: "queued" });
    }
    case "ls": {
      const main = projectRoot();
      const all = rest.includes("--all");
      const everyone = rest.includes("--every-main");
      const l = readLedger(main);
      const me = selfId(l);
      // Overlaps come from git (what each worktree changed).
      const active = Object.entries(l.worktrees)
        .filter(([, w]) => w.state === "active" && existsSync(w.path))
        .flatMap(([b, w]) => touchedPaths(w.path, main).map((path) => ({ branch: b, path })));
      return printJson(
        (l.tasks ?? [])
          .filter((t) => all || ["queued", "decided", "running"].includes(t.state))
          .filter((t) => everyone || owns(me, t.owner))
          .map((t) => ({
            ...t,
            overlaps: [...new Set(t.touches.flatMap((p) => active.filter((x) => x.path.startsWith(p)).map((x) => x.branch)))],
          })),
        true,
      );
    }
    case "decide": {
      const a = parse(rest, { opts: ["why"] }, "hwt task decide <id> now|later|after:<branch> --why TEXT");
      const main = projectRoot();
      const [id, d] = a.pos;
      if (!id || !d) die("usage: hwt task decide <id> now|later|after:<branch> --why TEXT");
      if (!(d === "now" || d === "later" || d.startsWith("after:"))) die("decision is now, later or after:<branch>");
      const l = updateLedger(main, (l) => {
        for (const t of l.tasks ?? []) {
          if (t.id === id) Object.assign(t, { state: "decided", decision: d, why: a.opt.why ?? "", decided: stamp() });
        }
      });
      if (!l.tasks?.some((t) => t.id === id)) die(`no task ${id}`);
      return printJson({ decided: id, decision: d });
    }
    case "done":
    case "drop": {
      const a = parse(rest, { opts: ["why"] }, `hwt task ${sub} <id> [--why TEXT]`);
      const main = projectRoot();
      const id = a.pos[0] ?? die(`usage: hwt task ${sub} <id> [--why TEXT]`);
      const known = updateLedger(main, (l) => {
        for (const t of l.tasks ?? []) {
          if (t.id === id) {
            Object.assign(t, { state: sub === "drop" ? "dropped" : "done", closed: stamp() });
            if (a.opt.why) t.why = a.opt.why;
          }
        }
      }).tasks?.some((t) => t.id === id);
      if (!known) die(`no task ${id}`);
      return;
    }
    default:
      die(`usage: ${TASK_USAGE}`);
  }
}

// ---- Merge line --------------------------------------------------------------------------
// The line itself (order, states, checks, plan, runner) is in mq.ts. Working sessions ask (`hwt line add`) and
// stay up for fixes; a main runs `hwt line run`, which merges one item at a time for the repo, whichever main
// owns it, and takes each through the deploy check and cleanup before the next.

const MQ_USAGE = `hwt line add [--pr N] [--after b1,b2] [--priority N] [TEXT]
       line ls [--all] | next | log <id> | show <id|pr|branch>
       line run [--watch] [--interval S] [--timeout S] [--dry-run]
       line daemon [--interval S] [--once] | daemon status | daemon install [--interval S] | daemon uninstall
       line approve <id>... | --all-waiting [--why T] | return <id> <what to fix> | edit <id> [--verify C]... [--post-deploy C]... | drop <id> [--why T] | prio <id> <n> | set <id> <state> [--why T] [--force]`;

/** Find item <id>, change it under the ledger lock, or die when there is none. */
/**
 * How a merge-line runner (hwt line run, or the daemon's worker) removes a merged worktree. The runner already kept
 * any worktree whose session is open and not stopped (keepSession), so what reaches here closes its stopped sessions too.
 */
function removeMerged(main: string): (branch: string) => void {
  return (branch) => void removeWorktree(main, branch, { deleteBranch: true, killAgents: true });
}

function withItem(main: string, id: string, change: (m: Merge) => void): Merge {
  let found: Merge | undefined;
  updateLedger(main, (l) => {
    found = (l.merges ?? []).find((m) => m.id === id);
    if (found) change(found);
  });
  return found ?? die(`no merge request ${id}`);
}

export function cmdMq(args: string[]): void | Promise<void> {
  const [sub = "ls", ...rest] = args;
  const help = [sub, ...rest].some((x) => x === "--help" || x === "-h");
  if (sub === "daemon" && !help) return cmdDaemon(rest);
  if (!help) projectRoot(); // outside a git repo: stops with NOT_GIT
  switch (sub) {
    case "--help":
    case "-h":
      return void process.stdout.write(`usage: ${MQ_USAGE}\n`);
    case "add": {
      const a = parse(rest, { opts: ["pr", "after", "priority", "post-deploy"] }, "hwt line add [--pr N] [--after b1,b2] [--priority N] [--post-deploy CHECK]... [TEXT]");
      const main = projectRoot();
      const text = a.pos.join(" ");
      const given = a.opt.pr ? Number(a.opt.pr) : null;
      if (a.opt.pr && !Number.isInteger(given)) die(`--pr needs a number: ${a.opt.pr}`);
      const priority = a.opt.priority !== undefined ? Number(a.opt.priority) : undefined;
      if (priority !== undefined && !Number.isInteger(priority)) die(`--priority needs a whole number: ${a.opt.priority}`);
      const here = toplevel();
      if (!here || samePath(here, main)) die("line add runs in the working worktree (it lines up that branch)");
      followBranch(main);
      const b = currentBranch();
      const pr = given ?? (b ? openPrFor(main, b) : null);
      const prBranch = given === null ? null : prHeadBranch(main, given);
      if (prBranch && prBranch !== b) {
        die(`PR #${pr} is from ${prBranch}, but this worktree is on ${b}: line add queues this worktree's own PR. Run it in ${prBranch}'s worktree`);
      }
      const initialId = shortId("M");
      let id = initialId;
      let kept: number | undefined;
      let again = false;
      let already: MergeState | undefined;
      updateLedger(main, (l) => {
        const merges = l.merges ?? [];
        const flying = merges.find((m) => m.branch === b && IN_FLIGHT.includes(m.state));
        if (flying) die(`${b} is ${flying.state} (${flying.id}); wait for it`);
        // Still in line: the runner reads the PR's head every pass, so pushed commits need no new request. The
        // item stays as it is (place, approval, history); only what this call names changes.
        const inLine = merges.find((m) => m.branch === b && WAITING.includes(m.state));
        if (inLine) {
          id = inLine.id;
          already = inLine.state;
          if (text) inLine.note = text;
          if (pr !== null && inLine.pr !== pr) inLine.pr = pr;
          if (priority !== undefined) inLine.priority = priority;
          if (a.opt.after) inLine.after = a.opt.after.split(",").filter(Boolean);
          const post = lines(a.opt["post-deploy"]);
          if (post) {
            if (post.length) inLine.post_deploy = post;
            else delete inLine.post_deploy;
          }
          const w = l.worktrees[b];
          if (w && inLine.pr) w.pr = inLine.pr;
          return;
        }
        id = uniqueId(initialId, merges.map((m) => m.id));
        // A branch queued again (after a return or failure) keeps its place in line, and replaces the old request.
        const old = merges.filter((m) => m.branch === b && [...WAITING, "returned", "failed"].includes(m.state));
        kept = old.map((m) => m.seq).find((x) => x !== undefined);
        again = old.length > 0;
        const prev = old[0];
        // The main's criteria come from the worktree (hwt new --verify) or its task; the working session only adds.
        const w = l.worktrees[b];
        const verify = w?.verify ?? (l.tasks ?? []).find((t) => t.branch === b && t.verify?.length)?.verify ?? prev?.verify;
        const post = lines(a.opt["post-deploy"]) ?? prev?.post_deploy;
        const item: Merge = {
          id, branch: b, pr, path: here, from: herdr.myTerminal(), note: text, requested: stamp(), state: "queued", why: null,
          seq: kept ?? nextSeq(l),
          priority: priority ?? prev?.priority ?? 0,
          after: a.opt.after ? a.opt.after.split(",").filter(Boolean) : (prev?.after ?? []),
          updates: 0,
          ...(verify?.length ? { verify } : {}),
          ...(post?.length ? { post_deploy: post } : {}),
          // An approval comes along when it says what it approved: the runner asks again if the change is not that one.
          ...(prev?.approved && prev.approved_patch
            ? { approved: prev.approved, approved_why: prev.approved_why ?? "", approved_patch: prev.approved_patch }
            : {}),
          history: [{ at: stamp(), from: null, to: "queued", by: herdr.myTerminal() || b, why: old.length ? `again (was ${old.map((m) => m.id).join(", ")})` : null }],
        };
        for (const m of old) move(m, "dropped", b, `replaced by ${id}`, true);
        l.merges = [...merges, item];
        if (w && pr) w.pr = pr;
      });
      // The sidebar shows the PR: its space becomes "pr-<n> <title>".
      if (pr) {
        const w = readLedger(main).worktrees[b];
        for (const s of herdr.spacesIn(here)) herdr.renameSpace(s, herdr.spaceName(w?.title || basename(here), pr));
      }
      if (already) {
        const queued = (readLedger(main).merges ?? []).find((m) => m.id === id);
        return printJson({
          merge: id, branch: b, state: already, already_in_line: true,
          ...(queued && checkList(queued) ? { after_deploy: checkList(queued) } : {}),
          note: "already in line: the line reads the PR's latest pushed commits on every pass; to change it, commit and push (no line add, no line drop)",
          next: "end your turn: don't wait for or poll CI, the merge or the deploy; the line messages you if there is something to fix",
        });
      }
      // A log entry: the runner takes it from the line. The main hears of it, marked as needing nothing, only when
      // the branch first joins the line; queuing it again (after a return, a failure, or while it still waits)
      // stays in hwt inbox --log. A branch queued after its earlier merge is done joins the line anew.
      tell(`${messages(langFor(main)).tags.mergeRequest} ${id} ${b}${pr ? ` PR #${pr}` : ""}${text ? ` — ${text}` : ""}`, { wake: false, logOnly: again });
      const queued = (readLedger(main).merges ?? []).find((m) => m.id === id);
      return printJson({
        merge: id, branch: b, state: "queued", place_kept: kept !== undefined,
        ...(queued && checkList(queued) ? { after_deploy: checkList(queued) } : {}),
        runner: liveDaemon() ? "daemon" : "main (hwt line run)",
        next: "end your turn: don't wait for or poll CI, the merge or the deploy; the line messages you if there is something to fix",
      });
    }
    case "ls": {
      const main = projectRoot();
      const all = rest[0] === "--all";
      const l = readLedger(main);
      const me = selfId(l);
      const items = ordered(l)
        .filter((m) => all || OPEN.includes(m.state))
        .map((m, i) => {
          const owner = ownerOf(l, m.branch);
          const { history, ...rest } = m;
          return {
            place: WAITING.includes(m.state) ? i + 1 : null,
            ...rest, owner, mine: owns(me, owner), blocked_by: blockedBy(l, m), events: history?.length ?? 0,
            title: l.worktrees[m.branch]?.title ?? "",
            checks: mqChecks(main, m, l),
          };
        });
      return printJson(items, true);
    }
    case "next": {
      // What `line run` would do next for this main, without doing it.
      const main = projectRoot();
      const l = readLedger(main);
      const me = selfId(l);
      const lease = leaseLive(l.mq?.lease) ? l.mq!.lease : null;
      const busy = ordered(l).find((m) => IN_FLIGHT.includes(m.state));
      let planned: PreviewEntry | undefined;
      for (const item of previewQueue(main, l)) {
        if (item.state !== "queued" && item.state !== "updating") continue;
        if (!owns(me, ownerOf(l, item.branch))) continue;
        planned ??= item;
        if (item.step.act === "wait" || item.step.act === "blocked") continue;
        planned = item;
        break;
      }
      const next = l.merges?.find((m) => m.id === planned?.id);
      const checks = planned?.checks;
      return printJson(
        {
          ...(busy ? { busy } : {}),
          next: next && planned && checks
            ? { ...next, checks, plan: planned.step, may_merge: approvalHolds(next, checks) }
            : null,
          waiting_user: ordered(l)
            .filter((m) => m.state === "waiting_user" && owns(me, ownerOf(l, m.branch)))
            .map((m) => ({ id: m.id, branch: m.branch, why: m.why ?? mqChecks(main, m, l).approval_why.join("; ") })),
          runner: lease,
        },
        true,
      );
    }
    case "run": {
      const a = parse(rest, { opts: ["interval", "timeout"], flags: ["watch", "dry-run"] }, "hwt line run [--watch] [--interval S] [--timeout S] [--dry-run]");
      const main = projectRoot();
      if (!a.flag["dry-run"] && !actsAsMain(main)) die("line run is a main session's (a working session asks with hwt line add)");
      const by = selfId(readLedger(main)) || "runner";
      const d = liveDaemon();
      if (d && !a.flag["dry-run"]) process.stderr.write(`hwt: note: the merge-line daemon is running (pid ${d.pid}); it drains this line too\n`);
      const report = runQueue(main, {
        watch: !!a.flag.watch,
        interval: Number(a.opt.interval ?? 30),
        timeout: Number(a.opt.timeout ?? 3600),
        dryRun: !!a.flag["dry-run"],
        by,
        remove: removeMerged(main),
      });
      return printJson(report, true);
    }
    case "show": {
      // One word for where a merge stands (and one line on what it waits for), checked against GitHub.
      const main = projectRoot();
      const ref = rest[0] ?? die("usage: hwt line show <id|pr|branch>");
      return printJson(showMerge(main, readLedger(main), ref) ?? die(`no merge request or PR for ${ref}`));
    }
    case "log": {
      const main = projectRoot();
      const id = rest[0] ?? die("usage: hwt line log <id>");
      const m = (readLedger(main).merges ?? []).find((x) => x.id === id) ?? die(`no merge request ${id}`);
      return printJson({ id: m.id, branch: m.branch, pr: m.pr, state: m.state, history: m.history ?? [] }, true);
    }
    case "approve": {
      // The main's yes for the change as it is (its patch id). A change under mergeApproval (or a --ask-merge note)
      // needs the person's yes first: --why carries it. hwt can't check that the person said it; the main asks.
      const usage = "hwt line approve <id>... | --all-waiting [--why TEXT]";
      const a = parse(rest, { opts: ["why"], flags: ["all-waiting"] }, usage);
      const main = projectRoot();
      const l = readLedger(main);
      const me = selfId(l);
      const by = me || "user";
      const mm = messages(langFor(main));
      // --all-waiting: every item of mine the person was asked about and hasn't answered yet.
      const ids = a.flag["all-waiting"]
        ? (l.merges ?? []).filter((m) => m.state === "waiting_user" && !m.approved && owns(me, ownerOf(l, m.branch))).map((m) => m.id)
        : [...new Set(a.pos)];
      if (!a.flag["all-waiting"] && !ids.length) die(`usage: ${usage}`);
      if (a.flag["all-waiting"] && a.pos.length) die(`give ids or --all-waiting, not both; usage: ${usage}`);
      type Result = { id: string; branch?: string; state?: MergeState; approved?: true; person?: string; error?: string };
      const results: Result[] = ids.map((id) => {
        const before = (l.merges ?? []).find((m) => m.id === id);
        if (!before) return { id, error: `no merge request ${id}` };
        if (!OPEN.includes(before.state)) return { id, branch: before.branch, state: before.state, error: `not open (${before.state})` };
        // The approval is for the change the main was asked about (or, approved ahead, the change as it is now).
        const asked = before.state === "waiting_user" && before.asked_patch;
        const now = asked ? null : mqChecks(main, before, l);
        const patch = asked || now!.patch;
        const person = personReasons(asked ? (before.ask_reasons ?? []) : now!.approval_reasons);
        if (person.length && !a.opt.why) return { id, branch: before.branch, state: before.state, error: mm.askPersonFirst(id, person) };
        const item = withItem(main, id, (m) => {
          const why = a.opt.why ?? "";
          Object.assign(m, { approved: stamp(), approved_why: why });
          if (patch) m.approved_patch = patch;
          else delete m.approved_patch;
          if (m.state === "waiting_user") move(m, "queued", by, `approved${why ? `: ${why}` : ""}`);
        });
        return { id, branch: item.branch, state: item.state, approved: true, ...(person.length ? { person: `mergeApproval: recorded as the person's yes (${a.opt.why})` } : {}) };
      });
      // One id as before: an unknown one is an error.
      if (!a.flag["all-waiting"] && ids.length === 1 && results[0]!.error) die(results[0]!.error);
      const one = ids.length === 1 && results[0]!.approved ? { approved: results[0]!.id, branch: results[0]!.branch, state: results[0]!.state } : {};
      // The main goes on with its work: the runner merges, and the result comes to it as a message.
      printJson({
        ...one,
        results,
        approved_count: results.filter((r) => r.approved).length,
        runner: liveDaemon() ? "daemon" : "none: run hwt line run --watch in the background",
        next: "don't wait or poll for the merge; [merged], [deploy failed] or [merge returned] comes to you",
      });
      if (results.some((r) => r.error)) process.exitCode = 1;
      return;
    }
    case "return": {
      // The main sends a PR in line back to its working session with what to fix: [merge returned], as the line does.
      const usage = "hwt line return <id> <what to fix>";
      const main = projectRoot();
      if (!actsAsMain(main)) die("line return is a main session's");
      const [id, ...why] = rest;
      const text = why.join(" ").trim();
      if (!id || !text) die(`usage: ${usage}`);
      const mm = messages(langFor(main));
      const item = withItem(main, id, (m) => {
        if (!WAITING.includes(m.state)) die(`${id} is ${m.state}: only an item in line (${WAITING.join(", ")}) goes back`);
        move(m, "returned", selfId(readLedger(main)) || "user", text);
      });
      const msg = `${mm.tags.returned} ${item.id} ${item.branch}: ${text}. ${mm.requeue}`;
      const agent = herdr.agentIn(item.path)?.address;
      const delivered = !!agent && herdr.send(agent, msg);
      // Also in the worktree's own log (hwt inbox --log there), for a session that wasn't live.
      appendInbox(main, { id: inboxId(), at: stamp(), from: "", name: "", branch: item.branch, path: item.path, session: "", wake: false, worktree: true, text: msg });
      return printJson({
        id: item.id, branch: item.branch, state: item.state, delivered,
        ...(delivered ? {} : { note: `no live session in ${basename(item.path)}: reopen it (hwt new ${item.branch} --resume-from <session>) or hwt send it later` }),
      });
    }
    case "release":
    case "problem":
      // Skills installed before 4b still answer a [post-deploy check] that no longer comes.
      return die(`hwt line ${sub} is gone: the line no longer waits for post-deploy checks; they were listed to the main in [merged]`);
    case "edit": {
      // The main changes what is checked after the deploy (say while approving): the lists are replaced.
      const a = parse(rest, { opts: ["verify", "post-deploy"] }, "hwt line edit <id> [--verify CHECK]... [--post-deploy CHECK]...");
      const main = projectRoot();
      if (!actsAsMain(main)) die("line edit is a main session's (a working session adds checks with line add --post-deploy)");
      const id = a.pos[0] ?? die("usage: hwt line edit <id> [--verify CHECK]... [--post-deploy CHECK]...");
      const item = withItem(main, id, (m) => {
        if (a.opt.verify !== undefined) m.verify = lines(a.opt.verify)!;
        if (a.opt["post-deploy"] !== undefined) m.post_deploy = lines(a.opt["post-deploy"])!;
      });
      return printJson({ id, branch: item.branch, verify: item.verify ?? [], post_deploy: item.post_deploy ?? [] });
    }
    case "drop": {
      const a = parse(rest, { opts: ["why"] }, "hwt line drop <id> [--why TEXT]");
      const main = projectRoot();
      const id = a.pos[0] ?? die("usage: hwt line drop <id> [--why TEXT]");
      withItem(main, id, (m) => move(m, "dropped", selfId(readLedger(main)) || "user", a.opt.why ?? null));
      return;
    }
    case "prio": {
      const [id, n] = rest;
      if (!id || n === undefined || !Number.isInteger(Number(n))) die("usage: hwt line prio <id> <whole number> (higher goes first)");
      withItem(projectRoot(), id, (m) => {
        m.priority = Number(n);
      });
      return;
    }
    case "set": {
      const a = parse(rest, { opts: ["why"], flags: ["force"] }, "hwt line set <id> <state> [--why TEXT] [--force]");
      const main = projectRoot();
      const [id, st] = a.pos;
      if (!id || !st) die("usage: hwt line set <id> <state> [--why TEXT] [--force]");
      if (!STATES.includes(st as MergeState)) die(`state: ${STATES.join("|")}`);
      const by = selfId(readLedger(main)) || "user";
      withItem(main, id, (m) => move(m, st as MergeState, by, a.opt.why ?? null, !!a.flag.force));
      return;
    }
    default:
      die(`usage: ${MQ_USAGE}`);
  }
}

// ---- Daemon -------------------------------------------------------------------------------
// One process per computer for every repo's queue (daemon.ts). Not tied to a main: it starts anywhere.

/** Deploy checks running now (or cut off: they run again from the start on the line's next pass). */
function runningChecks(merges: Merge[]) {
  return merges.filter((m) => m.state === "verifying" && m.deploy_check).map((m) => {
    const c = m.deploy_check!;
    const started = Date.parse(c.since);
    const alive = c.host !== hostname() || pidAlive(c.pid);
    return {
      id: m.id, branch: m.branch, pr: m.pr, kind: c.kind, since: c.since,
      running_s: Number.isFinite(started) ? Math.round((Date.now() - started) / 1000) : null, timeout_s: c.timeout,
      ...(alive ? { pid: c.pid } : { cut_off: "its runner is gone; the next pass checks it again" }),
    };
  });
}

const DAEMON_USAGE = "hwt line daemon [--interval S] [--once] | daemon status | daemon install [--interval S] | daemon uninstall";

function cmdDaemon(args: string[]): void | Promise<void> {
  const [sub, ...rest] = args[0] && !args[0].startsWith("-") ? args : ["run", ...args];
  const interval = (a: ReturnType<typeof parse>) => {
    const n = Number(a.opt.interval ?? 60);
    if (!Number.isFinite(n) || n < 5) die(`--interval needs seconds (5 or more): ${a.opt.interval}`);
    return n;
  };
  switch (sub) {
    case "run": {
      const a = parse(rest, { opts: ["interval"], flags: ["once"] }, DAEMON_USAGE);
      return runDaemon({ interval: interval(a), once: !!a.flag.once });
    }
    case "worker": {
      // Started by the daemon, one per repo with work: one pass over that repo's queue.
      const main = rest[0];
      if (!main) die("usage: hwt line daemon worker <repo>");
      return runWorker(main, removeMerged(main));
    }
    case "status": {
      const d = liveDaemon();
      const repos = knownRepos().map((repo) => {
        if (!existsSync(repo) || !isGit(repo)) return { repo, gone: true };
        try {
          const l = readLedger(repo);
          const open = (l.merges ?? []).filter((m) => OPEN.includes(m.state));
          const worker = d?.workers?.[repo] ?? null;
          const lease = l.mq?.lease;
          return {
            repo, open: open.length, waiting_user: open.filter((m) => m.state === "waiting_user" && !m.approved).length,
            worker,
            // A runner other than the daemon's worker (a main's hwt line run) has this queue.
            ...(leaseLive(lease) && lease.pid !== worker?.pid ? { runner: `${lease.holder} (pid ${lease.pid})` } : {}),
            deploy_checks: runningChecks(l.merges ?? []),
          };
        } catch (e) {
          return { repo, error: (e as Error).message };
        }
      });
      return printJson({
        running: !!d, pid: d?.pid ?? null, host: d?.host ?? null, since: d?.since ?? null,
        last_round: d ? new Date(d.beat).toISOString() : null, interval: d?.interval ?? null,
        service: process.platform === "darwin" ? serviceInstalled() : null, log: process.platform === "darwin" ? daemonLog() : null,
        repos,
      }, true);
    }
    case "install": {
      const a = parse(rest, { opts: ["interval"] }, DAEMON_USAGE);
      return printJson(installService(interval(a)));
    }
    case "uninstall":
      return printJson(uninstallService());
    default:
      die(`usage: ${DAEMON_USAGE}`);
  }
}
