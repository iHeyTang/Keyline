export type ShellRmRiskLevel = "none" | "safe_temp" | "workspace_cleanup" | "high_risk";

export type DestructiveCommandRiskLevel = "none" | "safe_temp" | "workspace_cleanup" | "high_risk";

export interface DestructiveCommandRiskAnalysis {
  /** Highest risk tier among all destructive (`-r`/`-f`) `rm` invocations in the command. */
  rmRisk: ShellRmRiskLevel;
  /** Number of recursive/force `rm` invocations detected in the command. */
  destructiveRmCount: number;
  /** True if non-`rm` catastrophic patterns matched (sudo, git push -f, system dirs, curl|sh, etc.). */
  hasOtherHighRisk: boolean;
  /** Combined risk level (`high_risk` whenever `hasOtherHighRisk` or `rmRisk === "high_risk"`). */
  level: DestructiveCommandRiskLevel;
}

const RISK_ORDER: Record<ShellRmRiskLevel, number> = {
  none: 0,
  safe_temp: 1,
  workspace_cleanup: 2,
  high_risk: 3,
};

function maxRisk(a: ShellRmRiskLevel, b: ShellRmRiskLevel): ShellRmRiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

const NON_RM_HIGH_RISK_PATTERNS: readonly RegExp[] = [
  /\b(sudo|su\s+-|mkfs|fdisk|diskutil\s+erase|dd\s+if=|shutdown|reboot|halt|poweroff|killall|launchctl\s+(?:unload|remove|bootout))\b/,
  /\b(chmod\s+-r|chown\s+-r)\b/,
  /\bgit\s+(?:push\s+(?:--force|-f)|reset\s+--hard|clean\s+-[a-z]*f)\b/,
  /\b(drop\s+(?:table|database)|truncate\s+table)\b/,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z)?sh\b/,
  /(?:^|[\s"'=])(?:\/etc\/|\/system\/|\/library\/launch|\/usr\/local\/bin\/|~\/\.ssh\/)/,
];

/**
 * Raw fail-closed detector for any `rm` invocation carrying recursive or force flags
 * (`-r`, `-R`, `-f`, `--recursive`, `--force`), including quoted or escaped `rm` and `/bin/rm`.
 * Used to guarantee fail-closed behavior: if ANY match is not positively parsed and proven safe,
 * the entire command stays `high_risk`.
 */
const RAW_DESTRUCTIVE_RM_RE =
  /(?:^|[^\w./-])["']?(?:\/(?:usr\/)?bin\/)?\\?rm["']?(?=\s)(?:[^\n;&|()]*?\s)?["']?(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--(?:recursive|force))\b/g;

const WRAPPER_BINS = new Set(["env", "command", "nohup", "time", "builtin"]);

const SAFE_WORKSPACE_CLEANUP_DIRS = new Set([
  "dist",
  "build",
  "out",
  "output",
  "target",
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".astro",
  ".vite",
  ".turbo",
  ".parcel-cache",
  ".cache",
  ".webpack",
  ".rollup.cache",
  "coverage",
  ".nyc_output",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".venv",
  "venv",
  ".gradle",
  ".build",
  "deriveddata",
  "tmp",
  ".tmp",
  "temp",
  ".temp",
  "storybook-static",
  "playwright-report",
  "test-results",
  "artifacts",
]);

type PrevOperator = "start" | "newline" | ";" | "&&" | "||" | "|";

interface RawShellSegment {
  text: string;
  prevOp: PrevOperator;
}

interface ShellToken {
  text: string;
  raw: string;
  quoted: boolean;
  /** True if the entire token came from a single-quoted literal (no `$VAR` expansion). */
  allSingleQuoted: boolean;
  /** True if any `$` expansion appeared inside single quotes. */
  hasSingleQuotedDollar: boolean;
}

interface VerifiedTempVarInfo {
  /** True if `mktemp` failure is prevented from leaving this var empty at subsequent statements. */
  guarded: boolean;
  /** `&&` chain group id where the `mktemp` assignment happened. */
  chainGroup: number;
}

type CwdContext = "workspace" | "safe_temp" | "unknown_outside";

interface AnalysisState {
  hasErrexit: boolean;
  hasNounset: boolean;
  cwdContext: CwdContext;
  chainGroup: number;
  verifiedTempVars: Map<string, VerifiedTempVarInfo>;
  allSingleMktempVars: Set<string>;
  singleAssignCounts: Map<string, number>;
  tmpdirMutated: boolean;
  parsedDestructiveRmCount: number;
  worstRmRisk: ShellRmRiskLevel;
}

function basenameBinary(token: string): string {
  const cleaned = token.trim().replace(/^\\+/, "");
  if (!cleaned) return "";
  const slash = cleaned.lastIndexOf("/");
  return (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
}

/**
 * Unwraps an outer `sh -c '...'`, `bash -lc "..."`, or `zsh -c '...'` ONLY when the entire
 * command string is that single shell invocation (i.e. nothing follows the closing quote).
 */
export function unwrapSingleOuterShellInvocation(command: string): string {
  const trimmed = command.trim();
  const prefixMatch = trimmed.match(/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-zA-Z]*c\s+/);
  if (!prefixMatch) return trimmed;
  const rest = trimmed.slice(prefixMatch[0].length).trim();
  if (!rest) return trimmed;

  const quote = rest[0];
  if (quote === "'") {
    // POSIX single-quoted string, allowing '\'' escapes
    let i = 0;
    let out = "";
    while (i < rest.length) {
      if (rest[i] === "'") {
        i += 1;
        while (i < rest.length && rest[i] !== "'") {
          out += rest[i]!;
          i += 1;
        }
        if (i >= rest.length) return trimmed; // Unterminated
        i += 1; // Consume closing '
        if (rest.slice(i, i + 2) === "\\'") {
          out += "'";
          i += 2;
          continue;
        }
        break;
      }
      return trimmed;
    }
    if (i !== rest.length) return trimmed; // Trailing commands after quote -> do not unwrap!
    return out.trim() || trimmed;
  }

  if (quote === '"') {
    let i = 1;
    let out = "";
    while (i < rest.length) {
      const ch = rest[i]!;
      if (ch === "\\" && i + 1 < rest.length) {
        const next = rest[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          out += next;
          i += 2;
          continue;
        }
        out += ch + next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        if (i !== rest.length - 1) return trimmed; // Trailing commands after closing quote
        return out.trim() || trimmed;
      }
      out += ch;
      i += 1;
    }
    return trimmed; // Unterminated
  }

  return trimmed;
}

/**
 * Strips `#` comments outside quotes on non-heredoc lines while keeping heredoc bodies intact
 * in `commentStrippedFull` (so any `rm -rf` hidden inside a heredoc still fails closed!),
 * and collects only executable non-heredoc shell lines in `shellLines`.
 */
function preprocessShellSource(source: string): {
  shellLines: string[];
  commentStrippedFull: string;
} {
  const normalized = source.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const rawShellLines: string[] = [];
  const fullLines: string[] = [];
  const pendingHeredocs: string[] = [];

  for (const rawLine of rawLines) {
    if (pendingHeredocs.length > 0) {
      fullLines.push(rawLine);
      const target = pendingHeredocs[0]!;
      const strippedLine = rawLine.replace(/^\t+/, "").trim();
      if (strippedLine === target) {
        pendingHeredocs.shift();
      }
      continue;
    }

    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    let codePart = "";
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i]!;
      if (escaped) {
        codePart += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        codePart += ch;
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        codePart += ch;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        codePart += ch;
        continue;
      }
      if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(rawLine[i - 1]!))) {
        break;
      }
      codePart += ch;
    }

    const heredocRe = /(?<!<)<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_-]*))/g;
    let hm: RegExpExecArray | null;
    while ((hm = heredocRe.exec(codePart)) !== null) {
      const delim = hm[2] ?? hm[3] ?? hm[4];
      if (delim) pendingHeredocs.push(delim);
    }

    fullLines.push(codePart);
    if (codePart.trim()) {
      rawShellLines.push(codePart);
    }
  }

  // Join backslash line continuations
  const shellLines: string[] = [];
  let acc = "";
  for (const line of rawShellLines) {
    if (/\\$/.test(line.trimEnd())) {
      acc += line.replace(/\\\s*$/, " ");
    } else {
      acc += line;
      shellLines.push(acc);
      acc = "";
    }
  }
  if (acc.trim()) shellLines.push(acc);

  return {
    shellLines,
    commentStrippedFull: fullLines.join("\n"),
  };
}

