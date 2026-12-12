// Unit tests of hcReads: finding hc read in a shell command (the pre-tool-use hook's check).
import { describe, expect, test } from "bun:test";
import { hcReads } from "../../src/guard.ts";

describe("hcReads", () => {
  test("hc read in command position is found, wherever it hides; mentions of it are not", () => {
    const t = (c: string) => hcReads(c).map((r) => r.target);
    expect(t("timeout 30 hc read t17q | tail -30")).toEqual(["t17q"]);
    expect(t("hc read --lines 50 t3")).toEqual(["t3"]);
    expect(t("hc --json read t3 && echo ok")).toEqual(["t3"]);
    expect(t("/opt/bin/hc read worker-1")).toEqual(["worker-1"]);
    expect(t('bash -c "hc read t9"')).toEqual(["t9"]);
    expect(t("echo $(hc read t8 | head)")).toEqual(["t8"]);
    expect(t("for x in a; do hc read $x; done")).toEqual([null]);
    expect(t("hc ls | xargs hc read")).toEqual([null]);
    expect(t("hc read")).toEqual([null]);
    expect(t('grep -n "hc read" src')).toEqual([]);
    expect(t("hc read --help")).toEqual([]);
    expect(t("hwt peek t17q")).toEqual([]);
    expect(t("git commit -m 'use hwt peek, not hc read t1'")).toEqual([]);
  });

  test("hook: a here-document's text is not a read, unless a shell reads it", () => {
    const R = "hc " + "read";
    const t = (c: string) => hcReads(c).map((r) => r.target);
    expect(t(`hwt new feat/x --task "$(cat <<'EOF'\nsee 1) first\n${R} t5\nEOF\n)"`)).toEqual([]);
    expect(t(`cat > f <<EOF\n${R} t5\nEOF\n${R} t6`)).toEqual(["t6"]);
    expect(t(`cat <<-"END" | wc\n\t${R} t5\n\tEND\necho; ${R} t8`)).toEqual(["t8"]);
    expect(t(`cat <<EOF\nnow $(${R} t7)\nEOF`)).toEqual(["t7"]);
    expect(t(`bash <<EOF\n${R} t9\nEOF`)).toEqual(["t9"]);
    expect(t(`cat <<< "${R} t5"`)).toEqual([]);
  });
});
