// End-to-end tests of hwt peek: the screen without the input box, and the conversation from the transcript.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectDirName } from "../src/transcript.ts";
import { dir, repo, env, hwt, json, fake, sandbox } from "./helpers.ts";

sandbox();
describe("peek: another session's screen without its input box", () => {
  const screen = (name: string) => readFileSync(join(import.meta.dir, "fixtures", "screens", `${name}.txt`), "utf8");








  const addTerminal = (address: string, agent: string | null, screenName: string | null, extra: object = {}) => {
    const s = fake();
    s.terminals.push({
      // Like the real hc: agent is the program's name for every terminal, status only for coding agents.
      address, name: null, agent, status: /claude|codex/.test(agent ?? "") ? "done" : (null as unknown as string), state: "live", cwd: repo, labels: {}, parent: null, created_ms: 1,
      screen: screenName ? screen(screenName) : undefined, ...extra,
    });
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
  };

  test("hwt peek <terminal|worktree>: text without the box, --json, refuses an unreadable box", () => {
    addTerminal("t5", "claude-code", "claude-draft");
    const r = hwt(["peek", "t5", "--lines", "3"]);
    expect(r.code).toBe(0);
    expect(r.out.trimEnd().split("\n")).toHaveLength(3);
    expect(r.out).toContain("Sautéed");
    expect(r.out).not.toContain("placeholder");
    expect(r.err).toContain("input box and below hidden");
    expect(fake().calls.find((c) => c.cmd === "hc read")?.arg).toMatchObject({ terminal: "t5", lines: "3" });
    const j = json(hwt(["peek", "t5", "--json"]));
    expect(j).toMatchObject({ terminal: "t5", agent: "claude-code", cut: "input-box" });
    expect(JSON.stringify(j)).not.toContain("placeholder");
    // by worktree: its live agent
    expect(hwt(["new", "feat/p", "--no-space"]).code).toBe(0);
    const s = fake();
    s.terminals.push({ address: "t6", name: null, agent: "claude-code", status: "working", state: "live", cwd: join(dir, "wts", "repo", "feat-p"), labels: {}, parent: null, created_ms: 1, screen: screen("claude-permission") });
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
    const w = hwt(["peek", "feat-p"]);
    expect(w.code).toBe(0);
    expect(w.err).toContain("t6 (feat-p)");
    expect(w.err).toContain("a dialog is open");
    expect(w.out).not.toContain("Do you want to proceed");
    addTerminal("t7", "claude-code", null, { screen: "output\nplaceholder draft, no box\n" });
    const bad = hwt(["peek", "t7"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toBe("");
    expect(bad.err).toContain("nothing is shown");
    expect(hwt(["peek", "nope"]).code).toBe(1);
    // a shell terminal is shown whole
    addTerminal("t9", "zsh", null, { screen: "$ bun test\n 12 pass\n" });
    const sh9 = hwt(["peek", "t9"]);
    expect(sh9.out).toBe("$ bun test\n 12 pass\n");
    expect(sh9.err).toContain("not an agent");
  });

  test("hook pre-tool-use: denies hc read of an agent terminal (another's or its own), allows a shell's", () => {
    addTerminal("t5", "claude-code", "claude-draft");
    addTerminal("t6", "zsh", null, { name: "dev-server" });
    addTerminal("t8", "claude", null, { state: "finished" });
    const hook = (command: string, tool = "Bash", e: Record<string, string> = {}) =>
      hwt(["hook", "pre-tool-use"], { stdin: JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: repo }), env: e });
    const deny = (r: { out: string; code: number | null }) => {
      expect(r.code).toBe(0);
      const v = JSON.parse(r.out).hookSpecificOutput;
      expect(v).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
      return v.permissionDecisionReason as string;
    };
    expect(deny(hook("timeout 30 hc read t5 | tail -30"))).toContain("hwt peek t5");
    expect(deny(hook("hc read t5", "Bash", { HC_TERMINAL_ID: "t5" }))).toContain("this session's own terminal");
    expect(deny(hook("hc read $T"))).toContain("hwt peek <worktree|terminal>");
    expect(deny(hook("hc read t99"))).toContain("can't tell whether t99");
    expect(deny(hook("hc read t8"))).toContain("t8 runs claude"); // a finished agent: no status, still its name
    expect(deny(hook("hc read dev-server; hc read t5"))).toContain("t5 runs claude-code");
    for (const ok of [hook("hc read dev-server --lines 20"), hook("hc read t6"), hook('grep "hc read t5" notes'), hook("hc read t5", "Read"), hook("hwt peek t5")]) {
      expect(ok.code).toBe(0);
      expect(ok.out).toBe("");
    }
    // Broken input or no hc: let it through.
    expect(hwt(["hook", "pre-tool-use"], { stdin: "{ not json" })).toMatchObject({ code: 0, out: "" });
    const noHc = hwt(["hook", "pre-tool-use"], {
      stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "hc read t5" } }),
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(noHc).toMatchObject({ out: "" });
  });
});

