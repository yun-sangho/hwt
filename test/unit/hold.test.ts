// Unit tests of holds: when one is over (holdOver), and what --until reads (parseUntil).
import { describe, expect, test } from "bun:test";
import { holdOver, parseUntil } from "../../src/hold.ts";

describe("holdOver and parseUntil", () => {
  test("holdOver: --until merged, reviewed or a date ends a hold; a hold with no date comes up after the days", () => {
    const now = Date.parse("2026-12-12T12:00:00+0900");
    const w = (x: object) => ({ path: "/w", terminal: null, name: null, session: null, created: "2026-12-01T10:00:00+0900", state: "active" as const, hold: "the person reads it", hold_at: "2026-12-10T10:00:00+0900", ...x });
    const l = { mains: {}, notes: [], worktrees: {}, merges: [] as any[] };
    const c = { ledger: l, days: 7, now };
    expect(holdOver("b", w({}), c)).toBeNull();
    expect(holdOver("b", w({ hold_at: undefined }), c)).toContain("held 11 days (since 2026-12-01, no --until)");
    expect(holdOver("b", w({ hold_at: "2026-12-01T10:00:00+0900" }), { ...c, days: 0 })).toBeNull();
    expect(holdOver("b", w({ hold_until: "merged" }), c)).toBeNull();
    l.merges.push({ branch: "b", pr: 7, state: "cleaning" });
    expect(holdOver("b", w({ hold_until: "merged" }), c)).toBe("held until merged, and PR #7 merged");
    expect(holdOver("x", w({ hold_until: "merged", pr_merged: 9 }), c)).toBe("held until merged, and PR #9 merged");
    expect(holdOver("b", w({ hold_until: "reviewed" }), { ...c, reviewed: () => false })).toBeNull();
    expect(holdOver("b", w({ hold_until: "reviewed" }), { ...c, reviewed: (_b, since) => since === "2026-12-10T10:00:00+0900" })).toContain("reviewed");
    expect(holdOver("b", w({ hold_until: "2026-12-12" }), c)).toBe("held until 2026-12-12");
    // A date outlasts the default days.
    expect(holdOver("b", w({ hold_until: "2026-12-31", hold_at: "2026-11-01T10:00:00+0900" }), c)).toBeNull();
    // Merged or reviewed not met: still asked after the days.
    expect(holdOver("b", w({ hold_until: "reviewed", hold_at: "2026-12-01T10:00:00+0900" }), c)).toContain("until reviewed");
    expect(parseUntil(" merged ")).toBe("merged");
    expect(parseUntil("3d", new Date(now))).toBe("2026-12-15");
    expect(parseUntil("2027-01-05")).toBe("2027-01-05");
  });

  test("parseUntil refuses what it can't read", () => {
    expect(() => parseUntil("someday")).toThrow();
  });
});
