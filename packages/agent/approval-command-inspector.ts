import {
  boundText,
  type ApprovalActionKind,
  type DecisionOption,
} from "./protocol.ts";
import {
  buildRuntimePermissionOptions,
  classifyDestructiveCommandRisk,
  isExternalSendShellCommand,
  type DestructiveCommandRiskLevel,
} from "./runtime-permissions.ts";
import { unwrapSingleOuterShellInvocation } from "./shell-rm-risk.ts";

export type ApprovalRiskSignalTone = "neutral" | "info" | "warn" | "danger";

export interface ApprovalRiskSignal {
  label: string;
  tone: ApprovalRiskSignalTone;
}

export interface ApprovalCommandGrantRule {
  /** Stable key for persisted/session matching, e.g. "cmd:external_send:ext:cli:lark-cli" */
  exactKey: string;
  /** Human-readable label shown in Settings and tooltips, e.g. "lark-cli 外发命令" */
  label: string;
  /** Short target token for compact action buttons, e.g. "lark-cli" or "npm test" */
  buttonTarget: string;
  /** Individual normalized targets required for matching a future command */
  requiredTargets: string[];
  actionKind: ApprovalActionKind;
  canSession: boolean;
  canProject?: boolean;
  canAlways: boolean;
}

export interface RuntimePermissionInspection {
  upstreamSummary?: string;
  suggestedTitle?: string;
  instantSummary: string;
  interceptionReason: string;
  signals: ApprovalRiskSignal[];
  grantRule?: ApprovalCommandGrantRule;
  shouldAiExplain: boolean;
}

export interface ParsedShellToken {
  text: string;
  quoted: boolean;
}

export interface ParsedShellStatement {
  raw: string;
  tokens: ParsedShellToken[];
  binary?: string;
  subcommand?: string;
  subcommand2?: string;
  hasUnquotedDryRun: boolean;
  actorAs?: string;
  httpMethod?: string;
  apiPath?: string;
  urls: string[];
  hasHeredoc: boolean;
  isPlumbing: boolean;
}

interface ExternalSendTarget {
  key: string;
  label: string;
  buttonTarget: string;
  category: "im_cli" | "publish" | "mail_cli" | "http_webhook";
  hasDryRun: boolean;
  supportsDryRunFlag: boolean;
}

const SHELL_PLUMBING_BINS = new Set([
  "export",
  "echo",
  "printf",
  "cd",
  "pwd",
  "set",
  "unset",
  "local",
  "readonly",
  "true",
  "false",
  "test",
  "[",
  "[[",
  "shift",
  "return",
  "exit",
  "wait",
  "trap",
  "umask",
  "alias",
  "unalias",
  "declare",
  "typeset",
]);

const WRAPPER_BINS = new Set(["env", "command", "nohup", "time", "builtin"]);

const SHELL_CONTROL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "{",
  "}",
  "!",
]);

const WRAPPER_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);

const READONLY_PIPELINE_BINS = new Set([
  "head",
  "tail",
  "grep",
  "rg",
  "egrep",
  "fgrep",
  "cat",
  "nl",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "tee",
  "ls",
  "stat",
  "file",
  "diff",
  "cmp",
  "comm",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "which",
  "type",
  "date",
  "uname",
  "hostname",
  "whoami",
  "id",
  "ps",
  "tree",
  "du",
  "df",
  "shasum",
  "sha256sum",
  "md5",
  "md5sum",
  "sleep",
  "mkdir",
  "mktemp",
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "cat-file",
  "merge-base",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "reflog",
  "rev-list",
  "for-each-ref",
  "name-rev",
  "show-ref",
  "count-objects",
  "branch",
  "remote",
  "worktree",
]);

const SCRIPT_RUNNER_BINS = new Set([
  "python",
  "python3",
  "node",
  "tsx",
  "ts-node",
  "deno",
  "ruby",
  "perl",
  "bash",
  "sh",
  "zsh",
]);

const OPAQUE_ALWAYS_DENY_BINS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "eval",
  "exec",
  "source",
  ".",
  "sudo",
  "su",
  "doas",
  "osascript",
  "python",
  "python3",
  "node",
  "deno",
  "ruby",
  "perl",
  "php",
  "awk",
  "rm",
  "rmdir",
  "dd",
  "mkfs",
  "fdisk",
  "diskutil",
  "chmod",
  "chown",
  "kill",
  "killall",
  "pkill",
  "launchctl",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
]);

const MULTI_SUBCOMMAND_BINS = new Set([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "cargo",
  "docker",
  "podman",
  "kubectl",
  "helm",
  "gh",
  "glab",
  "xcrun",
  "brew",
  "lark-cli",
  "feishu-cli",
  "slack-cli",
  "wecom-cli",
  "dingtalk-cli",
  "swift",
  "xcodebuild",
  "opscli",
  "agy",
  "claude",
  "codex",
  "gemini",
  "cursor",
  "code",
  "poetry",
  "uv",
  "pip",
  "pip3",
  "go",
  "rustup",
  "tauri",
  "vercel",
  "wrangler",
  "supabase",
  "aws",
  "gcloud",
  "az",
]);

const TWO_WORD_SUBCOMMAND_BINS = new Set(["gh", "glab", "xcrun", "uv"]);

const IM_CLI_BINS = new Set([
  "lark-cli",
  "feishu-cli",
  "slack-cli",
  "wecom-cli",
  "dingtalk-cli",
]);

const PUBLISH_CLI_BINS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "cargo",
  "poetry",
  "gem",
  "helm",
  "vsce",
  "ovsx",
]);

const MAIL_CLI_BINS = new Set([
  "sendmail",
  "mailx",
  "mutt",
  "msmtp",
  "s-nail",
]);

const HTTP_CLI_BINS = new Set(["curl", "wget", "http"]);

const WEBHOOK_OR_IM_HOST_RE =
  /(?:webhook|open\.feishu\.cn|open\.larksuite\.com|oapi\.dingtalk\.com|qyapi\.weixin\.qq\.com|hooks\.slack\.com|discord\.com\/api\/webhooks|api\.telegram\.org)/i;

const GENERIC_RAW_TITLE_RE =
  /^(?:acp\s*工具权限请求|工具权限请求|run\s+command|execute\s+command|shell\s+command|bash|shell|terminal|execute|command|允许\s+[^\s：:]+\s+(?:执行命令|执行受限操作|调用工具).*)$/i;

const SHELL_COMMAND_LIKE_TITLE_RE =
  /^(?:[a-z_][a-z0-9_]*=\S*\s+|(?:cd|git|npm|pnpm|yarn|bun|node|python3?|bash|sh|zsh|rg|grep|find|ls|cat|echo|for|while|if|set|export|env|xcodebuild|swift|cargo|go|docker|make|cmake|pytest|jest|vitest|lark-cli|feishu-cli|curl|wget)\b)/i;

