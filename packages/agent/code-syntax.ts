/**
 * Zero-dependency syntax tokenizer, SQL/JSON formatter, and unfenced code detector
 * shared between the Keyline Agent runtime (external text degradation) and React UI
 * (A2UI CodeBlock / Collapsible / Markdown and AgentMarkdown).
 */

export type CodeTokenKind =
  | "plain"
  | "keyword"
  | "type"
  | "function"
  | "string"
  | "number"
  | "comment"
  | "property"
  | "boolean"
  | "null"
  | "operator"
  | "tag"
  | "diff-add"
  | "diff-del"
  | "diff-hunk";

export interface CodeToken {
  kind: CodeTokenKind;
  value: string;
}

const MAX_HIGHLIGHT_CHARS = 80_000;
const MAX_FORMAT_CHARS = 120_000;

const LANGUAGE_ALIAS_MAP: Record<string, string> = {
  sql: "sql",
  mysql: "sql",
  mariadb: "sql",
  pgsql: "sql",
  postgres: "sql",
  postgresql: "sql",
  sqlite: "sql",
  sqlite3: "sql",
  ddl: "sql",
  dml: "sql",
  tsql: "sql",
  plsql: "sql",
  hive: "sql",
  clickhouse: "sql",
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  ndjson: "json",
  ts: "typescript",
  typescript: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  py: "python",
  python: "python",
  python3: "python",
  pyi: "python",
  go: "go",
  golang: "go",
  rs: "rust",
  rust: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  swift: "swift",
  c: "cpp",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  "c++": "cpp",
  objc: "cpp",
  cs: "csharp",
  csharp: "csharp",
  "c#": "csharp",
  rb: "ruby",
  ruby: "ruby",
  php: "php",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  fish: "bash",
  console: "bash",
  terminal: "bash",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "toml",
  cfg: "toml",
  conf: "toml",
  env: "toml",
  dotenv: "toml",
  properties: "toml",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  xhtml: "xml",
  plist: "xml",
  vue: "xml",
  svelte: "xml",
  css: "css",
  scss: "css",
  sass: "css",
  less: "css",
  diff: "diff",
  patch: "diff",
  graphql: "graphql",
  gql: "graphql",
  md: "markdown",
  markdown: "markdown",
  plain: "plain",
  text: "plain",
  txt: "plain",
};

const LANGUAGE_LABELS: Record<string, string> = {
  sql: "SQL",
  mysql: "MySQL",
  mariadb: "MariaDB",
  pgsql: "PostgreSQL",
  postgres: "PostgreSQL",
  postgresql: "PostgreSQL",
  sqlite: "SQLite",
  sqlite3: "SQLite",
  ddl: "SQL",
  dml: "SQL",
  tsql: "T-SQL",
  plsql: "PL/SQL",
  clickhouse: "ClickHouse SQL",
  json: "JSON",
  jsonc: "JSONC",
  json5: "JSON5",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  py: "Python",
  python: "Python",
  go: "Go",
  golang: "Go",
  rs: "Rust",
  rust: "Rust",
  java: "Java",
  kt: "Kotlin",
  kotlin: "Kotlin",
  swift: "Swift",
  c: "C",
  cpp: "C++",
  "c++": "C++",
  cs: "C#",
  csharp: "C#",
  rb: "Ruby",
  ruby: "Ruby",
  php: "PHP",
  sh: "Shell",
  bash: "Bash",
  zsh: "Zsh",
  shell: "Shell",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  ini: "INI",
  env: "ENV",
  html: "HTML",
  xml: "XML",
  svg: "SVG",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  diff: "Diff",
  patch: "Patch",
  graphql: "GraphQL",
  gql: "GraphQL",
  md: "Markdown",
  markdown: "Markdown",
  dockerfile: "Dockerfile",
  makefile: "Makefile",
};

export function normalizeCodeLanguage(raw?: string): string {
  if (typeof raw !== "string") return "plain";
  const cleaned = raw.trim().toLowerCase().replace(/^language-/, "");
  if (!cleaned) return "plain";
  return LANGUAGE_ALIAS_MAP[cleaned] ?? cleaned;
}

export function getCodeLanguageLabel(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/^language-/, "");
  if (!cleaned || cleaned === "plain" || cleaned === "text" || cleaned === "txt") {
    return undefined;
  }
  return LANGUAGE_LABELS[cleaned] ?? cleaned.toUpperCase();
}

function pushToken(out: CodeToken[], kind: CodeTokenKind, value: string): void {
  if (!value) return;
  const prev = out[out.length - 1];
  if (prev && prev.kind === kind) {
    prev.value += value;
    return;
  }
  out.push({ kind, value });
}

// ============================================================================
// SQL Tokenizer
// ============================================================================

const SQL_KEYWORDS = new Set([
  "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "TABLE", "TEMPORARY", "TEMP",
  "VIEW", "MATERIALIZED", "INDEX", "DATABASE", "SCHEMA", "TRIGGER", "FUNCTION",
  "PROCEDURE", "EVENT", "IF", "NOT", "EXISTS", "SELECT", "DISTINCT", "ALL",
  "FROM", "WHERE", "AND", "OR", "XOR", "IN", "IS", "AS", "ON", "USING", "JOIN",
  "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "NATURAL", "STRAIGHT_JOIN",
  "GROUP", "BY", "HAVING", "ORDER", "ASC", "DESC", "NULLS", "FIRST", "LAST",
  "LIMIT", "OFFSET", "FETCH", "NEXT", "ONLY", "UNION", "INTERSECT", "EXCEPT",
  "INSERT", "INTO", "VALUES", "VALUE", "UPDATE", "DELETE", "REPLACE", "MERGE",
  "SET", "WITH", "RECURSIVE", "CASE", "WHEN", "THEN", "ELSE", "END", "BETWEEN",
  "LIKE", "ILIKE", "RLIKE", "REGEXP", "GLOB", "PRIMARY", "FOREIGN", "KEY",
  "UNIQUE", "CONSTRAINT", "REFERENCES", "CHECK", "DEFAULT", "AUTO_INCREMENT",
  "AUTOINCREMENT", "IDENTITY", "GENERATED", "ALWAYS", "STORED", "VIRTUAL",
  "COMMENT", "ENGINE", "CHARSET", "CHARACTER", "COLLATE", "ROW_FORMAT",
  "PARTITION", "PARTITIONS", "SUBPARTITION", "ADD", "COLUMN", "MODIFY", "CHANGE",
  "AFTER", "BEFORE", "CASCADE", "RESTRICT", "NO", "ACTION", "OVER", "WINDOW",
  "ROWS", "RANGE", "UNBOUNDED", "PRECEDING", "FOLLOWING", "CURRENT", "ROW",
  "EXPLAIN", "ANALYZE", "ANALYSE", "SHOW", "DESCRIBE", "DESC", "USE", "BEGIN",
  "COMMIT", "ROLLBACK", "TRANSACTION", "START", "SAVEPOINT", "LOCK", "UNLOCK",
  "GRANT", "REVOKE", "RETURNING", "CONFLICT", "DO", "NOTHING", "DUPLICATE",
  "IGNORE", "FOR", "SHARE", "ZEROFILL", "TOP", "PERCENT", "QUALIFY", "TABLES",
  "DATABASES", "COLUMNS", "FULLTEXT", "SPATIAL", "BTREE", "HASH", "ALGORITHM",
  "INPLACE", "COPY", "NONE", "SHARED", "EXCLUSIVE",
]);

