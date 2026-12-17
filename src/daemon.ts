// The merge-line daemon: one process per computer that keeps every repo's merge line moving.
//
//   repos     every git repo whose ledger hwt wrote is remembered in ~/.local/state/hwt/repos.json; the daemon
//             looks at those, skips ones that are gone, and forgets them.
//   workers   each round, a repo with work in its queue (queued, updating, approved, in flight) gets a worker: a
//             process of its own (`hwt line daemon worker <repo>`) that makes one runQueue pass with the same plan,
//             approvals and notifications as `hwt line run`. Repos don't wait for each other: one repo's long deploy
//             check or verify script holds only its own worker. A repo whose worker still runs gets no second one
//             (its order, one merge at a time with a deploy check, is runQueue's under the repo's lease), and
//             one whose lease another live runner holds (a main running `hwt line run --watch`) is left to it.
//   restart   a worker cut off mid-check (the daemon restarted) leaves its item verifying; the next worker checks
//             it again from the start.
//   one only  ~/.local/state/hwt/mq-daemon.json names the live daemon; a second one exits.
//   service   `hwt line daemon install` keeps it running with launchd (macOS); anywhere, it runs in a terminal.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { isGit } from "./project.ts";
import { readLedger, stateDir, type Ledger } from "./ledger.ts";
import { syncGitHub } from "./drift.ts";
import { IN_FLIGHT, leaseLive, runQueue, type RunReport } from "./mq.ts";
import { die, pidAlive, run, shellWords, stamp, type RunResult } from "./util.ts";
import { selfCommand } from "./messages.ts";
import { forgetRepos, knownRepos, readJson, stateHome, writeJson } from "./repos.ts";

const daemonFile = () => join(stateHome(), "mq-daemon.json");


// ---- The one daemon -----------------------------------------------------------------------

export interface DaemonInfo {
  pid: number;
  host: string;
  since: string;
  /** Last time it started a round (ms). */
  beat: number;
  interval: number;
  /** Repo → its worker running now. */
  workers?: Record<string, { pid: number; since: string }>;
}

/** The running daemon, or null. One on another host (a shared home) counts while it beats. */
export function liveDaemon(): DaemonInfo | null {
  const d = readJson<DaemonInfo | null>(daemonFile(), null);
  if (!d || typeof d.pid !== "number") return null;
  if (d.host === hostname()) return pidAlive(d.pid) ? d : null;
  return Date.now() - d.beat < Math.max(3 * d.interval * 1000, 10 * 60_000) ? d : null;
}

/** Work the daemon would do in this repo now. waiting_user without approval waits for its main. */
export function hasWork(l: Ledger): boolean {
  return (l.merges ?? []).some(
    (x) => IN_FLIGHT.includes(x.state) || x.state === "queued" || x.state === "updating" || (x.state === "waiting_user" && !!x.approved),
  );
}

export interface DaemonOptions {
  interval: number;
  once: boolean;
}

const log = (line: string) => process.stderr.write(`${stamp()} ${line}\n`);

/** This hwt, to start a worker with: the same binary (or bun and the same script) as the daemon. */
function workerArgv(main: string): string[] {
  const self = /\/bun(-\w+)?$/.test(process.execPath) ? [process.execPath, process.argv[1]!] : [process.execPath];
  return [...self, "line", "daemon", "worker", main];
}

interface Worker {
  pid: number;
  since: string;
  exited: Promise<unknown>;
}

/** The workers this daemon started that still run, per repo. */
const workers = new Map<string, Worker>();

