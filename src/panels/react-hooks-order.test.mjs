import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import ts from "typescript";

const SRC_ROOT = join(import.meta.dirname, "..");
const HOOK_NAME_RE = /^use[A-Z0-9]/;

function walkTsxFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTsxFiles(full, out);
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

function isHookCall(node) {
  if (!ts.isCallExpression(node)) return null;
  if (ts.isIdentifier(node.expression) && HOOK_NAME_RE.test(node.expression.text)) {
    return node.expression.text;
  }
  if (
    ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === "React"
    && HOOK_NAME_RE.test(node.expression.name.text)
  ) {
    return node.expression.name.text;
  }
  return null;
}

function statementContainsReturn(stmt) {
  let found = false;
  function visit(node) {
    if (found) return;
    if (ts.isReturnStatement(node)) {
      found = true;
      return;
    }
    // Do not cross into nested functions/arrow functions/methods.
    if (
      ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node)
    ) {
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(stmt);
  return found;
}

function collectHooksInNode(root, conditionalDepth = 0, out = []) {
  function visit(node, depth) {
    if (
      node !== root
      && (
        ts.isFunctionDeclaration(node)
        || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node)
        || ts.isMethodDeclaration(node)
      )
    ) {
      return;
    }
    const hookName = isHookCall(node);
    if (hookName) {
      out.push({ hookName, node, conditional: depth > 0 });
    }
    const nextDepth = (
      ts.isIfStatement(node)
      || ts.isConditionalExpression(node)
      || ts.isForStatement(node)
      || ts.isForInStatement(node)
      || ts.isForOfStatement(node)
      || ts.isWhileStatement(node)
      || ts.isDoStatement(node)
      || ts.isSwitchStatement(node)
      || ts.isCatchClause(node)
    ) ? depth + 1 : depth;
    ts.forEachChild(node, (child) => visit(child, nextDepth));
  }
  visit(root, conditionalDepth);
  return out;
}

function inspectComponentBody(filePath, sf, componentName, body) {
  const violations = [];
  let earlyReturnLine = null;
  for (const stmt of body.statements) {
    const hooks = collectHooksInNode(stmt);
    for (const { hookName, node, conditional } of hooks) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (earlyReturnLine !== null) {
        violations.push(`${filePath}:${line} (${componentName}): ${hookName}() called after early return on line ${earlyReturnLine}`);
      } else if (conditional) {
        violations.push(`${filePath}:${line} (${componentName}): ${hookName}() called inside conditional/loop branch`);
      }
    }
    if (earlyReturnLine === null && statementContainsReturn(stmt)) {
      earlyReturnLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
    }
  }
  return violations;
}

function findComponentFunction(initializer) {
  if (!initializer) return null;
  if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
    return initializer;
  }
  if (!ts.isCallExpression(initializer)) return null;

  const callee = initializer.expression;
  let name;
  if (ts.isIdentifier(callee)) {
    name = callee.text;
  } else if (
    ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === "React"
  ) {
    name = callee.name.text;
  }
  if (name === "memo" || name === "forwardRef") {
    return findComponentFunction(initializer.arguments[0]);
  }
  return null;
}

test("Component detection unwraps React memo and forwardRef calls", () => {
  const source = `
    const Memoized = memo(function () {});
    const Forwarded = forwardRef(() => {});
    const ReactMemoized = React.memo(() => {});
    const ReactForwarded = React.forwardRef(() => {});
    const Nested = React.memo(forwardRef(() => {}));
    const Unrelated = Other.memo(() => {});
  `;
  const file = ts.createSourceFile("wrappers.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = file.statements
    .map((stmt) => stmt.declarationList.declarations[0])
    .filter(({ initializer }) => findComponentFunction(initializer))
    .map(({ name }) => name.text);
  assert.deepEqual(found, ["Memoized", "Forwarded", "ReactMemoized", "ReactForwarded", "Nested"]);
});

test("React components in src/ never invoke hooks conditionally or after early returns", () => {
  const violations = [];
  for (const file of walkTsxFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file);
    const source = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
      if (ts.isFunctionDeclaration(node) && node.name && /^[A-Z]/.test(node.name.text) && node.body) {
        violations.push(...inspectComponentBody(rel, sf, node.name.text, node.body));
      } else if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && /^[A-Z]/.test(node.name.text)
      ) {
        const component = findComponentFunction(node.initializer);
        if (component && ts.isBlock(component.body)) {
          violations.push(...inspectComponentBody(rel, sf, node.name.text, component.body));
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
  assert.deepEqual(violations, []);
});