function basenameBinary(token: string): string {
  const cleaned = token.trim();
  if (!cleaned) return "";
  const slash = cleaned.lastIndexOf("/");
  return (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
}

export function unwrapOuterShellInvocation(command: string): string {
  return unwrapSingleOuterShellInvocation(command);
}

function stripHeredocBodiesAndCollectSubstitutions(source: string): {
  shellLines: string[];
  nestedFragments: Array<{ lineIndex: number; text: string }>;
  commentsAndEchoText: string[];
  hasHeredoc: boolean;
} {
  const normalized = source.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const shellLines: string[] = [];
  const commentsAndEchoText: string[] = [];
  let pendingHeredocs: string[] = [];
  let hasHeredoc = false;

  for (const rawLine of lines) {
    if (pendingHeredocs.length > 0) {
      const target = pendingHeredocs[0]!;
      const strippedLine = rawLine.replace(/^\t+/, "").trim();
      if (strippedLine === target) {
        pendingHeredocs.shift();
      }
      continue;
    }

    // Scan line outside quotes for comments & heredoc markers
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
        commentsAndEchoText.push(rawLine.slice(i + 1).trim());
        break;
      }
      codePart += ch;
    }

    // Detect heredocs like <<'PY', <<"EOF", <<-EOF, <<EOF (ignore <<< here-strings)
    const heredocRe = /(?<!<)<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_-]*))/g;
    let hm: RegExpExecArray | null;
    while ((hm = heredocRe.exec(codePart)) !== null) {
      const delim = hm[2] ?? hm[3] ?? hm[4];
      if (delim) {
        pendingHeredocs.push(delim);
        hasHeredoc = true;
      }
    }

    if (codePart.trim()) {
      shellLines.push(codePart);
    }
  }

  // Join backslash line continuations
  const joinedLines: string[] = [];
  let acc = "";
  for (const line of shellLines) {
    if (/\\$/.test(line.trimEnd())) {
      acc += line.replace(/\\\s*$/, " ");
    } else {
      acc += line;
      joinedLines.push(acc);
      acc = "";
    }
  }
  if (acc.trim()) joinedLines.push(acc);

  // Extract $(...) command substitutions with their source line index so steps stay in script order
  const nestedFragments: Array<{ lineIndex: number; text: string }> = [];
  const fullJoined = joinedLines.join("\n");
  let inSingle = false;
  let escaped = false;
  let currentLineIndex = 0;
  for (let i = 0; i < fullJoined.length; i += 1) {
    const ch = fullJoined[i]!;
    if (ch === "\n") currentLineIndex += 1;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === "$" && fullJoined[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      let innerSingle = false;
      let innerDouble = false;
      let innerEsc = false;
      while (j < fullJoined.length && depth > 0) {
        const c = fullJoined[j]!;
        if (innerEsc) {
          innerEsc = false;
        } else if (c === "\\" && !innerSingle) {
          innerEsc = true;
        } else if (c === "'" && !innerDouble) {
          innerSingle = !innerSingle;
        } else if (c === '"' && !innerSingle) {
          innerDouble = !innerDouble;
        } else if (!innerSingle && !innerDouble) {
          if (c === "(") depth += 1;
          else if (c === ")") depth -= 1;
        }
        j += 1;
      }
      if (depth === 0) {
        const inner = fullJoined.slice(i + 2, j - 1).trim();
        if (inner) nestedFragments.push({ lineIndex: currentLineIndex, text: inner });
      }
    }
  }

  return {
    shellLines: joinedLines,
    nestedFragments,
    commentsAndEchoText,
    hasHeredoc,
  };
}

function splitLineIntoSegments(line: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;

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
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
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
          if (cur.trim()) segments.push(cur.trim());
          cur = "";
          continue;
        }
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|") || (ch === "|" && next === "&")) {
          if (cur.trim()) segments.push(cur.trim());
          cur = "";
          i += 1;
          continue;
        }
        if (ch === "|") {
          if (cur.trim()) segments.push(cur.trim());
          cur = "";
          continue;
        }
        if (ch === "&" && line[i - 1] !== ">" && line[i - 1] !== "<" && next !== ">") {
          if (cur.trim()) segments.push(cur.trim());
          cur = "";
          continue;
        }
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  // Recursively unwrap grouped subshells `(cmd1 && cmd2)` so inner statements are parsed properly.
  const expanded: string[] = [];
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (trimmed.startsWith("(") && trimmed.endsWith(")") && trimmed.length > 2) {
      const inner = trimmed.slice(1, -1).trim();
      if (inner) {
        expanded.push(...splitLineIntoSegments(inner));
        continue;
      }
    }
    expanded.push(trimmed);
  }
  return expanded;
}

function tokenizeSegment(segment: string): ParsedShellToken[] {
  const tokens: ParsedShellToken[] = [];
  let cur = "";
  let curQuoted = false;
  let hasPart = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushCur = () => {
    if (hasPart) {
      tokens.push({ text: cur, quoted: curQuoted });
      cur = "";
      curQuoted = false;
      hasPart = false;
    }
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      cur += ch;
      hasPart = true;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasPart = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      curQuoted = true;
      hasPart = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      curQuoted = true;
      hasPart = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      pushCur();
      continue;
    }
    cur += ch;
    hasPart = true;
  }
  pushCur();
  return tokens;
}

