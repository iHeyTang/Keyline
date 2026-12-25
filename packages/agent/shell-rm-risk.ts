import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, resolve as resolvePath } from "node:path";

export type ShellRmRiskLevel = "none" | "safe_temp" | "workspace_cleanup" | "high_risk";

export type DestructiveCommandRiskLevel = "none" | "safe_temp" | "workspace_cleanup" | "high_risk";

export interface DestructiveCommandRiskOptions {
  /** Optional working directory used to recognize concrete absolute paths strictly inside the workspace. */
  cwd?: string;
  /** Additional authorized workspace/project/worktree/output directories for path scoping. */
  authorizedDirs?: readonly string[];
}

export interface ShellHardRedlineCheck {
  blocked: boolean;
  reason?: string;
}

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

const SENSITIVE_CREDENTIAL_PATH_RE =
  /(?:^|[\s"'=:(])(?:~\/\.ssh(?:\/|$|[\s"'])|\$\{?HOME\}?\/\.ssh(?:\/|$|[\s"'])|\/(?:users|home)\/[^/\s"']+\/\.ssh(?:\/|$|[\s"'])|\/root\/\.ssh(?:\/|$|[\s"'])|~\/Library\/Keychains(?:\/|$|[\s"'])|\$\{?HOME\}?\/Library\/Keychains(?:\/|$|[\s"'])|\/Users\/[^/\s"']+\/Library\/Keychains(?:\/|$|[\s"'])|\/Library\/Keychains\/|\/etc\/(?:shadow|gshadow|sudoers(?:\.d)?|master\.passwd|ssh\/ssh_host_)|(?:%USERPROFILE%|\$env:USERPROFILE|[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+)[\\/]\.ssh(?:[\\/]|$|[\s"']))/i;

const MACOS_SECURITY_KEYCHAIN_SENSITIVE_SUBCOMMANDS = new Set([
  "find-generic-password",
  "find-internet-password",
  "dump-keychain",
  "add-generic-password",
  "add-internet-password",
  "delete-generic-password",
  "delete-internet-password",
  "delete-keychain",
  "create-keychain",
  "unlock-keychain",
  "set-keychain-password",
  "set-generic-password-partition-list",
  "set-key-partition-list",
  "export",
  "import",
]);

const SQL_DESTRUCTIVE_DDL_RE = /\b(?:drop\s+(?:table|database)|truncate\s+table)\b/i;

const PIPE_TO_SHELL_RE =
  /(?:\b(?:curl|wget)\b[^\n|]*\|\s*(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\b|\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget)\b[^\n|]*\|\s*(?:iex|invoke-expression)\b|\b(?:iex|invoke-expression)\s*\([^)\n]*(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|net\.webclient))/i;

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

const PROTECTED_SYSTEM_PATH_RE =
  /^(?:\/(?:(?:etc|system|usr\/local\/bin)(?:\/|$)|library\/launch)|[A-Za-z]:[\\/](?:windows|program files(?: \(x86\))?|programdata|system volume information)(?:[\\/]|$)|(?:%(?:SystemRoot|WINDIR|ProgramFiles(?:\(x86\))?|ProgramData)%|\$env:(?:SystemRoot|WINDIR|ProgramFiles|ProgramData))(?:[\\/]|$))/i;

const PROTECTED_SYSTEM_PATH_INLINE_RE =
  /["'`](\/(?:(?:etc|system|usr\/local\/bin)(?:\/[^"'`\n]*)?|library\/launch[^"'`\n]*)|[A-Za-z]:[\\/](?:windows|program files(?: \(x86\))?|programdata|system volume information)(?:[\\/][^"'`\n]*)?)["'`]/gi;

const EMBEDDED_SUBPROCESS_HIGH_RISK_RE =
  /\b(?:os\.system|os\.popen|subprocess\.(?:run|call|check_call|check_output|popen)|execsync|spawnsync|child_process\.(?:exec|spawn|execsync|spawnsync)|system)\s*\([^)\n]{0,240}\b(?:sudo|su\s+-|mkfs|fdisk|diskutil\s+erase|dd\s+if=|shutdown|reboot|halt|poweroff|killall|launchctl\s+(?:unload|remove|bootout)|chmod\s+-[a-z]*r|chown\s+-[a-z]*r|git\s+(?:push\s+(?:--force|-f)|reset\s+--hard|clean\s+-[a-z]*f)|security(?:["'`]\s*,\s*["'`]|\s+)(?:find-(?:generic|internet)-password|dump-keychain|add-(?:generic|internet)-password|delete-(?:generic|internet)-password|delete-keychain|create-keychain|unlock-keychain|set-keychain-password|export|import)|diskpart|bcdedit|reg\s+delete|taskkill\s+\/f)\b/i;

const EMBEDDED_WRITE_CALL_RE =
  /(?:\bopen\s*\([^)\n]*?,\s*(?:mode\s*=\s*)?["'][^"']*[wax+][^"']*["']|\.(?:write_text|write_bytes|unlink|chmod|rename|replace)\s*\(|\b(?:writefile|writefilesync|appendfile|appendfilesync|createwritestream|unlinksync|rmsync|renamesync|copyfilesync|chmodsync|chownsync)\s*\(|\b(?:shutil\.(?:copy\w*|move|rmtree)|os\.(?:remove|unlink|rename|replace|chmod|chown))\s*\()/i;

interface PreprocessedHeredoc {
  isShell: boolean;
  body: string;
}

/**
 * Raw fail-closed detector for any `rm` invocation carrying recursive or force flags
 * (`-r`, `-R`, `-f`, `--recursive`, `--force`), including quoted or escaped `rm` and `/bin/rm`.
 * Used to guarantee fail-closed behavior: if ANY match is not positively parsed and proven safe,
 * the entire command stays `high_risk`.
 */
const RAW_DESTRUCTIVE_RM_RE =
  /(?:^|[^\w./\\-])["']?(?:\/(?:usr\/)?bin\/)?\\?rm["']?(?=\s)(?:[^\n;&|()]*?\s)?["']?(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--(?:recursive|force))\b/g;

const RAW_WINDOWS_DESTRUCTIVE_DELETE_RE =
  /(?:^|[^\w./\\-])["']?(?:(?:del|erase)(?:\.exe)?["']?(?=\s)(?:[^\n;&|()]*?\s)?["']?(?:\/[fFsSqQ]\b|-(?:recurse|rec|force|fo|rf|fr|r|f)\b)|(?:rd|rmdir)(?:\.exe)?["']?(?=\s)(?:[^\n;&|()]*?\s)?["']?(?:\/[sS]\b|-(?:recurse|rec|force|fo|rf|fr|r|f)\b)|(?:remove-item|ri)["']?(?=\s)(?:[^\n;&|()]*?\s)?["']?-(?:recurse|rec|force|fo|rf|fr|r|f)\b)/gi;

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
  ".swiftpm",
  "pods",
  "xcuserdata",
  ".dart_tool",
  ".expo",
  "htmlcov",
  ".output",
  ".wrangler",
  ".vercel",
  "cmake-build-debug",
  "cmake-build-release",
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
  normalizedCwd?: string;
  authorizedRoots: string[];
  deviceShellContext: boolean;
  chainGroup: number;
  verifiedTempVars: Map<string, VerifiedTempVarInfo>;
  verifiedDeviceShellVars: Map<string, "adb" | "hdc">;
  allSingleMktempVars: Set<string>;
  singleAssignCounts: Map<string, number>;
  tmpdirMutated: boolean;
  parsedDestructiveRmCount: number;
  worstRmRisk: ShellRmRiskLevel;
  hardRedlineReason?: string;
}

function basenameBinary(token: string): string {
  const cleaned = token.trim().replace(/^\\+/, "");
  if (!cleaned) return "";
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com)$/i, "");
}

function isWindowsPathLikeTokenPrefix(text: string): boolean {
  return /^[A-Za-z]:/.test(text)
    || text.startsWith("\\\\")
    || text.includes("\\")
    || text === "."
    || text === ".."
    || /^%[A-Za-z0-9_()]+%/.test(text)
    || /^\$env:[A-Za-z0-9_]+/i.test(text);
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
  heredocs: PreprocessedHeredoc[];
  commentStrippedFull: string;
} {
  const normalized = source.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const rawShellLines: string[] = [];
  const fullLines: string[] = [];
  const pendingHeredocs: { delim: string; isShell: boolean; lines: string[] }[] = [];
  const heredocs: PreprocessedHeredoc[] = [];

  for (const rawLine of rawLines) {
    if (pendingHeredocs.length > 0) {
      fullLines.push(rawLine);
      const current = pendingHeredocs[0]!;
      const strippedLine = rawLine.replace(/^\t+/, "").trim();
      if (strippedLine === current.delim) {
        heredocs.push({ isShell: current.isShell, body: current.lines.join("\n") });
        pendingHeredocs.shift();
      } else {
        current.lines.push(rawLine);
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
    const isShellHeredocLine = /(?:^|[;&|]\s*)(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\b/.test(codePart);
    let hm: RegExpExecArray | null;
    while ((hm = heredocRe.exec(codePart)) !== null) {
      const delim = hm[2] ?? hm[3] ?? hm[4];
      if (delim) pendingHeredocs.push({ delim, isShell: isShellHeredocLine, lines: [] });
    }

    fullLines.push(codePart);
    if (codePart.trim()) {
      rawShellLines.push(codePart);
    }
  }
  for (const unclosed of pendingHeredocs) {
    heredocs.push({ isShell: unclosed.isShell, body: unclosed.lines.join("\n") });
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
    heredocs,
    commentStrippedFull: fullLines.join("\n"),
  };
}

function splitLineIntoSegmentsWithOps(line: string, lineIndex: number, requireComplete = false): RawShellSegment[] {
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
  if (requireComplete && (inSingle || inDouble || escaped || parenDepth || backtick)) return [];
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
      const next = segment[i + 1];
      if (inDouble) {
        // POSIX double-quote escaping only applies to `"`, `$`, `` ` ``, `\`.
        // Preserving `\` before other chars keeps Windows paths like "C:\Users\Alice" intact.
        if (next === '"' || next === "$" || next === "`" || (next === "\\" && !isWindowsPathLikeTokenPrefix(text))) {
          escaped = true;
          hasPart = true;
          continue;
        }
        text += ch;
        raw += ch;
        hasPart = true;
        sawUnquotedOrDouble = true;
        continue;
      }
      const keepWindowsLiteralBackslash = Boolean(
        next
        && !/[\s'"`$;|&()]/.test(next)
        && (
          isWindowsPathLikeTokenPrefix(text)
          || (text === "" && next === "\\" && Boolean(segment[i + 2] && /[A-Za-z0-9._-]/.test(segment[i + 2]!)))
        ),
      );
      if (keepWindowsLiteralBackslash) {
        text += ch;
        raw += ch;
        hasPart = true;
        sawUnquotedOrDouble = true;
        continue;
      }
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

const NON_EXEC_LITERAL_BINS = new Set([
  "echo",
  "printf",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
]);

const NON_EXEC_GIT_SUBCOMMANDS = new Set(["commit", "tag", "log", "grep"]);

function isNonExecutingLiteralSegment(tokens: readonly ShellToken[]): boolean {
  if (tokens.length === 0) return false;
  let idx = 0;
  while (idx < tokens.length && !tokens[idx]!.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!.text)) {
    idx += 1;
  }
  const first = tokens[idx];
  if (!first) return false;
  const bin = basenameBinary(first.text);
  if (NON_EXEC_LITERAL_BINS.has(bin)) return true;
  if (bin === "git") {
    let j = idx + 1;
    while (j < tokens.length && !tokens[j]!.quoted && tokens[j]!.text.startsWith("-")) {
      if (tokens[j]!.text === "-C" || tokens[j]!.text === "-c") j += 2;
      else j += 1;
    }
    const sub = tokens[j]?.text.toLowerCase();
    return Boolean(sub && NON_EXEC_GIT_SUBCOMMANDS.has(sub));
  }
  return false;
}

function isContainerRmSegment(tokens: readonly ShellToken[]): boolean {
  if (tokens.length < 2) return false;
  let idx = 0;
  while (idx < tokens.length && !tokens[idx]!.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!.text)) {
    idx += 1;
  }
  const bin = basenameBinary(tokens[idx]?.text ?? "");
  if (bin !== "docker" && bin !== "podman") return false;
  const sub = tokens[idx + 1]?.text.toLowerCase();
  return sub === "rm" || sub === "rmi";
}

function sanitizeSegmentForRawLiteralScan(seg: RawShellSegment): string {
  const { tokens } = stripLeadingControlPrefixes(tokenizeShellSegment(seg.text));
  if (tokens.length === 0) return seg.text;
  if (isContainerRmSegment(tokens)) {
    // Container removal (`docker rm -f <id>`) is not filesystem `rm`.
    return tokens.map((t, i) => (i === 1 && t.text.toLowerCase() === "rm" ? "container_remove" : t.raw)).join(" ");
  }
  if (!isNonExecutingLiteralSegment(tokens)) {
    return seg.text;
  }
  // Strip quoted literal arguments that contain no command substitution (`$(...)` or backticks)
  // so `rg "rm -rf" src/`, `git commit -m "fix rm -rf"`, and `echo "drop table"` do not false-positive.
  return tokens
    .map((tok, i) => {
      if (i === 0 || !tok.quoted) return tok.raw;
      if (tok.allSingleQuoted) return "''";
      if (!tok.text.includes("$(") && !tok.text.includes("`")) return '""';
      return tok.raw;
    })
    .join(" ");
}

function buildScannableShellText(segments: readonly RawShellSegment[], heredocs: readonly PreprocessedHeredoc[]): string {
  const parts = segments.map(sanitizeSegmentForRawLiteralScan);
  for (const hd of heredocs) {
    if (hd.isShell) parts.push(hd.body);
  }
  return parts.join("\n");
}

function countRawDestructiveRmOccurrences(scannableText: string): number {
  RAW_DESTRUCTIVE_RM_RE.lastIndex = 0;
  let count = 0;
  while (RAW_DESTRUCTIVE_RM_RE.exec(scannableText) !== null) {
    count += 1;
  }
  RAW_WINDOWS_DESTRUCTIVE_DELETE_RE.lastIndex = 0;
  while (RAW_WINDOWS_DESTRUCTIVE_DELETE_RE.exec(scannableText) !== null) {
    count += 1;
  }
  return count;
}

function isSafeLiteralTempPath(path: string, allowInnerWildcard: boolean): boolean {
  if (!path || path.includes("\0") || path.includes("\n") || path.includes("\r")) return false;
  if (/[`$;|&?[\]{}]/.test(path)) return false;
  const match =
    path.match(/^\/(?:(?:private|var)\/)?tmp\/(.+)$/)
    ?? path.match(/^\/(?:private\/)?var\/folders\/[^/\s]+\/[^/\s]+\/T\/(.+)$/)
    ?? path.match(/^\/(?:Users|home)\/[^/\s]+\/\.gemini\/antigravity(?:-cli)?\/brain\/[A-Za-z0-9_-]{8,}\/scratch\/(.+)$/)
    ?? path.match(/^\/Users\/[^/\s]+\/Library\/Application Support\/dev\.keyline\.launcher(?:\.dev)?\/agent\/(?:quick-runs|verify-runs|workspaces\/[^/\s]+\/(?:scratch|tmp))\/(.+)$/)
    ?? path.match(/^[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/]AppData[\\/]Local[\\/]Temp[\\/](.+)$/i)
    ?? path.match(/^[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/]AppData[\\/](?:Roaming|Local)[\\/]dev\.keyline\.launcher(?:\.dev)?[\\/]agent[\\/](?:quick-runs|verify-runs|workspaces[\\/][^\\/\s]+[\\/](?:scratch|tmp))[\\/](.+)$/i)
    ?? path.match(/^[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/]\.gemini[\\/]antigravity(?:-cli)?[\\/]brain[\\/][A-Za-z0-9_-]{8,}[\\/]scratch[\\/](.+)$/i);
  if (!match) return false;
  const rest = match[1]!;
  const rawSegs = rest.split(/[\\/]/);
  // Reject any `..` or `.` segment anywhere
  if (rawSegs.some((s) => s === ".." || s === ".")) return false;
  const nonEmpty = rawSegs.filter(Boolean);
  if (nonEmpty.length === 0) return false;
  // First subdir under /tmp or agent scratch MUST be concrete with zero wildcards
  const first = nonEmpty[0]!;
  if (first.includes("*")) return false;
  if (!allowInnerWildcard && nonEmpty.some((s) => s.includes("*"))) return false;
  return true;
}

function isSafeDeviceTempPath(path: string, allowInnerWildcard: boolean): boolean {
  if (!path || path.includes("\0") || path.includes("\n") || path.includes("\r")) return false;
  if (/[`$;|&?[\]{}]/.test(path)) return false;
  const match = path.match(/^\/(?:data\/local\/tmp|tmp)\/(.+)$/);
  if (!match) return false;
  const rest = match[1]!;
  const rawSegs = rest.split("/");
  if (rawSegs.some((s) => s === ".." || s === ".")) return false;
  const nonEmpty = rawSegs.filter(Boolean);
  if (nonEmpty.length === 0) return false;
  const first = nonEmpty[0]!;
  if (first.includes("*")) return false;
  if (!allowInnerWildcard && nonEmpty.some((s) => s.includes("*"))) return false;
  return true;
}

function normalizeWindowsDrivePath(raw: string): string | undefined {
  if (!WINDOWS_DRIVE_PATH_RE.test(raw)) return undefined;
  const drive = raw[0]!.toLowerCase();
  const rest = posix.normalize("/" + raw.slice(2).replace(/\\/g, "/"));
  const clean = `${drive}:${rest}`.replace(/\/+/g, "/").replace(/\/$/, "");
  if (clean.length <= 2) return undefined;
  return clean;
}

function normalizeCwdPath(cwd?: string): string | undefined {
  const trimmed = cwd?.trim();
  if (!trimmed) return undefined;
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed)) {
    return normalizeWindowsDrivePath(trimmed);
  }
  const absolute = trimmed.startsWith("/") ? posix.resolve(trimmed) : resolvePath(trimmed);
  const resolved = absolute.replace(/\/+/g, "/").replace(/\/$/, "");
  if (!resolved || resolved === "/") return undefined;
  return resolved;
}

function safeRealpath(target: string): string | undefined {
  try {
    return realpathSync(target).replace(/\/+/g, "/").replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function extractRelativeSubpathInsideCwd(absPath: string, normalizedCwd?: string): string | undefined {
  if (!normalizedCwd) return undefined;
  if (absPath.includes("\0") || absPath.includes("\n") || absPath.includes("\r")) return undefined;
  if (/[`$;|&?[\]{}]/.test(absPath)) return undefined;
  if (WINDOWS_DRIVE_PATH_RE.test(absPath)) {
    if (!WINDOWS_DRIVE_PATH_RE.test(normalizedCwd)) return undefined;
    if (absPath.split(/[\\/]/).some((s) => s === "..")) return undefined;
    const clean = normalizeWindowsDrivePath(absPath);
    if (!clean) return undefined;
    const lowerClean = clean.toLowerCase();
    const lowerCwd = normalizedCwd.toLowerCase();
    if (lowerClean === lowerCwd) return undefined;
    if (lowerClean.startsWith(`${lowerCwd}/`)) {
      const rel = clean.slice(normalizedCwd.length + 1);
      return rel && rel !== "." ? rel : undefined;
    }
    return undefined;
  }
  if (!absPath.startsWith("/")) return undefined;
  if (absPath.split("/").some((s) => s === "..")) return undefined;
  const clean = absPath.replace(/\/+/g, "/").replace(/\/$/, "");
  if (!clean || clean === normalizedCwd) return undefined;
  if (clean.startsWith(`${normalizedCwd}/`)) {
    const rel = clean.slice(normalizedCwd.length + 1);
    return rel && rel !== "." ? rel : undefined;
  }
  const realCwd = safeRealpath(normalizedCwd);
  const realTarget = safeRealpath(clean)
    ?? (clean.startsWith("/var/") ? `/private${clean}` : (clean.startsWith("/tmp/") ? `/private${clean}` : undefined));
  if (realCwd && realTarget && realTarget !== realCwd && realTarget.startsWith(`${realCwd}/`)) {
    const rel = realTarget.slice(realCwd.length + 1);
    return rel && rel !== "." ? rel : undefined;
  }
  return undefined;
}

function normalizeAuthorizedRoots(opts?: DestructiveCommandRiskOptions): string[] {
  const homeNorm = normalizeCwdPath(homedir());
  const homeLower = homeNorm?.toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [opts?.cwd, ...(opts?.authorizedDirs ?? [])]) {
    const norm = normalizeCwdPath(raw);
    if (!norm) continue;
    if (homeLower && norm.toLowerCase() === homeLower) continue;
    if (isProtectedSystemPath(norm)) continue;
    const key = WINDOWS_DRIVE_PATH_RE.test(norm) ? norm.toLowerCase() : norm;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

function extractRelativeSubpathInsideAnyRoot(absPath: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const rel = extractRelativeSubpathInsideCwd(absPath, root);
    if (rel !== undefined) return rel;
  }
  return undefined;
}

function isExactOrInsideAnyRoot(absPath: string, roots: readonly string[]): boolean {
  const normalizedTarget = normalizeCwdPath(absPath);
  if (!normalizedTarget) return false;
  for (const root of roots) {
    if (WINDOWS_DRIVE_PATH_RE.test(normalizedTarget) && WINDOWS_DRIVE_PATH_RE.test(root)) {
      if (normalizedTarget.toLowerCase() === root.toLowerCase()) return true;
    } else if (normalizedTarget === root) {
      return true;
    }
    if (extractRelativeSubpathInsideCwd(normalizedTarget, root) !== undefined) {
      return true;
    }
  }
  return false;
}

function isSimpleDeviceShellBinaryAssignment(rhsText: string): "adb" | "hdc" | undefined {
  const trimmed = rhsText.trim();
  if (!trimmed || /[\0\n\r`$;|&?[\]{}]/.test(trimmed)) return undefined;
  const base = basenameBinary(trimmed);
  if (base === "adb" || base === "hdc") return base;
  return undefined;
}

function resolveDeviceShellBinary(token: ShellToken, state: AnalysisState): "adb" | "hdc" | undefined {
  const base = basenameBinary(token.text);
  if (base === "adb" || base === "hdc") return base;
  if (!token.allSingleQuoted && !token.hasSingleQuotedDollar) {
    const varMatch = token.text.match(/^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/);
    if (varMatch) {
      const varName = varMatch[1] ?? varMatch[2]!;
      return state.verifiedDeviceShellVars.get(varName);
    }
  }
  return undefined;
}

function extractDeviceShellCommand(
  cmdTokens: ShellToken[],
  tool: "adb" | "hdc",
): string | null {
  let i = 1;
  const flagsWithArg = tool === "hdc"
    ? new Set(["-t", "-s", "-l"])
    : new Set(["-s", "-t", "-H", "-P", "-L"]);
  const boolFlags = tool === "hdc"
    ? new Set(["-p", "-m", "-h", "-v"])
    : new Set(["-d", "-e", "-a"]);

  while (i < cmdTokens.length) {
    const t = cmdTokens[i]!.text;
    if (t === "shell") {
      i += 1;
      break;
    }
    if (!cmdTokens[i]!.quoted && flagsWithArg.has(t) && i + 1 < cmdTokens.length) {
      i += 2;
      continue;
    }
    if (!cmdTokens[i]!.quoted && boolFlags.has(t)) {
      i += 1;
      continue;
    }
    // Not a `shell` subcommand (e.g. `file recv`, `list targets`, `install`, etc.)
    return null;
  }

  if (i >= cmdTokens.length) return null;

  // Skip harmless `adb shell` flags (`-n`, `-T`, `-x`, `-e <char>`)
  while (i < cmdTokens.length && !cmdTokens[i]!.quoted) {
    const t = cmdTokens[i]!.text;
    if (t === "-e" && i + 1 < cmdTokens.length) {
      i += 2;
      continue;
    }
    if (t === "-n" || t === "-T" || t === "-x") {
      i += 1;
      continue;
    }
    break;
  }

  // Strip trailing harmless host-side redirects like `2>/dev/null`
  const rest: ShellToken[] = [];
  for (; i < cmdTokens.length; i += 1) {
    const tok = cmdTokens[i]!;
    if (isHarmlessRedirectPair(tok, cmdTokens[i + 1])) {
      i += 1;
      continue;
    }
    if (isHarmlessAttachedRedirect(tok)) {
      continue;
    }
    rest.push(tok);
  }
  if (rest.length === 0) return null;
  if (rest.length === 1) {
    return rest[0]!.text.trim() || null;
  }
  return rest.map((t) => t.raw).join(" ").trim() || null;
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
  if (
    path.startsWith("~")
    || path === "/"
    || path === "\\"
    || path === "."
    || path === "./"
    || path === ".\\"
    || path === "*"
    || path === "./*"
    || path === ".\\*"
    || path === "/*"
    || path === "\\*"
    || /^[A-Za-z]:[\\/]?(\*)?$/.test(path)
    || path.startsWith("\\\\")
    || /^%[^%]+%/.test(path)
    || /^\$env:/i.test(path)
  ) {
    return "high_risk";
  }
  const rawSegs = path.split(/[\\/]/);
  if (rawSegs.some((s) => s === "..")) return "high_risk";
  if (isProtectedSystemPath(path)) return "high_risk";

  // Inside `adb shell` / `hdc shell`, ONLY concrete subpaths under `/data/local/tmp/` or `/tmp/` are safe_temp.
  if (opts.state.deviceShellContext) {
    return isSafeDeviceTempPath(path, true) ? "safe_temp" : "high_risk";
  }

  // Tier 1: provably temp-scoped cleanup
  if (classifySafeTempPathToken(tok, opts.state, {
    guardedNonEmptyVar: opts.guardedNonEmptyVar,
    insideTrap: opts.insideTrap,
  })) {
    return "safe_temp";
  }

  // Tier 2: scoped cleanup strictly inside workspace cwd or authorized project/worktree dirs
  const isAbsPath = path.startsWith("/") || WINDOWS_DRIVE_PATH_RE.test(path);
  const workspaceRelPath = isAbsPath
    ? extractRelativeSubpathInsideAnyRoot(path, opts.state.authorizedRoots)
    : (opts.state.cwdContext === "workspace" && !/[`$;|&?[\]{}]/.test(path) && !/^[A-Za-z]:/.test(path)
      ? path.replace(/\\/g, "/")
      : undefined);
  if (workspaceRelPath) {
    const normalized = workspaceRelPath.replace(/^(?:\.\/)+/, "");
    const segs = normalized.split("/").filter(Boolean);
    if (segs.length > 0) {
      const firstLower = segs[0]!.toLowerCase();
      const touchesDotGit = segs.some((s) => s.toLowerCase() === ".git");
      if (!touchesDotGit && firstLower !== "." && !firstLower.includes("*")) {
        if (opts.isRecursive) {
          // For recursive `rm -r`/`rm -rf`, allow targeting (or deleting inside) known disposable
          // build/cache/dependency dirs or a concrete named worktree under `.worktrees/<name>`.
          const isNamedWorktreeCleanup = segs.length >= 2
            && firstLower === ".worktrees"
            && !segs[1]!.includes("*");
          const hasKnownCleanupAncestor = isNamedWorktreeCleanup || segs.some((seg, idx) => {
            if (seg.includes("*")) return false;
            // Disallow wildcard in a segment BEFORE the cleanup dir
            for (let k = 0; k < idx; k += 1) {
              if (segs[k]!.includes("*")) return false;
            }
            const segLower = seg.toLowerCase();
            return SAFE_WORKSPACE_CLEANUP_DIRS.has(segLower)
              || segLower.startsWith("cmake-build-")
              || segLower.startsWith("keylinetemporary-");
          });
          if (hasKnownCleanupAncestor) {
            return "workspace_cleanup";
          }
        } else if (opts.isForce) {
          // Non-recursive `rm -f` on a concrete file/symlink strictly inside workspace (no wildcards, no `.env*`)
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

function classifyHardRedlineRmOperand(
  tok: ShellToken,
  opts: {
    state: AnalysisState;
    guardedNonEmptyVar?: string;
    insideTrap: boolean;
  },
): string | undefined {
  const path = tok.text;
  if (!path || path.includes("\0") || path.includes("\n") || path.includes("\r")) {
    return "删除目标包含非法控制字符或为空";
  }
  if (path.includes("$(") || path.includes("`")) {
    return "删除目标包含动态命令替换，禁止自动放行";
  }
  if (
    path === "/"
    || path === "/*"
    || path === "\\"
    || path === "\\*"
    || /^[A-Za-z]:[\\/]?(\*)?$/.test(path)
    || path === "~"
    || path.startsWith("~/")
    || path.startsWith("~\\")
    || /^%(?:USERPROFILE|HOMEPATH|HOMEDRIVE|SystemRoot|WINDIR|ProgramFiles(?:\(x86\))?|ProgramData)%(?:[\\/]|$)/i.test(path)
    || /^\$env:(?:USERPROFILE|HOME|SystemRoot|WINDIR|ProgramFiles|ProgramData)(?:[\\/]|$)/i.test(path)
    || (!tok.allSingleQuoted && !tok.hasSingleQuotedDollar && /^\$(?:HOME|\{HOME(?::-[^}]*)?\})(?:[\\/]|$)/.test(path))
    || path === "."
    || path === "./"
    || path === ".\\"
    || path === "*"
    || path === "./*"
    || path === ".\\*"
  ) {
    return "删除目标命中根目录、家目录或全量通配符红线";
  }
  if (isProtectedSystemPath(path)) {
    return "删除目标指向受保护的系统目录";
  }
  const rawSegs = path.split(/[\\/]/);
  if (rawSegs.some((s) => s === "..")) {
    return "删除目标包含上级目录穿越（..），禁止自动放行";
  }
  if (
    /^\/(?:(?:private|var)\/)?tmp\/?(?:\*)?$/i.test(path)
    || /^[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/]AppData[\\/]Local[\\/]Temp[\\/]?(?:\*)?$/i.test(path)
    || /^%(?:TEMP|TMP)%[\\/]?(?:\*)?$/i.test(path)
    || /^\$env:(?:TEMP|TMP)[\\/]?(?:\*)?$/i.test(path)
  ) {
    return "删除目标试图清空整个临时目录";
  }
  if (!tok.allSingleQuoted && !tok.hasSingleQuotedDollar && /^\$(?:TMPDIR|\{TMPDIR(?::-[^}]*)?\})\/?(?:\*)?$/.test(path)) {
    return "删除目标试图清空整个 TMPDIR 临时目录";
  }
  const nonEmptySegs = rawSegs.filter(Boolean);
  if (nonEmptySegs.some((s) => s.toLowerCase() === ".git")) {
    return "删除目标涉及 .git 仓库元数据";
  }
  const lastLower = (nonEmptySegs[nonEmptySegs.length - 1] ?? "").toLowerCase();
  if (lastLower === ".env" || lastLower.startsWith(".env.")) {
    return "删除目标涉及 .env 敏感环境配置";
  }

  if (opts.state.deviceShellContext) {
    return isSafeDeviceTempPath(path, true)
      ? undefined
      : "设备侧删除目标超出 /data/local/tmp 安全临时目录范围";
  }

  if (path.startsWith("/") || WINDOWS_DRIVE_PATH_RE.test(path) || path.startsWith("\\\\")) {
    if (isSafeLiteralTempPath(path, true)) return undefined;
    if (extractRelativeSubpathInsideAnyRoot(path, opts.state.authorizedRoots)) return undefined;
    return "删除目标为当前工作区与临时目录之外的绝对路径";
  }

  if (
    opts.state.cwdContext === "unknown_outside"
    && !classifySafeTempPathToken(tok, opts.state, {
      guardedNonEmptyVar: opts.guardedNonEmptyVar,
      insideTrap: opts.insideTrap,
    })
  ) {
    return "脚本切换到工作区外目录后执行强制删除";
  }

  return undefined;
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
  if (
    state.authorizedRoots.length > 0
    && (target.text.startsWith("/") || WINDOWS_DRIVE_PATH_RE.test(target.text))
    && !/[`$;|&?*[\]{}]/.test(target.text)
  ) {
    if (isExactOrInsideAnyRoot(target.text, state.authorizedRoots)) {
      state.cwdContext = "workspace";
      return;
    }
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
        const deviceBin = isSimpleDeviceShellBinaryAssignment(assign.rhsText);
        if (deviceBin) {
          state.verifiedDeviceShellVars.set(assign.varName, deviceBin);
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
        if (!state.hardRedlineReason && trapState.hardRedlineReason) {
          state.hardRedlineReason = trapState.hardRedlineReason;
        }
      }
      continue;
    }

    if (!state.deviceShellContext) {
      const deviceBin = resolveDeviceShellBinary(cmdTokens[0]!, state);
      if (deviceBin) {
        const innerDeviceCmd = extractDeviceShellCommand(cmdTokens, deviceBin);
        if (innerDeviceCmd) {
          const innerPrep = preprocessShellSource(innerDeviceCmd);
          const innerSegs: RawShellSegment[] = [];
          innerPrep.shellLines.forEach((l, li) => {
            innerSegs.push(...splitLineIntoSegmentsWithOps(l, li));
          });
          const deviceState: AnalysisState = {
            authorizedRoots: [],
            hasErrexit: false,
            hasNounset: false,
            cwdContext: "unknown_outside",
            deviceShellContext: true,
            chainGroup: state.chainGroup + 20_000,
            verifiedTempVars: new Map(),
            verifiedDeviceShellVars: new Map(),
            allSingleMktempVars: new Set(),
            singleAssignCounts: new Map(),
            tmpdirMutated: true,
            parsedDestructiveRmCount: state.parsedDestructiveRmCount,
            worstRmRisk: state.worstRmRisk,
            hardRedlineReason: state.hardRedlineReason,
          };
          processSegments(innerSegs, deviceState, { insideTrap: false, depth: opts.depth + 1 });
          state.parsedDestructiveRmCount = deviceState.parsedDestructiveRmCount;
          state.worstRmRisk = maxRisk(state.worstRmRisk, deviceState.worstRmRisk);
          if (!state.hardRedlineReason && deviceState.hardRedlineReason) {
            state.hardRedlineReason = deviceState.hardRedlineReason;
          }
          continue;
        }
      }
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
        // Guard against GNU-style flag-after-operand bypasses (e.g. `rm ~/Documents -rf`)
        const hasFlagAfterOperand = operands.some((op) => (
          !op.quoted
          && (
            (op.text.startsWith("-") && op.text.length > 1 && /[rRf]/.test(op.text))
            || op.text.toLowerCase() === "--recursive"
            || op.text.toLowerCase() === "--force"
          )
        ));
        if (hasFlagAfterOperand) {
          state.worstRmRisk = "high_risk";
          state.hardRedlineReason ??= "删除命令包含位于路径之后的递归/强制标志，禁止自动放行";
        }
        continue;
      }

      state.parsedDestructiveRmCount += 1;
      if (operands.length === 0) {
        state.worstRmRisk = "high_risk";
        state.hardRedlineReason ??= "删除命令缺少明确目标路径";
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
        if (!state.hardRedlineReason) {
          const redline = classifyHardRedlineRmOperand(op, {
            state,
            guardedNonEmptyVar,
            insideTrap: opts.insideTrap,
          });
          if (redline) state.hardRedlineReason = redline;
        }
      }
      state.worstRmRisk = maxRisk(state.worstRmRisk, stmtRisk);
    } else if (
      bin === "del"
      || bin === "erase"
      || bin === "rd"
      || bin === "rmdir"
      || bin === "remove-item"
      || bin === "ri"
    ) {
      const isCmdVerb = bin === "del" || bin === "erase" || bin === "rd" || bin === "rmdir";
      let isRecursive = false;
      let isForce = false;
      const operands: ShellToken[] = [];
      let afterDoubleDash = false;
      for (let i = 1; i < cmdTokens.length; i += 1) {
        const tok = cmdTokens[i]!;
        if (isHarmlessRedirectPair(tok, cmdTokens[i + 1])) {
          i += 1;
          continue;
        }
        if (isHarmlessAttachedRedirect(tok)) {
          continue;
        }
        if (!afterDoubleDash && !tok.quoted) {
          if (tok.text === "--") {
            afterDoubleDash = true;
            continue;
          }
          const lower = tok.text.toLowerCase();
          if (isCmdVerb && /^\/[a-z](?::[^\s]*)?$/.test(lower)) {
            if (lower === "/s") isRecursive = true;
            else if (lower === "/f" || ((bin === "del" || bin === "erase") && lower === "/q")) isForce = true;
            continue;
          }
          if (lower === "-path" || lower === "-literalpath") {
            if (cmdTokens[i + 1]) {
              operands.push(cmdTokens[i + 1]!);
              i += 1;
            }
            continue;
          }
          if (lower === "-erroraction" || lower === "-ea" || lower === "-include" || lower === "-exclude" || lower === "-filter") {
            i += 1;
            continue;
          }
          if (lower === "-recurse" || lower === "-rec" || lower === "-r") {
            isRecursive = true;
            continue;
          }
          if (lower === "-force" || lower === "-fo" || lower === "-f") {
            isForce = true;
            continue;
          }
          if (lower === "-rf" || lower === "-fr") {
            isRecursive = true;
            isForce = true;
            continue;
          }
          if (/^-[a-z][a-z0-9:-]*$/.test(lower)) {
            continue;
          }
        }
        operands.push(tok);
      }

      if (!isRecursive && !isForce) {
        continue;
      }

      state.parsedDestructiveRmCount += 1;
      if (operands.length === 0) {
        state.worstRmRisk = "high_risk";
        state.hardRedlineReason ??= "删除命令缺少明确目标路径";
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
        if (!state.hardRedlineReason) {
          const redline = classifyHardRedlineRmOperand(op, {
            state,
            guardedNonEmptyVar,
            insideTrap: opts.insideTrap,
          });
          if (redline) state.hardRedlineReason = redline;
        }
      }
      state.worstRmRisk = maxRisk(state.worstRmRisk, stmtRisk);
    }
  }
}

const RAW_CATASTROPHIC_RM_IN_TEXT_RE =
  /(?:^|[^\w./-])["']?(?:\/(?:usr\/)?bin\/)?\\?rm["']?\s+(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--(?:recursive|force))(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+["']?(?:\/(?:\s|$|[;&|*'"])|~(?:\/|\s|$|[;&|'"])|\$\{?HOME\b|\.\.(?:\/|\s|$|[;&|'"])|\/(?:etc|system|library|applications|users|usr|bin|sbin|opt|volumes)(?:\/|\s|$|[;&|'"])|\.(?:git|env)(?:\/|\.|\s|$|[;&|'"]))/i;

function detectOpaqueDestructiveRmWrapper(segments: RawShellSegment[], rawScript: string): string | undefined {
  for (const seg of segments) {
    const { tokens } = stripLeadingControlPrefixes(tokenizeShellSegment(seg.text));
    if (tokens.length === 0) continue;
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
    const restJoined = cmdTokens.slice(1).map((t) => t.text).join(" ");
    if (bin === "eval" && countRawDestructiveRmOccurrences(restJoined) > 0) {
      return "包含通过 eval 动态执行的强制删除命令";
    }
    if (bin === "xargs" && countRawDestructiveRmOccurrences(restJoined) > 0) {
      return "包含通过 xargs 批量触发的强制删除命令";
    }
    if (bin === "find" && cmdTokens.some((t) => t.text === "-exec" || t.text === "-execdir") && countRawDestructiveRmOccurrences(restJoined) > 0) {
      return "包含通过 find -exec 触发的强制删除命令";
    }
    if (bin === "ssh" && countRawDestructiveRmOccurrences(restJoined) > 0) {
      return "包含通过 SSH 在远程主机执行的强制删除命令";
    }
    if ((bin === "bash" || bin === "sh" || bin === "zsh") && cmdTokens.some((t) => /^-[a-zA-Z]*c$/.test(t.text)) && countRawDestructiveRmOccurrences(restJoined) > 0) {
      return "包含嵌套子 shell 中的强制删除命令";
    }
    if (bin === "cmd" && cmdTokens.some((t) => /^\/[ck]$/i.test(t.text)) && countRawDestructiveRmOccurrences(restJoined) > 0) {
      return "包含嵌套 cmd 子 shell 中的强制删除命令";
    }
    if (
      (bin === "powershell" || bin === "pwsh")
      && cmdTokens.some((t) => /^-(?:c|command|enc|encodedcommand)$/i.test(t.text))
      && (
        cmdTokens.some((t) => /^-(?:enc|encodedcommand)$/i.test(t.text))
        || countRawDestructiveRmOccurrences(restJoined) > 0
      )
    ) {
      return "包含嵌套 PowerShell 中的强制删除或编码命令";
    }
    if (bin === "git" && cmdTokens[1]?.text === "rm" && cmdTokens.some((t) => /^-[a-zA-Z]*[rRf]/.test(t.text) || t.text === "--force")) {
      return "包含 git rm 强制删除仓库跟踪文件";
    }
  }
  if (/\b(?:bash|sh|zsh)\b[^\n]*<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_-]*['"]?/i.test(rawScript)) {
    return "包含内联 shell heredoc 中的强制删除命令";
  }
  return undefined;
}

function isProtectedSystemPath(path: string): boolean {
  const cleaned = path.trim();
  return Boolean(cleaned) && PROTECTED_SYSTEM_PATH_RE.test(cleaned);
}

function collectNonFlagOperands(tokens: ShellToken[], startIndex = 1, flagsWithArg?: ReadonlySet<string>): ShellToken[] {
  const out: ShellToken[] = [];
  let afterDoubleDash = false;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!afterDoubleDash && !tok.quoted) {
      if (tok.text === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (/^(?:\d*>>?|\d*>\|?&?>>?|&>>?)$/.test(tok.text)) {
        i += 1;
        continue;
      }
      if (/^(?:\d*>>?|\d*>\|?&?>>?|&>>?).+$/.test(tok.text)) {
        continue;
      }
      if (flagsWithArg?.has(tok.text)) {
        i += 1;
        continue;
      }
      if (tok.text.startsWith("-") && tok.text.length > 1) {
        continue;
      }
    }
    out.push(tok);
  }
  return out;
}

function extractInlineCommandSubstitutions(segmentText: string): string[] {
  const out: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < segmentText.length; i += 1) {
    const ch = segmentText[i]!;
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
    if (!inSingle && ch === "$" && segmentText[i + 1] === "(") {
      let depth = 1;
      let subSingle = false;
      let subDouble = false;
      let subEsc = false;
      const start = i + 2;
      let j = start;
      for (; j < segmentText.length; j += 1) {
        const sc = segmentText[j]!;
        if (subEsc) {
          subEsc = false;
          continue;
        }
        if (sc === "\\" && !subSingle) {
          subEsc = true;
          continue;
        }
        if (sc === "'" && !subDouble) {
          subSingle = !subSingle;
          continue;
        }
        if (sc === '"' && !subSingle) {
          subDouble = !subDouble;
          continue;
        }
        if (!subSingle && !subDouble) {
          if (sc === "(") depth += 1;
          else if (sc === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
        }
      }
      if (depth === 0) {
        const inner = segmentText.slice(start, j).trim();
        if (inner) out.push(inner);
        i = j;
      }
      continue;
    }
    if (!inSingle && ch === "`") {
      const start = i + 1;
      let j = start;
      let subEsc = false;
      for (; j < segmentText.length; j += 1) {
        const sc = segmentText[j]!;
        if (subEsc) {
          subEsc = false;
          continue;
        }
        if (sc === "\\") {
          subEsc = true;
          continue;
        }
        if (sc === "`") break;
      }
      if (j < segmentText.length) {
        const inner = segmentText.slice(start, j).trim();
        if (inner) out.push(inner);
        i = j;
      }
    }
  }
  return out;
}

const EMBEDDED_ROOT_OR_HOME_RM_RE =
  /\b(?:shutil\.rmtree|rmSync|fs\.rmSync|rmdirSync|rimraf)\s*\(\s*["'`](?:\/(?:\*)?|~\/?(?:\*)?|\$\{?HOME\}?\/?(?:\*)?)["'`]/i;

const EMBEDDED_CORE_SOURCE_RM_RE =
  /\b(?:shutil\.rmtree|rmSync|fs\.rmSync|rmdirSync|rimraf)\s*\(\s*["'`](?:\.\/)?(?:src|packages|app|apps|lib|libs|src-tauri|server|client|core)\/?["'`]/i;

function detectEmbeddedCodeHighRisk(code: string): string | undefined {
  if (!code.trim()) return undefined;
  if (SENSITIVE_CREDENTIAL_PATH_RE.test(code)) {
    return "内嵌脚本涉及 SSH 密钥或系统认证敏感文件";
  }
  if (EMBEDDED_ROOT_OR_HOME_RM_RE.test(code)) {
    return "内嵌脚本包含针对根目录或家目录的递归删除";
  }
  if (EMBEDDED_CORE_SOURCE_RM_RE.test(code)) {
    return "内嵌脚本包含递归删除核心源码目录";
  }
  if (EMBEDDED_SUBPROCESS_HIGH_RISK_RE.test(code)) {
    return "内嵌脚本通过子进程调用提权、强推或高危系统命令";
  }
  if (PIPE_TO_SHELL_RE.test(code)) {
    return "内嵌脚本包含远程下载并直接通过 shell 管道执行";
  }

  // Track variables explicitly assigned to protected system paths (e.g. `p = "/etc/hosts"`)
  const protectedPathVars = new Set<string>();
  const lines = code.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // 1. Direct write/mutation call on the same line referencing a protected system path
    PROTECTED_SYSTEM_PATH_INLINE_RE.lastIndex = 0;
    const hasInlineProtectedPath = PROTECTED_SYSTEM_PATH_INLINE_RE.test(trimmed);
    if (hasInlineProtectedPath && EMBEDDED_WRITE_CALL_RE.test(trimmed)) {
      return "内嵌脚本包含对系统目录的直接写入或删除操作";
    }

    // 2. Variable assignment to a protected system path (excluding harmless list literals of font paths)
    const assignMatch = trimmed.match(/^(?:(?:const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*["'`](\/(?:(?:etc|system|usr\/local\/bin)(?:\/[^"'`\n]*)?|library\/launch[^"'`\n]*))["'`]/i);
    if (assignMatch) {
      protectedPathVars.add(assignMatch[1]!);
    }

    // 3. Variable holding a protected system path used inside a write/mutation call
    if (protectedPathVars.size > 0 && EMBEDDED_WRITE_CALL_RE.test(trimmed)) {
      for (const varName of protectedPathVars) {
        const varRe = new RegExp(`\\b${varName}\\b`);
        if (varRe.test(trimmed)) {
          return "内嵌脚本通过变量对系统目录执行写入或删除操作";
        }
      }
    }
  }
  return undefined;
}

function detectShellSegmentNonRmHighRisk(seg: RawShellSegment, depth: number): string | undefined {
  if (depth > 3) return undefined;

  // Check command substitutions inside this segment (`$(...)` / backticks)
  for (const sub of extractInlineCommandSubstitutions(seg.text)) {
    const subReason = detectNonRmHighRiskFromSource(sub, depth + 1);
    if (subReason) return subReason;
  }

  const rawTokens = tokenizeShellSegment(seg.text);
  const { tokens } = stripLeadingControlPrefixes(rawTokens);
  if (tokens.length === 0) return undefined;

  // 1. Shell write redirection to protected system paths (`> /etc/hosts`, `>> /etc/hosts`, `>>/etc/hosts`)
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.quoted) continue;
    if (/^(?:\d*>>?|\d*>\|?&?>>?|&>>?)$/.test(tok.text)) {
      const target = tokens[i + 1]?.text ?? "";
      if (isProtectedSystemPath(target)) {
        return "包含向系统目录的重定向写入";
      }
      continue;
    }
    const attached = tok.text.match(/^(?:\d*>>?|\d*>\|?&?>>?|&>>?)(.+)$/);
    if (attached && isProtectedSystemPath(attached[1]!)) {
      return "包含向系统目录的重定向写入";
    }
  }

  // Strip leading env assignments (`FOO=bar cmd`) and wrapper binaries (`env`, `command`, `nohup`, `time`, `builtin`)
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
  if (cmdTokens.length === 0) return undefined;
  const bin = basenameBinary(cmdTokens[0]!.text);

  // 2. Privilege escalation, disk destruction, power control, daemon unload, batch kill
  if (bin === "sudo") {
    return "包含提权执行命令（sudo）";
  }
  if (bin === "su" && cmdTokens.slice(1).some((t) => t.text === "-" || t.text === "-l" || t.text === "--login" || t.text === "-c" || t.text === "root")) {
    return "包含切换用户提权命令（su）";
  }
  if (bin === "mkfs" || bin.startsWith("mkfs.") || bin === "fdisk" || bin === "diskpart") {
    return "包含磁盘格式化或分区命令";
  }
  if (bin === "format" && cmdTokens.slice(1).some((t) => /^[A-Za-z]:$/i.test(t.text) || /^\/(?:fs:|q|y|x|p:)/i.test(t.text))) {
    return "包含 Windows 磁盘格式化命令（format）";
  }
  if (bin === "bcdedit") {
    return "包含 Windows 启动配置修改命令（bcdedit）";
  }
  if (bin === "reg" && cmdTokens.slice(1).some((t) => /^delete$/i.test(t.text))) {
    return "包含删除 Windows 注册表项命令（reg delete）";
  }
  if (bin === "sc" && cmdTokens.slice(1).some((t) => /^(?:delete|stop)$/i.test(t.text))) {
    return "包含停止或删除 Windows 系统服务命令（sc）";
  }
  if (bin === "taskkill" && cmdTokens.slice(1).some((t) => /^\/f$/i.test(t.text))) {
    return "包含强制终止进程命令（taskkill /f）";
  }
  if (bin === "stop-computer" || bin === "restart-computer") {
    return "包含系统关机或重启命令";
  }
  if (
    (bin === "takeown" || bin === "icacls")
    && (
      cmdTokens.slice(1).some((t) => isProtectedSystemPath(t.text))
      || cmdTokens.slice(1).some((t) => /^\/(?:t|r)$/i.test(t.text))
    )
  ) {
    return "包含递归修改 Windows 文件权限或所有权命令";
  }
  if (bin === "diskutil" && cmdTokens.slice(1).some((t) => /^(?:erase|erasedisk|erasevolume|zerodisk|randomdisk|secureerase)$/i.test(t.text))) {
    return "包含磁盘擦除命令（diskutil）";
  }
  if (bin === "dd" && cmdTokens.slice(1).some((t) => /^(?:if|of)=/i.test(t.text))) {
    return "包含底层块设备读写命令（dd）";
  }
  if (bin === "shutdown" || bin === "reboot" || bin === "halt" || bin === "poweroff" || bin === "killall") {
    return "包含系统关机、重启或批量终止进程命令";
  }
  if (bin === "launchctl" && cmdTokens.slice(1).some((t) => /^(?:unload|remove|bootout)$/i.test(t.text))) {
    return "包含卸载系统服务命令（launchctl）";
  }
  if (bin === "security") {
    const subIdx = cmdTokens.findIndex((t, i) => i > 0 && !t.text.startsWith("-"));
    const sub = subIdx > 0 ? cmdTokens[subIdx]!.text.toLowerCase() : undefined;
    if (sub && MACOS_SECURITY_KEYCHAIN_SENSITIVE_SUBCOMMANDS.has(sub)) {
      return `包含读取、导出或修改 macOS 系统钥匙串的命令（security ${sub}）`;
    }
    if (
      (sub === "default-keychain" || sub === "list-keychains")
      && cmdTokens.slice(subIdx + 1).some((t) => !t.quoted && /^-[a-zA-Z]*[sd][a-zA-Z]*$/.test(t.text))
    ) {
      return `包含修改 macOS 默认或搜索钥匙串列表的命令（security ${sub}）`;
    }
  }

  // 3. Recursive permission/ownership mutation
  if ((bin === "chmod" || bin === "chown") && cmdTokens.slice(1).some((t) => !t.quoted && (t.text === "--recursive" || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(t.text)))) {
    return "包含递归修改文件权限或归属命令";
  }

  // 4. Destructive Git history/working-tree commands (respecting leading `git -C <dir>` flags)
  if (bin === "git") {
    const gitFlagsWithArg = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
    let g = 1;
    while (g < cmdTokens.length) {
      const gt = cmdTokens[g]!.text;
      if (gitFlagsWithArg.has(gt)) {
        g += 2;
        continue;
      }
      if (gt.startsWith("-")) {
        g += 1;
        continue;
      }
      break;
    }
    const sub = cmdTokens[g]?.text.toLowerCase();
    const subArgs = cmdTokens.slice(g + 1);
    const protectedBranchRe = /^(?:refs\/heads\/)?(?:main|master|release(?:\/.*)?|prod|production)$/i;
    if (sub === "push") {
      if (subArgs.some((t) => !t.quoted && (t.text === "--force" || t.text === "-f" || t.text === "--mirror"))) {
        return "包含 Git 强制推送命令（git push --force）";
      }
      const hasForceWithLease = subArgs.some((t) => !t.quoted && (t.text === "--force-with-lease" || t.text.startsWith("--force-with-lease=") || t.text === "--force-if-includes"));
      const hasDeleteFlag = subArgs.some((t) => !t.quoted && (t.text === "--delete" || t.text === "-d"));
      const positional = subArgs.filter((t) => !t.text.startsWith("-")).map((t) => t.text);
      for (const arg of positional) {
        if (arg.startsWith(":")) {
          const delTarget = arg.slice(1);
          if (protectedBranchRe.test(delTarget)) {
            return "包含删除远端受保护主干分支命令（git push）";
          }
        }
        if (arg.startsWith("+")) {
          const colonIdx = arg.indexOf(":");
          const dest = colonIdx >= 0 ? arg.slice(colonIdx + 1) : arg.slice(1);
          if (protectedBranchRe.test(dest)) {
            return "包含强推覆盖受保护主干分支命令（git push +branch）";
          }
        }
        const colonIdx = arg.indexOf(":");
        const dest = colonIdx >= 0 ? arg.slice(colonIdx + 1) : arg;
        if (hasDeleteFlag && protectedBranchRe.test(dest)) {
          return "包含删除远端受保护主干分支命令（git push --delete）";
        }
        if (hasForceWithLease && protectedBranchRe.test(dest)) {
          return "包含向受保护主干分支强制推送命令（git push --force-with-lease）";
        }
      }
    }
    if (sub === "reset" && subArgs.some((t) => !t.quoted && t.text === "--hard")) {
      return "包含 Git 硬重置命令（git reset --hard）";
    }
    if (sub === "clean" && subArgs.some((t) => !t.quoted && (t.text === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(t.text)))) {
      return "包含 Git 强制清理工作区命令（git clean -f）";
    }
  }
  if ((bin === "gh" || bin === "glab") && cmdTokens[1]?.text.toLowerCase() === "repo" && cmdTokens[2]?.text.toLowerCase() === "delete") {
    return `包含删除远端代码仓库命令（${bin} repo delete）`;
  }

  // 5. System-directory mutating shell commands (read-only inspection & executing `/usr/local/bin/<tool>` stay allowed!)
  if (bin === "tee") {
    const operands = collectNonFlagOperands(cmdTokens, 1);
    if (operands.some((op) => isProtectedSystemPath(op.text))) {
      return "包含通过 tee 写入系统目录";
    }
  } else if (
    bin === "rm"
    || bin === "rmdir"
    || bin === "rd"
    || bin === "del"
    || bin === "erase"
    || bin === "remove-item"
    || bin === "ri"
    || bin === "unlink"
    || bin === "shred"
    || bin === "touch"
    || bin === "mkdir"
    || bin === "truncate"
    || bin === "chmod"
    || bin === "chown"
    || bin === "chgrp"
    || bin === "patch"
  ) {
    const operands = collectNonFlagOperands(cmdTokens, 1);
    if (operands.some((op) => isProtectedSystemPath(op.text))) {
      return "包含修改或删除系统目录文件的命令";
    }
  } else if (bin === "mv") {
    // `mv` mutates BOTH source and destination
    const operands = collectNonFlagOperands(cmdTokens, 1, new Set(["-t", "--target-directory"]));
    if (operands.some((op) => isProtectedSystemPath(op.text))) {
      return "包含移动或覆盖系统目录文件的命令";
    }
    for (let i = 1; i < cmdTokens.length - 1; i += 1) {
      if ((cmdTokens[i]!.text === "-t" || cmdTokens[i]!.text === "--target-directory") && isProtectedSystemPath(cmdTokens[i + 1]!.text)) {
        return "包含向系统目录移动文件的命令";
      }
    }
  } else if (bin === "cp" || bin === "ln" || bin === "install" || bin === "rsync") {
    // Reading from `/System/Library/Fonts/...` or symlinking from `/usr/local/bin/node` into cwd is safe;
    // writing INTO a protected system destination is high risk!
    const flagsWithArg = new Set(["-t", "--target-directory", "-m", "-o", "-g", "-S", "--suffix"]);
    for (let i = 1; i < cmdTokens.length - 1; i += 1) {
      if ((cmdTokens[i]!.text === "-t" || cmdTokens[i]!.text === "--target-directory") && isProtectedSystemPath(cmdTokens[i + 1]!.text)) {
        return "包含向系统目录写入或安装文件的命令";
      }
    }
    const operands = collectNonFlagOperands(cmdTokens, 1, flagsWithArg);
    const dest = operands.length >= 2 ? operands[operands.length - 1] : undefined;
    if (dest && isProtectedSystemPath(dest.text)) {
      return "包含向系统目录写入或安装文件的命令";
    }
  } else if (bin === "sed" || bin === "perl") {
    const hasInPlace = cmdTokens.slice(1).some((t) => !t.quoted && (t.text === "-i" || t.text.startsWith("-i") || t.text === "--in-place" || t.text.startsWith("--in-place=")));
    if (hasInPlace && cmdTokens.slice(1).some((t) => isProtectedSystemPath(t.text))) {
      return "包含原地修改系统目录配置文件的命令";
    }
  } else if (bin === "curl" || bin === "wget") {
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const t = cmdTokens[i]!.text;
      if ((t === "-o" || t === "--output" || t === "-O" || t === "--output-document") && cmdTokens[i + 1] && isProtectedSystemPath(cmdTokens[i + 1]!.text)) {
        return "包含直接下载写入系统目录的命令";
      }
      const eq = t.match(/^--(?:output|output-document)=(.+)$/);
      if (eq && isProtectedSystemPath(eq[1]!)) {
        return "包含直接下载写入系统目录的命令";
      }
    }
  } else if (bin === "tar" || bin === "unzip") {
    for (let i = 1; i < cmdTokens.length - 1; i += 1) {
      const t = cmdTokens[i]!.text;
      if ((t === "-C" || t === "--directory" || (bin === "unzip" && t === "-d")) && isProtectedSystemPath(cmdTokens[i + 1]!.text)) {
        return "包含直接解压写入系统目录的命令";
      }
    }
  } else if (bin === "defaults" || bin === "plutil") {
    const isMutating = bin === "defaults"
      ? cmdTokens.slice(1).some((t) => /^(?:write|delete|import)$/i.test(t.text))
      : cmdTokens.slice(1).some((t) => /^-(?:replace|insert|remove|convert|create)$/i.test(t.text));
    if (isMutating && cmdTokens.slice(1).some((t) => isProtectedSystemPath(t.text))) {
      return "包含修改系统配置或启动项的命令";
    }
  }

  // 6. Nested shell (`bash -c`, `sh -c`, `zsh -c`, `cmd /c`, `powershell -Command`), `eval`, `trap`, or inline interpreter (`python -c`, `node -e`)
  if ((bin === "bash" || bin === "sh" || bin === "zsh") && cmdTokens.length >= 3) {
    for (let i = 1; i < cmdTokens.length - 1; i += 1) {
      if (!cmdTokens[i]!.quoted && /^-[a-zA-Z]*c$/.test(cmdTokens[i]!.text)) {
        const inner = cmdTokens[i + 1]!.text;
        const innerReason = detectNonRmHighRiskFromSource(inner, depth + 1);
        if (innerReason) return innerReason;
        break;
      }
    }
  } else if (bin === "cmd" && cmdTokens.length >= 3) {
    for (let i = 1; i < cmdTokens.length - 1; i += 1) {
      if (!cmdTokens[i]!.quoted && /^\/[ck]$/i.test(cmdTokens[i]!.text)) {
        const inner = cmdTokens.slice(i + 1).map((t) => t.text).join(" ");
        const innerReason = detectNonRmHighRiskFromSource(inner, depth + 1);
        if (innerReason) return innerReason;
        break;
      }
    }
  } else if ((bin === "powershell" || bin === "pwsh") && cmdTokens.length >= 3) {
    for (let i = 1; i < cmdTokens.length - 1; i += 1) {
      if (!cmdTokens[i]!.quoted && /^-(?:enc|encodedcommand)$/i.test(cmdTokens[i]!.text)) {
        return "包含 PowerShell 编码执行命令（-EncodedCommand）";
      }
      if (!cmdTokens[i]!.quoted && /^-(?:c|command)$/i.test(cmdTokens[i]!.text)) {
        const inner = cmdTokens.slice(i + 1).map((t) => t.text).join(" ");
        const innerReason = detectNonRmHighRiskFromSource(inner, depth + 1);
        if (innerReason) return innerReason;
        break;
      }
    }
  } else if (bin === "eval" && cmdTokens.length >= 2) {
    const inner = cmdTokens.slice(1).map((t) => t.text).join(" ");
    const innerReason = detectNonRmHighRiskFromSource(inner, depth + 1);
    if (innerReason) return innerReason;
  } else if (bin === "trap") {
    const action = extractTrapActionString(cmdTokens);
    if (action) {
      const innerReason = detectNonRmHighRiskFromSource(action, depth + 1);
      if (innerReason) return innerReason;
    }
  } else if (bin === "python" || bin === "python3" || bin === "node" || bin === "ruby" || bin === "perl") {
    const codeFlag = bin.startsWith("python") ? "-c" : "-e";
    for (let i = 1; i < cmdTokens.length - 1; i += 1) {
      if (!cmdTokens[i]!.quoted && cmdTokens[i]!.text === codeFlag) {
        const embeddedReason = detectEmbeddedCodeHighRisk(cmdTokens[i + 1]!.text);
        if (embeddedReason) return embeddedReason;
        break;
      }
    }
  }

  return undefined;
}

function detectNonRmHighRiskFromPreprocessed(
  shellLines: readonly string[],
  segments: readonly RawShellSegment[],
  heredocs: readonly PreprocessedHeredoc[],
  commentStrippedFull: string,
  depth = 0,
): string | undefined {
  if (depth > 3) return undefined;

  const scannableText = buildScannableShellText(segments, heredocs);

  if (SENSITIVE_CREDENTIAL_PATH_RE.test(scannableText)) {
    return "涉及 SSH 密钥、系统钥匙串或系统认证敏感文件";
  }
  if (SQL_DESTRUCTIVE_DDL_RE.test(scannableText)) {
    return "包含破坏性数据库删除或清空语句";
  }
  for (const seg of segments) {
    if (PIPE_TO_SHELL_RE.test(sanitizeSegmentForRawLiteralScan(seg))) {
      return "包含远程下载并直接通过 shell 管道执行";
    }
  }
  for (const line of shellLines) {
    if (PIPE_TO_SHELL_RE.test(line)) {
      const segsOnLine = splitLineIntoSegmentsWithOps(line, 0);
      const sanitizedLine = segsOnLine.map(sanitizeSegmentForRawLiteralScan).join(" | ");
      if (PIPE_TO_SHELL_RE.test(sanitizedLine)) {
        return "包含远程下载并直接通过 shell 管道执行";
      }
    }
  }
  for (const seg of segments) {
    const reason = detectShellSegmentNonRmHighRisk(seg, depth);
    if (reason) return reason;
  }
  for (const hd of heredocs) {
    if (hd.isShell) {
      const shellReason = detectNonRmHighRiskFromSource(hd.body, depth + 1);
      if (shellReason) return shellReason;
    } else {
      const codeReason = detectEmbeddedCodeHighRisk(hd.body);
      if (codeReason) return codeReason;
    }
  }
  return undefined;
}

function detectNonRmHighRiskFromSource(source: string, depth: number): string | undefined {
  if (depth > 3 || !source.trim()) return undefined;
  const unwrapped = unwrapSingleOuterShellInvocation(source.trim());
  const { shellLines, heredocs, commentStrippedFull } = preprocessShellSource(unwrapped);
  const segments: RawShellSegment[] = [];
  shellLines.forEach((line, li) => {
    segments.push(...splitLineIntoSegmentsWithOps(line, li));
  });
  return detectNonRmHighRiskFromPreprocessed(shellLines, segments, heredocs, commentStrippedFull, depth);
}

function analyzeDestructiveCommandInternal(
  command: string,
  opts?: DestructiveCommandRiskOptions,
): {
  analysis: DestructiveCommandRiskAnalysis;
  hardRedline: ShellHardRedlineCheck;
} {
  const trimmed = command.trim();
  if (!trimmed) {
    return {
      analysis: { rmRisk: "none", destructiveRmCount: 0, hasOtherHighRisk: false, level: "none" },
      hardRedline: { blocked: false },
    };
  }

  const unwrapped = unwrapSingleOuterShellInvocation(trimmed);
  const { shellLines, heredocs, commentStrippedFull } = preprocessShellSource(unwrapped);
  const segments: RawShellSegment[] = [];
  shellLines.forEach((line, li) => {
    segments.push(...splitLineIntoSegmentsWithOps(line, li));
  });

  const nonRmHighRiskReason = detectNonRmHighRiskFromPreprocessed(
    shellLines,
    segments,
    heredocs,
    commentStrippedFull,
    0,
  );
  const hasOtherHighRisk = Boolean(nonRmHighRiskReason);
  const scannableForRm = buildScannableShellText(segments, heredocs);
  const rawDestructiveRmCount = countRawDestructiveRmOccurrences(scannableForRm);

  if (rawDestructiveRmCount === 0) {
    return {
      analysis: {
        rmRisk: "none",
        destructiveRmCount: 0,
        hasOtherHighRisk,
        level: hasOtherHighRisk ? "high_risk" : "none",
      },
      hardRedline: nonRmHighRiskReason
        ? { blocked: true, reason: nonRmHighRiskReason }
        : { blocked: false },
    };
  }

  const { counts, singleMktempCandidates, tmpdirMutated } = collectVariableMutationCounts(segments);

  const state: AnalysisState = {
    hasErrexit: false,
    hasNounset: false,
    cwdContext: "workspace",
    normalizedCwd: normalizeCwdPath(opts?.cwd),
    authorizedRoots: normalizeAuthorizedRoots(opts),
    deviceShellContext: false,
    chainGroup: 1,
    verifiedTempVars: new Map(),
    verifiedDeviceShellVars: new Map(),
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

  let hardRedlineReason: string | undefined;
  if (nonRmHighRiskReason) {
    hardRedlineReason = nonRmHighRiskReason;
  } else {
    hardRedlineReason = detectOpaqueDestructiveRmWrapper(segments, commentStrippedFull)
      ?? state.hardRedlineReason;
    if (!hardRedlineReason && state.parsedDestructiveRmCount < rawDestructiveRmCount && RAW_CATASTROPHIC_RM_IN_TEXT_RE.test(commentStrippedFull)) {
      hardRedlineReason = "脚本内嵌片段包含指向系统、家目录或敏感路径的强制删除";
    }
  }

  return {
    analysis: {
      rmRisk,
      destructiveRmCount: Math.max(rawDestructiveRmCount, state.parsedDestructiveRmCount),
      hasOtherHighRisk,
      level,
    },
    hardRedline: hardRedlineReason
      ? { blocked: true, reason: hardRedlineReason }
      : { blocked: false },
  };
}

/**
 * Checks whether a shell command crosses an absolute catastrophic redline that must NEVER
 * be auto-approved by an AI safety reviewer (immune to prompt injection).
 */
export function checkShellCommandHardRedline(
  command: string,
  opts?: DestructiveCommandRiskOptions,
): ShellHardRedlineCheck {
  return analyzeDestructiveCommandInternal(command, opts).hardRedline;
}

/**
 * Context-aware destructive command risk classifier.
 *
 * Security invariant (fail-closed):
 * - Non-`rm` high-risk patterns (`sudo`, `git push --force`, system dirs, `curl | sh`, etc.)
 *   always classify as `"high_risk"`.
 * - For `rm` with `-r`/`-R`/`-f`/`--recursive`/`--force`, the command is ONLY downgraded from
 *   `"high_risk"` to `"safe_temp"` or `"workspace_cleanup"` when EVERY single destructive `rm`
 *   occurrence in the command is positively parsed and proven safe (including inside `trap` and
 *   verified `adb`/`hdc shell` temp cleanup), and zero unaccounted `rm` occurrences exist in
 *   opaque wrappers (`eval`, `bash -c`, `xargs`, `find -exec`, backticks, or heredocs).
 */
export function classifyDestructiveCommandRisk(
  command: string,
  opts?: DestructiveCommandRiskOptions,
): DestructiveCommandRiskAnalysis {
  return analyzeDestructiveCommandInternal(command, opts).analysis;
}

const XCODE_LOCAL_QA_ACTIONS = new Set(["build", "build-for-testing", "test", "test-without-building"]);
const LOCAL_BUILD_TEST_RUNNERS = new Set(["swift", "cargo", "go", "npm", "pnpm", "yarn", "bun"]);
const LOCAL_TEST_TOOLS = new Set(["pytest", "vitest", "jest"]);

function shellExecutableTokens(segment: RawShellSegment): ShellToken[] {
  const { tokens } = stripLeadingControlPrefixes(tokenizeShellSegment(segment.text));
  let start = 0;
  while (start < tokens.length) {
    const token = tokens[start]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text)) {
      start++;
      continue;
    }
    if (WRAPPER_BINS.has(basenameBinary(token.text)) && !token.quoted) {
      if (tokens[start + 1]?.text === "--") start += 2;
      else if (!tokens[start + 1]?.text.startsWith("-")) start++;
      else break;
      continue;
    }
    break;
  }
  return tokens.slice(start);
}

function isShellRemovalStatement(tokens: ShellToken[]): boolean {
  const executable = basenameBinary(tokens[0]?.text ?? "");
  if (executable === "rd" || executable === "rmdir") {
    // Non-recursive `rmdir` only deletes empty directories and cannot delete any file;
    // only treat Windows recursive `rd /s` / `rmdir /s` (or `-r`/`-recurse`) as destructive file removal.
    const hasRecursiveFlag = tokens.slice(1).some(
      (t) => !t.quoted && /^(\/s|-recurse|-rec|-r|-rf|-fr)$/i.test(t.text),
    );
    return hasRecursiveFlag && collectNonFlagOperands(tokens).some((operand) => Boolean(operand.text.trim()));
  }
  return (
    executable === "rm"
    || executable === "unlink"
    || executable === "del"
    || executable === "erase"
    || executable === "remove-item"
    || executable === "ri"
  ) && collectNonFlagOperands(tokens).some(operand => Boolean(operand.text.trim()));
}

const SOURCE_CODE_OR_DOC_EXT_RE =
  /\.(?:swift|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|kts|c|cc|cpp|cxx|h|hh|hpp|m|mm|cs|rb|php|vue|svelte|ets|dart|scala|clj|ex|exs|lua|sh|bash|zsh|sql|prisma|proto|graphql|gql|md|mdx|txt)$/i;

function isSafeNonRecursiveWorkspaceOrTempOperand(
  operand: string,
  authorizedRoots: readonly string[],
  opts?: { allowSourceFiles?: boolean },
): boolean {
  const trimmed = operand.trim();
  if (!trimmed) return false;
  if (isSafeLiteralTempPath(trimmed, false)) return true;
  if (/[`$;|&?*[\]{}]/.test(trimmed)) return false;
  if (trimmed.startsWith("~") || trimmed.startsWith("\\\\") || /^%[^%]+%/.test(trimmed)) return false;
  if (isProtectedSystemPath(trimmed)) return false;
  const isAbs = trimmed.startsWith("/") || WINDOWS_DRIVE_PATH_RE.test(trimmed);
  const rel = isAbs
    ? extractRelativeSubpathInsideAnyRoot(trimmed, authorizedRoots)
    : trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!rel) return false;
  const segs = rel.split("/").filter(Boolean);
  if (segs.length === 0) return false;
  if (segs.some((s) => s === ".." || s === "." || s.toLowerCase() === ".git")) return false;
  const lastLower = segs[segs.length - 1]!.toLowerCase();
  if (lastLower === ".env" || lastLower.startsWith(".env.")) return false;
  // Deleting files inside disposable build/cache/tmp dirs is always safe workspace cleanup.
  const insideDisposableDir = segs.slice(0, -1).some((seg) => {
    const lower = seg.toLowerCase();
    return SAFE_WORKSPACE_CLEANUP_DIRS.has(lower)
      || lower === "tmp"
      || lower === "temp"
      || lower === "scratch"
      || lower.startsWith("cmake-build-")
      || lower.startsWith("keylinetemporary-");
  });
  if (insideDisposableDir) return true;
  if (opts?.allowSourceFiles) return true;
  // Deleting source-code or documentation files directly in the workspace without a managed
  // temp-file receipt still counts as an unowned removal (protects e.g. `rm -f DemoTests/Temp.swift`).
  if (SOURCE_CODE_OR_DOC_EXT_RE.test(lastLower)) return false;
  return true;
}

/**
 * Quote/heredoc-aware shell sanitizer exported for downstream classifiers (e.g. credential path scanning)
 * so quoted search strings in `rg`/`grep`/`git commit`/`echo` never trigger false positives.
 */
export function buildScannableShellTextForClassifier(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  const unwrapped = unwrapSingleOuterShellInvocation(trimmed);
  const { shellLines, heredocs } = preprocessShellSource(unwrapped);
  const segments: RawShellSegment[] = [];
  shellLines.forEach((line, li) => {
    segments.push(...splitLineIntoSegmentsWithOps(line, li));
  });
  return buildScannableShellText(segments, heredocs);
}

/**
 * Returns `true` ONLY when a shell removal is unsafe/catastrophic even under aggressive `auto_approve`
 * (e.g. out-of-bounds absolute paths, home/root/system paths, `.git`/`.env`, wholesale recursive
 * core-directory wipes like `rm -rf src`, or opaque/unparsed recursive removals).
 * Single-file non-recursive removals strictly inside `[cwd, ...authorizedDirs]` or temp dirs,
 * plus verified disposable build/cache/worktree cleanups, return `false`.
 */
export function hasUnsafeShellRemovalForAutoApprove(
  command: string,
  opts?: DestructiveCommandRiskOptions,
): boolean {
  const { analysis } = analyzeDestructiveCommandInternal(command, opts);
  if (analysis.destructiveRmCount > 0) {
    if (analysis.rmRisk === "high_risk") return true;
    if (analysis.rmRisk === "safe_temp") return false;
  }
  const authorizedRoots = normalizeAuthorizedRoots(opts);
  const { shellLines } = preprocessShellSource(unwrapSingleOuterShellInvocation(command));
  let inOutsideCwd = false;
  for (const [index, line] of shellLines.entries()) {
    for (const segment of splitLineIntoSegmentsWithOps(line, index, true)) {
      const tokens = shellExecutableTokens(segment);
      const bin = basenameBinary(tokens[0]?.text ?? "");
      if (bin === "cd") {
        const target = tokens.slice(1).find((t) => !t.quoted && !t.text.startsWith("-"))?.text.trim()
          ?? tokens.slice(1).find((t) => t.quoted)?.text.trim();
        if (!target || target === "-" || target === "~" || target.startsWith("~/")) {
          inOutsideCwd = true;
        } else if (target.startsWith("/") || WINDOWS_DRIVE_PATH_RE.test(target)) {
          inOutsideCwd = !isExactOrInsideAnyRoot(target, authorizedRoots) && !isSafeLiteralTempPath(target, true);
        }
        continue;
      }
      if (!isShellRemovalStatement(tokens)) continue;
      const isCmdOrPs = bin === "del" || bin === "erase" || bin === "rd" || bin === "rmdir" || bin === "remove-item" || bin === "ri";
      const operands = collectNonFlagOperands(tokens)
        .map((op) => op.text.trim())
        .filter((text) => Boolean(text) && !(isCmdOrPs && /^\/[a-z](?::[^\s]*)?$/i.test(text)));
      if (operands.length === 0) continue;
      const isRecursiveRm = (
        bin === "rm"
        && tokens.slice(1).some((t) => !t.quoted && (t.text === "--recursive" || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(t.text)))
      ) || (
        isCmdOrPs
        && tokens.slice(1).some((t) => !t.quoted && /^(\/s|-recurse|-rec|-r|-rf|-fr)$/i.test(t.text))
      );
      if (isRecursiveRm) {
        if (analysis.rmRisk === "workspace_cleanup" || analysis.rmRisk === "safe_temp") continue;
        return true;
      }
      if (inOutsideCwd && operands.some((op) => !op.startsWith("/") && !WINDOWS_DRIVE_PATH_RE.test(op))) {
        return true;
      }
      if (!operands.every((op) => isSafeNonRecursiveWorkspaceOrTempOperand(op, authorizedRoots, { allowSourceFiles: true }))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns `true` ONLY when a shell removal targets unverified / high-risk paths or
 * workspace source/doc files without a managed temp-file receipt.
 * Proven `safe_temp` (`/tmp`, `$TMPDIR`, `/var/folders`, `mktemp`, `scratch/*`, device `/data/local/tmp`),
 * disposable build/cache directories (`dist`, `build`, `.next`, `target`, etc.), and non-source
 * workspace artifacts (`*.json` probes, logs, lockfiles, screenshots) return `false` so AI review
 * and project grants can handle them cleanly.
 */
export function hasUnownedShellRemoval(command: string, opts?: DestructiveCommandRiskOptions): boolean {
  const analysis = classifyDestructiveCommandRisk(command, opts);
  if (analysis.destructiveRmCount > 0) {
    if (analysis.rmRisk === "high_risk") return true;
    if (analysis.rmRisk === "safe_temp") return false;
  }
  const authorizedRoots = normalizeAuthorizedRoots(opts);
  const { shellLines } = preprocessShellSource(unwrapSingleOuterShellInvocation(command));
  for (const [index, line] of shellLines.entries()) {
    for (const segment of splitLineIntoSegmentsWithOps(line, index, true)) {
      const tokens = shellExecutableTokens(segment);
      if (!isShellRemovalStatement(tokens)) continue;
      const bin = basenameBinary(tokens[0]?.text ?? "");
      const isCmdOrPs = bin === "del" || bin === "erase" || bin === "rd" || bin === "rmdir" || bin === "remove-item" || bin === "ri";
      const operands = collectNonFlagOperands(tokens)
        .map((op) => op.text.trim())
        .filter((text) => Boolean(text) && !(isCmdOrPs && /^\/[a-z](?::[^\s]*)?$/i.test(text)));
      if (operands.length === 0) continue;
      const isRecursiveRm = (
        bin === "rm"
        && tokens.slice(1).some((t) => !t.quoted && (t.text === "--recursive" || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(t.text)))
      ) || (
        isCmdOrPs
        && tokens.slice(1).some((t) => !t.quoted && /^(\/s|-recurse|-rec|-r|-rf|-fr)$/i.test(t.text))
      );
      if (isRecursiveRm && analysis.rmRisk === "workspace_cleanup") {
        // Recursive removal was already AST-verified by classifyDestructiveCommandRisk to target
        // only SAFE_WORKSPACE_CLEANUP_DIRS (dist/build/.next/node_modules/target/...).
        continue;
      }
      if (!operands.every((op) => isSafeNonRecursiveWorkspaceOrTempOperand(op, authorizedRoots))) {
        return true;
      }
    }
  }
  return false;
}

// This is a deny-and-retry check, separate from the permission granted to
// either command. Only split when an UNVERIFIED / high-risk removal is mixed
// with local QA — never reject safe_temp or workspace_cleanup idioms like
// `rm -rf dist && npm run build` or `rm -f /tmp/shot.png && xcrun simctl ...`.
export function shouldSplitQaAndRemoval(command: string, opts?: DestructiveCommandRiskOptions): boolean {
  if (!hasUnownedShellRemoval(command, opts)) return false;
  const { shellLines } = preprocessShellSource(unwrapSingleOuterShellInvocation(command));
  let hasLocalQa = false;
  let hasRemoval = false;
  for (const [index, line] of shellLines.entries()) {
    const segments = splitLineIntoSegmentsWithOps(line, index, true);
    if (segments.length === 0) return false;
    for (const segment of segments) {
      const cmd = shellExecutableTokens(segment);
      if (!cmd.length) continue;
      if (isShellRemovalStatement(cmd)) hasRemoval = true;
      if (basenameBinary(cmd[0]!.text) === "xcrun" && basenameBinary(cmd[1]?.text ?? "") === "xcodebuild") cmd.shift();
      const binary = basenameBinary(cmd[0]!.text);
      if (binary === "xcodebuild" && cmd.slice(1).some(arg => !arg.quoted && XCODE_LOCAL_QA_ACTIONS.has(arg.text))) {
        hasLocalQa = true;
      }
      if (binary === "xcrun" && cmd[1]?.text === "simctl" && cmd[2]?.text === "io" && cmd[4]?.text === "screenshot") {
        hasLocalQa = true;
      }
      // Skip leading runner flags (e.g. `pnpm --filter pkg build`, `npm --prefix dir test`)
      const nonFlagArgs: string[] = [];
      for (let i = 1; i < cmd.length; i += 1) {
        const tok = cmd[i]!;
        if (!tok.quoted && tok.text.startsWith("-")) {
          if (tok.text === "--filter" || tok.text === "--prefix" || tok.text === "-C" || tok.text === "--manifest-path") {
            i += 1;
          }
          continue;
        }
        nonFlagArgs.push(tok.text);
      }
      const action = nonFlagArgs[0] === "run" ? nonFlagArgs[1] : nonFlagArgs[0];
      if ((binary === "xcodegen" && action === "generate") || LOCAL_TEST_TOOLS.has(binary)
        || (LOCAL_BUILD_TEST_RUNNERS.has(binary) && (action === "test" || action === "build"))) {
        hasLocalQa = true;
      }
    }
  }
  return hasLocalQa && hasRemoval;
}
