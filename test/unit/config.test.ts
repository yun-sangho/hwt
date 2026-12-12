// Unit tests of reading .hwt.json: mergeLine and its old name mergeQueue (repoConfig).
import { describe, expect, test } from "bun:test";
import { repoConfig } from "../../src/config.ts";

describe("repoConfig: mergeLine and the old mergeQueue", () => {
  test("no file: nothing set", () => {
    expect(repoConfig(null)).toEqual({});
  });

  test("only the old mergeQueue: read as mergeLine", () => {
    expect(repoConfig({ mergeQueue: { verify: "exit 7" } }).mergeLine).toEqual({ verify: "exit 7" });
  });

  test("both: mergeLine wins", () => {
    expect(repoConfig({ mergeLine: { verify: "exit 9" }, mergeQueue: { verify: "exit 7" } }).mergeLine).toEqual({ verify: "exit 9" });
  });

  test("only mergeLine: as it is", () => {
    const c = { mainSession: true, mergeLine: { batch: true } };
    expect(repoConfig(c)).toBe(c);
  });
});