function spawnWorker(main: string, onExit: () => void): Worker {
  const p = Bun.spawn({ cmd: workerArgv(main), cwd: main, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const w: Worker = {
    pid: p.pid,
    since: stamp(),
    exited: p.exited.then((code) => {
      workers.delete(main);
      if (code) log(`${main}: worker ${p.pid} exited ${code}`);
      onExit();
    }),
  };
  workers.set(main, w);
  return w;
}

/**
 * One round over every known repo: sync, then a worker for each repo with work and none running. Returns what it
 * did, per repo. onExit: a worker ended.
 */
export function daemonRound(onExit: () => void = () => {}): { repo: string; worker?: number; skipped?: string; error?: string }[] {
  const out: ReturnType<typeof daemonRound> = [];
  const gone: string[] = [];
  for (const main of knownRepos()) {
    if (!existsSync(main) || !isGit(main)) {
      gone.push(main);
      continue;
    }
    try {
      // Every 10 minutes: close tasks whose PR merged outside the line, mark closed PRs and open worktrees whose PR
      // merged (hwt sync).
      const s = syncGitHub(main);
      if (s.tasks_done.length + s.prs_closed.length + s.worktrees_merged.length) {
        log(`${main}: sync ${JSON.stringify({ tasks_done: s.tasks_done, prs_closed: s.prs_closed, worktrees_merged: s.worktrees_merged })}`);
      }
      const busy = workers.get(main);
      if (busy) {
        out.push({ repo: main, skipped: `its worker (pid ${busy.pid}, since ${busy.since}) is still running` });
        continue;
      }
      if (!hasWork(readLedger(main))) continue;
      if (leaseLive(readLedger(main).mq?.lease)) {
        out.push({ repo: main, skipped: "another runner holds the line" });
        continue;
      }
      out.push({ repo: main, worker: spawnWorker(main, onExit).pid });
    } catch (e) {
      out.push({ repo: main, error: (e as Error).message });
    }
  }
  forgetRepos(gone);
  return out;
}

/**
 * A worker: one pass over <main>'s queue, logged like the daemon. A runner that holds the line already (a main's
 * hwt line run that started meanwhile) keeps it.
 */
export function runWorker(main: string, remove: (branch: string) => void): void {
  const lease = readLedger(main).mq?.lease;
  if (leaseLive(lease)) {
    log(`${main}: another runner holds the line (${lease.holder}, pid ${lease.pid}); left to it`);
    return;
  }
  const r = runQueue(main, { watch: false, interval: 60, timeout: 0, dryRun: false, by: `daemon@${hostname()}`, remove });
  for (const e of r.events) log(`${main}: ${e.id} ${e.branch} ${e.from} → ${e.to}${e.why ? ` (${e.why})` : ""}`);
  logWaits(main, r.waiting);
}

/**
 * Why each item still waits (or is blocked), in the log only when it changed since the round before: the last
 * reasons logged are kept in the repo's state dir (mq-waits.json), so a long wait is one line, not one per round.
 */
function logWaits(main: string, waiting: RunReport["waiting"]): void {
  const f = join(stateDir(main), "mq-waits.json");
  const before = readJson<Record<string, string>>(f, {});
  const { now, lines } = waitChanges(before, waiting);
  for (const x of lines) log(`${main}: ${x}`);
  if (JSON.stringify(now) !== JSON.stringify(before)) writeJson(f, now);
}

/** The wait and blocked reasons of this round (now), and the log lines for those not the same as the round before. */
export function waitChanges(before: Record<string, string>, waiting: RunReport["waiting"]): { now: Record<string, string>; lines: string[] } {
  const now: Record<string, string> = {};
  const lines: string[] = [];
  for (const w of waiting) {
    if (w.step.act !== "wait" && w.step.act !== "blocked") continue;
    const why = `${w.step.act === "wait" ? "waits" : "blocked"}: ${w.step.why}`;
    now[w.id] = why;
    if (before[w.id] !== why) lines.push(`${w.id} ${w.branch} ${w.state} ${why}`);
  }
  return { now, lines };
}

/**
 * Run until killed (or one round with once, waiting for its workers). It doesn't trap signals: a worker cut off
 * mid-merge (launchd stops the daemon's process group with it) is picked up again from its item's state
 * (merging/verifying/cleaning) by the next worker.
 */
export async function runDaemon(o: DaemonOptions): Promise<void> {
  const other = liveDaemon();
  if (other && other.pid !== process.pid) {
    log(`another merge-line daemon is running (pid ${other.pid} on ${other.host}, since ${other.since}); exiting`);
    return;
  }
  const me: DaemonInfo = { pid: process.pid, host: hostname(), since: stamp(), beat: Date.now(), interval: o.interval };
  const ours = () => {
    const cur = readJson<DaemonInfo | null>(daemonFile(), null);
    return !cur || (cur.pid === me.pid && cur.host === me.host);
  };
  const save = (first = false) => {
    if (!first && !ours()) return;
    me.workers = Object.fromEntries([...workers].map(([repo, w]) => [repo, { pid: w.pid, since: w.since }]));
    writeJson(daemonFile(), me);
  };
  // Past liveDaemon, the file is ours to take: what it names (a daemon that died without clearing it) is gone.
  save(true);
  log(`merge-line daemon up (pid ${me.pid}, every ${o.interval}s, ${knownRepos().length} repos)`);
  try {
    for (;;) {
      if (!ours()) {
        log(`another daemon took over (pid ${readJson<DaemonInfo | null>(daemonFile(), null)?.pid}); exiting`);
        return;
      }
      me.beat = Date.now();
      for (const r of daemonRound(save)) {
        if (r.error) log(`${r.repo}: ${r.error}`);
      }
      save();
      if (o.once) {
        await Promise.all([...workers.values()].map((w) => w.exited));
        return;
      }
      await Bun.sleep(o.interval * 1000);
    }
  } finally {
    if (ours()) rmSync(daemonFile(), { force: true });
  }
}

// ---- launchd (macOS) ----------------------------------------------------------------------

export const LABEL = "dev.hwt.mq-daemon";
const plistPath = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
export const daemonLog = () => join(homedir(), "Library", "Logs", "hwt", "mq-daemon.log");

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The hwt to start: an absolute path (launchd has no PATH lookup for the program). */
function selfArgv(): string[] {
  const words = shellWords(selfCommand());
  if (words[0]!.startsWith("/")) return words;
  const found = Bun.which(words[0]!);
  if (found) return [found, ...words.slice(1)];
  // Not on PATH: this very hwt (a compiled binary, or bun with the script).
  return /\/bun(-\w+)?$/.test(process.execPath) ? [process.execPath, process.argv[1]!] : [process.execPath];
}

export function plist(interval: number): string {
  const args = [...selfArgv(), "line", "daemon", "--interval", String(interval)];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(process.env.PATH ?? "/usr/bin:/bin")}</string>
  </dict>
  <key>WorkingDirectory</key><string>${xml(homedir())}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(daemonLog())}</string>
  <key>StandardErrorPath</key><string>${xml(daemonLog())}</string>
</dict>
</plist>
`;
}

const domain = () => `gui/${userInfo().uid}`;
const target = () => `${domain()}/${LABEL}`;

/** The launchctl and plutil calls of install and uninstall, and the waits between them (the unit tests fake both). */
export interface Launchd {
  run(cmd: string[], stdin?: string): RunResult;
  sleep(ms: number): void;
}

export const launchd: Launchd = {
  run: (cmd, stdin) => run(cmd, { stdin }),
  sleep: (ms) => Bun.sleepSync(ms),
};

const POLL_MS = 250;
/** launchd waits ExitTimeOut (20 s by default) before it kills a service that ignores SIGTERM; then some slack. */
export const GONE_LIMIT_MS = 30_000;
/** How long a just-loaded service may take to show a pid. */
export const START_LIMIT_MS = 10_000;
/** bootstrap tries, a second apart, while launchd answers 5 (I/O error) or 37 (in progress) for a label it is still tearing down. */
export const BOOTSTRAP_TRIES = 5;
const TRANSIENT = new Set([5, 37]);

interface Printed {
  state: string | null;
  pid: number | null;
}

/** The service as `launchctl print` shows it, or null when launchd doesn't have it. */
function printService(io: Launchd): Printed | null {
  const r = io.run(["launchctl", "print", target()]);
  if (!r.ok) return null;
  const n = r.out.match(/^\tpid = (\d+)$/m)?.[1];
  return { state: r.out.match(/^\tstate = (.+)$/m)?.[1] ?? null, pid: n ? Number(n) : null };
}

/** Polls until done() returns non-null, or limitMs passes (null). */
function poll<T>(io: Launchd, limitMs: number, done: () => T | null): T | null {
  for (let waited = 0; ; waited += POLL_MS) {
    const v = done();
    if (v !== null || waited >= limitMs) return v;
    io.sleep(POLL_MS);
  }
}

/** bootout returns while launchd still stops the old process; a bootstrap then fails (5). Waits until it is gone. */
function bootout(io: Launchd): void {
  if (!printService(io)) return;
  io.run(["launchctl", "bootout", target()]);
  const gone = poll(io, GONE_LIMIT_MS, () => (printService(io) ? null : true));
  if (!gone) die(`launchctl bootout: ${target()} still loaded after ${GONE_LIMIT_MS / 1000}s (waiting for its process to exit; see launchctl print ${target()})`);
}

function bootstrap(io: Launchd, f: string): void {
  for (let i = 1; ; i++) {
    const r = io.run(["launchctl", "bootstrap", domain(), f]);
    if (r.ok) return;
    const msg = (r.err || r.out).trim();
    const code = Number(msg.match(/failed: (\d+):/)?.[1] ?? r.code);
    if (!TRANSIENT.has(code) || i >= BOOTSTRAP_TRIES) die(`launchctl bootstrap failed${i > 1 ? ` (${i} tries)` : ""}: ${msg}`);
    io.sleep(1000);
  }
}

export interface ServiceLoad {
  plist: string;
  /** restarted: same plist, already loaded, so kickstart -k (a new binary at the same path); loaded: bootout and bootstrap. */
  action: "restarted" | "loaded";
  loaded: boolean;
  state: string | null;
  pid: number | null;
}

/**
 * Puts plist text at f and has launchd run it. A plist launchd already runs unchanged is restarted with kickstart -k;
 * otherwise the old service is booted out (waiting until launchd lets it go) and the new one bootstrapped (again on a
 * transient error). The plist is checked with plutil first, so a bad one never takes the running daemon down. Ends
 * with what launchctl print shows; dies when the service isn't there.
 */
export function loadService(io: Launchd, f: string, text: string): ServiceLoad {
  const lint = io.run(["plutil", "-lint", "-"], text);
  if (!lint.ok) die(`the daemon's plist is not valid: ${(lint.err || lint.out).trim()}`);
  const before = printService(io);
  const same = existsSync(f) && readFileSync(f, "utf8") === text;
  let action: ServiceLoad["action"];
  if (same && before) {
    const r = io.run(["launchctl", "kickstart", "-k", target()]);
    if (!r.ok) die(`launchctl kickstart failed: ${(r.err || r.out).trim()}`);
    action = "restarted";
  } else {
    bootout(io);
    writeFileSync(f, text);
    bootstrap(io, f);
    action = "loaded";
  }
  // RunAtLoad starts it: a pid that differs from the old one, past xpcproxy (launchd shows the pid before the exec).
  const now = poll(io, START_LIMIT_MS, () => {
    const p = printService(io);
    return p?.pid && p.pid !== before?.pid && p.state === "running" ? p : null;
  }) ?? printService(io);
  if (!now) die(`launchctl ${action === "restarted" ? "kickstart" : "bootstrap"} went through, but launchd doesn't have ${target()}`);
  return { plist: f, action, loaded: true, state: now.state, pid: now.pid };
}

