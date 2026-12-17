import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

async function loadStagedActionsModule(t) {
  const externalUrlMap = new Map([
    ["react", pathToFileURL(requireFromRepo.resolve("react")).href],
    ["react/jsx-runtime", pathToFileURL(requireFromRepo.resolve("react/jsx-runtime")).href],
    ["react-dom", pathToFileURL(requireFromRepo.resolve("react-dom")).href],
  ]);

  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/panels/StagedActionsPanel.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [
      {
        name: "staged-actions-ssr-stubs",
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^(?:react|react\/jsx-runtime|react-dom)$/ }, (args) => ({
            path: externalUrlMap.get(args.path) ?? args.path,
            external: true,
          }));
          buildCtx.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({
            path: "tauri-core",
            namespace: "stub",
          }));
          buildCtx.onLoad({ filter: /^tauri-core$/, namespace: "stub" }, () => ({
            contents: "export const invoke = async () => [];",
            loader: "js",
          }));
        },
      },
    ],
  });

  const tempDir = mkdtempSync(path.join(tmpdir(), "keyline-staged-actions-ssr-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const bundlePath = path.join(tempDir, "staged-actions.mjs");
  writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
  return import(pathToFileURL(bundlePath).href);
}

test("StagedActionsPanel never renders an empty card shell before actions arrive", async (t) => {
  const { StagedActionsPanel, shouldRenderStagedActionsCard } = await loadStagedActionsModule(t);

  assert.equal(
    shouldRenderStagedActionsCard({ actionsCount: 0, hasSignalOrigin: false, hasFeedback: false }),
    false,
  );
  assert.equal(
    shouldRenderStagedActionsCard({ actionsCount: 1, hasSignalOrigin: false, hasFeedback: false }),
    true,
  );
  assert.equal(
    shouldRenderStagedActionsCard({ actionsCount: 0, hasSignalOrigin: true, hasFeedback: false }),
    true,
  );
  assert.equal(
    shouldRenderStagedActionsCard({ actionsCount: 0, hasSignalOrigin: false, hasFeedback: true }),
    true,
  );

  // Switching to a matter without staged actions or signalOrigin must render nothing
  const emptyHtml = renderToStaticMarkup(
    React.createElement(StagedActionsPanel, {
      matterId: "matter-empty",
      className: "pp-matter-staged-panel",
    }),
  );
  assert.equal(emptyHtml, "");

  // Signal origin renders a populated card with the expected class
  const originHtml = renderToStaticMarkup(
    React.createElement(StagedActionsPanel, {
      matterId: "matter-with-origin",
      className: "pp-matter-staged-panel",
      signalOrigin: {
        sourceId: "src-1",
        entityKey: "ent-1",
        flowTitle: "飞书缺陷流",
        title: "登录超时",
      },
    }),
  );
  assert.match(originHtml, /class="pp-staged-card pp-matter-staged-panel"/);
  assert.match(originHtml, /触发来源/);
  assert.match(originHtml, /飞书缺陷流 · 登录超时/);

  // Standalone staged action renders the staged action card immediately
  const standaloneHtml = renderToStaticMarkup(
    React.createElement(StagedActionsPanel, {
      standaloneAction: {
        id: "act-1",
        orgId: "org-1",
        actionType: "feishu_doc_comment",
        title: "回复飞书评审意见",
        summary: "将修复结论同步至文档",
        params: { docId: "doc-1" },
        status: "staged",
        selected: true,
        createdAt: "2026-12-17T00:00:00Z",
        updatedAt: "2026-12-17T00:00:00Z",
      },
    }),
  );
  assert.match(standaloneHtml, /class="pp-staged-card"/);
  assert.match(standaloneHtml, /待确认收尾动作清单/);
  assert.match(standaloneHtml, /回复飞书评审意见/);
});

test("StagedActionsPanel aligns width and centering with other MatterXrayView composer docks", () => {
  const css = readFileSync(path.join(REPO_ROOT, "src/panels/styles/desk-workbench-and-rail.css"), "utf8");
  const xraySrc = readFileSync(path.join(REPO_ROOT, "src/panels/MatterXrayView.tsx"), "utf8");
  const panelSrc = readFileSync(path.join(REPO_ROOT, "src/panels/StagedActionsPanel.tsx"), "utf8");

  assert.doesNotMatch(panelSrc, /if\s*\(\s*!loading\s*&&\s*actions\.length\s*===\s*0/);
  assert.match(xraySrc, /<StagedActionsPanel[\s\S]*?className="pp-matter-staged-panel"/);

  assert.match(css, /\.pp-staged-card\s*\{[^}]*box-sizing:\s*border-box/s);
  assert.match(
    css,
    /\.pp-task-thread-composer\s+\.pp-staged-card\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*820px;[^}]*margin:\s*0 auto 8px;/s,
  );
  assert.match(
    css,
    /\.pp-xray-embedded\s+\.pp-task-thread-composer\s+\.pp-staged-card\s*\{[^}]*max-width:\s*100%;/s,
  );
  assert.match(
    css,
    /\.pp-ws-split-preview\s+\.pp-xray-embedded\s+\.pp-task-thread-composer\s+\.pp-staged-card\s*\{[^}]*max-width:\s*820px;/s,
  );
});
