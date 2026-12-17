// Unit tests of the merge-line daemon's choices: which repos have work for a worker (hasWork), and which wait
// reasons go in the log (waitChanges: only those that changed since the round before), and how install and uninstall
// drive launchd (loadService, unloadService) against a fake launchctl.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOOTSTRAP_TRIES, GONE_LIMIT_MS, hasWork, LABEL, loadService, unloadService, waitChanges, type Launchd } from "../../src/daemon.ts";
import type { RunResult } from "../../src/util.ts";
import type { Ledger, Merge, MergeState } from "../../src/ledger.ts";
import type { RunReport } from "../../src/mq.ts";

const m = (state: MergeState, x: Partial<Merge> = {}): Merge => ({ id: "M1", branch: "feat/a", pr: 1, path: "/wt", from: "t1", note: "", requested: "now", state, why: null, seq: 1, ...x });
const l = (...merges: Merge[]) => ({ mains: {}, notes: [], worktrees: {}, merges }) as unknown as Ledger;

describe("hasWork", () => {
  test.each(["queued", "updating", "merging", "verifying", "cleaning"] as const)("%s: work", (s) => {
    expect(hasWork(l(m(s)))).toBe(true);
  });

  test.each(["returned", "done", "failed", "dropped"] as const)("%s: none", (s) => {
    expect(hasWork(l(m(s)))).toBe(false);
  });

  test("waiting for the person: none until approved", () => {
    expect(hasWork(l(m("waiting_user")))).toBe(false);
    expect(hasWork(l(m("waiting_user", { approved: "now" })))).toBe(true);
  });

  test("no merges, or any one item with work", () => {
    expect(hasWork(l())).toBe(false);
    expect(hasWork(l(m("done"), m("queued", { id: "M2" })))).toBe(true);
  });
});

describe("waitChanges", () => {
  type W = RunReport["waiting"][number];
  const w = (id: string, step: W["step"], branch = "feat/w"): W => ({ id, branch, state: "queued", step });

  test("a new reason is logged and kept; the same one next round is not logged again", () => {
    const one = waitChanges({}, [w("M1", { act: "wait", why: "CI running" })]);
    expect(one).toEqual({ now: { M1: "waits: CI running" }, lines: ["M1 feat/w queued waits: CI running"] });
    expect(waitChanges(one.now, [w("M1", { act: "wait", why: "CI running" })])).toEqual({ now: one.now, lines: [] });
  });

  test("a changed reason is logged; blocked reads blocked", () => {
    const r = waitChanges({ M1: "waits: CI running" }, [w("M1", { act: "wait", why: "GitHub is still computing whether it can merge" }), w("M2", { act: "blocked", why: "after feat/a" }, "feat/b")]);
    expect(r.lines).toEqual(["M1 feat/w queued waits: GitHub is still computing whether it can merge", "M2 feat/b queued blocked: after feat/a"]);
  });

  test("other steps aren't waits: left out, and an item no longer waiting is dropped from what is kept", () => {
    const r = waitChanges({ M1: "waits: CI running" }, [w("M1", { act: "merge" }), w("M2", { act: "ask", why: "db/**" } as W["step"])]);
    expect(r).toEqual({ now: {}, lines: [] });
  });
});

/**
 * A launchd with one service: print shows it while loaded; bootout keeps it for `lingers` more prints (the old
 * process still exiting); bootstrap answers each of `bootstrapFails` in turn first. Every call and sleep is kept.
 */
function fakeLaunchd(o: { loaded?: boolean; pid?: number; lingers?: number; bootstrapFails?: string[]; lintErr?: string; startsAfter?: number } = {}) {
  let loaded = o.loaded ?? false;
  let pid: number | null = loaded ? (o.pid ?? 100) : null;
  let lingers = -1;
  let startsIn = 0;
  const fails = [...(o.bootstrapFails ?? [])];
  const calls: string[] = [];
  let slept = 0;
  const ok = (out = ""): RunResult => ({ ok: true, code: 0, out, err: "" });
  const bad = (code: number, err: string): RunResult => ({ ok: false, code, out: "", err });
  const start = () => {
    startsIn = o.startsAfter ?? 0;
    pid = null;
  };
  const io: Launchd = {
    sleep: (ms) => void (slept += ms),
    run: (cmd, stdin) => {
      const [tool, verb] = cmd;
      if (tool === "plutil") return o.lintErr ? bad(1, `<stdin>: ${o.lintErr}`) : (expect(stdin).toContain("<plist"), ok("<stdin>: OK"));
      calls.push(verb!);
      switch (verb) {
        case "print": {
          if (lingers > 0) lingers--;
          else if (lingers === 0) (loaded = false, pid = null, lingers = -1);
          if (!loaded) return bad(113, `Could not find service "${LABEL}"`);
          // A new process shows its pid under xpcproxy for startsAfter prints, then runs.
          if (pid === null) pid = 200 + calls.length;
          const state = startsIn-- > 0 ? "xpcproxy" : "running";
          return ok(`gui/502/${LABEL} = {\n\tstate = ${state}\n\tpid = ${pid}\n}`);
        }
        case "bootout":
          lingers = o.lingers ?? 0;
          return ok();
        case "bootstrap": {
          const f = fails.shift();
          if (f) return bad(Number(f.match(/\d+/)![0]), `Bootstrap failed: ${f}`);
          if (loaded) return bad(5, "Bootstrap failed: 5: Input/output error");
          loaded = true;
          start();
          return ok();
        }
        case "kickstart":
          start();
          return ok();
      }
      throw new Error(`unexpected ${cmd.join(" ")}`);
    },
  };
  return { io, calls, slept: () => slept };
}