function splitLineIntoSegmentsWithOps(line: string, lineIndex: number): RawShellSegment[] {
  const segments: RawShellSegment[] = [];
  let cur = "";
  let prevOp: PrevOperator = lineIndex === 0 ? "start" : "newline";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;
  let backtick = false;

  const flush = (nextOp: PrevOperator) => {
    const trimmed = cur.trim();
    if (trimmed) {
      segments.push({ text: trimmed, prevOp });
    }
    cur = "";
    prevOp = nextOp;
  };

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble && !backtick) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle && !backtick) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (ch === "`" && !inSingle) {
      backtick = !backtick;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble && !backtick) {
      if (ch === "(") {
        parenDepth += 1;
        cur += ch;
        continue;
      }
      if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        cur += ch;
        continue;
      }
      if (parenDepth === 0) {
        const next = line[i + 1];
        if (ch === ";") {
          flush(";");
          continue;
        }
        if (ch === "&" && next === "&") {
          flush("&&");
          i += 1;
          continue;
        }
        if (ch === "|" && next === "|") {
          flush("||");
          i += 1;
          continue;
        }
        if (ch === "|") {
          flush("|");
          continue;
        }
      }
    }
    cur += ch;
  }
  if (cur.trim()) {
    segments.push({ text: cur.trim(), prevOp });
  }
  return segments;
}

function tokenizeShellSegment(segment: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let text = "";
  let raw = "";
  let hasPart = false;
  let quoted = false;
  let sawUnquotedOrDouble = false;
  let sawSingle = false;
  let hasSingleQuotedDollar = false;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let cmdSubDepth = 0;
  let cmdSubInSingle = false;
  let cmdSubInDouble = false;
  let cmdSubEscaped = false;
  let escaped = false;

  const push = () => {
    if (!hasPart) return;
    tokens.push({
      text,
      raw,
      quoted,
      allSingleQuoted: sawSingle && !sawUnquotedOrDouble,
      hasSingleQuotedDollar,
    });
    text = "";
    raw = "";
    hasPart = false;
    quoted = false;
    sawUnquotedOrDouble = false;
    sawSingle = false;
    hasSingleQuotedDollar = false;
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (cmdSubDepth > 0) {
      text += ch;
      raw += ch;
      hasPart = true;
      sawUnquotedOrDouble = true;
      if (cmdSubEscaped) {
        cmdSubEscaped = false;
      } else if (ch === "\\" && !cmdSubInSingle) {
        cmdSubEscaped = true;
      } else if (ch === "'" && !cmdSubInDouble) {
        cmdSubInSingle = !cmdSubInSingle;
      } else if (ch === '"' && !cmdSubInSingle) {
        cmdSubInDouble = !cmdSubInDouble;
      } else if (!cmdSubInSingle && !cmdSubInDouble) {
        if (ch === "(") cmdSubDepth += 1;
        else if (ch === ")") cmdSubDepth -= 1;
      }
      continue;
    }
    if (escaped) {
      text += ch;
      raw += "\\" + ch;
      hasPart = true;
      sawUnquotedOrDouble = true;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasPart = true;
      continue;
    }
    if (!inSingle && !inBacktick && ch === "$" && segment[i + 1] === "(") {
      cmdSubDepth = 1;
      cmdSubInSingle = false;
      cmdSubInDouble = false;
      cmdSubEscaped = false;
      text += "$(";
      raw += "$(";
      hasPart = true;
      sawUnquotedOrDouble = true;
      i += 1;
      continue;
    }
    if (!inSingle && ch === "`") {
      inBacktick = !inBacktick;
      text += ch;
      raw += ch;
      hasPart = true;
      sawUnquotedOrDouble = true;
      continue;
    }
    if (ch === "'" && !inDouble && !inBacktick) {
      inSingle = !inSingle;
      quoted = true;
      sawSingle = true;
      raw += ch;
      hasPart = true;
      continue;
    }
    if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
      quoted = true;
      sawUnquotedOrDouble = true;
      raw += ch;
      hasPart = true;
      continue;
    }
    if (!inSingle && !inDouble && !inBacktick && /\s/.test(ch)) {
      push();
      continue;
    }
    if (inSingle && ch === "$") {
      hasSingleQuotedDollar = true;
    }
    if (!inSingle) {
      sawUnquotedOrDouble = true;
    }
    text += ch;
    raw += ch;
    hasPart = true;
  }
  if (escaped) {
    text += "\\";
    raw += "\\";
  }
  push();
  return tokens;
}

