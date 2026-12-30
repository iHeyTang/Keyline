import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const rootDir = path.resolve(import.meta.dirname, "../..");
const agentCss = fs.readFileSync(path.join(rootDir, "src/panels/agent.css"), "utf8");
const railCss = fs.readFileSync(path.join(rootDir, "src/panels/styles/desk-workbench-and-rail.css"), "utf8");
const voiceCss = fs.readFileSync(path.join(rootDir, "src/shared/desktop-voice-bar.css"), "utf8");
const buttonCss = fs.readFileSync(path.join(rootDir, "packages/ui/button.css"), "utf8");
const composerSrc = fs.readFileSync(path.join(rootDir, "src/panels/AgentComposer.tsx"), "utf8");

test("agent-composer-footer and voice footer bar share a single height token to prevent jump", () => {
  const filledIconSizeMatch = buttonCss.match(
    /\.keyline-button:where\(\[data-variant="filled"\]\)\s*\{[^}]*--keyline-button-icon-size:\s*(\d+)px;/,
  );
  assert.ok(filledIconSizeMatch, "expected filled icon-only button size in packages/ui/button.css");
  const defaultFooterHeight = Number(filledIconSizeMatch[1]);

  const footerRuleMatch = agentCss.match(/\.agent-composer-footer\s*\{([^}]*)\}/);
  assert.ok(footerRuleMatch, "expected .agent-composer-footer rule in agent.css");
  const footerRule = footerRuleMatch[1];
  assert.match(footerRule, new RegExp(`--agent-composer-footer-height:\\s*${defaultFooterHeight}px;`));
  assert.match(footerRule, /min-height:\s*var\(--agent-composer-footer-height\);/);

  const compactIconMatch = railCss.match(
    /\[data-compact-stream="true"\]\s+\.agent-composer-footer\s+\.keyline-button\[data-icon-only\]\s*\{[^}]*--keyline-button-icon-size:\s*(\d+)px;/,
  );
  assert.ok(compactIconMatch, "expected compact icon-only button size override in desk-workbench-and-rail.css");
  const compactFooterHeight = Number(compactIconMatch[1]);

  const compactFooterMatch = railCss.match(
    /\[data-compact-stream="true"\]\s+\.agent-composer-footer\s*\{([^}]*)\}/,
  );
  assert.ok(compactFooterMatch, "expected compact footer height token override in desk-workbench-and-rail.css");
  assert.match(
    compactFooterMatch[1],
    new RegExp(`--agent-composer-footer-height:\\s*${compactFooterHeight}px;`),
  );

  const compactTextBtnMatch = railCss.match(
    /\[data-compact-stream="true"\]\s+\.agent-composer-footer\s+\.keyline-button:not\(\[data-icon-only\]\)\s*\{([^}]*)\}/,
  );
  assert.ok(compactTextBtnMatch, "expected compact non-icon-only button height override in desk-workbench-and-rail.css");
  assert.match(compactTextBtnMatch[1], /min-height:\s*var\(--agent-composer-footer-height\);/);
  assert.match(compactTextBtnMatch[1], /height:\s*var\(--agent-composer-footer-height\);/);
  assert.match(compactTextBtnMatch[1], /padding-block:\s*0;/);

  const voiceFooterMatch = voiceCss.match(/\.kl-voice-strip\.is-footer\s*\{([^}]*)\}/);
  assert.ok(voiceFooterMatch, "expected .kl-voice-strip.is-footer rule in desktop-voice-bar.css");
  const voiceFooterRule = voiceFooterMatch[1];
  assert.match(voiceFooterRule, /box-sizing:\s*border-box;/);
  assert.match(
    voiceFooterRule,
    new RegExp(`height:\\s*var\\(--agent-composer-footer-height,\\s*${defaultFooterHeight}px\\);`),
  );
  assert.match(
    voiceFooterRule,
    new RegExp(`min-height:\\s*var\\(--agent-composer-footer-height,\\s*${defaultFooterHeight}px\\);`),
  );

  const voiceFailedFooterMatch = voiceCss.match(/\.kl-voice-strip\.is-footer\.is-failed\s*\{([^}]*)\}/);
  assert.ok(voiceFailedFooterMatch, "expected .kl-voice-strip.is-footer.is-failed rule in desktop-voice-bar.css");
  assert.match(voiceFailedFooterMatch[1], /margin:\s*0;/);
  assert.match(voiceFailedFooterMatch[1], /padding:\s*0\s+\d+px;/);

  const voiceBtnMatch = voiceCss.match(/\.kl-voice-btn\s*\{([^}]*)\}/);
  assert.ok(voiceBtnMatch, "expected .kl-voice-btn rule in desktop-voice-bar.css");
  const btnHeightMatch = voiceBtnMatch[1].match(/height:\s*(\d+)px;/);
  assert.ok(btnHeightMatch, "expected explicit height on .kl-voice-btn");
  assert.ok(
    Number(btnHeightMatch[1]) <= compactFooterHeight,
    `voice button height (${btnHeightMatch[1]}px) must fit within compact footer (${compactFooterHeight}px)`,
  );
});

