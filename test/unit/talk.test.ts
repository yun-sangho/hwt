// Unit tests of whether the person is talking with a working session (merge-queue cleanup and hold --release).
import { describe, expect, test } from "bun:test";
import type { Terminal } from "../../src/herdr.ts";
import { talkSinceHeld, talkSinceQueued } from "../../src/talk.ts";

const term = (status: string, turn?: number, address = "tw"): Terminal => ({ address, agent: "claude-code", status, state: "live", ...(turn === undefined ? {} : { turn }) });

describe("talkSinceQueued: cleanup after the merge", () => {
  // Queued at turn 3 while working: the turn it may reach without a talk is 4 (herdr.talkMark).
  const mark = { terminal: "tw", turn: 4 };

  test("the turn it queued in ended and nothing more: no talk", () => {
    expect(talkSinceQueued(mark, term("done", 4))).toBeNull();
  });
  test("more turns since: a talk", () => {
    expect(talkSinceQueued(mark, term("done", 6))).toBe("turn 4→6");
  });
  test("working past the turn it queued in (queued while idle at 4): a talk", () => {
    expect(talkSinceQueued(mark, term("working", 4))).toBe("working, turn 4");
  });
  test("still ending the turn it queued in: no talk", () => {
    expect(talkSinceQueued({ terminal: "tw", turn: 8 }, term("working", 7))).toBeNull();
  });
  test("no mark (no turn to read when it queued), or no live agent: no talk", () => {
    expect(talkSinceQueued(undefined, term("done", 9))).toBeNull();
    expect(talkSinceQueued(mark, null)).toBeNull();
  });
  test("a turn from the main's own hwt send is not a talk; one past it is", () => {
    const sent = { ...mark, sent: 1 };
    expect(talkSinceQueued(sent, term("done", 5))).toBeNull();
    expect(talkSinceQueued(sent, term("working", 4))).toBeNull();
    expect(talkSinceQueued(sent, term("working", 5))).toBe("working, turn 5, 1 from hwt send");
    expect(talkSinceQueued(sent, term("done", 6))).toBe("turn 4→6, 1 from hwt send");
  });
  test("a restarted session: only working says so", () => {
    expect(talkSinceQueued(mark, term("working", 1, "tw2"))).toBe("working in tw2");
    expect(talkSinceQueued(mark, term("done", 9, "tw2"))).toBeNull();
  });
  test("a terminal with no turn: no talk", () => {
    expect(talkSinceQueued(mark, term("working"))).toBeNull();
  });
});

describe("talkSinceHeld: hold --release of a session held as still talking", () => {
  // Merged and held at turn 6, idle.
  const held = { terminal: "tw", turn: 6, working: false, at: "2026-12-01T00:00:00Z" };

  test("no live session in it any more: nobody to talk with", () => {
    expect(talkSinceHeld(held, null)).toBeNull();
  });
  test("idle at the turn it was held at: no talk", () => {
    expect(talkSinceHeld(held, term("done", 6))).toBeNull();
  });
  test("the person talked since the hold", () => {
    expect(talkSinceHeld(held, term("done", 7))).toBe("turn 6→7");
  });
  test("working now", () => {
    expect(talkSinceHeld(held, term("working", 6))).toBe("working now (turn 6→6)");
  });
  test("a turn running when it was held is the person's too", () => {
    expect(talkSinceHeld({ ...held, working: true }, term("done", 6))).toBe("turn 6→6, working when held");
  });
  test("only the main's own hwt sends since: no talk, even working on the send", () => {
    const sent = { ...held, sent: 1 };
    expect(talkSinceHeld(sent, term("working", 6))).toBeNull();
    expect(talkSinceHeld(sent, term("done", 7))).toBeNull();
  });
  test("a turn past the main's sends is the person's", () => {
    expect(talkSinceHeld({ ...held, sent: 1 }, term("done", 8))).toBe("turn 6→8, 1 from hwt send");
  });
  test("what can't be told counts as maybe: a restarted session, no turn, a hold from before hold_talk", () => {
    expect(talkSinceHeld(held, term("done", 6, "tw2"))).toBe("its session was restarted (tw → tw2)");
    expect(talkSinceHeld(held, term("done"))).toBe("its turn can't be read (tw)");
    expect(talkSinceHeld({ ...held, turn: -1 }, term("done", 6))).toBe("its turn can't be read (tw)");
    expect(talkSinceHeld(undefined, term("working", 6))).toBe("held before hwt recorded where the talk stood, and its session is live in tw (working)");
  });
});