function isHarmlessRedirectPair(tok: ShellToken, next?: ShellToken): boolean {
  return !tok.quoted
    && /^(?:\d*>>?|&>>?)$/.test(tok.text)
    && Boolean(next && next.text === "/dev/null");
}

function isHarmlessAttachedRedirect(tok: ShellToken): boolean {
  return !tok.quoted && /^(?:(?:\d*>>?|&>>?)\/dev\/null|\d*>&\d+)$/.test(tok.text);
}

function stripLeadingControlPrefixes(tokens: ShellToken[]): {
  tokens: ShellToken[];
  inConditionPrefix: boolean;
} {
  let idx = 0;
  let inConditionPrefix = false;
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    if (t.quoted) break;
    // Strip function declaration prefix: `cleanup() { ...` or `function cleanup { ...` or `function cleanup() { ...`
    if (t.text === "function" && idx + 1 < tokens.length && !tokens[idx + 1]!.quoted) {
      let nextIdx = idx + 2;
      if (nextIdx < tokens.length && !tokens[nextIdx]!.quoted && tokens[nextIdx]!.text === "()") {
        nextIdx += 1;
      }
      if (nextIdx < tokens.length && !tokens[nextIdx]!.quoted && tokens[nextIdx]!.text === "{") {
        idx = nextIdx + 1;
        continue;
      }
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*\(\)$/.test(t.text) && idx + 1 < tokens.length && !tokens[idx + 1]!.quoted && tokens[idx + 1]!.text === "{") {
      idx += 2;
      continue;
    }
    if (t.text === "if" || t.text === "elif" || t.text === "while" || t.text === "until") {
      inConditionPrefix = true;
      idx += 1;
      continue;
    }
    if (t.text === "then" || t.text === "else" || t.text === "do" || t.text === "!" || t.text === "{") {
      idx += 1;
      continue;
    }
    break;
  }
  let end = tokens.length;
  while (end > idx && !tokens[end - 1]!.quoted && (tokens[end - 1]!.text === "}" || tokens[end - 1]!.text === "fi" || tokens[end - 1]!.text === "done")) {
    end -= 1;
  }
  return { tokens: tokens.slice(idx, end), inConditionPrefix };
}

function countRawDestructiveRmOccurrences(commentStrippedFull: string): number {
  RAW_DESTRUCTIVE_RM_RE.lastIndex = 0;
  let count = 0;
  while (RAW_DESTRUCTIVE_RM_RE.exec(commentStrippedFull) !== null) {
    count += 1;
  }
  return count;
}

function isSafeLiteralTempPath(path: string, allowInnerWildcard: boolean): boolean {
  if (!path || path.includes("\0") || path.includes("\n") || path.includes("\r")) return false;
  if (/[`$;|&?[\]{}]/.test(path)) return false;
  const match = path.match(/^\/(?:(?:private|var)\/)?tmp\/(.+)$/);
  if (!match) return false;
  const rest = match[1]!;
  const rawSegs = rest.split("/");
  // Reject any `..` or `.` segment anywhere
  if (rawSegs.some((s) => s === ".." || s === ".")) return false;
  const nonEmpty = rawSegs.filter(Boolean);
  if (nonEmpty.length === 0) return false;
  // First subdir under /tmp MUST be concrete with zero wildcards
  const first = nonEmpty[0]!;
  if (first.includes("*")) return false;
  if (!allowInnerWildcard && nonEmpty.some((s) => s.includes("*"))) return false;
  return true;
}

function isSafeRelativeSubpath(subpath: string, allowWildcard: boolean): boolean {
  if (!subpath || subpath.includes("\0") || subpath.includes("\n") || subpath.includes("\r")) return false;
  if (subpath.startsWith("/") || subpath.startsWith("~")) return false;
  if (/[`$;|&?[\]{}]/.test(subpath)) return false;
  const rawSegs = subpath.split("/");
  if (rawSegs.some((s) => s === ".." || s === ".")) return false;
  const nonEmpty = rawSegs.filter(Boolean);
  if (nonEmpty.length === 0) return false;
  if (!allowWildcard && nonEmpty.some((s) => s.includes("*"))) return false;
  return true;
}

function isSafeMktempDirArg(dirArg: string, tmpdirMutated: boolean): boolean {
  const cleaned = dirArg.trim().replace(/\/+$/, "");
  if (cleaned === "/tmp" || cleaned === "/private/tmp" || cleaned === "/var/tmp") {
    return true;
  }
  if (!tmpdirMutated && (cleaned === "$TMPDIR" || cleaned === "${TMPDIR}" || cleaned === "${TMPDIR:-/tmp}")) {
    return true;
  }
  return isSafeLiteralTempPath(dirArg.trim(), false);
}

/**
 * Validates that an expression inside `$(...)` or `` `...` `` is a single clean `mktemp` call
 * that creates a temporary file/directory under system temp (`/tmp` / `$TMPDIR`), never in cwd or outside `/tmp`.
 */