const SQL_TYPES = new Set([
  "BIGINT", "INT", "INTEGER", "TINYINT", "SMALLINT", "MEDIUMINT", "INT2", "INT4", "INT8",
  "UNSIGNED", "SIGNED", "VARCHAR", "NVARCHAR", "CHAR", "NCHAR", "TEXT", "TINYTEXT",
  "MEDIUMTEXT", "LONGTEXT", "CLOB", "DATETIME", "TIMESTAMP", "TIMESTAMPTZ", "DATE",
  "TIME", "TIMETZ", "YEAR", "INTERVAL", "DECIMAL", "DEC", "NUMERIC", "FLOAT",
  "FLOAT4", "FLOAT8", "DOUBLE", "REAL", "BIT", "BOOLEAN", "BOOL", "JSON", "JSONB",
  "BLOB", "TINYBLOB", "MEDIUMBLOB", "LONGBLOB", "BINARY", "VARBINARY", "BYTEA",
  "ENUM", "UUID", "SERIAL", "BIGSERIAL", "SMALLSERIAL", "INET", "CIDR", "XML",
  "ARRAY", "MAP", "STRUCT", "INNODB", "MYISAM", "MEMORY", "UTF8MB4", "UTF8",
  "UTF8MB4_UNICODE_CI", "UTF8MB4_GENERAL_CI", "UTF8MB4_0900_AI_CI", "LATIN1",
]);

const SQL_FUNCTIONS = new Set([
  "CURRENT_TIMESTAMP", "CURRENT_DATE", "CURRENT_TIME", "CURRENT_USER", "LOCALTIME",
  "LOCALTIMESTAMP", "NOW", "SYSDATE", "UTC_TIMESTAMP", "COUNT", "SUM", "AVG",
  "MIN", "MAX", "COALESCE", "IFNULL", "NULLIF", "NVL", "CONCAT", "CONCAT_WS",
  "SUBSTRING", "SUBSTR", "LEFT", "RIGHT", "LENGTH", "CHAR_LENGTH", "OCTET_LENGTH",
  "LOWER", "UPPER", "TRIM", "LTRIM", "RTRIM", "REPLACE", "CAST", "CONVERT",
  "DATE_FORMAT", "DATE_ADD", "DATE_SUB", "DATEDIFF", "TIMESTAMPDIFF", "DATE_TRUNC",
  "EXTRACT", "UNIX_TIMESTAMP", "FROM_UNIXTIME", "TO_CHAR", "TO_DATE", "TO_TIMESTAMP",
  "JSON_EXTRACT", "JSON_VALUE", "JSON_OBJECT", "JSON_ARRAY", "JSON_BUILD_OBJECT",
  "JSONB_BUILD_OBJECT", "ROW_NUMBER", "RANK", "DENSE_RANK", "NTILE", "LAG", "LEAD",
  "FIRST_VALUE", "LAST_VALUE", "GROUP_CONCAT", "STRING_AGG", "ARRAY_AGG",
  "ABS", "ROUND", "FLOOR", "CEIL", "CEILING", "MOD", "POWER", "SQRT", "GREATEST",
  "LEAST", "MD5", "SHA1", "SHA2", "UUID_SHORT",
]);

function peekNextNonSpace(code: string, start: number): string {
  let i = start;
  while (i < code.length && (code[i] === " " || code[i] === "\t")) i += 1;
  return code[i] ?? "";
}

