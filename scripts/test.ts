#!/usr/bin/env bun
// bun test runs test files one after another in one process, and most of ours start the CLI and git for every test,
// one process at a time. This runs each file in its own `bun test`, HWT_TEST_JOBS at a time (default 2: running
// side by side costs more CPU than one process, and other sessions share the machine; CI sets 4), the biggest first, and prints each file's result when it ends.
// test/unit (pure functions, no processes) runs as one more job, first.
// usage: bun scripts/test.ts [bun test args...]    (plain `bun test` still runs everything in one process;
// bun test test/unit: the unit tests alone, in well under a second)
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dir, "..", "test");
const files = [
  "test/unit",
  ...readdirSync(dir)
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => join("test", f))
    .sort((a, b) => statSync(join(dir, "..", b)).size - statSync(join(dir, "..", a)).size),
];
const jobs = Math.max(1, Number(process.env.HWT_TEST_JOBS) || 2);
const args = process.argv.slice(2);
const start = Date.now();

interface Result { file: string; code: number; out: string; ms: number }
async function runFile(file: string): Promise<Result> {
  const t = Date.now();
  const p = Bun.spawn({ cmd: [process.execPath, "test", ...args, file], cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", env: { ...process.env, FORCE_COLOR: "0" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { file, code, out: out + err, ms: Date.now() - t };
}

const queue = [...files];
const results: Result[] = [];
await Promise.all(
  Array.from({ length: Math.min(jobs, files.length) }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const r = await runFile(f);
      results.push(r);
      const counts = r.out.match(/^\s*\d+ (pass|fail|skip)$/gm)?.map((x) => x.trim()).join(", ") ?? "";
      process.stdout.write(`${r.code ? "FAIL" : "ok  "} ${r.file} (${(r.ms / 1000).toFixed(1)}s) ${counts}\n`);
      if (r.code) process.stdout.write(r.out + "\n");
    }
  }),
);

const sum = (k: string) => results.reduce((n, r) => n + Number(r.out.match(new RegExp(`^\\s*(\\d+) ${k}$`, "m"))?.[1] ?? 0), 0);
const failed = results.filter((r) => r.code);
process.stdout.write(`\n${sum("pass")} pass, ${sum("fail")} fail, ${sum("skip")} skip across ${results.length} files in ${((Date.now() - start) / 1000).toFixed(1)}s (${jobs} at a time)\n`);
process.exit(failed.length ? 1 : 0);