function isSafeMktempCommand(innerCommand: string, tmpdirMutated: boolean): boolean {
  const trimmed = innerCommand.trim();
  if (!trimmed || trimmed.includes("\n")) return false;
  const segs = splitLineIntoSegmentsWithOps(trimmed, 0);
  if (segs.length !== 1) return false;
  const tokens = tokenizeShellSegment(segs[0]!.text);
  if (tokens.length === 0) return false;

  let idx = 0;
  while (idx < tokens.length && !tokens[idx]!.quoted && WRAPPER_BINS.has(basenameBinary(tokens[idx]!.text))) {
    idx += 1;
  }
  const cmdTokens = tokens.slice(idx);
  if (cmdTokens.length === 0) return false;
  if (basenameBinary(cmdTokens[0]!.text) !== "mktemp") return false;

  let hasTempDirFlag = false;
  const positionals: string[] = [];
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = cmdTokens[i]!;
    if (isHarmlessRedirectPair(tok, cmdTokens[i + 1])) {
      i += 1;
      continue;
    }
    if (isHarmlessAttachedRedirect(tok)) {
      continue;
    }
    const text = tok.text;
    if (text.includes("$(") || text.includes("`") || text.includes("..")) return false;
    if (text === "--") {
      for (let j = i + 1; j < cmdTokens.length; j += 1) {
        positionals.push(cmdTokens[j]!.text);
      }
      break;
    }
    if (text === "-p" || text === "--tmpdir") {
      const next = cmdTokens[i + 1];
      if (!next) return false;
      if (!isSafeMktempDirArg(next.text, tmpdirMutated)) return false;
      hasTempDirFlag = true;
      i += 1;
      continue;
    }
    if (text.startsWith("--tmpdir=")) {
      const val = text.slice("--tmpdir=".length);
      if (val && !isSafeMktempDirArg(val, tmpdirMutated)) return false;
      hasTempDirFlag = true;
      continue;
    }
    if (text === "-t") {
      const next = cmdTokens[i + 1];
      if (!next || next.text.includes("/") || next.text.includes("..")) return false;
      hasTempDirFlag = true;
      i += 1;
      continue;
    }
    if (text.startsWith("--suffix=")) {
      const val = text.slice("--suffix=".length);
      if (val.includes("/") || val.includes("..")) return false;
      continue;
    }
    if (text === "--directory" || text === "--quiet" || /^-[dqu]+$/.test(text)) {
      continue;
    }
    if (text.startsWith("-")) {
      // Unknown mktemp option -> fail closed
      return false;
    }
    positionals.push(text);
  }

  if (positionals.length === 0) {
    return true;
  }
  if (positionals.length > 1) return false;

  const template = positionals[0]!;
  if (template.includes("..") || /[`|;&?[\]{}]/.test(template)) return false;
  if (template.includes("/")) {
    if (isSafeLiteralTempPath(template, false)) return true;
    if (!tmpdirMutated) {
      const tmpdirMatch = template.match(/^\$(?:TMPDIR|\{TMPDIR(?::-\/tmp)?\})\/(.+)$/);
      if (tmpdirMatch && isSafeRelativeSubpath(tmpdirMatch[1]!, false)) {
        return true;
      }
    }
    return false;
  }
  // Bare positional template without `/` only goes into temp dir if `-t` / `-p` / `--tmpdir` was set
  // (GNU mktemp without `-t` creates bare templates in cwd!).
  return hasTempDirFlag;
}

/**
 * Extracts a top-level variable assignment from a statement segment:
 * supports `VAR=rhs`, `export VAR=rhs`, `local VAR=rhs`, `readonly VAR=rhs`, `declare ... VAR=rhs`.
 */
function parseSimpleAssignment(tokens: ShellToken[]): {
  varName: string;
  rhsText: string;
  rhsToken: ShellToken;
  isAppend: boolean;
} | null {
  if (tokens.length === 0) return null;
  let idx = 0;
  const first = tokens[0]!;
  if (!first.quoted && (first.text === "export" || first.text === "local" || first.text === "readonly" || first.text === "declare" || first.text === "typeset")) {
    idx = 1;
    while (idx < tokens.length && !tokens[idx]!.quoted && tokens[idx]!.text.startsWith("-")) {
      idx += 1;
    }
  }
  if (idx !== tokens.length - 1) return null;
  const assignTok = tokens[idx]!;
  if (assignTok.allSingleQuoted) return null;
  const eqMatch = assignTok.text.match(/^([A-Za-z_][A-Za-z0-9_]*)(\+?=)([\s\S]*)$/);
  if (!eqMatch) return null;
  return {
    varName: eqMatch[1]!,
    isAppend: eqMatch[2] === "+=",
    rhsText: eqMatch[3]!,
    rhsToken: assignTok,
  };
}

/**
 * Scans all variable writes/mutations in the script (including inside `trap` strings and simple subshells)
 * so only strictly single-assignment variables can be trusted as verified `mktemp` variables.
 */
function collectVariableMutationCounts(segments: RawShellSegment[]): {
  counts: Map<string, number>;
  singleMktempCandidates: Set<string>;
  tmpdirMutated: boolean;
} {
  const counts = new Map<string, number>();
  const mktempHits = new Map<string, boolean>();
  const bump = (name: string) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };

  const scanSegments = (segs: RawShellSegment[], depth: number) => {
    if (depth > 3) return;
    for (const seg of segs) {
      const { tokens } = stripLeadingControlPrefixes(tokenizeShellSegment(seg.text));
      if (tokens.length === 0) continue;

      const assign = parseSimpleAssignment(tokens);
      if (assign) {
        bump(assign.varName);
        if (!assign.isAppend) {
          const inner = extractSingleCommandSubstitution(assign.rhsText);
          if (inner !== null && isSafeMktempCommand(inner, false)) {
            mktempHits.set(assign.varName, true);
          }
        }
        continue;
      }

      // Check prefix env assignments (`FOO=1 cmd`), `unset VAR`, `read VAR`, multi-arg `export A=1 B=2`
      const first = tokens[0]!;
      const firstBin = !first.quoted ? basenameBinary(first.text) : "";
      if (firstBin === "export" || firstBin === "local" || firstBin === "readonly" || firstBin === "declare" || firstBin === "typeset") {
        for (let i = 1; i < tokens.length; i += 1) {
          const t = tokens[i]!;
          if (!t.quoted && t.text.startsWith("-")) continue;
          const m = t.text.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=|$)/);
          if (m) bump(m[1]!);
        }
        continue;
      }
      if (firstBin === "unset") {
        for (let i = 1; i < tokens.length; i += 1) {
          const t = tokens[i]!;
          if (!t.quoted && t.text.startsWith("-")) continue;
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t.text)) bump(t.text);
        }
        continue;
      }
      if (firstBin === "read") {
        for (let i = 1; i < tokens.length; i += 1) {
          const t = tokens[i]!;
          if (!t.quoted && t.text.startsWith("-")) continue;
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t.text)) bump(t.text);
        }
        continue;
      }
      if (firstBin === "trap") {
        const action = extractTrapActionString(tokens);
        if (action) {
          const innerPrep = preprocessShellSource(action);
          const innerSegs: RawShellSegment[] = [];
          innerPrep.shellLines.forEach((l, li) => {
            innerSegs.push(...splitLineIntoSegmentsWithOps(l, li));
          });
          scanSegments(innerSegs, depth + 1);
        }
        continue;
      }

      // Leading inline assignment before a command: `FOO=bar cmd`
      for (const t of tokens) {
        if (!t.quoted && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(t.text)) {
          const name = t.text.split(/\+?=/, 1)[0]!;
          bump(name);
        } else {
          break;
        }
      }
    }
  };

  scanSegments(segments, 0);

  const tmpdirMutated = (counts.get("TMPDIR") ?? 0) > 0;
  const singleMktempCandidates = new Set<string>();
  for (const [name, isMktemp] of mktempHits.entries()) {
    if (isMktemp && counts.get(name) === 1 && !tmpdirMutated) {
      singleMktempCandidates.add(name);
    }
  }
  return { counts, singleMktempCandidates, tmpdirMutated };
}

function extractSingleCommandSubstitution(rhs: string): string | null {
  const trimmed = rhs.trim();
  if (trimmed.startsWith("$(") && trimmed.endsWith(")")) {
    // Ensure the opening $( matches the final ) with no trailing characters
    let depth = 1;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 2; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble) {
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) {
            return i === trimmed.length - 1 ? trimmed.slice(2, -1).trim() : null;
          }
        }
      }
    }
    return null;
  }
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    if (inner.includes("`")) return null;
    return inner.trim();
  }
  return null;
}