const PLIST = `<?xml version="1.0"?>\n<plist version="1.0"><dict><key>Label</key><string>${LABEL}</string></dict></plist>\n`;
const tmpPlist = (text?: string) => {
  const f = join(mkdtempSync(join(tmpdir(), "hwt-launchd-")), `${LABEL}.plist`);
  if (text !== undefined) writeFileSync(f, text);
  return f;
};
const pass = (calls: string[]) => calls.filter((c) => c !== "print");

describe("loadService", () => {
  test("a running service lingers after bootout: bootstrap waits until print no longer finds it", () => {
    const l = fakeLaunchd({ loaded: true, lingers: 3 });
    const f = tmpPlist("old");
    const r = loadService(l.io, f, PLIST);
    expect(pass(l.calls)).toEqual(["bootout", "bootstrap"]);
    expect(r).toMatchObject({ plist: f, action: "loaded", loaded: true, state: "running" });
    expect(r.pid).toBeGreaterThan(100);
    expect(readFileSync(f, "utf8")).toBe(PLIST);
  });

  test("bootstrap answers 5 once, then loads", () => {
    const l = fakeLaunchd({ bootstrapFails: ["5: Input/output error"] });
    const r = loadService(l.io, tmpPlist(), PLIST);
    expect(pass(l.calls)).toEqual(["bootstrap", "bootstrap"]);
    expect(r).toMatchObject({ action: "loaded", loaded: true, state: "running" });
  });

  test("5 on every try: fails after BOOTSTRAP_TRIES, saying so", () => {
    const l = fakeLaunchd({ bootstrapFails: Array(BOOTSTRAP_TRIES).fill("5: Input/output error") });
    expect(() => loadService(l.io, tmpPlist(), PLIST)).toThrow(`launchctl bootstrap failed (${BOOTSTRAP_TRIES} tries): Bootstrap failed: 5: Input/output error`);
  });

  test("a permanent bootstrap error fails at once", () => {
    const l = fakeLaunchd({ bootstrapFails: ["122: Path had bad ownership/permissions"] });
    expect(() => loadService(l.io, tmpPlist(), PLIST)).toThrow("launchctl bootstrap failed: Bootstrap failed: 122");
    expect(pass(l.calls)).toEqual(["bootstrap"]);
  });

  test("a plist plutil rejects stops before the running service is touched", () => {
    const l = fakeLaunchd({ loaded: true, lintErr: "Value missing for key inside <dict> at line 1" });
    const f = tmpPlist("old");
    expect(() => loadService(l.io, f, PLIST)).toThrow("the daemon's plist is not valid");
    expect(l.calls).toEqual([]);
    expect(readFileSync(f, "utf8")).toBe("old");
  });

  test("the old process never goes: fails after the limit, naming what it waited for", () => {
    const l = fakeLaunchd({ loaded: true, lingers: 1e9 });
    expect(() => loadService(l.io, tmpPlist("old"), PLIST)).toThrow(`still loaded after ${GONE_LIMIT_MS / 1000}s (waiting for its process to exit`);
    expect(l.slept()).toBe(GONE_LIMIT_MS);
    expect(pass(l.calls)).toEqual(["bootout"]);
  });

  test("same plist, loaded: kickstart -k, and the result carries the new pid once it runs (past xpcproxy)", () => {
    const l = fakeLaunchd({ loaded: true, pid: 100, startsAfter: 2 });
    const r = loadService(l.io, tmpPlist(PLIST), PLIST);
    expect(pass(l.calls)).toEqual(["kickstart"]);
    expect(r).toMatchObject({ action: "restarted", loaded: true, state: "running" });
    expect(r.pid).not.toBe(100);
    expect(r.pid).not.toBeNull();
  });

  test("same plist but not loaded: bootstrap, no bootout", () => {
    const l = fakeLaunchd();
    expect(loadService(l.io, tmpPlist(PLIST), PLIST).action).toBe("loaded");
    expect(pass(l.calls)).toEqual(["bootstrap"]);
  });
});

describe("unloadService", () => {
  test("waits until the service is gone, then removes the plist", () => {
    const l = fakeLaunchd({ loaded: true, lingers: 2 });
    const f = tmpPlist(PLIST);
    expect(unloadService(l.io, f)).toEqual({ plist: f, removed: true });
    expect(l.calls).toEqual(["print", "bootout", "print", "print", "print"]);
    expect(existsSync(f)).toBe(false);
  });

  test("a service that never goes: fails and keeps the plist", () => {
    const l = fakeLaunchd({ loaded: true, lingers: 1e9 });
    const f = tmpPlist(PLIST);
    expect(() => unloadService(l.io, f)).toThrow("still loaded after");
    expect(existsSync(f)).toBe(true);
  });

  test("nothing loaded: no bootout", () => {
    const l = fakeLaunchd();
    expect(unloadService(l.io, tmpPlist())).toMatchObject({ removed: false });
    expect(l.calls).toEqual(["print"]);
  });
});
