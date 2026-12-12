// End-to-end tests of hwt peek: the screen without the input box, and the conversation from the transcript.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellWords, slug } from "../src/util.ts";
import { peekScreen } from "../src/screen.ts";
import { hcReads } from "../src/guard.ts";
import { parseSince, parseTranscript, projectDirName, select, render, type Entry } from "../src/transcript.ts";
import { holdOver, parseUntil } from "../src/hold.ts";
import type { FakePr, FakeState } from "./fake/state.ts";
import { CLI, FAKE, dir, repo, env, sh, hwt, json, fake, ledger, config, sandbox } from "./helpers.ts";

sandbox();
describe("peek: another session's screen without its input box", () => {
  const screen = (name: string) => readFileSync(join(import.meta.dir, "fixtures", "screens", `${name}.txt`), "utf8");
  const peek = (name: string, agent: string | null = "claude-code", max = 40) => {
    const p = peekScreen(screen(name), agent, max);
    if (!p.ok) throw new Error(p.reason);
    return p;
  };
  const noDraft = (lines: string[]) => {
    const all = lines.join("\n");
    expect(all).not.toContain("placeholder");
    expect(all).not.toMatch(/^─{20,}$/m);
  };

  test("a multi-line draft is cut with the box, the status line and the hint above it", () => {
    const p = peek("claude-draft");
    expect(p.cut).toBe("input-box");
    noDraft(p.lines);
    expect(p.lines.at(-1)).toContain("Sautéed for 2s");
    expect(p.lines.join("\n")).toContain("4. The water collects");
    expect(p.lines.join("\n")).not.toContain("ctrl+g to edit in Vim");
    expect(p.lines.join("\n")).not.toContain("auto mode on");
    // blank lines squeezed: no two in a row
    expect(p.lines.join("\n")).not.toContain("\n\n\n");
  });

  test("an empty box: only the screen above it", () => {
    const p = peek("claude-empty");
    expect(p.cut).toBe("input-box");
    expect(p.lines.join("\n")).not.toContain("Try ");
    expect(p.lines.at(-1)).toContain("/tmp/demo");
  });

  test("a permission prompt or a question: the dialog goes, with what was typed in it", () => {
    const perm = peek("claude-permission");
    expect(perm.cut).toBe("dialog");
    expect(perm.lines.join("\n")).not.toContain("Do you want to proceed");
    expect(perm.lines.at(-1)).toContain("touch made-up-file.txt");
    const q = peek("claude-question");
    expect(q.cut).toBe("dialog");
    noDraft(q.lines);
    expect(q.lines.at(-1)).toContain("AskUserQuestion");
    const trust = peek("claude-trust");
    expect(trust.cut).toBe("dialog");
    expect(trust.lines).toEqual([]);
  });

  test("scrolled history: the last N lines above the box, old prompts kept", () => {
    const p = peek("claude-scrolled-draft", "claude-code", 10);
    expect(p.lines).toHaveLength(10);
    noDraft(p.lines);
    expect(p.lines.join("\n")).toContain("Declined to answer");
    const all = peek("claude-scrolled-draft", "claude-code", 500).lines.join("\n");
    expect(all).toContain("1 Zorplum");
    expect(all).toContain("Print the numbers 1 to 160");
    noDraft(all.split("\n"));
  });

  test("bash mode's ! box and codex's › prompt are cut too", () => {
    const b = peek("claude-bash-mode");
    expect(b.cut).toBe("input-box");
    noDraft(b.lines);
    expect(b.lines.at(-1)).toBe("✻ Baked for 3s");
    const c = peek("codex-draft", "codex");
    expect(c.cut).toBe("prompt");
    noDraft(c.lines);
    expect(c.lines.join("\n")).toContain("Worked for 12s");
    expect(c.lines.join("\n")).toContain("Explain what the build script does");
  });

  test("an agent screen with no box it can find shows nothing; a shell shows everything", () => {
    const text = "some output\nplaceholder typed text with no box\n";
    const p = peekScreen(text, "claude-code");
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.reason).toContain("nothing is shown");
    expect(peekScreen(text, null)).toMatchObject({ ok: true, cut: "none", lines: ["some output", "placeholder typed text with no box"] });
  });

  test("hc read in command position is found, wherever it hides; mentions of it are not", () => {
    const t = (c: string) => hcReads(c).map((r) => r.target);
    expect(t("timeout 30 hc read t17q | tail -30")).toEqual(["t17q"]);
    expect(t("hc read --lines 50 t3")).toEqual(["t3"]);
    expect(t("hc --json read t3 && echo ok")).toEqual(["t3"]);
    expect(t("/opt/bin/hc read worker-1")).toEqual(["worker-1"]);
    expect(t('bash -c "hc read t9"')).toEqual(["t9"]);
    expect(t("echo $(hc read t8 | head)")).toEqual(["t8"]);
    expect(t("for x in a; do hc read $x; done")).toEqual([null]);
    expect(t("hc ls | xargs hc read")).toEqual([null]);
    expect(t("hc read")).toEqual([null]);
    expect(t('grep -n "hc read" src')).toEqual([]);
    expect(t("hc read --help")).toEqual([]);
    expect(t("hwt peek t17q")).toEqual([]);
    expect(t("git commit -m 'use hwt peek, not hc read t1'")).toEqual([]);
  });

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
  const userFrom = (es: Entry[]) => es.flatMap((e) => (e.kind === "user" ? [[e.from, e.sender ?? null]] : []));

  test("parse: messages to it and its answers; who sent each; sidechains, meta and notifications left out", () => {
    const es = parseTranscript(fixture());
    expect(userFrom(es)).toEqual([["task", null], ["hwt", null], ["letter", "t3"], ["command", null], ["person", null]]);
    const text = es.map((e) => ("text" in e ? e.text : "")).join("\n");
    expect(text).not.toContain("SIDECHAIN");
    expect(text).not.toContain("system-reminder");
    expect(text).not.toContain("task-notification");
    expect(es.find((e) => e.kind === "user" && e.from === "letter")).toMatchObject({ text: "[decision] the person wants the old URL kept" });
    expect(es.find((e) => e.kind === "user" && e.from === "command")).toMatchObject({ text: "/compact" });
    expect(es.filter((e) => e.kind === "compacted")).toHaveLength(1);
    const tools = es.filter((e) => e.kind === "tool");
    expect(tools).toEqual([
      expect.objectContaining({ name: "Bash", input: "grep -rn redirect src", result: "2 lines", error: false }),
      expect.objectContaining({ name: "Read", input: "/w/src/missing.ts", result: "error: File does not exist.", error: true }),
    ]);
    expect(es.find((e) => e.kind === "thinking")).toMatchObject({ text: "The redirect is probably in auth.ts." });
  });

  test("select: messages only by default; --tools and --thinking add them; turns, since, clipping, budget", () => {
    const es = parseTranscript(fixture());
    const plain = select(es, { chars: 800, budget: 0 });
    expect(plain.entries.some((e) => e.kind === "tool" || e.kind === "thinking")).toBe(false);
    expect(plain.turnsTotal).toBe(5);
    const out = render(plain.entries, "claude");
    expect(out).toContain("── task (first prompt)");
    expect(out).toContain("── hwt");
    expect(out).toContain("── letter from t3");
    expect(out).toContain("── person ran");
    expect(out).toContain("── claude");
    expect(out).toContain("context compacted");
    expect(out).not.toContain("⚙");
    const full = render(select(es, { chars: 800, budget: 0, tools: true, thinking: true }).entries);
    expect(full).toContain("⚙ Bash: grep -rn redirect src  → 2 lines");
    expect(full).toContain("(thinking) The redirect is probably");
    const last2 = select(es, { turns: 2, chars: 800, budget: 0 });
    expect(userFrom(last2.entries).map((x) => x[0])).toEqual(["command", "person"]);
    const since = select(es, { since: Date.parse("2026-12-11T11:30:00Z"), chars: 800, budget: 0 });
    expect(userFrom(since.entries).map((x) => x[0])).toEqual(["letter", "command", "person"]);
    const clipped = select(es, { turns: 1, chars: 100, budget: 0 });
    const q = clipped.entries.find((e) => e.kind === "user")!;
    expect(clipped.cut).toBe(1);
    if (q.kind === "user") {
      expect(q.text).toStartWith("Why did you keep the alias?");
      expect(q.text).toEndWith("LONGEND");
      expect(q.text).toContain("chars left out");
    }
    // A budget drops the oldest turns first and always keeps the last one.
    const small = select(es, { chars: 800, budget: 300 });
    expect(small.dropped).toBeGreaterThan(0);
    expect(small.turnsShown).toBeGreaterThanOrEqual(1);
    expect(userFrom(small.entries).at(-1)![0]).toBe("person");
    expect(parseSince("2h", 10 * 3600_000)).toBe(8 * 3600_000);
    expect(parseSince("nope")).toBeNull();
  });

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
    expect(hwt(["new", "feat/x", "--agent", "codex", "--task", "go"]).code).toBe(0);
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

  test("hook: a here-document's text is not a read, unless a shell reads it", () => {
    const R = "hc " + "read";
    const t = (c: string) => hcReads(c).map((r) => r.target);
    expect(t(`hwt new feat/x --task "$(cat <<'EOF'\nsee 1) first\n${R} t5\nEOF\n)"`)).toEqual([]);
    expect(t(`cat > f <<EOF\n${R} t5\nEOF\n${R} t6`)).toEqual(["t6"]);
    expect(t(`cat <<-"END" | wc\n\t${R} t5\n\tEND\necho; ${R} t8`)).toEqual(["t8"]);
    expect(t(`cat <<EOF\nnow $(${R} t7)\nEOF`)).toEqual(["t7"]);
    expect(t(`bash <<EOF\n${R} t9\nEOF`)).toEqual(["t9"]);
    expect(t(`cat <<< "${R} t5"`)).toEqual([]);
  });
});