function extractTrapActionString(tokens: ShellToken[]): string | null {
  // Syntax: trap [--] <action> <sigspec...>
  // Ignore resets: `trap - EXIT`, `trap '' EXIT`, `trap -p`, `trap -l`
  let idx = 1;
  while (idx < tokens.length && !tokens[idx]!.quoted) {
    const t = tokens[idx]!.text;
    if (t === "--") {
      idx += 1;
      break;
    }
    if (t === "-p" || t === "-l") return null;
    if (t.startsWith("-") && t.length > 1) {
      idx += 1;
      continue;
    }
    break;
  }
  if (tokens.length - idx < 2) return null;
  const action = tokens[idx]!.text.trim();
  if (!action || action === "-") return null;
  return action;
}

function extractNonEmptyGuardVar(tokens: ShellToken[]): string | undefined {
  // Matches `[ -n "$VAR" ]`, `[[ -n "$VAR" ]]`, `test -n "$VAR"`, `[ -d "$VAR" ]`, `[[ -d "$VAR" ]]`
  if (tokens.length < 3) return undefined;
  const head = tokens[0]!.text;
  if (head !== "[" && head !== "[[" && head !== "test") return undefined;
  const flag = tokens[1]!.text;
  if (flag !== "-n" && flag !== "-d" && flag !== "-e") return undefined;
  const arg = tokens[2]!;
  if (arg.allSingleQuoted || arg.hasSingleQuotedDollar) return undefined;
  const varMatch = arg.text.match(/^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?::-)?\})$/);
  if (!varMatch) return undefined;
  if (head === "[" && tokens[3]?.text !== "]") return undefined;
  if (head === "[[" && tokens[3]?.text !== "]]") return undefined;
  if (head === "test" && tokens.length !== 3) return undefined;
  return varMatch[1] ?? varMatch[2];
}

function updateSetFlags(tokens: ShellToken[], state: AnalysisState): void {
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.quoted) continue;
    const text = t.text;
    if (text === "--") break;
    if (text === "-o" && tokens[i + 1]) {
      const opt = tokens[i + 1]!.text.toLowerCase();
      if (opt === "errexit") state.hasErrexit = true;
      if (opt === "nounset") state.hasNounset = true;
      i += 1;
      continue;
    }
    if (text === "+o" && tokens[i + 1]) {
      const opt = tokens[i + 1]!.text.toLowerCase();
      if (opt === "errexit") state.hasErrexit = false;
      if (opt === "nounset") state.hasNounset = false;
      i += 1;
      continue;
    }
    if (/^-[a-zA-Z]+$/.test(text)) {
      if (text.includes("e")) state.hasErrexit = true;
      if (text.includes("u")) state.hasNounset = true;
      if (text.endsWith("o") && tokens[i + 1]) {
        const opt = tokens[i + 1]!.text.toLowerCase();
        if (opt === "errexit") state.hasErrexit = true;
        if (opt === "nounset") state.hasNounset = true;
        i += 1;
      }
      continue;
    }
    if (/^\+[a-zA-Z]+$/.test(text)) {
      if (text.includes("e")) state.hasErrexit = false;
      if (text.includes("u")) state.hasNounset = false;
    }
  }
}

