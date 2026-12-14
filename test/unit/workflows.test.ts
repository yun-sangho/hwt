// Whether the merge line waits for CI on a PR that has no checks yet: only when a workflow in .github/workflows runs
// for PRs. Workflows that run only on main, on tags or on deployments never report on a PR.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prCiExpected, queueConfig, workflowRunsOnPr } from "../../src/mq.ts";

describe("workflowRunsOnPr", () => {
  test.each([
    ["on: pull_request", "on: pull_request\n"],
    ["pull_request_target", "on:\n  pull_request_target:\n    types: [opened]\n"],
    ["merge_group", "on: [merge_group]\n"],
    ["a list with pull_request", "on:\n  - push\n  - pull_request\n"],
    ["a quoted on key", '"on":\n  pull_request:\n'],
    ["push with no filter", "on: push\n"],
    ["push with only a paths filter", "on:\n  push:\n    paths: [src/**]\n"],
    ["push to a branch glob", "on:\n  push:\n    branches: ['feat/**']\n"],
    ["push with branches-ignore", "on:\n  push:\n    branches-ignore: [main]\n"],
    ["push to main and pull_request", "on:\n  push:\n    branches: [main]\n  pull_request:\n"],
  ])("runs on a PR: %s", (_, text) => expect(workflowRunsOnPr(text)).toBe(true));

  test.each([
    ["push to main only", "on:\n  push:\n    branches: [main]\n"],
    ["push to plain branch names", "on:\n  push:\n    branches:\n      - main\n      - release/1.0\n"],
    ["push to tags only", "on:\n  push:\n    tags: ['v*']\n"],
    ["deployment", "on: deployment\n"],
    ["schedule and workflow_dispatch", "on:\n  schedule:\n    - cron: '0 0 * * *'\n  workflow_dispatch:\n"],
  ])("doesn't run on a PR: %s", (_, text) => expect(workflowRunsOnPr(text)).toBe(false));

  test.each([
    ["broken YAML", "on: [push\n  pull_request:\n"],
    ["no on key", "name: x\njobs: {}\n"],
    ["an empty file", ""],
    ["on that is neither a name, a list nor a map", "on: 3\n"],
  ])("can't tell: %s", (_, text) => expect(workflowRunsOnPr(text)).toBeNull());
});

describe("prCiExpected and queueConfig.requireChecks", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const repo = (files: Record<string, string> | null) => {
    dir = mkdtempSync(join(tmpdir(), "hwt-wf-"));
    if (files) {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, ".github", "workflows", f), text);
    }
    return dir;
  };
  const mainOnly = "on:\n  push:\n    branches: [main]\n";

  test("no .github/workflows: doesn't wait", () => {
    expect(prCiExpected(repo(null))).toBe(false);
    expect(queueConfig(dir).requireChecks).toBe(false);
  });
  test("only push-to-main and deployment workflows: doesn't wait", () => {
    expect(prCiExpected(repo({ "build.yaml": mainOnly, "deploy.yaml": "on: deployment\n", "release.yml": mainOnly }))).toBe(false);
    expect(queueConfig(dir).requireChecks).toBe(false);
  });
  test("a pull_request workflow among them: waits", () => {
    expect(prCiExpected(repo({ "build.yml": mainOnly, "ci.yml": "on: pull_request\n" }))).toBe(true);
    expect(queueConfig(dir).requireChecks).toBe(true);
  });
  test("a workflow that doesn't parse: waits", () => {
    expect(prCiExpected(repo({ "build.yml": mainOnly, "ci.yml": "on: [push\n" }))).toBe(true);
  });
  test("files that aren't workflows (no .yml/.yaml) are not read", () => {
    expect(prCiExpected(repo({ "build.yml": mainOnly, "README.md": "on: pull_request\n" }))).toBe(false);
  });
});
