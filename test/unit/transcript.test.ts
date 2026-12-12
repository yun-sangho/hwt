// Unit tests of reading a session's transcript: parseTranscript, select, render, parseSince.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSince, parseTranscript, render, select, type Entry } from "../../src/transcript.ts";

describe("transcript", () => {
  const fixture = () => readFileSync(join(import.meta.dir, "..", "fixtures", "transcripts", "claude-session.jsonl"), "utf8");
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
});