function classifySafeTempPathToken(
  tok: ShellToken,
  state: AnalysisState,
  opts: { guardedNonEmptyVar?: string; insideTrap: boolean },
): boolean {
  const path = tok.text;
  if (!path || path.includes("\0") || path.includes("\n") || path.includes("\r")) return false;
  if (path.includes("$(") || path.includes("`")) return false;

  // (A) Explicit literal path under /tmp/, /private/tmp/, /var/tmp/
  if (isSafeLiteralTempPath(path, true)) {
    return true;
  }

  // Variable expansions do NOT happen in single-quoted tokens
  if (!tok.allSingleQuoted && !tok.hasSingleQuotedDollar) {
    // (B) Explicit subpath under $TMPDIR (with empty-var protection & unmutated TMPDIR)
    if (!state.tmpdirMutated) {
      const tmpdirGuarded = path.match(/^\$\{TMPDIR(?::-\/tmp|:\?[^}]*)\}\/(.+)$/);
      if (tmpdirGuarded && isSafeRelativeSubpath(tmpdirGuarded[1]!, true)) {
        const firstSeg = tmpdirGuarded[1]!.split("/").filter(Boolean)[0] ?? "";
        if (firstSeg && !firstSeg.includes("*")) return true;
      }
      if (opts.guardedNonEmptyVar === "TMPDIR") {
        const tmpdirPlain = path.match(/^\$(?:TMPDIR|\{TMPDIR\})\/(.+)$/);
        if (tmpdirPlain && isSafeRelativeSubpath(tmpdirPlain[1]!, true)) {
          const firstSeg = tmpdirPlain[1]!.split("/").filter(Boolean)[0] ?? "";
          if (firstSeg && !firstSeg.includes("*")) return true;
        }
      }
    }

    // (C) Verified script-local mktemp variable:
    //  1) Bare variable (no subpath, no trailing slash): "$VAR", "${VAR}", "${VAR:-}", "${VAR:?...}"
    const bareVarMatch = path.match(/^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?::-|:\?[^}]*)?\})$/);
    if (bareVarMatch) {
      const varName = bareVarMatch[1] ?? bareVarMatch[2]!;
      if (state.verifiedTempVars.has(varName)) {
        return true;
      }
      // A `trap 'rm -rf "${TMP:-}"' EXIT` registered BEFORE the single `mktemp` line is also safe
      // for bare `$VAR` / `${VAR:-}` because `rm -rf ""` is a no-op if EXIT fires early.
      if (opts.insideTrap && state.allSingleMktempVars.has(varName)) {
        return true;
      }
      return false;
    }

    //  2) Variable + subpath: "$VAR/sub", "${VAR}/sub", "${VAR:?...}/sub"
    //     Explicitly reject `${VAR:-}/sub` because `:-` overrides `set -u` and would become `/sub` if empty!
    const subVarMatch = path.match(/^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(\:\?[^}]*)?\})\/(.*)$/);
    if (subVarMatch) {
      const varName = subVarMatch[1] ?? subVarMatch[2]!;
      const hasInlineAssert = Boolean(subVarMatch[3]);
      const rest = subVarMatch[4]!;
      const info = state.verifiedTempVars.get(varName);
      if (!info) return false;
      const emptyVarGuarded =
        hasInlineAssert
        || info.guarded
        || info.chainGroup === state.chainGroup
        || opts.guardedNonEmptyVar === varName;
      if (!emptyVarGuarded) return false;
      if (rest === "") {
        // Trailing slash `"$VAR/"` is safe only when empty-var is guarded (checked above)
        return true;
      }
      return isSafeRelativeSubpath(rest, true);
    }
  }

  // (D) Relative path when already `cd`-ed into a verified temp directory
  if (state.cwdContext === "safe_temp" && isSafeRelativeSubpath(path, true)) {
    const segs = path.replace(/^(?:\.\/)+/, "").split("/").filter(Boolean);
    if (segs.length > 0 && !segs[0]!.includes("*")) {
      return true;
    }
  }

  return false;
}

