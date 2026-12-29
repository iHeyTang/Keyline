import assert from "node:assert/strict";
import test from "node:test";
import postcss from "postcss";
import {
  createFontScalePostcssPlugin,
  shouldTransformCssFile,
  transformCssForFontScale,
} from "./vite-font-scale-plugin.mjs";

test("shouldTransformCssFile scopes cleanly to project src and packages/ui stylesheets", () => {
  assert.equal(shouldTransformCssFile("/repo/src/panels/agent.css"), true);
  assert.equal(shouldTransformCssFile("/repo/src/settings/appearance-settings.css?used"), true);
  assert.equal(shouldTransformCssFile("/repo/packages/ui/button.css"), true);
  assert.equal(shouldTransformCssFile("/repo/node_modules/pkg/style.css"), false);
  assert.equal(shouldTransformCssFile("/repo/src/panels/Agent.tsx"), false);
});

test("transformCssForFontScale scales explicit px font-size and line-height while keeping dynamic expressions and zeros intact", () => {
  const input = `
.card {
  font-size: 12.5px;
  line-height: 18px;
  padding: 12px;
}
.important-row {
  font-size: 14px !important;
  line-height: 20px !important;
}
.untouched {
  font-size: 0;
  font-size: 0px;
  font-size: var(--keyline-font-size-body);
  font-size: calc(12px * var(--md-table-zoom, 1));
  font-size: 0.94em;
  line-height: 1.5;
  content: "font-size: 99px;";
}
/* font-size: 88px; */
@media (min-width: 600px) {
  .nested:hover { font-size: 13px }
}
`;
  const out = transformCssForFontScale(input);

  assert.match(out, /font-size: calc\(12\.5px \* var\(--keyline-font-scale, 1\)\);/);
  assert.match(out, /line-height: calc\(18px \* var\(--keyline-font-scale, 1\)\);/);
  assert.match(out, /padding: 12px;/);
  assert.match(out, /font-size: calc\(14px \* var\(--keyline-font-scale, 1\)\) !important;/);
  assert.match(out, /line-height: calc\(20px \* var\(--keyline-font-scale, 1\)\) !important;/);
  assert.match(out, /font-size: 0;/);
  assert.match(out, /font-size: 0px;/);
  assert.match(out, /font-size: var\(--keyline-font-size-body\);/);
  assert.match(out, /font-size: calc\(12px \* var\(--md-table-zoom, 1\)\);/);
  assert.match(out, /font-size: 0\.94em;/);
  assert.match(out, /line-height: 1\.5;/);
  assert.match(out, /content: "font-size: 99px;";/);
  assert.match(out, /\/\* font-size: 88px; \*\//);
  assert.match(out, /\.nested:hover \{ font-size: calc\(13px \* var\(--keyline-font-scale, 1\)\) \}/);
});

test("transformCssForFontScale handles font shorthand safely and respects font-scale-ignore", () => {
  const input = `
.shorthand-a { font: 400 13px/1.5 var(--keyline-font-sans); }
.shorthand-b { font: 12px/18px var(--keyline-font-mono) }
.shorthand-c { font: var(--keyline-font-size-body)/18px var(--keyline-font-sans); }
.shorthand-inherit { font: inherit; }
.ignored {
  /* font-scale-ignore */
  font-size: 11px;
  font-size: 17px /* font-scale-ignore */;
}
`;
  const out = transformCssForFontScale(input);

  assert.match(
    out,
    /font: 400 13px\/1\.5 var\(--keyline-font-sans\); font-size: calc\(13px \* var\(--keyline-font-scale, 1\)\);/,
  );
  assert.match(
    out,
    /font: 12px\/18px var\(--keyline-font-mono\); font-size: calc\(12px \* var\(--keyline-font-scale, 1\)\); line-height: calc\(18px \* var\(--keyline-font-scale, 1\)\) \}/,
  );
  assert.match(
    out,
    /font: var\(--keyline-font-size-body\)\/18px var\(--keyline-font-sans\); line-height: calc\(18px \* var\(--keyline-font-scale, 1\)\);/,
  );
  assert.match(out, /\.shorthand-inherit \{ font: inherit; \}/);
  assert.match(out, /font-size: 11px;/);
  assert.match(out, /font-size: 17px \/\* font-scale-ignore \*\/;/);
});

test("transformCssForFontScale preserves 16px iOS focus-zoom floor on mobile stylesheets", () => {
  const input = `
.mobile-input { font-size: 16px; }
.mobile-label { font-size: 13px; }
`;
  const out = transformCssForFontScale(input, { preserveMobile16pxFloor: true });
  assert.match(out, /\.mobile-input \{ font-size: max\(16px, calc\(16px \* var\(--keyline-font-scale, 1\)\)\); \}/);
  assert.match(out, /\.mobile-label \{ font-size: calc\(13px \* var\(--keyline-font-scale, 1\)\); \}/);
});

test("createFontScalePostcssPlugin transforms declarations across inlined sheets, handles shorthands, and honors ignore & mobile floor", async () => {
  const input = `
.desk { font-size: 13px; line-height: 18px; }
.shorthand { font: 400 12.5px/18px var(--keyline-font-sans) !important; }
.ignored {
  /* font-scale-ignore */
  font-size: 11px;
  font-size: 17px /* font-scale-ignore */;
  font-size: 15px; /* font-scale-ignore */
  line-height: 22px;
}
`;
  const desktopResult = await postcss([createFontScalePostcssPlugin()]).process(input, {
    from: "/repo/src/panels/styles/desk-shell.css",
  });
  assert.match(desktopResult.css, /font-size: calc\(13px \* var\(--keyline-font-scale, 1\)\);/);
  assert.match(desktopResult.css, /line-height: calc\(18px \* var\(--keyline-font-scale, 1\)\);/);
  assert.match(desktopResult.css, /font: 400 12\.5px\/18px var\(--keyline-font-sans\) !important;\s*font-size: calc\(12\.5px \* var\(--keyline-font-scale, 1\)\) !important;\s*line-height: calc\(18px \* var\(--keyline-font-scale, 1\)\) !important;/);
  assert.match(desktopResult.css, /font-size: 11px;/);
  assert.match(desktopResult.css, /font-size: 17px \/\* font-scale-ignore \*\/;/);
  assert.match(desktopResult.css, /font-size: 15px; \/\* font-scale-ignore \*\/\s*line-height: calc\(22px \* var\(--keyline-font-scale, 1\)\);/);

  const mobileResult = await postcss([createFontScalePostcssPlugin()]).process(
    ".m-input { font-size: 16px; } .m-meta { font-size: 12px; }",
    { from: "/repo/src/web/mobile/mobile-cards.css" },
  );
  assert.match(mobileResult.css, /\.m-input \{ font-size: max\(16px, calc\(16px \* var\(--keyline-font-scale, 1\)\)\); \}/);
  assert.match(mobileResult.css, /\.m-meta \{ font-size: calc\(12px \* var\(--keyline-font-scale, 1\)\); \}/);

  const webShellResult = await postcss([createFontScalePostcssPlugin()]).process(
    ".kl-web-field input { font-size: 16px; }",
    { from: "/repo/src/web/web-shell.css" },
  );
  assert.match(webShellResult.css, /\.kl-web-field input \{ font-size: max\(16px, calc\(16px \* var\(--keyline-font-scale, 1\)\)\); \}/);

  const vendorResult = await postcss([createFontScalePostcssPlugin()]).process(
    ".vendor { font-size: 14px; }",
    { from: "/repo/node_modules/some-lib/style.css" },
  );
  assert.equal(vendorResult.css, ".vendor { font-size: 14px; }");
});