function parseStatementFromSegment(segment: string): ParsedShellStatement {
  const tokens = tokenizeSegment(segment);
  const hasHeredoc = /(?<!<)<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_-]*['"]?/.test(segment);

  // Strip leading control-flow prefixes (`if`, `then`, `elif`, `else`, `do`, `{`, `!`),
  // env assignments (FOO=bar), and wrappers (env -u FOO, command, nohup, time).
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    if (!t.quoted && SHELL_CONTROL_KEYWORDS.has(t.text)) {
      // `for var in ...` / `case x in` header segments are control syntax, not executables
      if (t.text === "for" || t.text === "case" || t.text === "fi" || t.text === "done" || t.text === "esac") {
        return {
          raw: segment,
          tokens: [],
          hasUnquotedDryRun: false,
          urls: [],
          hasHeredoc,
          isPlumbing: true,
        };
      }
      idx += 1;
      continue;
    }
    if (!t.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text)) {
      // Assignments opening a multi-token command substitution `FOO=$(...` are inspected
      // via `nestedFragments` so inner flags like `-` are not mistaken for a command binary.
      if (t.text.includes("$(")) {
        return {
          raw: segment,
          tokens: [],
          hasUnquotedDryRun: false,
          urls: [],
          hasHeredoc,
          isPlumbing: true,
        };
      }
      idx += 1;
      continue;
    }
    const base = basenameBinary(t.text);
    if (!t.quoted && WRAPPER_BINS.has(base)) {
      idx += 1;
      // Skip wrapper flags like `env -u FOO` (including the flag value argument)
      while (idx < tokens.length && !tokens[idx]!.quoted && tokens[idx]!.text.startsWith("-")) {
        const flagText = tokens[idx]!.text;
        idx += 1;
        if (WRAPPER_VALUE_FLAGS.has(flagText) && idx < tokens.length) {
          idx += 1;
        }
      }
      continue;
    }
    break;
  }

  const cmdTokens = tokens.slice(idx);
  const rawBin = cmdTokens[0] ? basenameBinary(cmdTokens[0].text) : undefined;
  const binary = rawBin && /^[a-z0-9_][a-z0-9_.+-]*$/.test(rawBin) ? rawBin : undefined;
  const isPlumbing = !binary || SHELL_PLUMBING_BINS.has(binary) || SHELL_CONTROL_KEYWORDS.has(binary);

  // Extract subcommands (first 1-2 non-flag tokens after binary, skipping flag arguments accurately)
  const positionalArgs: string[] = [];
  let skipNextValue = false;
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = cmdTokens[i]!;
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }
    const takesValueFlag = !tok.quoted && (
      tok.text === "-C"
      || tok.text === "--cwd"
      || tok.text === "--prefix"
      || tok.text === "--filter"
      || tok.text === "--as"
      || tok.text === "-X"
      || tok.text === "--request"
      || (tok.text === "-c" && (binary === "git" || binary === "sh" || binary === "bash" || binary === "zsh" || binary === "python" || binary === "python3"))
      || (tok.text === "-f" && (binary === "make" || binary === "docker" || binary === "podman"))
      || (tok.text === "-p" && (binary === "mktemp" || binary === "docker" || binary === "podman"))
    );
    if (takesValueFlag) {
      skipNextValue = true;
      continue;
    }
    if (!tok.quoted && tok.text.startsWith("-")) continue;
    if (!tok.quoted && (tok.text.startsWith("<<") || tok.text.startsWith(">") || tok.text.startsWith("<"))) {
      if (tok.text === ">" || tok.text === ">>" || tok.text === "<") skipNextValue = true;
      continue;
    }
    positionalArgs.push(tok.text);
    if (positionalArgs.length >= 4) break;
  }

  const subcommand = positionalArgs[0];
  const subcommand2 = positionalArgs[1];

  let hasUnquotedDryRun = false;
  let actorAs: string | undefined;
  let httpMethod: string | undefined;
  let apiPath: string | undefined;
  const urls: string[] = [];

  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = cmdTokens[i]!;
    const lower = tok.text.toLowerCase();
    if (!tok.quoted && (lower === "--dry-run" || lower === "--dryrun")) {
      hasUnquotedDryRun = true;
    }
    if (!tok.quoted && lower === "--as" && cmdTokens[i + 1]) {
      actorAs = cmdTokens[i + 1]!.text.trim().toLowerCase();
    } else if (!tok.quoted && lower.startsWith("--as=")) {
      actorAs = tok.text.slice(5).trim().toLowerCase();
    }
    if (!tok.quoted && (tok.text === "-X" || tok.text === "--request") && cmdTokens[i + 1]) {
      httpMethod = cmdTokens[i + 1]!.text.trim().toUpperCase();
    }
    if (/^(?:GET|POST|PUT|PATCH|DELETE)$/i.test(tok.text) && !httpMethod) {
      httpMethod = tok.text.toUpperCase();
    }
    if (/^\/open-apis\/[^\s"'`]+/.test(tok.text) || /^\/api\/v\d+\/[^\s"'`]+/.test(tok.text)) {
      apiPath = tok.text;
    }
    const urlMatches = tok.text.match(/https?:\/\/[^\s"'`<>]+/gi);
    if (urlMatches) {
      for (const u of urlMatches) {
        if (!urls.includes(u)) urls.push(u);
      }
    }
  }

  return {
    raw: segment,
    tokens: cmdTokens,
    ...(binary ? { binary } : {}),
    ...(subcommand ? { subcommand } : {}),
    ...(subcommand2 ? { subcommand2 } : {}),
    hasUnquotedDryRun,
    ...(actorAs ? { actorAs } : {}),
    ...(httpMethod ? { httpMethod } : {}),
    ...(apiPath ? { apiPath } : {}),
    urls,
    hasHeredoc,
    isPlumbing,
  };
}

export function parseShellStatements(command: string): {
  statements: ParsedShellStatement[];
  commentsAndEchoText: string[];
  hasHeredoc: boolean;
} {
  const unwrapped = unwrapOuterShellInvocation(command);
  const { shellLines, nestedFragments, commentsAndEchoText, hasHeredoc } =
    stripHeredocBodiesAndCollectSubstitutions(unwrapped);

  const nestedByLine = new Map<number, string[]>();
  for (const frag of nestedFragments) {
    const list = nestedByLine.get(frag.lineIndex) ?? [];
    list.push(frag.text);
    nestedByLine.set(frag.lineIndex, list);
  }

  const allSegments: string[] = [];
  for (let lineIndex = 0; lineIndex < shellLines.length; lineIndex += 1) {
    allSegments.push(...splitLineIntoSegments(shellLines[lineIndex]!));
    const nested = nestedByLine.get(lineIndex);
    if (nested) {
      for (const frag of nested) {
        const innerParsed = stripHeredocBodiesAndCollectSubstitutions(frag);
        commentsAndEchoText.push(...innerParsed.commentsAndEchoText);
        for (const innerLine of innerParsed.shellLines) {
          allSegments.push(...splitLineIntoSegments(innerLine));
        }
      }
    }
  }

  const statements: ParsedShellStatement[] = [];
  for (const seg of allSegments) {
    const stmt = parseStatementFromSegment(seg);
    if (stmt.binary === "echo" || stmt.binary === "printf") {
      commentsAndEchoText.push(stmt.tokens.slice(1).map((t) => t.text).join(" "));
    }
    if (stmt.binary) {
      statements.push(stmt);
    }
  }

  return { statements, commentsAndEchoText, hasHeredoc };
}

function extractUrlHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

export function extractExternalSendTargets(statements: readonly ParsedShellStatement[]): ExternalSendTarget[] {
  const byKey = new Map<string, ExternalSendTarget>();
  const add = (target: ExternalSendTarget) => {
    const existing = byKey.get(target.key);
    if (!existing) {
      byKey.set(target.key, target);
    } else {
      // Conservative: only dry-run if EVERY invocation for this target has --dry-run
      existing.hasDryRun = existing.hasDryRun && target.hasDryRun;
    }
  };

  for (const stmt of statements) {
    const bin = stmt.binary;
    if (!bin || stmt.isPlumbing) continue;
    const rawLower = stmt.raw.toLowerCase();

    if (IM_CLI_BINS.has(bin) && /\b(?:send|post|reply|notify|message)\b/.test(rawLower)) {
      add({
        key: `ext:cli:${bin}`,
        label: `${bin} 外发命令`,
        buttonTarget: bin,
        category: "im_cli",
        hasDryRun: stmt.hasUnquotedDryRun,
        supportsDryRunFlag: true,
      });
      continue;
    }

    if (PUBLISH_CLI_BINS.has(bin) && stmt.subcommand?.toLowerCase() === "publish") {
      add({
        key: `ext:publish:${bin}_publish`,
        label: `${bin} publish 发布命令`,
        buttonTarget: `${bin} publish`,
        category: "publish",
        hasDryRun: stmt.hasUnquotedDryRun,
        supportsDryRunFlag: true,
      });
      continue;
    }

    if (bin === "twine" && stmt.subcommand?.toLowerCase() === "upload") {
      add({
        key: "ext:publish:twine_upload",
        label: "twine upload 发布命令",
        buttonTarget: "twine upload",
        category: "publish",
        hasDryRun: false,
        supportsDryRunFlag: false,
      });
      continue;
    }

    if ((bin === "docker" || bin === "podman") && stmt.subcommand?.toLowerCase() === "push") {
      add({
        key: `ext:publish:${bin}_push`,
        label: `${bin} push 镜像推送`,
        buttonTarget: `${bin} push`,
        category: "publish",
        hasDryRun: false,
        supportsDryRunFlag: false,
      });
      continue;
    }

    if (bin === "git" && stmt.subcommand?.toLowerCase() === "push") {
      add({
        key: "bin:git push",
        label: "git push",
        buttonTarget: "git push",
        category: "publish",
        hasDryRun: stmt.hasUnquotedDryRun,
        supportsDryRunFlag: true,
      });
      continue;
    }

    if (
      (bin === "gh" || bin === "glab")
      && ((stmt.subcommand?.toLowerCase() === "release" && stmt.subcommand2?.toLowerCase() === "create")
        || ((stmt.subcommand?.toLowerCase() === "issue" || stmt.subcommand?.toLowerCase() === "pr" || stmt.subcommand?.toLowerCase() === "mr")
          && /^(?:comment|note|create|edit|review|close|reopen|merge)$/i.test(stmt.subcommand2 ?? "")))
    ) {
      const sub = `${stmt.subcommand!.toLowerCase()} ${stmt.subcommand2!.toLowerCase()}`;
      add({
        key: `ext:${bin}:${stmt.subcommand!.toLowerCase()}_${stmt.subcommand2!.toLowerCase()}`,
        label: `${bin} ${sub}`,
        buttonTarget: `${bin} ${sub}`,
        category: "publish",
        hasDryRun: false,
        supportsDryRunFlag: false,
      });
      continue;
    }

    if (MAIL_CLI_BINS.has(bin) || (bin === "mail" && /\bmail\s+-[a-z]*s\b/.test(rawLower))) {
      add({
        key: `ext:mail:${bin}`,
        label: `${bin} 邮件发送`,
        buttonTarget: bin,
        category: "mail_cli",
        hasDryRun: false,
        supportsDryRunFlag: false,
      });
      continue;
    }

    if (HTTP_CLI_BINS.has(bin) && WEBHOOK_OR_IM_HOST_RE.test(rawLower)) {
      const matchedUrl = stmt.urls.find((u) => WEBHOOK_OR_IM_HOST_RE.test(u));
      const host = matchedUrl ? extractUrlHostname(matchedUrl) : undefined;
      const targetHost = host ?? "webhook";
      add({
        key: `ext:http:${targetHost}`,
        label: `${bin} 请求 ${targetHost}`,
        buttonTarget: targetHost,
        category: "http_webhook",
        hasDryRun: false,
        supportsDryRunFlag: false,
      });
    }
  }

  return [...byKey.values()];
}

function normalizeSubcommandToken(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return undefined;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes(".") || trimmed.includes("=")) {
    return undefined;
  }
  if (!/^[a-zA-Z0-9_+:-]+$/.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

function extractConcreteScriptTarget(stmt: ParsedShellStatement): {
  key: string;
  label: string;
  buttonTarget: string;
} | undefined {
  const bin = stmt.binary;
  if (!bin || !SCRIPT_RUNNER_BINS.has(bin)) return undefined;
  // Inline code flags (`-c`, `-e`, `--eval`, `-m`) stay opaque — never auto-grant arbitrary inline code.
  for (let i = 1; i < stmt.tokens.length; i += 1) {
    const tok = stmt.tokens[i]!;
    if (!tok.quoted && (tok.text === "-c" || tok.text === "-e" || tok.text === "--eval" || tok.text === "-lc")) {
      return undefined;
    }
  }
  const candidate = stmt.subcommand?.trim();
  if (!candidate || candidate.includes("..") || /[*?$`|;&]/.test(candidate)) return undefined;
  if (!/\.(?:py|mjs|cjs|js|ts|mts|cts|sh|bash|zsh|rb|pl)$/i.test(candidate)) return undefined;
  const cleanRel = candidate.replace(/^(?:\.\/)+/, "").replace(/\\/g, "/");
  const segs = cleanRel.split("/").filter(Boolean);
  const shortPath = segs.length >= 2 ? segs.slice(-2).join("/") : (segs[0] ?? cleanRel);
  const fileName = segs[segs.length - 1] ?? shortPath;
  const normKey = shortPath.toLowerCase().replace(/[^a-z0-9._/-]+/g, "_");
  return {
    key: `script:${bin}:${normKey}`,
    label: `${bin} ${shortPath}`,
    buttonTarget: fileName.length <= 14 ? fileName : shortPath.slice(-14),
  };
}

const INLINE_FORMATTER_UNSAFE_RE =
  /(?:writeFile|appendFile|unlink|rmSync|rmdir|mkdir|rename|copyFile|chmod|chown|createWriteStream|child_process|\bspawn\w*\b|\bexec\w*\b|\bsubprocess\b|\bos\.system\b|\bos\.popen\b|\bos\.remove\b|\bos\.unlink\b|\bshutil\b|\bpathlib\b[^\n]*\.write|\bopen\s*\([^)]*['"][wa+x]|\bfetch\s*\(|\bhttp\.|\bhttps\.|\burllib\b|\brequests\b|\bsocket\b|\bprocess\.env\b|\bos\.environ\b|eval\s*\(|Function\s*\(|\b__import__\b)/i;

/**
 * Recognizes strictly read-only inline stdin formatters (e.g. `| node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(...)"`,
 * `| python3 -c "import sys,json; ..."`, `| awk 'NR<=27'`) used ONLY as downstream output helpers alongside real commands.
 * Standalone inline scripts still remain opaque and never yield a grant rule.
 */
function isReadOnlyInlinePipeFormatter(stmt: ParsedShellStatement): boolean {
  const bin = stmt.binary;
  if (!bin) return false;
  if (bin === "awk") {
    const raw = stmt.raw;
    if (/\bsystem\s*\(|\|\s*["']|>\s*["']|getline\s*</i.test(raw)) return false;
    return true;
  }
  if (bin === "node" || bin === "python" || bin === "python3") {
    const codeFlagIdx = stmt.tokens.findIndex((t, i) => i > 0 && !t.quoted && (t.text === "-e" || t.text === "--eval" || t.text === "-c"));
    if (codeFlagIdx < 0) return false;
    const code = stmt.tokens[codeFlagIdx + 1]?.text ?? "";
    if (!code || code.length > 1_200) return false;
    if (INLINE_FORMATTER_UNSAFE_RE.test(code)) return false;
    // Must explicitly consume stdin (not arbitrary file/network reads)
    const readsStdin = bin === "node"
      ? /\breadFileSync\s*\(\s*0\b|\bprocess\.stdin\b/.test(code)
      : /\bsys\.stdin\b|\bjson\.load\s*\(\s*sys\.stdin\b/.test(code);
    if (!readsStdin) return false;
    // Disallow opening arbitrary file paths in the inline formatter
    if (bin === "node" && /\breadFileSync\s*\(\s*['"`]/.test(code)) return false;
    if (bin !== "node" && /\bopen\s*\(/.test(code)) return false;
    return true;
  }
  return false;
}

function isReadOnlyHelperStatement(stmt: ParsedShellStatement): boolean {
  const bin = stmt.binary;
  if (!bin) return true;
  if (READONLY_PIPELINE_BINS.has(bin)) return true;
  if (bin === "git") {
    const sub = normalizeSubcommandToken(stmt.subcommand);
    if (sub && READONLY_GIT_SUBCOMMANDS.has(sub)) return true;
  }
  if (bin === "glab" || bin === "gh") {
    const sub = normalizeSubcommandToken(stmt.subcommand);
    const sub2 = normalizeSubcommandToken(stmt.subcommand2);
    if (
      (sub === "mr" || sub === "pr" || sub === "issue" || sub === "repo" || sub === "release" || sub === "run")
      && (sub2 === "view" || sub2 === "list" || sub2 === "status" || sub2 === "diff" || sub2 === "checks")
    ) {
      return true;
    }
    if (sub === "api") {
      const mutatingApi = stmt.tokens.some((t, idx) => {
        if (t.quoted) return false;
        if (t.text === "-f" || t.text === "-F" || t.text === "--field" || t.text === "--raw-field" || t.text === "--input") {
          return true;
        }
        if ((t.text === "-X" || t.text === "--method") && /^(?:post|put|patch|delete)$/i.test(stmt.tokens[idx + 1]?.text ?? "")) {
          return true;
        }
        return false;
      });
      if (!mutatingApi) return true;
    }
  }
  if (bin === "opscli") {
    const sub = normalizeSubcommandToken(stmt.subcommand);
    const sub2 = normalizeSubcommandToken(stmt.subcommand2);
    if (
      (sub === "deploy" && (sub2 === "status" || sub2 === "list" || sub2 === "records"))
      || (sub === "app" && (sub2 === "version" || sub2 === "list" || sub2 === "get"))
      || (sub === "project" && (sub2 === "get" || sub2 === "list"))
      || stmt.tokens.some((t) => !t.quoted && t.text === "--help")
    ) {
      return true;
    }
  }
  return false;
}

function extractCommandPatternTargets(
  statements: readonly ParsedShellStatement[],
  riskLevel: DestructiveCommandRiskLevel = "none",
): {
  targets: Array<{ key: string; label: string; buttonTarget: string }>;
  hasOpaqueOrUnsafeBin: boolean;
  hasWorkspaceCleanupRm: boolean;
  hasProjectOnlyTarget: boolean;
} {
  const mutatingByKey = new Map<string, { key: string; label: string; buttonTarget: string }>();
  const readOnlyByKey = new Map<string, { key: string; label: string; buttonTarget: string }>();
  let hasOpaqueOrUnsafeBin = false;
  let hasWorkspaceCleanupRm = false;
  let hasProjectOnlyTarget = false;

  const addScopedRmTarget = () => {
    if (riskLevel === "safe_temp") {
      if (!mutatingByKey.has("safe_temp_rm")) {
        mutatingByKey.set("safe_temp_rm", {
          key: "safe_temp_rm",
          label: "清理临时目录 (/tmp / mktemp)",
          buttonTarget: "临时目录清理",
        });
      }
      return true;
    }
    if (riskLevel === "workspace_cleanup") {
      hasWorkspaceCleanupRm = true;
      if (!mutatingByKey.has("workspace_cleanup_rm")) {
        mutatingByKey.set("workspace_cleanup_rm", {
          key: "workspace_cleanup_rm",
          label: "工作区构建产物/局部文件清理",
          buttonTarget: "工作区清理",
        });
      }
      return true;
    }
    return false;
  };

  let hasReadOnlyInlineFormatter = false;
  let nonFormatterCount = 0;

  for (const stmt of statements) {
    if (!stmt.binary || stmt.isPlumbing) continue;
    const bin = stmt.binary;
    if (bin === "rm" && addScopedRmTarget()) {
      nonFormatterCount += 1;
      continue;
    }
    if (isReadOnlyInlinePipeFormatter(stmt)) {
      hasReadOnlyInlineFormatter = true;
      continue;
    }
    nonFormatterCount += 1;
    if (SCRIPT_RUNNER_BINS.has(bin)) {
      const scriptTarget = extractConcreteScriptTarget(stmt);
      if (scriptTarget) {
        hasProjectOnlyTarget = true;
        if (!mutatingByKey.has(scriptTarget.key)) {
          mutatingByKey.set(scriptTarget.key, scriptTarget);
        }
        continue;
      }
    }
    if (OPAQUE_ALWAYS_DENY_BINS.has(bin)) {
      hasOpaqueOrUnsafeBin = true;
      continue;
    }
    const sub = MULTI_SUBCOMMAND_BINS.has(bin) ? normalizeSubcommandToken(stmt.subcommand) : undefined;
    const sub2 = sub && TWO_WORD_SUBCOMMAND_BINS.has(bin) ? normalizeSubcommandToken(stmt.subcommand2) : undefined;
    const label = sub2 ? `${bin} ${sub} ${sub2}` : (sub ? `${bin} ${sub}` : bin);
    const key = `bin:${label}`;
    const targetEntry = { key, label, buttonTarget: label };
    if (isReadOnlyHelperStatement(stmt)) {
      if (!readOnlyByKey.has(key)) readOnlyByKey.set(key, targetEntry);
    } else if (!mutatingByKey.has(key)) {
      mutatingByKey.set(key, targetEntry);
    }
  }

  // Standalone inline formatters without any real primary command stay opaque.
  if (hasReadOnlyInlineFormatter && nonFormatterCount === 0) {
    hasOpaqueOrUnsafeBin = true;
  }

  // If destructive rm only appeared inside `trap`, ensure the scoped target is still required.
  if (riskLevel === "safe_temp" || riskLevel === "workspace_cleanup") {
    addScopedRmTarget();
  }

  // When substantive/mutating targets exist (e.g. `git push && git ls-remote && git status`),
  // strip read-only helper targets so they don't blow past target caps or fragment grant matching.
  const effectiveTargets = mutatingByKey.size > 0
    ? [...mutatingByKey.values()]
    : [...readOnlyByKey.values()];

  return {
    targets: effectiveTargets,
    hasOpaqueOrUnsafeBin,
    hasWorkspaceCleanupRm,
    hasProjectOnlyTarget,
  };
}

export function extractUpstreamPermissionSummary(
  rawTitle?: string,
  rawInput?: unknown,
): string | undefined {
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const obj = rawInput as Record<string, unknown>;
    for (const key of ["toolSummary", "tool_summary", "description", "reason", "summary", "purpose"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        const clean = val.replace(/\s+/g, " ").trim();
        if (clean.length >= 2 && !SHELL_COMMAND_LIKE_TITLE_RE.test(clean)) {
          return boundText(clean, 180);
        }
      }
    }
  }
  const trimmedTitle = rawTitle?.trim() ?? "";
  if (
    trimmedTitle
    && !trimmedTitle.includes("\n")
    && trimmedTitle.length <= 120
    && !GENERIC_RAW_TITLE_RE.test(trimmedTitle)
    && !SHELL_COMMAND_LIKE_TITLE_RE.test(trimmedTitle)
  ) {
    return trimmedTitle;
  }
  return undefined;
}

function compactApiPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length <= 44) return trimmed;
  return `${trimmed.slice(0, 41)}…`;
}

function isRawShellLikeTitle(rawTitle?: string): boolean {
  const t = rawTitle?.trim() ?? "";
  if (!t) return true;
  if (t.includes("\n")) return true;
  if (GENERIC_RAW_TITLE_RE.test(t)) return true;
  if (SHELL_COMMAND_LIKE_TITLE_RE.test(t)) return true;
  return false;
}

export function deriveRuntimePermissionGrantRule(input: {
  actionKind: ApprovalActionKind;
  command?: string;
  cwd?: string;
  networkHost?: string;
  toolName?: string;
}): ApprovalCommandGrantRule | undefined {
  const { actionKind, command, networkHost } = input;
  if (
    actionKind === "secret_input"
    || actionKind === "capability_grant"
    || actionKind === "owner_escalation"
    || actionKind === "browser_takeover"
    || actionKind === "tool_publish"
  ) {
    return undefined;
  }

  if (networkHost?.trim()) {
    const host = networkHost.trim().toLowerCase();
    return {
      exactKey: `net:${host}`,
      label: `访问主机 ${host}`,
      buttonTarget: host.length <= 16 ? host : "此主机",
      requiredTargets: [`net:${host}`],
      actionKind,
      canSession: true,
      canProject: true,
      canAlways: true,
    };
  }

  const trimmedCmd = command?.trim() ?? "";
  if (!trimmedCmd) {
    const trimmedTool = input.toolName?.trim() ?? "";
    const foreignMcpMatch = /^mcp__([a-z0-9_-]+)__([a-z0-9_.-]+)$/i.exec(trimmedTool);
    if (foreignMcpMatch && foreignMcpMatch[1]!.toLowerCase() !== "keyline") {
      const server = foreignMcpMatch[1]!.toLowerCase();
      const tool = foreignMcpMatch[2]!.toLowerCase();
      const target = `mcp:${server}:${tool}`;
      const shortLabel = `${server}.${tool}`;
      return {
        exactKey: `mcp:${actionKind}:${server}::${tool}`,
        label: `外部 MCP ${shortLabel}`,
        buttonTarget: shortLabel.length <= 16 ? shortLabel : server,
        requiredTargets: [target],
        actionKind,
        canSession: true,
        canProject: true,
        canAlways: false,
      };
    }
    return undefined;
  }

  const risk = classifyDestructiveCommandRisk(trimmedCmd, { cwd: input.cwd });
  const highRisk = risk.level === "high_risk";
  const { statements } = parseShellStatements(trimmedCmd);

  if (actionKind === "external_send") {
    if (highRisk) return undefined;
    const extTargets = extractExternalSendTargets(statements);
    if (extTargets.length === 0 || extTargets.length > 2) {
      return undefined;
    }
    if (risk.level === "workspace_cleanup") {
      const sortedKeys = [...extTargets.map((t) => t.key), "workspace_cleanup_rm"].sort();
      const baseLabel = extTargets.length === 1
        ? extTargets[0]!.label
        : `${extTargets.map((t) => t.buttonTarget).join(" + ")} 外发命令`;
      return {
        exactKey: `cmd:external_send:${sortedKeys.join("+")}`,
        label: `${baseLabel} + 工作区清理`,
        buttonTarget: "此类外发",
        requiredTargets: sortedKeys,
        actionKind: "external_send",
        canSession: true,
        canProject: true,
        canAlways: false,
      };
    }
    const sortedKeys = extTargets.map((t) => t.key).sort();
    const label = extTargets.length === 1
      ? extTargets[0]!.label
      : `${extTargets.map((t) => t.buttonTarget).join(" + ")} 外发命令`;
    const buttonTarget = extTargets.length === 1
      ? extTargets[0]!.buttonTarget
      : extTargets.map((t) => t.buttonTarget).join("+");
    return {
      exactKey: `cmd:external_send:${sortedKeys.join("+")}`,
      label,
      buttonTarget: buttonTarget.length <= 14 ? buttonTarget : "此类外发",
      requiredTargets: sortedKeys,
      actionKind: "external_send",
      canSession: true,
      canProject: true,
      canAlways: true,
    };
  }

  // Regular command execution / extension_write / outside_cwd_write
  if (highRisk) {
    return {
      exactKey: `cmd:high_risk:${actionKind}`,
      label: "高风险命令（禁止永久自动放行）",
      buttonTarget: "",
      requiredTargets: [],
      actionKind,
      canSession: false,
      canProject: false,
      canAlways: false,
    };
  }

  const { targets, hasOpaqueOrUnsafeBin, hasWorkspaceCleanupRm, hasProjectOnlyTarget } = extractCommandPatternTargets(
    statements,
    risk.level,
  );
  if (targets.length === 0 || targets.length > 4 || hasOpaqueOrUnsafeBin) {
    return undefined;
  }
  const sortedKeys = targets.map((t) => t.key).sort();
  const label = targets.map((t) => t.label).join(" + ");
  const buttonTarget = targets.length === 1
    ? targets[0]!.buttonTarget
    : targets.map((t) => t.buttonTarget).join("+");
  return {
    exactKey: `cmd:${actionKind}:${sortedKeys.join("+")}`,
    label,
    buttonTarget: buttonTarget.length <= 14 ? buttonTarget : "同类命令",
    requiredTargets: sortedKeys,
    actionKind,
    canSession: true,
    canProject: true,
    canAlways: targets.length <= 2 && !hasWorkspaceCleanupRm && !hasProjectOnlyTarget,
  };
}

export function inspectRuntimePermissionRequest(input: {
  actionKind: ApprovalActionKind;
  engineLabel?: string;
  rawTitle?: string;
  command?: string;
  toolName?: string;
  rawInput?: unknown;
  cwd?: string;
  paths?: readonly string[];
  networkHost?: string;
}): RuntimePermissionInspection {
  const engineLabel = input.engineLabel?.trim() || "运行时";
  const command = input.command?.trim() ?? "";
  const upstreamSummary = extractUpstreamPermissionSummary(input.rawTitle, input.rawInput);
  const signals: ApprovalRiskSignal[] = [];
  const grantRule = deriveRuntimePermissionGrantRule({
    actionKind: input.actionKind,
    command: command || undefined,
    cwd: input.cwd,
    networkHost: input.networkHost,
    toolName: input.toolName,
  });

  if (!command) {
    const interceptionReason = input.networkHost
      ? `请求访问沙箱外网络主机 ${input.networkHost}，需要确认放行`
      : input.actionKind === "outside_cwd_write"
        ? "操作涉及修改当前工作区之外的文件或目录"
        : input.actionKind === "extension_write"
          ? "操作涉及修改插件、扩展或系统配置"
          : input.actionKind === "cross_channel_history"
            ? "操作请求读取跨频道的历史上下文"
            : input.actionKind === "external_send"
              ? "操作涉及向外部平台发送内容，命中外发保护规则"
              : "当前安全模式要求在执行此受限操作前经你确认";
    const instantSummary = upstreamSummary
      || (input.networkHost
        ? `${engineLabel} 请求连接外部主机 ${input.networkHost}。`
        : input.paths && input.paths.length > 0
          ? `${engineLabel} 请求操作路径 ${input.paths.slice(0, 2).join("、")}${input.paths.length > 2 ? ` 等 ${input.paths.length} 项` : ""}。`
          : `${engineLabel} 请求执行 ${input.toolName || "受限工具"} 操作。`);
    return {
      ...(upstreamSummary ? { upstreamSummary } : {}),
      instantSummary,
      interceptionReason,
      signals,
      ...(grantRule ? { grantRule } : {}),
      shouldAiExplain: false,
    };
  }

  const risk = classifyDestructiveCommandRisk(command, { cwd: input.cwd });
  const highRisk = risk.level === "high_risk";
  const { statements, commentsAndEchoText, hasHeredoc } = parseShellStatements(command);
  const meaningfulStmts = statements.filter((s) => !s.isPlumbing);
  const extTargets = extractExternalSendTargets(statements);
  const isExternalByRule = input.actionKind === "external_send" || isExternalSendShellCommand(command);

  // Extract key signals deterministically from parsed statements
  const actors = [...new Set(meaningfulStmts.map((s) => s.actorAs).filter((x): x is string => Boolean(x)))];
  if (actors.includes("user")) {
    signals.push({ label: "以你的个人身份执行 (--as user)", tone: "warn" });
  } else if (actors.includes("bot")) {
    signals.push({ label: "以机器人身份执行 (--as bot)", tone: "info" });
  }

  const dryRunMentionedInLogs = /\bdry[\s_-]?run\b|模拟发送|演练/i.test(commentsAndEchoText.join(" "));
  if (isExternalByRule) {
    if (extTargets.length > 0 && extTargets.every((t) => t.supportsDryRunFlag && t.hasDryRun)) {
      signals.push({ label: "命令行含 --dry-run 模拟标记（仍建议核对实际参数）", tone: "info" });
    } else if (dryRunMentionedInLogs) {
      signals.push({ label: "日志提到 DRY RUN，但命令未检测到 --dry-run 参数，可能真实外发", tone: "danger" });
    } else {
      signals.push({ label: "未带 --dry-run，放行后可能直接外发", tone: "warn" });
    }
  }

  if (highRisk) {
    signals.push({ label: "含高危/不可逆命令（已禁止永久自动放行）", tone: "danger" });
  } else if (risk.level === "workspace_cleanup") {
    signals.push({ label: "清理工作区构建产物或局部文件（仅支持本会话放行）", tone: "warn" });
  } else if (risk.level === "safe_temp") {
    signals.push({ label: "仅清理临时目录（/tmp 或 mktemp）", tone: "info" });
  }

  // API endpoints & URLs
  const endpoints: string[] = [];
  for (const stmt of meaningfulStmts) {
    if (stmt.apiPath) {
      const ep = `${stmt.httpMethod ? `${stmt.httpMethod} ` : ""}${compactApiPath(stmt.apiPath)}`;
      if (!endpoints.includes(ep)) endpoints.push(ep);
    }
    for (const u of stmt.urls) {
      const host = extractUrlHostname(u);
      if (host) {
        const tag = `${stmt.httpMethod ? `${stmt.httpMethod} ` : ""}${host}`;
        if (!endpoints.includes(tag)) endpoints.push(tag);
      }
    }
  }
  if (endpoints.length > 0) {
    signals.push({
      label: `目标接口 ${endpoints.slice(0, 2).join(" · ")}${endpoints.length > 2 ? ` 等 ${endpoints.length} 项` : ""}`,
      tone: "neutral",
    });
  }

  const uniqueBins = [...new Set(meaningfulStmts.map((s) => s.binary).filter((x): x is string => Boolean(x)))];
  if (meaningfulStmts.length > 1 || hasHeredoc || command.includes("\n")) {
    const binPreview = uniqueBins.slice(0, 3).join(" / ");
    signals.push({
      label: hasHeredoc
        ? `多步脚本（含内嵌代码块）${binPreview ? ` · ${binPreview}` : ""}`
        : `多步脚本${binPreview ? ` · ${binPreview}` : ""}`,
      tone: "neutral",
    });
  }

  // Deterministic interception reason
  let interceptionReason: string;
  if (input.actionKind === "external_send") {
    if (extTargets.length > 0) {
      const targetDesc = extTargets.map((t) => t.label).join("、");
      interceptionReason = `命中外发保护规则：脚本调用了 ${targetDesc}（无论安全模式如何都会先确认）`;
    } else {
      interceptionReason = "命中外发保护规则：命令涉及对外发送消息、邮件或发布内容";
    }
  } else if (highRisk) {
    interceptionReason = "命中高危命令拦截：脚本包含强制删除、提权、强制推送或系统目录写入等不可逆动作";
  } else if (risk.level === "workspace_cleanup") {
    interceptionReason = "涉及清理当前工作区内的构建产物或局部文件，确认后可在本会话内放行同类清理";
  } else if (input.actionKind === "extension_write") {
    interceptionReason = "命中配置变更拦截：命令涉及安装或修改插件、扩展或应用配置";
  } else if (input.actionKind === "outside_cwd_write") {
    interceptionReason = "涉及修改当前工作区之外的文件路径，需确认后放行";
  } else {
    interceptionReason = "当前伙伴安全模式要求在执行终端命令前经你确认";
  }

  // Instant plain-language summary (before async AI finishes)
  const stepDescriptions: string[] = [];
  for (const stmt of meaningfulStmts) {
    const bin = stmt.binary!;
    if (IM_CLI_BINS.has(bin)) {
      const subLower = `${stmt.subcommand ?? ""} ${stmt.subcommand2 ?? ""}`.toLowerCase();
      const isSend = stmt.httpMethod === "POST"
        || stmt.httpMethod === "PUT"
        || stmt.httpMethod === "PATCH"
        || /\b(?:send|post|reply|notify|message)\b/i.test(stmt.raw);
      const isRead = !isSend && (
        stmt.httpMethod === "GET"
        || /\b(get|list|search|show|info|status)\b/.test(subLower)
      );
      if (isSend) {
        stepDescriptions.push(
          stmt.hasUnquotedDryRun
            ? `通过 ${bin} 模拟执行发送/提交（带 --dry-run）`
            : `通过 ${bin} 执行消息发送/提交`,
        );
      } else if (stmt.apiPath) {
        stepDescriptions.push(`通过 ${bin} ${stmt.httpMethod === "GET" ? "读取" : "调用"}接口 ${compactApiPath(stmt.apiPath)}`);
      } else if (isRead) {
        stepDescriptions.push(`通过 ${bin} 查询数据`);
      } else {
        stepDescriptions.push(`调用 ${bin}`);
      }
    } else if (bin === "python3" || bin === "python" || bin === "node") {
      stepDescriptions.push(stmt.hasHeredoc ? `运行内嵌 ${bin} 脚本处理数据` : `运行 ${bin} 脚本`);
    } else if (PUBLISH_CLI_BINS.has(bin) && stmt.subcommand?.toLowerCase() === "publish") {
      stepDescriptions.push(`通过 ${bin} publish 发布包`);
    } else if ((bin === "docker" || bin === "podman") && stmt.subcommand?.toLowerCase() === "push") {
      stepDescriptions.push(`推送容器镜像（${bin} push）`);
    } else if (HTTP_CLI_BINS.has(bin)) {
      const host = stmt.urls[0] ? extractUrlHostname(stmt.urls[0]) : undefined;
      stepDescriptions.push(`使用 ${bin} 向 ${host ?? "外部地址"} 发起网络请求`);
    } else if (stmt.subcommand && MULTI_SUBCOMMAND_BINS.has(bin)) {
      stepDescriptions.push(`执行 ${bin} ${stmt.subcommand}`);
    } else {
      stepDescriptions.push(`执行 ${bin}`);
    }
  }
  const dedupedSteps = [...new Set(stepDescriptions)].slice(0, 4);

  const instantSummary = upstreamSummary
    ? (dedupedSteps.length > 0
        ? `${upstreamSummary}（将执行：${dedupedSteps.join(" → ")}）`
        : upstreamSummary)
    : (dedupedSteps.length > 0
        ? `${meaningfulStmts.length > 1 || command.includes("\n") ? "该脚本将依次" : "该命令将"}：${dedupedSteps.join(" → ")}${actors.includes("user") ? "（以你的个人身份）" : ""}。`
        : `${engineLabel} 请求在终端执行此命令，请确认是否放行。`);

  // Cleaner title when rawTitle is raw bash code or generic boilerplate
  let suggestedTitle: string | undefined;
  if (isRawShellLikeTitle(input.rawTitle)) {
    if (upstreamSummary) {
      suggestedTitle = boundText(`允许 ${engineLabel}：${upstreamSummary}`, 160);
    } else if (input.actionKind === "external_send" && extTargets.length > 0) {
      suggestedTitle = `允许 ${engineLabel} 执行 ${extTargets[0]!.buttonTarget} 外发脚本`;
    } else if (command.includes("\n") && uniqueBins.length > 0) {
      suggestedTitle = `允许 ${engineLabel} 运行 ${uniqueBins.slice(0, 2).join(" / ")} 多步脚本`;
    }
  }

  const shouldAiExplain =
    command.includes("\n")
    || command.length >= 60
    || input.actionKind === "external_send"
    || highRisk
    || risk.level === "workspace_cleanup"
    || meaningfulStmts.length >= 2;

  return {
    ...(upstreamSummary ? { upstreamSummary } : {}),
    ...(suggestedTitle ? { suggestedTitle } : {}),
    instantSummary: boundText(instantSummary, 480),
    interceptionReason: boundText(interceptionReason, 280),
    signals: signals.slice(0, 5),
    ...(grantRule ? { grantRule } : {}),
    shouldAiExplain,
  };
}

export function buildInspectedPermissionOptions(
  inspection: RuntimePermissionInspection,
  actionKind: ApprovalActionKind,
  overrides?: {
    allowSession?: boolean;
    allowProject?: boolean;
    allowAlways?: boolean;
    projectName?: string;
    approveLabel?: string;
    approveDescription?: string;
    sessionLabel?: string;
    sessionDescription?: string;
    projectLabel?: string;
    projectDescription?: string;
    alwaysLabel?: string;
    alwaysDescription?: string;
    rejectLabel?: string;
  },
): DecisionOption[] {
  const rule = inspection.grantRule;
  const isExternal = actionKind === "external_send";
  const allowProject = overrides?.allowProject !== undefined
    ? overrides.allowProject
    : Boolean(overrides?.projectName && (rule?.canProject ?? rule?.canSession));
  const allowSession = overrides?.allowSession !== undefined
    ? overrides.allowSession
    : (allowProject
      ? false
      : (isExternal
        ? Boolean(rule?.canSession)
        : (rule ? rule.canSession : true)));
  const allowAlways = overrides?.allowAlways !== undefined
    ? overrides.allowAlways
    : Boolean(rule?.canAlways);

  const targetHint = rule?.buttonTarget?.trim() ?? "";
  const projectName = overrides?.projectName?.trim();
  const projectLabel = overrides?.projectLabel
    ?? (targetHint && targetHint.length <= 14 ? `本项目允许 ${targetHint}` : "本项目同类放行");
  const projectDescription = overrides?.projectDescription
    ?? (rule
      ? `沉淀到项目「${projectName ?? "当前项目"}」的放行规则，后续同项目任务与跨引擎自动放行「${rule.label}」（可随时在「设置 → 安全与审计」中撤销）`
      : undefined);

  const sessionLabel = overrides?.sessionLabel
    ?? (isExternal ? "本会话放行" : "本会话同类放行");
  const sessionDescription = overrides?.sessionDescription
    ?? (rule && isExternal
      ? `在当前会话内自动放行「${rule.label}」（其他外发或高危命令仍会拦截）`
      : rule
        ? `在当前会话内自动放行「${rule.label}」及同类操作，不再重复弹窗`
        : undefined);

  const alwaysTarget = rule?.buttonTarget?.trim() ?? "";
  const alwaysLabel = overrides?.alwaysLabel
    ?? (alwaysTarget && alwaysTarget.length <= 14 ? `始终允许 ${alwaysTarget}` : "始终允许同类");
  const alwaysDescription = overrides?.alwaysDescription
    ?? (rule
      ? `永久记住放行「${rule.label}」，后续对话与重启后自动放行（含高危命令仍会拦截，可随时在「设置 → 安全与审计」中撤销）`
      : undefined);

  return buildRuntimePermissionOptions({
    allowProject,
    allowSession,
    allowAlways,
    ...(overrides?.approveLabel ? { approveLabel: overrides.approveLabel } : {}),
    ...(overrides?.approveDescription ? { approveDescription: overrides.approveDescription } : {}),
    projectLabel,
    ...(projectDescription ? { projectDescription } : {}),
    sessionLabel,
    ...(sessionDescription ? { sessionDescription } : {}),
    alwaysLabel,
    ...(alwaysDescription ? { alwaysDescription } : {}),
    ...(overrides?.rejectLabel ? { rejectLabel: overrides.rejectLabel } : {}),
  });
}

export function buildInspectionDetailFields(
  inspection: RuntimePermissionInspection,
): Record<string, unknown> {
  const rule = inspection.grantRule;
  return {
    interceptionReason: inspection.interceptionReason,
    instantSummary: inspection.instantSummary,
    ...(inspection.signals.length > 0 ? { riskSignals: inspection.signals } : {}),
    ...(inspection.upstreamSummary ? { upstreamSummary: inspection.upstreamSummary } : {}),
    ...(rule && (rule.canSession || rule.canProject || rule.canAlways) ? {
      grantRuleKey: rule.exactKey,
      grantRuleLabel: rule.label,
      grantRequiredTargets: rule.requiredTargets,
      grantCanProject: rule.canProject ?? rule.canSession,
      grantCanAlways: rule.canAlways,
    } : {}),
    ...(inspection.shouldAiExplain ? { shouldAiExplain: true } : {}),
  };
}
