// Merge approvals the person handed to a main (hwt mq policy). The queue still asks as .hwt.json mergeApproval
// says; a delegation only tells the main, in the [merge approval] request, that it may say yes itself instead of
// asking the person again. It goes before mergeApproval (paths, lines), never before what only the person or
// GitHub can settle: a --ask-merge note on the branch (the person said they'd look) or branch protection.
//
// A delegation is for one branch (its PR) unless the person said it is for every PR: "merge it when the request
// comes" is about the PR being talked about. One branch's ends with that branch's merge; --all ones last until
// dropped or --until. Each belongs to the main that heard it and covers that main's merge requests.
import type { Ledger, Merge } from "./ledger.ts";
import { owns } from "./session.ts";

export interface Delegation {
  id: string;
  at: string;
  /** The main that heard it: it covers that main's merge requests (none: every main's). */
  owner?: string | null;
  /** The branch it is for; null: every PR of its main (--all). */
  branch: string | null;
  pr?: number;
  /** The person's words, as said. */
  words: string;
  /** --until: over after this (a stamp, or a date: the end of that day). */
  until?: string;
  dropped?: string;
  drop_why?: string;
}

/** Why the queue asks: a mergeApproval path or line count, a --ask-merge note, branch protection. */
export interface AskReason {
  kind: "path" | "lines" | "note" | "protection";
  text: string;
}

/** A ledger stamp (2026-11-22T22:39:22+0900) or a date (2026-12-31: the end of that day) as epoch ms. */
export function stampMs(s: string): number {
  if (/^\d{4}-\d\d-\d\d$/.test(s)) return new Date(`${s}T23:59:59`).getTime();
  return new Date(s.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")).getTime();
}

/** --until: a date, a stamp, or a span from now (12h, 3d, 2w). Null when it reads as none of them. */
export function untilFrom(v: string, now = Date.now()): string | null {
  const span = /^(\d+)([hdw])$/.exec(v);
  if (span) {
    const ms = Number(span[1]) * { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[span[2] as "h" | "d" | "w"];
    return new Date(now + ms).toISOString();
  }
  return Number.isNaN(stampMs(v)) ? null : v;
}

/** Why a delegation no longer holds, or null while it does. */
export function delegationOver(l: Pick<Ledger, "merges">, d: Delegation, now = Date.now()): string | null {
  if (d.dropped) return `dropped ${d.dropped}${d.drop_why ? `: ${d.drop_why}` : ""}`;
  if (d.until && stampMs(d.until) < now) return `until ${d.until}`;
  if (d.branch) {
    // A branch's delegation is for the merge being talked about: once that branch merged, it is spent.
    const at = stampMs(d.at);
    const done = (l.merges ?? []).find((m) => m.branch === d.branch && m.state === "done" && stampMs(String(m.done ?? m.requested)) >= at);
    if (done) return `${d.branch} merged (${done.id})`;
  }
  return null;
}

/** The delegations in force for a branch of this owner's: its own first, then --all ones; newest first. */
export function delegationsFor(l: Pick<Ledger, "merges"> & { delegations?: Delegation[] }, branch: string, owner: string | null, now = Date.now()): Delegation[] {
  const live = (l.delegations ?? []).filter((d) => !delegationOver(l, d, now) && owns(owner ?? "", d.owner) && (d.branch === null || d.branch === branch));
  const newest = (a: Delegation, b: Delegation) => stampMs(b.at) - stampMs(a.at);
  return [...live.filter((d) => d.branch).sort(newest), ...live.filter((d) => !d.branch).sort(newest)];
}

export type Verdict =
  | { delegated: true; by: Delegation }
  | { delegated: false; by: Delegation | null; why: string | null };

/**
 * Whether the main may approve this request itself. A delegation covers mergeApproval's reasons (paths, lines);
 * a --ask-merge note (the person said they'd look) and branch protection (GitHub wants its own review) stay the
 * person's.
 */
export function verdict(reasons: AskReason[], ds: Delegation[]): Verdict {
  const d = ds[0] ?? null;
  if (!d) return { delegated: false, by: null, why: null };
  const note = reasons.find((r) => r.kind === "note");
  if (note) return { delegated: false, by: d, why: "note" };
  if (reasons.some((r) => r.kind === "protection")) return { delegated: false, by: d, why: "protection" };
  return { delegated: true, by: d };
}

/** One line per delegation for status and ls. */
export function describeDelegation(d: Delegation): string {
  return `${d.id} ${d.branch ? `${d.branch}${d.pr ? ` (PR #${d.pr})` : ""}` : "every PR"}${d.until ? ` until ${d.until}` : ""}: "${d.words}"`;
}

/** The merge requests waiting for the person that a delegation now covers (recorded after they were asked). */
export function coveredWaiting(l: Ledger & { delegations?: Delegation[] }, ownerOfBranch: (b: string) => string | null, now = Date.now()): Merge[] {
  return (l.merges ?? []).filter((m) => {
    if (m.state !== "waiting_user" || m.approved) return false;
    return verdict(reasonsOf(m), delegationsFor(l, m.branch, ownerOfBranch(m.branch), now)).delegated;
  });
}

/**
 * Why an item was asked about: as recorded (ask_reasons), or for one asked before they were, read from its why
 * (a note and branch protection are the ones a delegation can't cover).
 */
export function reasonsOf(m: Pick<Merge, "why"> & { ask_reasons?: unknown }): AskReason[] {
  if (Array.isArray(m.ask_reasons)) return m.ask_reasons as AskReason[];
  const why = m.why ?? "";
  const out: AskReason[] = [];
  if (/(^|; )note: /.test(why)) out.push({ kind: "note", text: why });
  if (why.includes("branch protection")) out.push({ kind: "protection", text: why });
  return out.length ? out : [{ kind: "path", text: why }];
}

/** For status and the session-start briefing: this main's delegations in force, one line each. */
export function activeDelegations(l: Ledger, me: string): { delegations?: string[] } {
  const ds = (l.delegations ?? []).filter((d) => owns(me, d.owner) && !delegationOver(l, d));
  return ds.length ? { delegations: ds.map(describeDelegation) } : {};
}