function tokenizeSql(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i]!;
    const next = code[i + 1] ?? "";

    // Line comment `-- ...` or MySQL `# ...`
    if ((ch === "-" && next === "-") || ch === "#") {
      const end = code.indexOf("\n", i);
      const stop = end === -1 ? len : end;
      pushToken(out, "comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // Block comment `/* ... */`
    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end === -1 ? len : end + 2;
      pushToken(out, "comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // Single-quoted SQL string `'...'` (supports '' and \')
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (code[j] === "'") {
          if (code[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken(out, "string", code.slice(i, j));
      i = j;
      continue;
    }

    // Double-quoted identifier / string `"..."`
    if (ch === "\"") {
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (code[j] === "\"") {
          if (code[j + 1] === "\"") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken(out, "string", code.slice(i, j));
      i = j;
      continue;
    }

    // Backtick quoted identifier `` `table_name` ``
    if (ch === "`") {
      let j = i + 1;
      while (j < len) {
        if (code[j] === "`") {
          if (code[j + 1] === "`") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken(out, "property", code.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if ((ch >= "0" && ch <= "9") && (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]!))) {
      let j = i;
      if (ch === "0" && (next === "x" || next === "X")) {
        j += 2;
        while (j < len && /[0-9a-fA-F]/.test(code[j]!)) j += 1;
      } else {
        while (j < len && /[0-9]/.test(code[j]!)) j += 1;
        if (code[j] === "." && j + 1 < len && /[0-9]/.test(code[j + 1]!)) {
          j += 1;
          while (j < len && /[0-9]/.test(code[j]!)) j += 1;
        }
        if ((code[j] === "e" || code[j] === "E") && j + 1 < len) {
          let k = j + 1;
          if (code[k] === "+" || code[k] === "-") k += 1;
          if (k < len && /[0-9]/.test(code[k]!)) {
            j = k + 1;
            while (j < len && /[0-9]/.test(code[j]!)) j += 1;
          }
        }
      }
      pushToken(out, "number", code.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers / keywords / types / functions
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(code[j]!)) j += 1;
      const word = code.slice(i, j);
      const upper = word.toUpperCase();
      const followedByParen = peekNextNonSpace(code, j) === "(";
      const precededByDot = i > 0 && code[i - 1] === ".";

      if (precededByDot) {
        pushToken(out, followedByParen ? "function" : "plain", word);
      } else if (upper === "NULL") {
        pushToken(out, "null", word);
      } else if (upper === "TRUE" || upper === "FALSE") {
        pushToken(out, "boolean", word);
      } else if (SQL_TYPES.has(upper)) {
        pushToken(out, "type", word);
      } else if (SQL_FUNCTIONS.has(upper) && (followedByParen || upper.startsWith("CURRENT_") || upper.startsWith("LOCAL"))) {
        pushToken(out, "function", word);
      } else if (SQL_KEYWORDS.has(upper)) {
        pushToken(out, "keyword", word);
      } else if (followedByParen) {
        pushToken(out, "function", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = j;
      continue;
    }

    // Multi-char operators
    const two = ch + next;
    if (
      two === "!=" || two === "<>" || two === "<=" || two === ">="
      || two === "::" || two === "->" || two === "||"
    ) {
      if (two === "->" && code[i + 2] === ">") {
        pushToken(out, "operator", "->>");
        i += 3;
      } else {
        pushToken(out, "operator", two);
        i += 2;
      }
      continue;
    }

    if ("=<>+-*/%!~|&^".includes(ch)) {
      pushToken(out, "operator", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

// ============================================================================
// JSON / JSONC Tokenizer
// ============================================================================

function tokenizeJson(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  const regex = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    if (match.index > last) {
      pushToken(out, "plain", code.slice(last, match.index));
    }
    const [full, commentTok, strTok, colon, kw] = match;
    if (commentTok !== undefined) {
      pushToken(out, "comment", commentTok);
    } else if (strTok !== undefined) {
      pushToken(out, colon ? "property" : "string", strTok);
      if (colon) pushToken(out, "plain", colon);
    } else if (kw !== undefined) {
      pushToken(out, kw === "null" ? "null" : "boolean", kw);
    } else {
      pushToken(out, "number", full);
    }
    last = match.index + full.length;
  }
  if (last < code.length) pushToken(out, "plain", code.slice(last));
  return out;
}

// ============================================================================
// Diff / Patch Tokenizer
// ============================================================================

function tokenizeDiff(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const suffix = i < lines.length - 1 ? "\n" : "";
    if (line.startsWith("@@")) {
      pushToken(out, "diff-hunk", line + suffix);
    } else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
      pushToken(out, "comment", line + suffix);
    } else if (line.startsWith("+")) {
      pushToken(out, "diff-add", line + suffix);
    } else if (line.startsWith("-")) {
      pushToken(out, "diff-del", line + suffix);
    } else {
      pushToken(out, "plain", line + suffix);
    }
  }
  return out;
}

// ============================================================================
// General Programming Languages Tokenizer (TS/JS/Py/Go/Rust/Java/Swift/C++/etc.)
// ============================================================================

const LANG_KEYWORDS: Record<string, Set<string>> = {
  typescript: new Set([
    "import", "export", "from", "default", "as", "type", "interface", "enum", "namespace",
    "declare", "const", "let", "var", "function", "async", "await", "return", "if", "else",
    "switch", "case", "break", "continue", "for", "of", "in", "while", "do", "try", "catch",
    "finally", "throw", "new", "class", "extends", "implements", "public", "private",
    "protected", "readonly", "static", "abstract", "override", "super", "this", "typeof",
    "keyof", "infer", "extends", "instanceof", "void", "delete", "yield", "satisfies",
  ]),
  python: new Set([
    "import", "from", "as", "def", "async", "await", "class", "return", "yield", "if",
    "elif", "else", "for", "in", "while", "break", "continue", "pass", "try", "except",
    "finally", "raise", "with", "lambda", "and", "or", "not", "is", "global", "nonlocal",
    "del", "assert", "match", "case", "self", "cls",
  ]),
  go: new Set([
    "package", "import", "func", "return", "var", "const", "type", "struct", "interface",
    "map", "chan", "go", "defer", "select", "case", "default", "switch", "fallthrough",
    "if", "else", "for", "range", "break", "continue", "goto",
  ]),
  rust: new Set([
    "use", "mod", "pub", "crate", "super", "self", "Self", "fn", "let", "mut", "const",
    "static", "struct", "enum", "trait", "impl", "type", "where", "for", "in", "while",
    "loop", "if", "else", "match", "return", "break", "continue", "async", "await",
    "move", "ref", "as", "unsafe", "extern", "dyn", "macro_rules",
  ]),
  java: new Set([
    "package", "import", "public", "private", "protected", "static", "final", "abstract",
    "class", "interface", "enum", "record", "extends", "implements", "new", "this", "super",
    "return", "if", "else", "switch", "case", "default", "for", "while", "do", "break",
    "continue", "try", "catch", "finally", "throw", "throws", "synchronized", "volatile",
    "transient", "instanceof", "void", "var",
  ]),
  swift: new Set([
    "import", "func", "let", "var", "struct", "class", "enum", "protocol", "extension",
    "actor", "typealias", "associatedtype", "init", "deinit", "return", "if", "else",
    "guard", "switch", "case", "default", "for", "in", "while", "repeat", "break",
    "continue", "try", "catch", "throw", "throws", "rethrows", "async", "await", "do",
    "defer", "public", "private", "fileprivate", "internal", "open", "static", "final",
    "override", "mutating", "weak", "unowned", "self", "Self", "super", "as", "is", "where",
  ]),
  cpp: new Set([
    "include", "define", "ifdef", "ifndef", "endif", "pragma", "using", "namespace",
    "class", "struct", "union", "enum", "template", "typename", "public", "private",
    "protected", "virtual", "override", "final", "const", "constexpr", "static", "extern",
    "inline", "auto", "return", "if", "else", "switch", "case", "default", "for", "while",
    "do", "break", "continue", "try", "catch", "throw", "new", "delete", "sizeof",
    "typedef", "this", "operator", "noexcept", "friend",
  ]),
  ruby: new Set([
    "require", "require_relative", "module", "class", "def", "end", "do", "if", "elsif",
    "else", "unless", "case", "when", "while", "until", "for", "in", "break", "next",
    "return", "yield", "begin", "rescue", "ensure", "raise", "self", "super", "and", "or",
    "not", "attr_reader", "attr_writer", "attr_accessor", "private", "protected", "public",
  ]),
  php: new Set([
    "namespace", "use", "class", "interface", "trait", "enum", "extends", "implements",
    "function", "fn", "return", "public", "private", "protected", "static", "final",
    "abstract", "readonly", "const", "new", "if", "elseif", "else", "switch", "case",
    "default", "match", "for", "foreach", "as", "while", "do", "break", "continue",
    "try", "catch", "finally", "throw", "echo", "print", "isset", "empty", "array",
  ]),
  graphql: new Set([
    "query", "mutation", "subscription", "fragment", "on", "type", "interface", "union",
    "enum", "input", "scalar", "schema", "extend", "implements", "directive", "repeatable",
  ]),
};
LANG_KEYWORDS.tsx = LANG_KEYWORDS.typescript!;
LANG_KEYWORDS.javascript = LANG_KEYWORDS.typescript!;
LANG_KEYWORDS.jsx = LANG_KEYWORDS.typescript!;
LANG_KEYWORDS.kotlin = new Set([
  "package", "import", "fun", "val", "var", "class", "interface", "object", "data",
  "sealed", "enum", "open", "abstract", "override", "private", "protected", "internal",
  "public", "companion", "init", "return", "if", "else", "when", "for", "in", "while",
  "do", "break", "continue", "try", "catch", "finally", "throw", "is", "as", "suspend",
  "this", "super", "by", "where", "typealias",
]);
LANG_KEYWORDS.csharp = new Set([
  "using", "namespace", "public", "private", "protected", "internal", "static", "readonly",
  "const", "class", "struct", "record", "interface", "enum", "new", "this", "base",
  "return", "if", "else", "switch", "case", "default", "for", "foreach", "in", "while",
  "do", "break", "continue", "try", "catch", "finally", "throw", "async", "await",
  "var", "void", "virtual", "override", "abstract", "sealed", "partial", "out", "ref",
]);

const LANG_TYPES: Record<string, Set<string>> = {
  typescript: new Set(["string", "number", "boolean", "unknown", "any", "never", "object", "symbol", "bigint", "void", "Promise", "Record", "Array", "Map", "Set", "Partial", "Required", "Readonly", "Pick", "Omit", "ReactNode"]),
  python: new Set(["int", "float", "str", "bool", "bytes", "list", "dict", "set", "tuple", "object", "Any", "Optional", "Union", "Callable", "Iterable", "Sequence", "Mapping"]),
  go: new Set(["string", "bool", "byte", "rune", "error", "any", "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr", "float32", "float64", "complex64", "complex128"]),
  rust: new Set(["i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64", "bool", "char", "str", "String", "Vec", "Option", "Result", "Box", "Arc", "Rc", "HashMap", "HashSet"]),
  java: new Set(["int", "long", "short", "byte", "float", "double", "boolean", "char", "String", "Integer", "Long", "Double", "Boolean", "Object", "List", "Map", "Set", "Optional"]),
  kotlin: new Set(["Int", "Long", "Short", "Byte", "Float", "Double", "Boolean", "Char", "String", "Unit", "Any", "Nothing", "List", "Map", "Set"]),
  swift: new Set(["Int", "Int64", "UInt", "Double", "Float", "Bool", "String", "Character", "Void", "Any", "AnyObject", "Array", "Dictionary", "Set", "Optional", "Result", "Error", "Data", "URL", "Date"]),
  cpp: new Set(["int", "long", "short", "char", "float", "double", "bool", "void", "unsigned", "signed", "size_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t", "int32_t", "int64_t", "string", "vector", "map", "set", "shared_ptr", "unique_ptr"]),
  csharp: new Set(["int", "long", "short", "byte", "float", "double", "decimal", "bool", "char", "string", "object", "Task", "List", "Dictionary", "IEnumerable"]),
  graphql: new Set(["ID", "String", "Int", "Float", "Boolean"]),
};
LANG_TYPES.tsx = LANG_TYPES.typescript!;
LANG_TYPES.javascript = LANG_TYPES.typescript!;
LANG_TYPES.jsx = LANG_TYPES.typescript!;

const NULL_LITERALS = new Set(["null", "nil", "None", "nullptr", "undefined"]);
const BOOL_LITERALS = new Set(["true", "false", "True", "False"]);

function tokenizeCLike(code: string, lang: string): CodeToken[] {
  const out: CodeToken[] = [];
  const keywords = LANG_KEYWORDS[lang] ?? LANG_KEYWORDS.typescript!;
  const types = LANG_TYPES[lang] ?? new Set<string>();
  const hashComments = lang === "python" || lang === "ruby" || lang === "php" || lang === "graphql";
  const slashComments = lang !== "python" && lang !== "ruby" && lang !== "graphql";
  const templateStrings = lang === "typescript" || lang === "tsx" || lang === "javascript" || lang === "jsx" || lang === "go";
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i]!;
    const next = code[i + 1] ?? "";

    // Comments
    if (slashComments && ch === "/" && next === "/") {
      const end = code.indexOf("\n", i);
      const stop = end === -1 ? len : end;
      pushToken(out, "comment", code.slice(i, stop));
      i = stop;
      continue;
    }
    if (slashComments && ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end === -1 ? len : end + 2;
      pushToken(out, "comment", code.slice(i, stop));
      i = stop;
      continue;
    }
    if (hashComments && ch === "#") {
      const end = code.indexOf("\n", i);
      const stop = end === -1 ? len : end;
      pushToken(out, "comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // Python triple quotes
    if (lang === "python" && (ch === "\"" || ch === "'") && code[i + 1] === ch && code[i + 2] === ch) {
      const delim = ch + ch + ch;
      const end = code.indexOf(delim, i + 3);
      const stop = end === -1 ? len : end + 3;
      pushToken(out, "string", code.slice(i, stop));
      i = stop;
      continue;
    }

    // Strings
    if (ch === "\"" || ch === "'" || (templateStrings && ch === "`")) {
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (code[j] === ch) {
          j += 1;
          break;
        }
        if (ch !== "`" && code[j] === "\n") break;
        j += 1;
      }
      pushToken(out, "string", code.slice(i, j));
      i = j;
      continue;
    }

    // Decorators / annotations `@name`
    if (ch === "@" && i + 1 < len && /[A-Za-z_]/.test(code[i + 1]!)) {
      let j = i + 2;
      while (j < len && /[A-Za-z0-9_.]/.test(code[j]!)) j += 1;
      pushToken(out, "tag", code.slice(i, j));
      i = j;
      continue;
    }

    // C/C++ preprocessor `#include` etc.
    if (lang === "cpp" && ch === "#" && (i === 0 || code[i - 1] === "\n")) {
      let j = i + 1;
      while (j < len && /[A-Za-z_]/.test(code[j]!)) j += 1;
      pushToken(out, "keyword", code.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if ((ch >= "0" && ch <= "9") && (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]!))) {
      let j = i;
      if (ch === "0" && (next === "x" || next === "X" || next === "b" || next === "B" || next === "o" || next === "O")) {
        j += 2;
        while (j < len && /[0-9a-fA-F_]/.test(code[j]!)) j += 1;
      } else {
        while (j < len && /[0-9_]/.test(code[j]!)) j += 1;
        if (code[j] === "." && j + 1 < len && /[0-9]/.test(code[j + 1]!)) {
          j += 1;
          while (j < len && /[0-9_]/.test(code[j]!)) j += 1;
        }
        if ((code[j] === "e" || code[j] === "E") && j + 1 < len) {
          let k = j + 1;
          if (code[k] === "+" || code[k] === "-") k += 1;
          if (k < len && /[0-9]/.test(code[k]!)) {
            j = k + 1;
            while (j < len && /[0-9_]/.test(code[j]!)) j += 1;
          }
        }
      }
      if (code[j] === "n" || code[j] === "f" || code[j] === "L" || code[j] === "u") j += 1;
      pushToken(out, "number", code.slice(i, j));
      i = j;
      continue;
    }

    // Words
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(code[j]!)) j += 1;
      const word = code.slice(i, j);
      const nextChar = peekNextNonSpace(code, j);
      if (NULL_LITERALS.has(word)) {
        pushToken(out, "null", word);
      } else if (BOOL_LITERALS.has(word)) {
        pushToken(out, "boolean", word);
      } else if (keywords.has(word)) {
        pushToken(out, "keyword", word);
      } else if (types.has(word)) {
        pushToken(out, "type", word);
      } else if (nextChar === "(") {
        pushToken(out, "function", word);
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && /[a-z]/.test(word)) {
        pushToken(out, "type", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = j;
      continue;
    }

    if ("=<>+-*/%!~|&^?:".includes(ch)) {
      pushToken(out, "operator", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

// ============================================================================
// Bash / Shell Tokenizer
// ============================================================================

const BASH_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until",
  "case", "esac", "function", "export", "local", "readonly", "return", "exit", "set",
  "unset", "shift", "source", "eval", "exec", "trap", "echo", "printf", "cd", "pwd",
  "sudo", "env", "cat", "head", "tail", "grep", "rg", "awk", "sed", "cut", "sort",
  "uniq", "wc", "tr", "tee", "xargs", "find", "ls", "cp", "mv", "rm", "mkdir", "chmod",
  "chown", "ln", "tar", "zip", "unzip", "curl", "wget", "ssh", "scp", "rsync",
  "git", "npm", "npx", "pnpm", "yarn", "node", "bun", "deno", "python", "python3",
  "pip", "uv", "go", "cargo", "rustc", "docker", "kubectl", "helm", "terraform",
  "mysql", "psql", "sqlite3", "redis-cli", "jq", "make", "cmake",
]);

function tokenizeBash(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i]!;

    if (ch === "#" && (i === 0 || /\s/.test(code[i - 1]!))) {
      const end = code.indexOf("\n", i);
      const stop = end === -1 ? len : end;
      pushToken(out, "comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    if (ch === "'" || ch === "\"") {
      let j = i + 1;
      while (j < len) {
        if (ch === "\"" && code[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (code[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken(out, "string", code.slice(i, j));
      i = j;
      continue;
    }

    // Shell variables $VAR, ${VAR}
    if (ch === "$") {
      if (code[i + 1] === "{") {
        const end = code.indexOf("}", i + 2);
        const stop = end === -1 ? len : end + 1;
        pushToken(out, "tag", code.slice(i, stop));
        i = stop;
        continue;
      }
      if (i + 1 < len && /[A-Za-z0-9_?@#*$!-]/.test(code[i + 1]!)) {
        let j = i + 2;
        if (/[A-Za-z_]/.test(code[i + 1]!)) {
          while (j < len && /[A-Za-z0-9_]/.test(code[j]!)) j += 1;
        }
        pushToken(out, "tag", code.slice(i, j));
        i = j;
        continue;
      }
    }

    // CLI flags `--foo` / `-f`
    if (ch === "-" && (i === 0 || /\s/.test(code[i - 1]!)) && i + 1 < len && /[A-Za-z0-9-]/.test(code[i + 1]!)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_-]/.test(code[j]!)) j += 1;
      pushToken(out, "property", code.slice(i, j));
      i = j;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_.-]/.test(code[j]!)) j += 1;
      const word = code.slice(i, j);
      if (code[j] === "=" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
        pushToken(out, "property", word);
      } else if (BASH_KEYWORDS.has(word)) {
        pushToken(out, "keyword", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = j;
      continue;
    }

    if ("|&;><".includes(ch)) {
      pushToken(out, "operator", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

// ============================================================================
// YAML / TOML / INI Tokenizer
// ============================================================================

function tokenizeYamlOrToml(code: string, isToml: boolean): CodeToken[] {
  const out: CodeToken[] = [];
  const lines = code.split("\n");

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const nl = idx < lines.length - 1 ? "\n" : "";

    const trimmed = line.trim();
    if (!trimmed) {
      pushToken(out, "plain", line + nl);
      continue;
    }
    if (trimmed.startsWith("#") || (isToml && trimmed.startsWith(";"))) {
      pushToken(out, "comment", line + nl);
      continue;
    }
    if (isToml && /^\[[\s\S]+\]$/.test(trimmed)) {
      pushToken(out, "tag", line + nl);
      continue;
    }
    if (!isToml && (trimmed === "---" || trimmed === "...")) {
      pushToken(out, "operator", line + nl);
      continue;
    }

    const kvMatch = isToml
      ? line.match(/^(\s*)([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')(\s*=\s*)(.*)$/)
      : line.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_./-]+|"[^"]+"|'[^']+')(:(?:\s|$))(.*)$/);

    if (kvMatch) {
      const [, indent, key, sep, rest] = kvMatch;
      if (indent) pushToken(out, "plain", indent);
      pushToken(out, "property", key!);
      pushToken(out, "operator", sep!);
      if (rest) {
        tokenizeScalarValue(rest, out);
      }
      if (nl) pushToken(out, "plain", nl);
      continue;
    }

    tokenizeScalarValue(line, out);
    if (nl) pushToken(out, "plain", nl);
  }

  return out;
}

function tokenizeScalarValue(raw: string, out: CodeToken[]): void {
  // Split trailing `# comment` outside quotes
  let commentIdx = -1;
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i]!;
    if (quote) {
      if (c === "\\" && quote === "\"") { i += 1; continue; }
      if (c === quote) quote = null;
    } else if (c === "\"" || c === "'") {
      quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      commentIdx = i;
      break;
    }
  }
  const valuePart = commentIdx >= 0 ? raw.slice(0, commentIdx) : raw;
  const commentPart = commentIdx >= 0 ? raw.slice(commentIdx) : "";
  const trimmed = valuePart.trim();

  if (!trimmed) {
    pushToken(out, "plain", valuePart);
  } else if (/^(?:true|false|yes|no|on|off)$/i.test(trimmed)) {
    pushToken(out, "boolean", valuePart);
  } else if (/^(?:null|~)$/i.test(trimmed)) {
    pushToken(out, "null", valuePart);
  } else if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    pushToken(out, "number", valuePart);
  } else if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    pushToken(out, "string", valuePart);
  } else {
    pushToken(out, "plain", valuePart);
  }

  if (commentPart) pushToken(out, "comment", commentPart);
}

// ============================================================================
// XML / HTML & CSS Tokenizers
// ============================================================================

function tokenizeXml(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  const regex = /(<!--[\s\S]*?(?:-->|$))|(<\/?[A-Za-z][A-Za-z0-9:._-]*)|(\/?>)|(\s+[A-Za-z_:][A-Za-z0-9:._-]*)(?=\s*=)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    if (match.index > last) pushToken(out, "plain", code.slice(last, match.index));
    const [full, commentTok, tagTok, closeTok, attrTok, strTok] = match;
    if (commentTok) pushToken(out, "comment", commentTok);
    else if (tagTok || closeTok) pushToken(out, "tag", full);
    else if (attrTok) pushToken(out, "property", attrTok);
    else if (strTok) pushToken(out, "string", strTok);
    else pushToken(out, "plain", full);
    last = match.index + full.length;
  }
  if (last < code.length) pushToken(out, "plain", code.slice(last));
  return out;
}

function tokenizeCss(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  const regex = /(\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[a-zA-Z-]+)|(--[a-zA-Z0-9-]+)|([a-zA-Z-]+)(?=\s*:)|([a-zA-Z-]+)(?=\()|(#[0-9a-fA-F]{3,8}\b|-?\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms|deg|fr)?\b)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    if (match.index > last) pushToken(out, "plain", code.slice(last, match.index));
    const [full, commentTok, strTok, atRule, customProp, prop, fn, num] = match;
    if (commentTok) pushToken(out, "comment", commentTok);
    else if (strTok) pushToken(out, "string", strTok);
    else if (atRule) pushToken(out, "keyword", atRule);
    else if (customProp || prop) pushToken(out, "property", full);
    else if (fn) pushToken(out, "function", fn);
    else if (num) pushToken(out, "number", num);
    else pushToken(out, "plain", full);
    last = match.index + full.length;
  }
  if (last < code.length) pushToken(out, "plain", code.slice(last));
  return out;
}

export function tokenizeCode(code: string, language?: string): CodeToken[] {
  if (!code) return [];
  const lang = normalizeCodeLanguage(language);
  if (lang === "plain" || code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: "plain", value: code }];
  }
  switch (lang) {
    case "sql":
      return tokenizeSql(code);
    case "json":
      return tokenizeJson(code);
    case "diff":
      return tokenizeDiff(code);
    case "bash":
      return tokenizeBash(code);
    case "yaml":
      return tokenizeYamlOrToml(code, false);
    case "toml":
      return tokenizeYamlOrToml(code, true);
    case "xml":
      return tokenizeXml(code);
    case "css":
      return tokenizeCss(code);
    case "typescript":
    case "tsx":
    case "javascript":
    case "jsx":
    case "python":
    case "go":
    case "rust":
    case "java":
    case "kotlin":
    case "swift":
    case "cpp":
    case "csharp":
    case "ruby":
    case "php":
    case "graphql":
      return tokenizeCLike(code, lang);
    default:
      return [{ kind: "plain", value: code }];
  }
}

// ============================================================================
// SQL Formatter (Lexer-driven, safe with strings & comments)
// ============================================================================

type SqlLexKind =
  | "word"
  | "string"
  | "ident"
  | "number"
  | "line-comment"
  | "block-comment"
  | "lparen"
  | "rparen"
  | "comma"
  | "semicolon"
  | "dot"
  | "operator"
  | "newline";

interface SqlLexToken {
  kind: SqlLexKind;
  text: string;
  upper: string;
  hadBlankLineBefore: boolean;
  hadSpaceBefore: boolean;
}

function lexSqlForFormat(sql: string): SqlLexToken[] {
  const tokens: SqlLexToken[] = [];
  const normalized = sql.replace(/\r\n?/g, "\n");
  const len = normalized.length;
  let i = 0;
  let pendingNewlines = 0;
  let pendingSpace = false;

  const emit = (kind: SqlLexKind, text: string) => {
    tokens.push({
      kind,
      text,
      upper: kind === "word" ? text.toUpperCase() : text,
      hadBlankLineBefore: pendingNewlines >= 2,
      hadSpaceBefore: pendingSpace || pendingNewlines > 0,
    });
    pendingNewlines = 0;
    pendingSpace = false;
  };

  while (i < len) {
    const ch = normalized[i]!;
    const next = normalized[i + 1] ?? "";

    if (ch === "\n") {
      pendingNewlines += 1;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      pendingSpace = true;
      i += 1;
      continue;
    }

    if ((ch === "-" && next === "-") || ch === "#") {
      const end = normalized.indexOf("\n", i);
      const stop = end === -1 ? len : end;
      emit("line-comment", normalized.slice(i, stop).trimEnd());
      i = stop;
      continue;
    }

    if (ch === "/" && next === "*") {
      const end = normalized.indexOf("*/", i + 2);
      const stop = end === -1 ? len : end + 2;
      emit("block-comment", normalized.slice(i, stop));
      i = stop;
      continue;
    }

    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (normalized[j] === "\\" && j + 1 < len) { j += 2; continue; }
        if (normalized[j] === "'") {
          if (normalized[j + 1] === "'") { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      emit("string", normalized.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "\"" || ch === "`") {
      let j = i + 1;
      while (j < len) {
        if (normalized[j] === "\\" && ch === "\"" && j + 1 < len) { j += 2; continue; }
        if (normalized[j] === ch) {
          if (normalized[j + 1] === ch) { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      emit("ident", normalized.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "(") { emit("lparen", "("); i += 1; continue; }
    if (ch === ")") { emit("rparen", ")"); i += 1; continue; }
    if (ch === ",") { emit("comma", ","); i += 1; continue; }
    if (ch === ";") { emit("semicolon", ";"); i += 1; continue; }
    if (ch === ".") { emit("dot", "."); i += 1; continue; }

    if (ch >= "0" && ch <= "9") {
      let j = i;
      if (ch === "0" && (next === "x" || next === "X")) {
        j += 2;
        while (j < len && /[0-9a-fA-F]/.test(normalized[j]!)) j += 1;
      } else {
        while (j < len && /[0-9]/.test(normalized[j]!)) j += 1;
        if (normalized[j] === "." && j + 1 < len && /[0-9]/.test(normalized[j + 1]!)) {
          j += 1;
          while (j < len && /[0-9]/.test(normalized[j]!)) j += 1;
        }
      }
      emit("number", normalized.slice(i, j));
      i = j;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(normalized[j]!)) j += 1;
      emit("word", normalized.slice(i, j));
      i = j;
      continue;
    }

    const two = ch + next;
    if (two === "!=" || two === "<>" || two === "<=" || two === ">=" || two === "::" || two === "->" || two === "||") {
      if (two === "->" && normalized[i + 2] === ">") {
        emit("operator", "->>");
        i += 3;
      } else {
        emit("operator", two);
        i += 2;
      }
      continue;
    }

    emit("operator", ch);
    i += 1;
  }

  return tokens;
}

const MAJOR_TOP_LEVEL_SINGLE = new Set([
  "FROM", "WHERE", "HAVING", "LIMIT", "OFFSET", "VALUES", "SET", "RETURNING",
  "QUALIFY", "INTERSECT", "EXCEPT", "JOIN",
]);

function matchMultiWordClause(tokens: SqlLexToken[], idx: number): { length: number; indent: number } | null {
  const w0 = tokens[idx]?.kind === "word" ? tokens[idx]!.upper : "";
  const w1 = tokens[idx + 1]?.kind === "word" ? tokens[idx + 1]!.upper : "";
  const w2 = tokens[idx + 2]?.kind === "word" ? tokens[idx + 2]!.upper : "";
  const w3 = tokens[idx + 3]?.kind === "word" ? tokens[idx + 3]!.upper : "";

  if (w0 === "ON" && w1 === "DUPLICATE" && w2 === "KEY" && w3 === "UPDATE") return { length: 4, indent: 0 };
  if (w0 === "LEFT" && w1 === "OUTER" && w2 === "JOIN") return { length: 3, indent: 0 };
  if (w0 === "RIGHT" && w1 === "OUTER" && w2 === "JOIN") return { length: 3, indent: 0 };
  if (w0 === "FULL" && w1 === "OUTER" && w2 === "JOIN") return { length: 3, indent: 0 };
  if (w0 === "GROUP" && w1 === "BY") return { length: 2, indent: 0 };
  if (w0 === "ORDER" && w1 === "BY") return { length: 2, indent: 0 };
  if (w0 === "UNION" && w1 === "ALL") return { length: 2, indent: 0 };
  if (w0 === "UNION") return { length: 1, indent: 0 };
  if ((w0 === "LEFT" || w0 === "RIGHT" || w0 === "INNER" || w0 === "FULL" || w0 === "CROSS" || w0 === "NATURAL") && w1 === "JOIN") {
    return { length: 2, indent: 0 };
  }
  if (w0 === "ADD" && (w1 === "COLUMN" || w1 === "INDEX" || w1 === "KEY" || w1 === "UNIQUE" || w1 === "CONSTRAINT" || w1 === "PRIMARY" || w1 === "FOREIGN")) {
    return { length: 2, indent: 1 };
  }
  if ((w0 === "DROP" || w0 === "MODIFY" || w0 === "CHANGE") && (w1 === "COLUMN" || w1 === "INDEX" || w1 === "KEY")) {
    return { length: 2, indent: 1 };
  }
  return null;
}

const COMPACT_PARENS_BEFORE_WORDS = new Set([
  "VARCHAR", "NVARCHAR", "CHAR", "NCHAR", "DECIMAL", "DEC", "NUMERIC", "FLOAT", "DOUBLE",
  "INT", "INTEGER", "BIGINT", "TINYINT", "SMALLINT", "MEDIUMINT", "BIT", "BINARY",
  "VARBINARY", "ENUM", "SET", "DATETIME", "TIMESTAMP", "TIME", "YEAR",
  ...SQL_FUNCTIONS,
]);

interface ParenFrame {
  kind: "create-table" | "subquery" | "inline";
  baseIndent: number;
}

/**
 * Formats SQL statements (DDL `CREATE TABLE`, `ALTER TABLE`, `SELECT`/`JOIN`/`WHERE`,
 * `INSERT`, `UPDATE`, `DELETE`, `WITH`) into clean, readable multi-line SQL while
 * strictly preserving string literals, quoted identifiers, and comments.
 */
export function formatSql(sql: string): string {
  const trimmed = sql.trim();
  if (!trimmed || trimmed.length > MAX_FORMAT_CHARS) return trimmed;

  const tokens = lexSqlForFormat(trimmed);
  if (tokens.length === 0) return trimmed;

  const out: string[] = [];
  const stack: ParenFrame[] = [];
  let indentLevel = 0;
  let atLineStart = true;
  let statementKind: "create-table" | "alter-table" | "select" | "insert" | "update" | "other" = "other";
  let seenCreateTableBody = false;
  let inSelectList = false;
  let inValuesList = false;
  let inWhereOrOn = false;
  let inSetClause = false;
  let inBetween = false;
  let inTableOptions = false;

  const INDENT = "  ";
  const currentIndent = () => INDENT.repeat(Math.max(0, indentLevel));

  const writeNewline = (extraBlank = false) => {
    while (out.length > 0 && out[out.length - 1] === " ") out.pop();
    if (out.length === 0) {
      atLineStart = true;
      return;
    }
    const last = out[out.length - 1]!;
    if (extraBlank) {
      if (!last.endsWith("\n\n")) {
        out.push(last.endsWith("\n") ? "\n" : "\n\n");
      }
    } else if (!last.endsWith("\n")) {
      out.push("\n");
    }
    atLineStart = true;
  };

  const writeText = (text: string, spaceBefore: boolean) => {
    if (atLineStart) {
      if (indentLevel > 0) out.push(currentIndent());
      out.push(text);
      atLineStart = false;
    } else {
      if (spaceBefore) out.push(" ");
      out.push(text);
    }
  };

  type SqlStatementKind = "create-table" | "alter-table" | "select" | "insert" | "update" | "other";

  const detectStatementStart = (idx: number): SqlStatementKind => {
    const w0 = tokens[idx]?.kind === "word" ? tokens[idx]!.upper : "";
    const w1 = tokens[idx + 1]?.kind === "word" ? tokens[idx + 1]!.upper : "";
    const w2 = tokens[idx + 2]?.kind === "word" ? tokens[idx + 2]!.upper : "";
    seenCreateTableBody = false;
    inSelectList = false;
    inValuesList = false;
    inWhereOrOn = false;
    inSetClause = false;
    inBetween = false;
    inTableOptions = false;
    if (w0 === "CREATE" && (w1 === "TABLE" || ((w1 === "TEMPORARY" || w1 === "TEMP") && w2 === "TABLE"))) {
      return "create-table";
    }
    if (w0 === "ALTER" && w1 === "TABLE") {
      return "alter-table";
    }
    if (w0 === "SELECT" || w0 === "WITH") {
      if (w0 === "SELECT") inSelectList = true;
      return "select";
    }
    if (w0 === "INSERT" || w0 === "REPLACE") {
      return "insert";
    }
    if (w0 === "UPDATE") {
      return "update";
    }
    return "other";
  };

  let isStatementHead = true;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
    const topFrame = stack[stack.length - 1];
    const atTopLevel = stack.length === 0;
    const inCreateBody = topFrame?.kind === "create-table";
    const inSubquery = topFrame?.kind === "subquery";
    const atClauseDepth = atTopLevel || inSubquery;

    if (tok.kind === "line-comment") {
      if (tok.hadBlankLineBefore && out.length > 0) {
        writeNewline(true);
      } else if (!atLineStart) {
        // Keep short trailing comment after comma on same line only if original didn't break, otherwise put on new line
        writeNewline(false);
      }
      writeText(tok.text, false);
      writeNewline(false);
      continue;
    }

    if (tok.kind === "block-comment") {
      if (tok.hadBlankLineBefore && out.length > 0) writeNewline(true);
      writeText(tok.text, !atLineStart);
      if (inCreateBody) writeNewline(false);
      continue;
    }

    if (isStatementHead) {
      statementKind = detectStatementStart(i);
      isStatementHead = false;
    }

    if (tok.kind === "semicolon") {
      writeText(";", false);
      indentLevel = 0;
      stack.length = 0;
      isStatementHead = true;
      if (next) writeNewline(true);
      continue;
    }

    if (tok.kind === "lparen") {
      const nextWord = next?.kind === "word" ? next.upper : "";
      const isCreateTableOpen = statementKind === "create-table" && !seenCreateTableBody && atTopLevel;
      const isSubqueryOpen = nextWord === "SELECT" || nextWord === "WITH";

      if (isCreateTableOpen) {
        seenCreateTableBody = true;
        writeText("(", true);
        stack.push({ kind: "create-table", baseIndent: indentLevel });
        indentLevel += 1;
        writeNewline(false);
        continue;
      }

      if (isSubqueryOpen) {
        writeText("(", !atLineStart && prev?.kind !== "lparen");
        stack.push({ kind: "subquery", baseIndent: indentLevel });
        indentLevel += 1;
        writeNewline(false);
        continue;
      }

      const prevUpper = prev?.kind === "word" ? prev.upper : "";
      const isTightCall = prev?.kind === "word"
        && (
          COMPACT_PARENS_BEFORE_WORDS.has(prevUpper)
          || (!SQL_KEYWORDS.has(prevUpper) && !tok.hadSpaceBefore)
        );
      const spaceBefore = !atLineStart && prev?.kind !== "lparen" && !isTightCall;
      writeText("(", spaceBefore);
      stack.push({ kind: "inline", baseIndent: indentLevel });
      continue;
    }

    if (tok.kind === "rparen") {
      const frame = stack.pop();
      if (frame && (frame.kind === "create-table" || frame.kind === "subquery")) {
        indentLevel = frame.baseIndent;
        writeNewline(false);
        writeText(")", false);
        if (frame.kind === "create-table") {
          inTableOptions = true;
        }
      } else {
        writeText(")", false);
      }
      continue;
    }

    if (tok.kind === "comma") {
      writeText(",", false);
      if (inCreateBody) {
        writeNewline(next?.hadBlankLineBefore ?? false);
      } else if (atClauseDepth && (inSelectList || inValuesList || inSetClause || statementKind === "alter-table")) {
        writeNewline(false);
      }
      continue;
    }

    if (tok.kind === "dot") {
      writeText(".", false);
      continue;
    }

    // Handle clause keywords at top-level or subquery level
    if (atClauseDepth && tok.kind === "word") {
      const baseIndent = topFrame ? topFrame.baseIndent + 1 : 0;

      // Multi-word clauses (GROUP BY, ORDER BY, LEFT JOIN, UNION ALL, ADD COLUMN, etc.)
      const multi = matchMultiWordClause(tokens, i);
      if (multi && !inTableOptions) {
        const phrase = tokens.slice(i, i + multi.length).map((t) => t.text).join(" ");
        const firstUpper = tok.upper;
        inSelectList = false;
        inValuesList = false;
        inSetClause = false;
        inBetween = false;
        inWhereOrOn = false;
        indentLevel = baseIndent + multi.indent;
        if (!atLineStart) writeNewline(false);
        writeText(phrase, false);
        i += multi.length - 1;
        continue;
      }

      if (tok.upper === "SELECT" && !inTableOptions) {
        if (statementKind === "create-table" && !seenCreateTableBody) {
          seenCreateTableBody = true;
          statementKind = "select";
        }
        inSelectList = true;
        inValuesList = false;
        inWhereOrOn = false;
        inSetClause = false;
        indentLevel = baseIndent;
        if (!atLineStart) writeNewline(false);
        writeText(tok.text, false);
        // Check if SELECT has multiple columns before FROM (or newline if > 1 item)
        let hasCommaInSelect = false;
        let depth = 0;
        for (let k = i + 1; k < tokens.length; k += 1) {
          const t = tokens[k]!;
          if (t.kind === "lparen") depth += 1;
          else if (t.kind === "rparen") {
            if (depth === 0) break;
            depth -= 1;
          } else if (depth === 0 && t.kind === "comma") {
            hasCommaInSelect = true;
            break;
          } else if (depth === 0 && t.kind === "word" && (t.upper === "FROM" || t.upper === "WHERE" || t.upper === "LIMIT")) {
            break;
          } else if (depth === 0 && t.kind === "semicolon") {
            break;
          }
        }
        if (hasCommaInSelect) {
          indentLevel = baseIndent + 1;
          writeNewline(false);
        }
        continue;
      }

      if (MAJOR_TOP_LEVEL_SINGLE.has(tok.upper) && !inTableOptions) {
        // Avoid splitting `DEFAULT ...` or `ON UPDATE` or `DELETE FROM`
        const isDeleteFrom = tok.upper === "FROM" && prev?.kind === "word" && prev.upper === "DELETE";
        const isCharSet = tok.upper === "SET" && prev?.kind === "word" && prev.upper === "CHARACTER";
        if (!isDeleteFrom && !isCharSet) {
          inSelectList = false;
          inValuesList = tok.upper === "VALUES";
          inWhereOrOn = tok.upper === "WHERE" || tok.upper === "HAVING";
          inSetClause = tok.upper === "SET";
          inBetween = false;
          indentLevel = baseIndent;
          if (!atLineStart) writeNewline(false);
          writeText(tok.text, false);
          if (tok.upper === "VALUES" || tok.upper === "SET") {
            // Check if multiple tuples / assignments exist
            let hasComma = false;
            let depth = 0;
            for (let k = i + 1; k < tokens.length; k += 1) {
              const t = tokens[k]!;
              if (t.kind === "lparen") depth += 1;
              else if (t.kind === "rparen") { if (depth === 0) break; depth -= 1; }
              else if (depth === 0 && t.kind === "comma") { hasComma = true; break; }
              else if (depth === 0 && (t.kind === "semicolon" || (t.kind === "word" && (t.upper === "WHERE" || t.upper === "ON" || t.upper === "RETURNING")))) break;
            }
            if (hasComma) {
              indentLevel = baseIndent + 1;
              writeNewline(false);
            }
          }
          continue;
        }
      }

      if (tok.upper === "ON" && !inTableOptions && statementKind === "select") {
        // JOIN ... ON ...
        inWhereOrOn = true;
        inBetween = false;
        indentLevel = baseIndent + 1;
        writeNewline(false);
        writeText(tok.text, false);
        continue;
      }

      if (tok.upper === "BETWEEN") {
        inBetween = true;
      } else if ((tok.upper === "AND" || tok.upper === "OR") && inWhereOrOn) {
        if (tok.upper === "AND" && inBetween) {
          inBetween = false;
        } else {
          indentLevel = baseIndent + 1;
          writeNewline(false);
          writeText(tok.text, false);
          continue;
        }
      }
    }

    // Normal token spacing
    const isTableOptionEquals = inTableOptions && (
      (tok.kind === "operator" && tok.text === "=" && !tok.hadSpaceBefore)
      || (prev?.kind === "operator" && prev.text === "=" && !tok.hadSpaceBefore)
    );
    const prevPrev = i > 1 ? tokens[i - 2] : undefined;
    const isUnaryMinusNumber = tok.kind === "number"
      && prev?.kind === "operator"
      && (prev.text === "-" || prev.text === "+")
      && !tok.hadSpaceBefore
      && (!prevPrev || prevPrev.kind === "operator" || prevPrev.kind === "lparen" || prevPrev.kind === "comma" || prevPrev.kind === "word");
    const isDoubleColon = tok.text === "::" || prev?.text === "::";
    const spaceBefore = !atLineStart
      && prev?.kind !== "lparen"
      && prev?.kind !== "dot"
      && !isTableOptionEquals
      && !isUnaryMinusNumber
      && !isDoubleColon;

    writeText(tok.text, spaceBefore);
  }

  return out.join("").replace(/[ \t]+\n/g, "\n").trim();
}

export function formatJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_FORMAT_CHARS) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object") return null;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

/**
 * Formats code for languages with safe deterministic built-in formatters (`sql`, `json`).
 * Returns `null` when formatting is unsupported or does not change the source meaningfully.
 */
export function formatCode(code: string, language?: string): string | null {
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > MAX_FORMAT_CHARS) return null;
  const lang = normalizeCodeLanguage(language);
  if (lang === "sql") {
    const formatted = formatSql(trimmed);
    return formatted && formatted !== trimmed ? formatted : null;
  }
  if (lang === "json") {
    const formatted = formatJson(trimmed);
    return formatted && formatted !== trimmed ? formatted : null;
  }
  return null;
}

/**
 * Decides whether a SQL or JSON snippet is visibly compressed/unformatted and should
 * default to its formatted view (e.g., single-line DDL/queries or minified JSON),
 * while preserving already neatly formatted multi-line code untouched by default.
 */
export function shouldAutoFormatCode(code: string, language?: string): boolean {
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > MAX_FORMAT_CHARS) return false;
  const lang = normalizeCodeLanguage(language);

  if (lang === "json") {
    const lines = trimmed.split("\n");
    return lines.length <= 2 && trimmed.length >= 60 && formatJson(trimmed) !== null;
  }

  if (lang === "sql") {
    const lines = trimmed.split("\n");
    const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
    // Single-line or 2-line long SQL statement
    if (nonEmptyLines.length <= 2 && trimmed.length >= 90) {
      return formatCode(trimmed, "sql") !== null;
    }
    // Any non-comment line is very long (>= 150 chars) and contains multiple clauses or column definitions
    const hasPackedLine = nonEmptyLines.some((line) => {
      const t = line.trim();
      if (t.startsWith("--") || t.startsWith("#") || t.startsWith("/*")) return false;
      if (t.length < 150) return false;
      const commaCount = (t.match(/,/g) ?? []).length;
      if (commaCount >= 2) return true;
      return /\b(?:SELECT|FROM|WHERE|JOIN|GROUP\s+BY|ORDER\s+BY|VALUES)\b[\s\S]+\b(?:FROM|WHERE|JOIN|GROUP\s+BY|ORDER\s+BY|LIMIT)\b/i.test(t);
    });
    if (hasPackedLine) {
      return formatCode(trimmed, "sql") !== null;
    }
  }

  return false;
}

// ============================================================================
// High-Precision Unfenced Code Detection (e.g. raw SQL/JSON/Diff in Collapsible)
// ============================================================================

const MARKDOWN_FENCE_RE = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})/;
const MARKDOWN_STRUCTURE_RE = /^(?:#{1,6}\s|>\s|[-*+]\s+\S|\d+\.\s+\S|\|[^\n]+\|\s*\n\|[\s:-]+\|)/;

const LEADING_SQL_STATEMENT_RE = /^(?:--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/\s*|\s)*(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+|TEMP\s+)?(?:TABLE|UNIQUE\s+INDEX|INDEX|VIEW|MATERIALIZED\s+VIEW|DATABASE|SCHEMA|TRIGGER|FUNCTION|PROCEDURE)\b|ALTER\s+(?:TABLE|INDEX|VIEW|DATABASE)\b|DROP\s+(?:TABLE|INDEX|VIEW|DATABASE)\b|TRUNCATE\s+TABLE\b|WITH\s+(?:RECURSIVE\s+)?[A-Za-z_`"\[\]][A-Za-z0-9_$`"\[\]]*\s+AS\s*\(|INSERT\s+(?:IGNORE\s+)?INTO\b|REPLACE\s+INTO\b|SELECT\s+[\s\S]+?\s+FROM\b|UPDATE\s+[A-Za-z0-9_.`"\[\]]+\s+SET\b|DELETE\s+FROM\b|EXPLAIN\s+(?:ANALYZE\s+)?(?:SELECT|INSERT|UPDATE|DELETE)\b|SHOW\s+(?:CREATE\s+TABLE|TABLES|DATABASES|INDEX|COLUMNS)\b)/i;

const SQL_DEFINITIVE_DDL_RE = /^(?:--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/\s*|\s)*(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+|TEMP\s+)?(?:TABLE|UNIQUE\s+INDEX|INDEX|VIEW|DATABASE|TRIGGER)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|VIEW)|TRUNCATE\s+TABLE|SHOW\s+CREATE\s+TABLE)\b/i;

const SQL_SIGNAL_RE = /\b(?:NOT\s+NULL|PRIMARY\s+KEY|UNIQUE\s+KEY|FOREIGN\s+KEY|AUTO_INCREMENT|VARCHAR|BIGINT|DATETIME|TIMESTAMP|INT|DECIMAL|ENGINE\s*=|CHARSET\s*=|WHERE|JOIN|GROUP\s+BY|ORDER\s+BY|HAVING|LIMIT|VALUES|INTO|DEFAULT|COMMENT\s+'|COMMENT\s*=)\b|;\s*$/i;

const SQL_TITLE_HINT_RE = /\b(?:sql|ddl|dml|mysql|postgres|postgresql|sqlite|query)\b|建表|表结构|查询语句/i;

/**
 * Detects when a raw text block (such as `Collapsible.content` authored without Markdown
 * triple-backtick fences) is unambiguously raw SQL, JSON, or Unified Diff so renderers
 * preserve line breaks and apply syntax highlighting instead of collapsing it into prose.
 *
 * Intentionally conservative to guarantee zero false positives on normal Markdown or prose.
 */
export function detectUnfencedCodeBlock(
  raw: string | undefined,
  hintTitle?: string,
): { language: string; code: string } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Already contains fenced code blocks or obvious Markdown structure
  if (MARKDOWN_FENCE_RE.test(trimmed)) return null;
  if (MARKDOWN_STRUCTURE_RE.test(trimmed)) return null;

  // 1. Valid JSON object or array
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
    || (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        return { language: "json", code: trimmed };
      }
    } catch {
      // Not valid JSON
    }
  }

  // 2. Unified diff / git patch
  if (
    /^diff --git\s+/m.test(trimmed)
    || (/^---\s+\S+/m.test(trimmed) && /^\+\+\+\s+\S+/m.test(trimmed) && /^@@\s+-\d+/m.test(trimmed))
  ) {
    return { language: "diff", code: trimmed };
  }

  // 3. Raw SQL statement(s)
  if (LEADING_SQL_STATEMENT_RE.test(trimmed)) {
    if (SQL_DEFINITIVE_DDL_RE.test(trimmed) || SQL_SIGNAL_RE.test(trimmed) || (hintTitle && SQL_TITLE_HINT_RE.test(hintTitle))) {
      return { language: "sql", code: trimmed };
    }
  }

  return null;
}
