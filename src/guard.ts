// Find `hc read <terminal>` in a shell command, for the PreToolUse hook that sends agents to `hwt peek`.
// Only commands in command position count: `grep "hc read" src` is not a read. Shells' -c strings, eval and
// $(…)/`…` are looked into.

/** One `hc read`: its terminal, or null when it can't be known from the text (none given, $var, $(…)). */
export interface HcRead {
  target: string | null;
}

/** A here-document's opener at s[i] (`<<EOF`, `<<-'EOF'`): its delimiter, and where the opener ends. */
function heredocAt(s: string, i: number): Heredoc & { end: number } | null {
  if (s[i] !== "<" || s[i + 1] !== "<" || s[i + 2] === "<" || s[i - 1] === "<") return null;
  let j = i + 2;
  const strip = s[j] === "-";
  if (strip) j++;
  while (s[j] === " " || s[j] === "\t") j++;
  let delim = "";
  let quoted = false;
  let q: string | null = null;
  for (; j < s.length; j++) {
    const c = s[j]!;
    if (q) {
      if (c === q) q = null;
      else delim += c;
    } else if (c === "'" || c === '"') {
      q = c;
      quoted = true;
    } else if (c === "\\" && j + 1 < s.length) {
      delim += s[++j];
      quoted = true;
    } else if (/[\s;&|()<>]/.test(c)) break;
    else delim += c;
  }
  return delim ? { delim, strip, quoted, end: j } : null;
}

interface Heredoc {
  delim: string;
  /** <<- : tabs before the delimiter line don't count. */
  strip: boolean;
  /** The delimiter was quoted: nothing in the body is expanded. */
  quoted: boolean;
  /** A shell reads it (bash <<EOF): the body is commands. */
  run?: boolean;
}

/**
 * Where the bodies of <docs> end: just after each one's delimiter line (<from>: the start of the first body
 * line). The $(…) and `…` of a body with an unquoted delimiter still run: they go to <subs>.
 */
function skipBodies(s: string, from: number, docs: Heredoc[], subs: string[]): number {
  let at = from;
  for (const d of docs) {
    for (;;) {
      if (at >= s.length) return s.length;
      const nl = s.indexOf("\n", at);
      const line = s.slice(at, nl < 0 ? s.length : nl);
      at = nl < 0 ? s.length : nl + 1;
      if ((d.strip ? line.replace(/^\t+/, "") : line) === d.delim) break;
      if (d.run) subs.push(line);
      else if (!d.quoted) for (const m of line.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) subs.push(m[1] ?? m[2] ?? "");
    }
  }
  return at;
}

/**
 * Split on ; & | && || newlines and ( ), outside quotes. Command substitutions come back as their own commands.
 * Here-document bodies are text, not commands: `hwt new --task "$(cat <<'EOF' … EOF)"` may mention hc read.
 */
function commands(s: string, out: string[][], depth: number): void {
  if (depth > 4) return;
  let words: string[] = [];
  let cur = "";
  let inWord = false;
  let q: '"' | "'" | null = null;
  const endWord = () => {
    if (inWord) words.push(cur);
    cur = "";
    inWord = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  /** The text of $( … ) or ` … ` starting at i (just after the opener), and where it ends. */
  const sub = (i: number, close: string): [string, number] => {
    let level = 1;
    let j = i;
    const docs: Heredoc[] = [];
    for (; j < s.length; j++) {
      const h = heredocAt(s, j);
      if (h) {
        docs.push(h);
        j = h.end - 1;
      } else if (s[j] === "\n" && docs.length) {
        j = skipBodies(s, j + 1, docs.splice(0), []) - 1;
      } else if (close === ")" && s[j] === "(") level++;
      else if (s[j] === close && --level === 0) break;
    }
    return [s.slice(i, j), j];
  };
  const pending: Heredoc[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
      continue;
    }
    if (!q) {
      const h = heredocAt(s, i);
      if (h) {
        endWord();
        pending.push({ ...h, run: words.some((w) => SHELLS.has(base(w))) });
        i = h.end - 1;
        continue;
      }
      if (c === "\n" && pending.length) {
        endCmd();
        const subs: string[] = [];
        i = skipBodies(s, i + 1, pending.splice(0), subs) - 1;
        for (const x of subs) commands(x, out, depth + 1);
        continue;
      }
    }
    if (c === "$" && s[i + 1] === "(") {
      const [inner, j] = sub(i + 2, ")");
      commands(inner, out, depth + 1);
      cur += "$(…)";
      inWord = true;
      i = j;
      continue;
    }
    if (c === "`") {
      const [inner, j] = sub(i + 1, "`");
      commands(inner, out, depth + 1);
      cur += "$(…)";
      inWord = true;
      i = j;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === "\\" && i + 1 < s.length) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      inWord = true;
    } else if (c === "\\" && i + 1 < s.length) {
      if (s[i + 1] !== "\n") cur += s[i + 1];
      i++;
      inWord = inWord || s[i] !== "\n";
    } else if (c === ";" || c === "&" || c === "|" || c === "\n" || c === "(" || c === ")") {
      endCmd();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      cur += c;
      inWord = true;
    }
  }
  endCmd();
}

const base = (w: string) => w.split("/").pop() ?? w;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
/** Programs that run the rest of their words as a command. */
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "sudo", "time", "nice", "builtin", "caffeinate", "xargs"]);
/** Shell words that come before a command: `do hc read t1`. */
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}"]);
const DYNAMIC = /[$`*?]/;

function readsIn(words: string[], out: HcRead[], depth: number): void {
  let i = 0;
  // Skip what only runs the command: VAR=x, env/sudo/…, timeout N.
  for (;;) {
    const w = words[i];
    if (w === undefined) return;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || KEYWORDS.has(w)) i++;
    else if (WRAPPERS.has(base(w))) {
      i++;
      while (words[i]?.startsWith("-")) i++;
    } else if (base(w) === "timeout" || base(w) === "gtimeout") {
      i++;
      while (words[i]?.startsWith("-")) i++;
      i++; // the duration
    } else break;
  }
  const prog = base(words[i]!);
  const rest = words.slice(i + 1);
  if (prog === "eval") return void commandsReads(rest.join(" "), out, depth + 1);
  if (SHELLS.has(prog)) {
    const c = rest.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w));
    if (c >= 0 && rest[c + 1] !== undefined) commandsReads(rest[c + 1]!, out, depth + 1);
    return;
  }
  if (prog !== "hc") return;
  let j = 0;
  while (rest[j]?.startsWith("-")) j++; // hc's own options (--json)
  if (rest[j] !== "read") return;
  const args = rest.slice(j + 1);
  if (args.some((a) => a === "-h" || a === "--help")) return;
  let target: string | null = null;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === "--lines") k++;
    else if (a.startsWith("-")) continue;
    else {
      target = DYNAMIC.test(a) ? null : a;
      break;
    }
  }
  out.push({ target });
}

function commandsReads(s: string, out: HcRead[], depth: number): void {
  if (depth > 4) return;
  const cmds: string[][] = [];
  commands(s, cmds, depth);
  for (const w of cmds) readsIn(w, out, depth);
}

/** Every `hc read` the command would run. */
export function hcReads(command: string): HcRead[] {
  const out: HcRead[] = [];
  commandsReads(command, out, 0);
  return out;
}
