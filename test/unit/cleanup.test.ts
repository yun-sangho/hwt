// Unit tests of where a [cleanup check] stands (askState): answered, waiting, out of time, session gone.
import { describe, expect, test } from "bun:test";
import { askState } from "../../src/cleanup.ts";
import type { Terminal } from "../../src/herdr.ts";

describe("askState", () => {
  const t = (status: string): Terminal => ({ address: "t", status, turn: 1 }) as unknown as Terminal;
  const at = "2026-01-01T00:00:00Z";
  const now = Date.parse(at);
  test("where an ask stands", () => {
    expect(askState(undefined, t("done"), 300, now)).toBe("none");
    expect(askState({ at, terminal: "t", by: "line", answer: { at, ok: true } }, null, 300, now)).toBe("ok");
    expect(askState({ at, terminal: "t", by: "line", answer: { at, ok: false, reason: "x" } }, t("done"), 300, now)).toBe("kept");
    expect(askState({ at, terminal: "t", by: "rm" }, null, 300, now)).toBe("gone");
    expect(askState({ at, terminal: "t", by: "rm" }, t("working"), 300, now + 299_000)).toBe("waiting");
    expect(askState({ at, terminal: "t", by: "rm" }, t("done"), 300, now + 301_000)).toBe("over");
    expect(askState({ at, terminal: "t", by: "rm" }, t("working"), 300, now + 301_000)).toBe("over_working");
  });
});