function classifyRmOperand(
  tok: ShellToken,
  opts: {
    isRecursive: boolean;
    isForce: boolean;
    state: AnalysisState;
    guardedNonEmptyVar?: string;
    insideTrap: boolean;
  },
): Exclude<ShellRmRiskLevel, "none"> {
  const path = tok.text;
  if (!path || path.includes("\0") || path.includes("\n") || path.includes("\r")) return "high_risk";
  if (path.includes("$(") || path.includes("`")) return "high_risk";
  if (path.startsWith("~") || path === "/" || path === "." || path === "./" || path === "*" || path === "./*" || path === "/*") {
    return "high_risk";
  }
  const rawSegs = path.split("/");
  if (rawSegs.some((s) => s === "..")) return "high_risk";

  // Tier 1: provably temp-scoped cleanup
  if (classifySafeTempPathToken(tok, opts.state, {
    guardedNonEmptyVar: opts.guardedNonEmptyVar,
    insideTrap: opts.insideTrap,
  })) {
    return "safe_temp";
  }

  // Tier 2: scoped cleanup strictly inside workspace cwd
  if (opts.state.cwdContext === "workspace" && !path.startsWith("/") && !/[`$;|&?[\]{}]/.test(path)) {
    const normalized = path.replace(/^(?:\.\/)+/, "");
    const segs = normalized.split("/").filter(Boolean);
    if (segs.length > 0) {
      const firstLower = segs[0]!.toLowerCase();
      const touchesDotGit = segs.some((s) => s.toLowerCase() === ".git");
      if (!touchesDotGit && firstLower !== "." && !firstLower.includes("*")) {
        if (opts.isRecursive) {
          // For recursive `rm -r`/`rm -rf`, require targeting (or deleting inside) a known disposable
          // build/cache/dependency directory (e.g. `dist`, `build`, `node_modules`, `packages/web/dist`).
          const hasKnownCleanupAncestor = segs.some((seg, idx) => {
            if (seg.includes("*")) return false;
            // Disallow wildcard in a segment BEFORE the cleanup dir
            for (let k = 0; k < idx; k += 1) {
              if (segs[k]!.includes("*")) return false;
            }
            return SAFE_WORKSPACE_CLEANUP_DIRS.has(seg.toLowerCase());
          });
          if (hasKnownCleanupAncestor) {
            return "workspace_cleanup";
          }
        } else if (opts.isForce) {
          // Non-recursive `rm -f` on a concrete relative file/symlink in workspace (no wildcards, no `.env*`)
          const hasWildcard = segs.some((s) => s.includes("*"));
          const lastLower = segs[segs.length - 1]!.toLowerCase();
          const isSensitiveEnv = lastLower === ".env" || lastLower.startsWith(".env.");
          if (!hasWildcard && !isSensitiveEnv) {
            return "workspace_cleanup";
          }
        }
      }
    }
  }

  return "high_risk";
}

function updateCwdContext(tokens: ShellToken[], state: AnalysisState, guardedNonEmptyVar?: string): void {
  // Skip flags like `cd -P dir` or `cd -- dir`
  let idx = 1;
  while (idx < tokens.length && !tokens[idx]!.quoted) {
    const t = tokens[idx]!.text;
    if (t === "--") {
      idx += 1;
      break;
    }
    if (t === "-L" || t === "-P") {
      idx += 1;
      continue;
    }
    break;
  }
  const target = tokens[idx];
  if (!target || target.text === "-" || target.text === "~" || target.text.startsWith("~/")) {
    // Bare `cd` goes to $HOME; `cd -` goes to unknown OLDPWD
    state.cwdContext = "unknown_outside";
    return;
  }
  if (classifySafeTempPathToken(target, state, { guardedNonEmptyVar, insideTrap: false })) {
    state.cwdContext = "safe_temp";
    return;
  }
  if (!target.text.startsWith("/") && isSafeRelativeSubpath(target.text, false)) {
    // Stay in current context (`workspace` stays `workspace`; `safe_temp` stays `safe_temp`)
    return;
  }
  state.cwdContext = "unknown_outside";
}

function processSegments(
  segments: RawShellSegment[],
  state: AnalysisState,
  opts: { insideTrap: boolean; depth: number },
): void {
  if (opts.depth > 3) {
    state.worstRmRisk = "high_risk";
    return;
  }

  let prevGuardNonEmptyVar: string | undefined;

  for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
    const seg = segments[sIdx]!;
    if (seg.prevOp !== "&&") {
      state.chainGroup += 1;
      prevGuardNonEmptyVar = undefined;
    }
    const guardedNonEmptyVar = seg.prevOp === "&&" ? prevGuardNonEmptyVar : undefined;
    prevGuardNonEmptyVar = undefined;

    const rawTokens = tokenizeShellSegment(seg.text);
    const { tokens, inConditionPrefix } = stripLeadingControlPrefixes(rawTokens);
    if (tokens.length === 0) continue;

    // Check `[ -n "$VAR" ]` guard for the next `&&` segment
    const nextGuard = extractNonEmptyGuardVar(tokens);
    if (nextGuard) {
      prevGuardNonEmptyVar = nextGuard;
      continue;
    }

    // Check variable assignment (mktemp or derived temp var)
    const assign = parseSimpleAssignment(tokens);
    if (assign && !assign.isAppend) {
      const assignCount = state.singleAssignCounts.get(assign.varName) ?? 0;
      if (assignCount === 1) {
        const innerCmd = extractSingleCommandSubstitution(assign.rhsText);
        if (innerCmd !== null && isSafeMktempCommand(innerCmd, state.tmpdirMutated)) {
          const nextSeg = segments[sIdx + 1];
          const nextTokens = nextSeg && nextSeg.prevOp === "||"
            ? stripLeadingControlPrefixes(tokenizeShellSegment(nextSeg.text)).tokens
            : [];
          const nextBin = nextTokens[0] ? basenameBinary(nextTokens[0].text) : "";
          const hasOrExitGuard = nextBin === "exit" || nextBin === "return";
          state.verifiedTempVars.set(assign.varName, {
            guarded: (!inConditionPrefix && state.hasErrexit) || hasOrExitGuard,
            chainGroup: state.chainGroup,
          });
          continue;
        }
        // 1-level derived temp var: `APP_DIR="$TMPDIR_MB/app"`
        const rhsToken: ShellToken = {
          text: assign.rhsText,
          raw: assign.rhsToken.raw,
          quoted: assign.rhsToken.quoted,
          allSingleQuoted: assign.rhsToken.allSingleQuoted,
          hasSingleQuotedDollar: assign.rhsToken.hasSingleQuotedDollar,
        };
        if (classifySafeTempPathToken(rhsToken, state, { guardedNonEmptyVar, insideTrap: opts.insideTrap })) {
          state.verifiedTempVars.set(assign.varName, {
            guarded: true,
            chainGroup: state.chainGroup,
          });
          continue;
        }
      }
      continue;
    }

    // Skip leading env assignments (`FOO=bar cmd`) and wrapper binaries (`env`, `command`, `nohup`, `time`, `builtin`)
    let idx = 0;
    while (idx < tokens.length) {
      const t = tokens[idx]!;
      if (!t.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text)) {
        idx += 1;
        continue;
      }
      const base = basenameBinary(t.text);
      if (!t.quoted && WRAPPER_BINS.has(base)) {
        idx += 1;
        while (idx < tokens.length && !tokens[idx]!.quoted && tokens[idx]!.text.startsWith("-")) {
          idx += 1;
        }
        continue;
      }
      break;
    }

    const cmdTokens = tokens.slice(idx);
    if (cmdTokens.length === 0) continue;
    const bin = basenameBinary(cmdTokens[0]!.text);

    if (bin === "set") {
      updateSetFlags(cmdTokens, state);
      continue;
    }

    if (bin === "cd") {
      updateCwdContext(cmdTokens, state, guardedNonEmptyVar);
      continue;
    }

    if (bin === "pushd" || bin === "popd") {
      state.cwdContext = "unknown_outside";
      continue;
    }

    if (bin === "trap") {
      const action = extractTrapActionString(cmdTokens);
      if (action) {
        const innerPrep = preprocessShellSource(action);
        const innerSegs: RawShellSegment[] = [];
        innerPrep.shellLines.forEach((l, li) => {
          innerSegs.push(...splitLineIntoSegmentsWithOps(l, li));
        });
        const trapState: AnalysisState = {
          ...state,
          // Trap runs asynchronously at EXIT, so `&&` chain from outer script does not apply
          chainGroup: state.chainGroup + 10_000,
        };
        processSegments(innerSegs, trapState, { insideTrap: true, depth: opts.depth + 1 });
        state.parsedDestructiveRmCount = trapState.parsedDestructiveRmCount;
        state.worstRmRisk = maxRisk(state.worstRmRisk, trapState.worstRmRisk);
      }
      continue;
    }

    if (bin === "rm") {
      let isRecursive = false;
      let isForce = false;
      const operands: ShellToken[] = [];
      let parsingFlags = true;
      for (let i = 1; i < cmdTokens.length; i += 1) {
        const tok = cmdTokens[i]!;
        if (isHarmlessRedirectPair(tok, cmdTokens[i + 1])) {
          i += 1;
          continue;
        }
        if (isHarmlessAttachedRedirect(tok)) {
          continue;
        }
        if (parsingFlags && tok.text === "--") {
          parsingFlags = false;
          continue;
        }
        if (parsingFlags && tok.text.startsWith("--") && tok.text.length > 2) {
          const lower = tok.text.toLowerCase();
          if (lower === "--recursive") isRecursive = true;
          else if (lower === "--force") isForce = true;
          continue;
        }
        if (parsingFlags && tok.text.startsWith("-") && tok.text.length > 1) {
          if (/[rR]/.test(tok.text)) isRecursive = true;
          if (/f/.test(tok.text)) isForce = true;
          continue;
        }
        parsingFlags = false;
        operands.push(tok);
      }

      if (!isRecursive && !isForce) {
        continue;
      }

      state.parsedDestructiveRmCount += 1;
      if (operands.length === 0) {
        state.worstRmRisk = "high_risk";
        continue;
      }

      let stmtRisk: ShellRmRiskLevel = "none";
      for (const op of operands) {
        const opRisk = classifyRmOperand(op, {
          isRecursive,
          isForce,
          state,
          guardedNonEmptyVar,
          insideTrap: opts.insideTrap,
        });
        stmtRisk = maxRisk(stmtRisk, opRisk);
      }
      state.worstRmRisk = maxRisk(state.worstRmRisk, stmtRisk);
    }
  }
}

/**
 * Context-aware destructive command risk classifier.
 *
 * Security invariant (fail-closed):
 * - Non-`rm` high-risk patterns (`sudo`, `git push --force`, system dirs, `curl | sh`, etc.)
 *   always classify as `"high_risk"`.
 * - For `rm` with `-r`/`-R`/`-f`/`--recursive`/`--force`, the command is ONLY downgraded from
 *   `"high_risk"` to `"safe_temp"` or `"workspace_cleanup"` when EVERY single destructive `rm`
 *   occurrence in the command is positively parsed and proven safe (including inside `trap`),
 *   and zero unaccounted `rm` occurrences exist in opaque wrappers (`eval`, `bash -c`, `xargs`,
 *   `find -exec`, backticks, or heredocs).
 */
export function classifyDestructiveCommandRisk(command: string): DestructiveCommandRiskAnalysis {
  const trimmed = command.trim();
  if (!trimmed) {
    return { rmRisk: "none", destructiveRmCount: 0, hasOtherHighRisk: false, level: "none" };
  }

  const lower = trimmed.toLowerCase();
  const hasOtherHighRisk = NON_RM_HIGH_RISK_PATTERNS.some((re) => re.test(lower));

  const unwrapped = unwrapSingleOuterShellInvocation(trimmed);
  const { shellLines, commentStrippedFull } = preprocessShellSource(unwrapped);
  const rawDestructiveRmCount = countRawDestructiveRmOccurrences(commentStrippedFull);

  if (rawDestructiveRmCount === 0) {
    return {
      rmRisk: "none",
      destructiveRmCount: 0,
      hasOtherHighRisk,
      level: hasOtherHighRisk ? "high_risk" : "none",
    };
  }

  const segments: RawShellSegment[] = [];
  shellLines.forEach((line, li) => {
    segments.push(...splitLineIntoSegmentsWithOps(line, li));
  });

  const { counts, singleMktempCandidates, tmpdirMutated } = collectVariableMutationCounts(segments);

  const state: AnalysisState = {
    hasErrexit: false,
    hasNounset: false,
    cwdContext: "workspace",
    chainGroup: 1,
    verifiedTempVars: new Map(),
    allSingleMktempVars: singleMktempCandidates,
    singleAssignCounts: counts,
    tmpdirMutated,
    parsedDestructiveRmCount: 0,
    worstRmRisk: "none",
  };

  processSegments(segments, state, { insideTrap: false, depth: 0 });

  // Fail-closed: if ANY raw destructive `rm` occurrence was not accounted for by a parsed `rm`
  // statement (e.g. hidden inside `eval`, `bash -c`, `xargs`, `find -exec`, heredoc, backticks,
  // subshell, or `git rm -rf` / `docker rm -f`), stay `high_risk`.
  const rmRisk: ShellRmRiskLevel =
    state.parsedDestructiveRmCount < rawDestructiveRmCount || state.worstRmRisk === "none"
      ? "high_risk"
      : state.worstRmRisk;

  const level: DestructiveCommandRiskLevel = hasOtherHighRisk ? "high_risk" : rmRisk;

  return {
    rmRisk,
    destructiveRmCount: Math.max(rawDestructiveRmCount, state.parsedDestructiveRmCount),
    hasOtherHighRisk,
    level,
  };
}