test("desktop composer keeps voice input available while a task is running (showStop=true)", () => {
  const sourceFile = ts.createSourceFile(
    "AgentComposer.tsx",
    composerSrc,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  const containsIdentifier = (node, name) => {
    let found = false;
    const visit = (n) => {
      if (found) return;
      if (ts.isIdentifier(n) && n.text === name) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  };

  const getAttrText = (opening, attrName) => {
    for (const prop of opening.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || prop.name.getText(sourceFile) !== attrName) continue;
      if (!prop.initializer) return "";
      if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text;
      return prop.initializer.getText(sourceFile);
    }
    return null;
  };

  const getAttrNode = (opening, attrName) => {
    for (const prop of opening.attributes.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.getText(sourceFile) === attrName) {
        return prop.initializer ?? null;
      }
    }
    return null;
  };

  const hasClassToken = (opening, token) => {
    const className = getAttrText(opening, "className");
    return typeof className === "string" && className.split(/\s+/).includes(token);
  };

  const findFirstElement = (root, predicate) => {
    let hit = null;
    const visit = (n) => {
      if (hit) return;
      if ((ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) && predicate(n)) {
        hit = n;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
    return hit;
  };

  const ancestorShowStopGate = (node, stopAt) => {
    let cur = node.parent;
    while (cur && cur !== stopAt) {
      if (ts.isConditionalExpression(cur) && containsIdentifier(cur.condition, "showStop")) {
        return cur.condition.getText(sourceFile);
      }
      if (
        ts.isBinaryExpression(cur)
        && (cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
          || cur.operatorToken.kind === ts.SyntaxKind.BarBarToken)
        && containsIdentifier(cur.left, "showStop")
      ) {
        return cur.left.getText(sourceFile);
      }
      cur = cur.parent;
    }
    return null;
  };

  const footerEl = findFirstElement(
    sourceFile,
    (el) => ts.isJsxElement(el) && hasClassToken(el.openingElement, "agent-composer-footer"),
  );
  assert.ok(footerEl, "expected .agent-composer-footer JSX element");

  const voiceBarEl = findFirstElement(
    footerEl,
    (el) => {
      const opening = ts.isJsxElement(el) ? el.openingElement : el;
      return opening.tagName.getText(sourceFile) === "DesktopVoiceBar";
    },
  );
  assert.ok(voiceBarEl, "expected <DesktopVoiceBar /> inside .agent-composer-footer");
  assert.equal(
    ancestorShowStopGate(voiceBarEl, footerEl),
    null,
    "DesktopVoiceBar must not be gated by showStop",
  );

  const submitEl = findFirstElement(
    footerEl,
    (el) => ts.isJsxElement(el) && hasClassToken(el.openingElement, "agent-composer-submit"),
  );
  assert.ok(submitEl, "expected .agent-composer-submit JSX element");

  const undoBtn = findFirstElement(
    submitEl,
    (el) => {
      const opening = ts.isJsxElement(el) ? el.openingElement : el;
      return hasClassToken(opening, "kl-voice-footer-undo");
    },
  );
  assert.ok(undoBtn, "expected voice undo button inside .agent-composer-submit");
  assert.equal(
    ancestorShowStopGate(undoBtn, submitEl),
    null,
    "voice undo button must not be gated by showStop",
  );

  const micBtn = findFirstElement(
    submitEl,
    (el) => {
      const opening = ts.isJsxElement(el) ? el.openingElement : el;
      return hasClassToken(opening, "agent-composer-voice-btn");
    },
  );
  assert.ok(micBtn, "expected voice mic button inside .agent-composer-submit");
  assert.equal(
    ancestorShowStopGate(micBtn, submitEl),
    null,
    "voice mic button must not be gated by showStop",
  );

  const micOpening = ts.isJsxElement(micBtn) ? micBtn.openingElement : micBtn;
  const micDisabledNode = getAttrNode(micOpening, "disabled");
  assert.ok(micDisabledNode, "expected disabled prop on voice mic button");
  assert.equal(
    containsIdentifier(micDisabledNode, "showStop"),
    false,
    "voice mic button disabled prop must not depend on showStop",
  );

  const directExprs = submitEl.children.filter((c) => ts.isJsxExpression(c) && c.expression);
  const undoSlotIdx = directExprs.findIndex((c) => undoBtn.pos >= c.pos && undoBtn.end <= c.end);
  const micSlotIdx = directExprs.findIndex((c) => micBtn.pos >= c.pos && micBtn.end <= c.end);
  const runActionsIdx = directExprs.findIndex(
    (c) => ts.isIdentifier(c.expression) && c.expression.text === "runActions",
  );
  const showStopSlotIdx = directExprs.findIndex(
    (c) => ts.isBinaryExpression(c.expression) && containsIdentifier(c.expression.left, "showStop"),
  );

  assert.ok(undoSlotIdx >= 0 && micSlotIdx >= 0 && runActionsIdx >= 0 && showStopSlotIdx >= 0);
  assert.ok(undoSlotIdx < micSlotIdx, "voice undo button should render before mic button");
  assert.ok(micSlotIdx < runActionsIdx, "voice mic button should render before runActions");
  assert.ok(runActionsIdx < showStopSlotIdx, "runActions should render before !showStop submit slot");
});