describe("peek: the conversation from the transcript", () => {
  const fixture = () => readFileSync(join(import.meta.dir, "fixtures", "transcripts", "claude-session.jsonl"), "utf8");



  const transcriptOf = (cwd: string, session: string, text: string) => {
    const d = join(dir, ".claude", "projects", projectDirName(cwd));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `${session}.jsonl`), text);
    return join(d, `${session}.jsonl`);
  };

  test("hwt peek <worktree>: the conversation by default, the screen with --screen, followed after /clear", () => {
    const o = json(hwt(["new", "feat/c", "--task", "fix it"]));
    expect(o.session).toBeTruthy();
    const s = fake();
    s.terminals.find((t) => t.address === o.terminal)!.screen = readFileSync(join(import.meta.dir, "fixtures", "screens", "claude-draft.txt"), "utf8");
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
    // No transcript yet: the screen, saying why.
    const before = hwt(["peek", "feat-c"]);
    expect(before.code).toBe(0);
    expect(before.err).toContain(`no transcript for session ${o.session}`);
    expect(before.err).toContain("input box and below hidden");
    expect(before.out).not.toContain("placeholder");

    const p = transcriptOf(o.path, o.session, fixture());
    utimesSync(p, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const r = hwt(["peek", "feat-c"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("conversation");
    expect(r.err).toContain("messages only");
    expect(r.out).toContain("── letter from t3");
    expect(r.out).toContain("Kept the old URL as an alias.");
    expect(r.out).not.toContain("⚙");
    expect(r.out).not.toContain("Sautéed"); // not the screen
    expect(fake().calls.some((c) => c.cmd === "hc read")).toBe(true); // only the earlier fallback read it
    const callsBefore = fake().calls.filter((c) => c.cmd === "hc read").length;
    expect(hwt(["peek", o.terminal, "--tools"]).out).toContain("⚙ Bash");
    expect(fake().calls.filter((c) => c.cmd === "hc read").length).toBe(callsBefore);
    const j = json(hwt(["peek", "feat-c", "--turns", "1", "--json"]));
    expect(j).toMatchObject({ source: "transcript", session: o.session, followed: false, turns_total: 5, turns_shown: 1 });
    // --screen: the screen, as before.
    const sc = hwt(["peek", "feat-c", "--screen", "--lines", "3"]);
    expect(sc.out).toContain("Sautéed");
    expect(sc.err).toContain("screen, input box and below hidden");
    expect(hwt(["peek", "feat-c", "--screen", "--tools"]).code).toBe(1);
    // /clear (or a fork) started a new transcript in the same worktree: peek follows it.
    transcriptOf(o.path, "S2", '{"type":"user","message":{"role":"user","content":"start over please"},"origin":{"kind":"human"},"timestamp":"2026-12-12T09:00:00Z"}\n');
    const moved = hwt(["peek", "feat-c"]);
    expect(moved.out).toContain("start over please");
    expect(moved.err).toContain(`session S2 (moved on from ${o.session})`);
  });

  test("hwt peek: an agent hwt can't read the transcript of shows the screen", () => {
    expect(hwt(["new", "feat/x", "--agent", "codex --model o5", "--task", "go"]).code).toBe(0);
    // Launched with its worktree flags (the flags themselves: test/unit/brief.test.ts).
    const argv = fake().calls.find((c) => c.cmd === "space.new")?.arg.argv as string[];
    expect(argv.slice(0, 4)).toEqual(["codex", "--no-daemon", "-C", argv[3]!]);
    expect(argv[3]).toEndWith("/feat-x");
    expect(argv).toContain("o5");
    const s = fake();
    const t = s.terminals.at(-1)!;
    t.agent = "codex";
    t.screen = readFileSync(join(import.meta.dir, "fixtures", "screens", "codex-draft.txt"), "utf8");
    writeFileSync(env.HWT_FAKE_STATE!, JSON.stringify(s));
    const r = hwt(["peek", "feat-x"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("no transcript hwt can read for codex");
    expect(r.out).toContain("Worked for 12s");
  });

});
