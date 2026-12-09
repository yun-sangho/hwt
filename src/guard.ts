// Find `hc read <terminal>` in a shell command, for the PreToolUse hook that sends agents to `hwt peek`.
// Only commands in command position count: `grep "hc read" src` is not a read. Shells' -c strings, eval and
// $(…)/`…` are looked into.

/** One `hc read`: its terminal, or null when it can't be known from the text (none given, $var, $(…)). */
export interface HcRead {
  target: string | null;
}

/** Split on ; & | && || newlines and ( ), outside quotes. Command substitutions come back as their own commands. */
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
    for (; j < s.length; j++) {
      if (close === ")" && s[j] === "(") level++;
      else if (s[j] === close && --level === 0) break;
    }
    return [s.slice(i, j), j];
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
      continue;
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
