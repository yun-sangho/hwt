// Unit tests of peekScreen: another session's screen without its input box (fixtures in test/fixtures/screens).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { peekScreen } from "../../src/screen.ts";

describe("peekScreen", () => {
  const screen = (name: string) => readFileSync(join(import.meta.dir, "..", "fixtures", "screens", `${name}.txt`), "utf8");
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
});
