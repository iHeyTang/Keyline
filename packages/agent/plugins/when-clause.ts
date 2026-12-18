import type { WorkspaceContextSnapshot } from "./types.ts";

/**
 * Safe, zero-eval deterministic `when` expression evaluator (inspired by VS Code context keys).
 *
 * Supported grammar:
 *   expr     := orExpr
 *   orExpr   := andExpr ( '||' andExpr )*
 *   andExpr  := eqExpr ( '&&' eqExpr )*
 *   eqExpr   := unary ( ('==' | '!=') unary )?
 *   unary    := '!' unary | primary
 *   primary  := '(' expr ')' | STRING | NUMBER | BOOLEAN | IDENTIFIER (dotted path)
 */

type Token =
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "not" }
  | { kind: "and" }
  | { kind: "or" }
  | { kind: "eq" }
  | { kind: "neq" }
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "ident"; value: string };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    if (ch === "&" && input[i + 1] === "&") {
      tokens.push({ kind: "and" });
      i += 2;
      continue;
    }
    if (ch === "|" && input[i + 1] === "|") {
      tokens.push({ kind: "or" });
      i += 2;
      continue;
    }
    if (ch === "=" && input[i + 1] === "=") {
      tokens.push({ kind: "eq" });
      i += 2;
      continue;
    }
    if (ch === "!" && input[i + 1] === "=") {
      tokens.push({ kind: "neq" });
      i += 2;
      continue;
    }
    if (ch === "!") {
      tokens.push({ kind: "not" });
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let str = "";
      while (i < input.length && input[i] !== quote) {
        if (input[i] === "\\" && i + 1 < input.length) {
          str += input[i + 1];
          i += 2;
        } else {
          str += input[i];
          i += 1;
        }
      }
      if (input[i] !== quote) return [];
      i += 1;
      tokens.push({ kind: "string", value: str });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let numStr = "";
      while (i < input.length && /[0-9.]/.test(input[i]!)) {
        numStr += input[i];
        i += 1;
      }
      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) return [];
      tokens.push({ kind: "number", value: parsed });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let ident = "";
      while (i < input.length && /[a-zA-Z0-9_.-]/.test(input[i]!)) {
        ident += input[i];
        i += 1;
      }
      tokens.push({ kind: "ident", value: ident });
      continue;
    }
    // Unsupported character -> fail closed
    return [];
  }
  return tokens;
}

export function buildWhenContext(snapshot: WorkspaceContextSnapshot): Record<string, unknown> {
  const hasCwd = Boolean(snapshot.cwd && snapshot.cwd.trim());
  const hasBaseCwd = Boolean(snapshot.baseCwd && snapshot.baseCwd.trim());
  const isRemote = Boolean(snapshot.backendId && snapshot.backendId !== "local");
  const hasAsync = snapshot.activeAsyncCommands.length > 0;
  return {
    true: true,
    false: false,
    "project.hasWorkspace": hasCwd || hasBaseCwd,
    "project.hasId": Boolean(snapshot.projectId),
    "matter.hasWorktree": Boolean(snapshot.usedWorktree),
    "matter.hasId": Boolean(snapshot.matterId || snapshot.rootTaskId),
    "task.hasAsyncCommand": hasAsync,
    "task.asyncCommandCount": snapshot.activeAsyncCommands.length,
    "diff.hasConflicts": Boolean(snapshot.hasDiffConflicts),
    "backend.id": snapshot.backendId || "local",
    "backend.isRemote": isRemote,
    "backend.isContainer": snapshot.backendIsolation === "container",
    "workspace.hasCwd": hasCwd,
    "workspace.isMultiRepo": Boolean(snapshot.isMultiRepo),
    "workspace.hasWorktreeGroup": Boolean(snapshot.worktreeGroupName),
    "workspace.hasEnv": Object.keys(snapshot.env ?? {}).length > 0,
    "workspace.hasBadges": snapshot.statusBadges.length > 0,
  };
}

function lookupIdentifier(ident: string, flatCtx: Record<string, unknown>, snapshot: WorkspaceContextSnapshot): unknown {
  if (Object.prototype.hasOwnProperty.call(flatCtx, ident)) {
    return flatCtx[ident];
  }
  if (ident.startsWith("metadata.")) {
    const key = ident.slice("metadata.".length);
    return snapshot.metadata?.[key];
  }
  if (ident.startsWith("env.")) {
    const key = ident.slice("env.".length);
    return snapshot.env?.[key];
  }
  return undefined;
}

export function evaluateWhenClause(
  expr: string | undefined,
  snapshot: WorkspaceContextSnapshot,
  extraVars?: Record<string, unknown>,
): boolean {
  if (!expr || !expr.trim()) return true;
  const trimmed = expr.trim();
  if (trimmed.length > 512) return false;
  const tokens = tokenize(trimmed);
  if (tokens.length === 0) return false;

  const flatCtx: Record<string, unknown> = {
    ...buildWhenContext(snapshot),
    ...(extraVars ?? {}),
  };

  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token | undefined => tokens[pos++];

  const parsePrimary = (): unknown => {
    const tok = peek();
    if (!tok) return false;
    if (tok.kind === "lparen") {
      consume();
      const val = parseOr();
      if (peek()?.kind === "rparen") consume();
      return val;
    }
    if (tok.kind === "string" || tok.kind === "number") {
      consume();
      return tok.value;
    }
    if (tok.kind === "ident") {
      consume();
      return lookupIdentifier(tok.value, flatCtx, snapshot);
    }
    return false;
  };

  const parseUnary = (): unknown => {
    if (peek()?.kind === "not") {
      consume();
      return !Boolean(parseUnary());
    }
    return parsePrimary();
  };

  const parseEq = (): unknown => {
    const left = parseUnary();
    const op = peek();
    if (op?.kind === "eq") {
      consume();
      const right = parseUnary();
      return left === right;
    }
    if (op?.kind === "neq") {
      consume();
      const right = parseUnary();
      return left !== right;
    }
    return left;
  };

  const parseAnd = (): unknown => {
    let left = parseEq();
    while (peek()?.kind === "and") {
      consume();
      const right = parseEq();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  };

  const parseOr = (): unknown => {
    let left = parseAnd();
    while (peek()?.kind === "or") {
      consume();
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  };

  const result = parseOr();
  if (pos !== tokens.length) return false;
  return Boolean(result);
}