export function installService(interval: number, io: Launchd = launchd): ServiceLoad & { running: boolean; log: string } {
  if (process.platform !== "darwin") die("hwt line daemon install uses launchd (macOS). Elsewhere run `hwt line daemon` in a terminal or a systemd user service");
  const f = plistPath();
  mkdirSync(dirname(f), { recursive: true });
  mkdirSync(dirname(daemonLog()), { recursive: true });
  const r = loadService(io, f, plist(interval));
  // The process is up; `hwt line daemon status` reads the file it writes as it starts.
  const running = !!r.pid && poll(io, START_LIMIT_MS, () => (liveDaemon()?.pid === r.pid ? true : null)) === true;
  return { ...r, running, log: daemonLog() };
}

/** Boots the service out, waiting until launchd has let it go, and removes the plist at f. */
export function unloadService(io: Launchd, f: string): { plist: string; removed: boolean } {
  bootout(io);
  const had = existsSync(f);
  rmSync(f, { force: true });
  return { plist: f, removed: had };
}

export function uninstallService(io: Launchd = launchd): { plist: string; removed: boolean } {
  if (process.platform !== "darwin") die("hwt line daemon uninstall uses launchd (macOS)");
  return unloadService(io, plistPath());
}

export function serviceInstalled(): boolean {
  return existsSync(plistPath());
}
