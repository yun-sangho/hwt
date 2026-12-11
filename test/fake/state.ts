// State shared by the fake herdr-app and hc, in the JSON file $HWT_FAKE_STATE.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export interface FakeTerminal {
  address: string;
  name: string | null;
  agent: string | null;
  status: string;
  state: string;
  cwd: string;
  labels: Record<string, string>;
  parent: string | null;
  created_ms: number;
  argv?: string[];
  /** Turns the agent finished, as the real hc counts them (one when a turn ends). */
  turn?: number;
  /** What hc read shows. */
  screen?: string;
}

export interface FakeState {
  seq: number;
  spaces: { id: string; name: string | null; folder: string; tabs: { id: string; name: string | null }[] }[];
  terminals: FakeTerminal[];
  sent: { to: string; text: string }[];
  calls: { cmd: string; arg: Record<string, unknown> }[];
  prs?: Record<string, FakePr>;
  nativeQueues?: Record<string, number>;
  sendFailures?: number;
  /** Branch protection doesn't require PRs up to date: a behind PR reports CLEAN, not BEHIND. */
  behindAllowed?: boolean;
  /** After a merge GitHub recomputes the other open PRs' mergeability: they read UNKNOWN for this many views. */
  unknownAfterMerge?: number;
  /** Workflow runs for gh run list: by workflow and head commit. */
  runs?: FakeRun[];
}

export interface FakeRun {
  databaseId: number;
  workflow: string;
  sha: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "" | "success" | "failure" | "cancelled" | "skipped";
  /** Polls left before it completes with `then` (status in_progress until then). */
  completeAfter?: number;
  then?: FakeRun["conclusion"];
}

export interface FakePr {
  head: string;
  base: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  checks: "pass" | "fail" | "pending" | "none";
  /** The statusCheckRollup as GitHub returns it, in place of the one `checks` makes. */
  rollup?: Record<string, unknown>[];
  mergeQueue?: "required" | "queued";
  autoMerge?: boolean;
  mergeAfterPolls?: number;
  queueReadError?: boolean;
  sha?: string;
  /** The head it merged at (set by the fake's squash; a test may set it). */
  mergedHead?: string;
  /** Views left that read mergeable UNKNOWN (GitHub still computing). */
  unknownViews?: number;
  /** gh pr merge succeeds, but GitHub shows it merged only after this many status reads. */
  confirmAfterPolls?: number;
  /** Status reads left before a merge accepted with confirmAfterPolls shows. */
  confirming?: number;
}

const file = () => process.env.HWT_FAKE_STATE ?? "/tmp/hwt-fake-state.json";

export function load(): FakeState {
  if (!existsSync(file())) return { seq: 100, spaces: [], terminals: [], sent: [], calls: [] };
  return JSON.parse(readFileSync(file(), "utf8"));
}

export function save(s: FakeState): void {
  writeFileSync(file(), JSON.stringify(s, null, 2));
}

export const basename = (p: string) => p.split("/").pop() ?? p;
