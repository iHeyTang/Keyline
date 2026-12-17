import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  BUILTIN_THEMES,
  DEFAULT_THEME_ID,
  MANAGED_THEME_CSS_VARS,
  cloneThemeForCustomization,
  compileThemeCssVariables,
  contrastRatio,
  deriveOppositeModePalette,
  findActiveTheme,
  generateHarmoniousPaletteFromAccent,
  mixHex,
  normalizeHexColor,
  normalizeThemeSettings,
  parseImportedThemeJson,
  pickReadableForeground,
  resolveAppearance,
  serializeThemeExport,
} from "./theme-system.ts";

test("normalizeHexColor handles 3-digit, 6-digit, whitespace and invalid inputs", () => {
  assert.equal(normalizeHexColor("#FFF"), "#ffffff");
  assert.equal(normalizeHexColor("  #0aB  "), "#00aabb");
  assert.equal(normalizeHexColor("#1C1c1E"), "#1c1c1e");
  assert.equal(normalizeHexColor("ffffff"), null);
  assert.equal(normalizeHexColor("#12345"), null);
  assert.equal(normalizeHexColor("#gggggg"), null);
  assert.equal(normalizeHexColor(null), null);
});

test("WCAG contrast ratio and readable foreground selection", () => {
  assert.ok(contrastRatio("#000000", "#ffffff") > 20.9);
  assert.equal(pickReadableForeground("#111111"), "#ffffff");
  assert.equal(pickReadableForeground("#f5f5f5"), "#141518");
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080");
});

test("all built-in themes provide high-contrast light and dark palettes", () => {
  assert.ok(BUILTIN_THEMES.length >= 6);
  for (const theme of BUILTIN_THEMES) {
    for (const mode of ["light", "dark"]) {
      const palette = theme[mode];
      assert.ok(normalizeHexColor(palette.canvas), `${theme.id}.${mode}.canvas invalid`);
      assert.ok(normalizeHexColor(palette.sidebar), `${theme.id}.${mode}.sidebar invalid`);
      assert.ok(normalizeHexColor(palette.surface), `${theme.id}.${mode}.surface invalid`);
      assert.ok(normalizeHexColor(palette.textPrimary), `${theme.id}.${mode}.textPrimary invalid`);
      assert.ok(normalizeHexColor(palette.textSecondary), `${theme.id}.${mode}.textSecondary invalid`);
      const primaryRatio = contrastRatio(palette.textPrimary, palette.canvas);
      const secondaryRatio = contrastRatio(palette.textSecondary, palette.canvas);
      assert.ok(primaryRatio >= 7, `${theme.id}.${mode} primary contrast too low: ${primaryRatio}`);
      assert.ok(secondaryRatio >= 4.5, `${theme.id}.${mode} secondary contrast too low: ${secondaryRatio}`);
    }
  }
});

test("compileThemeCssVariables preserves zero-override native Classic theme and compiles full tokens for presets", () => {
  const classic = BUILTIN_THEMES.find((t) => t.id === DEFAULT_THEME_ID);
  assert.ok(classic);
  const classicLight = compileThemeCssVariables(classic, "light");
  assert.equal(classicLight.isNativeClassic, true);
  assert.deepEqual(classicLight.variables, {});
  assert.equal(classicLight.metaThemeColor, "#ffffff");

  const classicDark = compileThemeCssVariables(classic, "dark");
  assert.equal(classicDark.isNativeClassic, true);
  assert.equal(classicDark.metaThemeColor, "#1c1c1e");

  const paper = BUILTIN_THEMES.find((t) => t.id === "paper");
  assert.ok(paper);
  const paperLight = compileThemeCssVariables(paper, "light");
  assert.equal(paperLight.isNativeClassic, false);
  assert.equal(paperLight.variables["--pp-window-bg"], paper.light.canvas);
  assert.equal(paperLight.variables["--pp-sidebar-bg"], paper.light.sidebar);
  assert.equal(paperLight.variables["--dl-surface"], paper.light.canvas);
  assert.equal(paperLight.variables["--settings-canvas"], paper.light.canvas);
  assert.equal(paperLight.variables["--keyline-accent"], paper.light.accent);
  assert.equal(paperLight.pluginVariables["--keyline-surface-canvas"], paper.light.canvas);
  assert.ok(MANAGED_THEME_CSS_VARS.includes("--pp-window-bg"));
  assert.ok(MANAGED_THEME_CSS_VARS.includes("--keyline-status-success"));
});

test("smart accent generator and opposite-mode derivation preserve readability", () => {
  for (const accent of ["#7c3aed", "#0ea5e9", "#d97706", "#e11d48", "#16a34a"]) {
    const light = generateHarmoniousPaletteFromAccent(accent, "light");
    const dark = generateHarmoniousPaletteFromAccent(accent, "dark");
    assert.ok(contrastRatio(light.textPrimary, light.canvas) >= 7);
    assert.ok(contrastRatio(dark.textPrimary, dark.canvas) >= 7);

    const derivedDark = deriveOppositeModePalette(light, "dark");
    const derivedLight = deriveOppositeModePalette(dark, "light");
    assert.ok(contrastRatio(derivedDark.textPrimary, derivedDark.canvas) >= 7);
    assert.ok(contrastRatio(derivedLight.textPrimary, derivedLight.canvas) >= 7);
  }
});

test("normalizeThemeSettings sanitizes malformed payloads, resolves appearances and avoids builtin ID collisions", () => {
  assert.equal(resolveAppearance("system", true), "dark");
  assert.equal(resolveAppearance("system", false), "light");
  assert.equal(resolveAppearance("light", true), "light");
  assert.equal(resolveAppearance("dark", false), "dark");

  const normalized = normalizeThemeSettings({
    appearanceMode: "invalid-mode",
    activeThemeId: "non-existent",
    customThemes: [
      { id: "classic", name: "My Custom", light: { canvas: "#fefefe" } },
      { id: "my-dup", name: "Dup A", light: { canvas: "#fafafa" } },
      { id: "my-dup", name: "Dup B", dark: { canvas: "#111111" } },
      { name: "   " },
    ],
  });

  assert.equal(normalized.appearanceMode, "system");
  assert.equal(normalized.activeThemeId, DEFAULT_THEME_ID);
  assert.equal(normalized.customThemes.length, 3);
  assert.notEqual(normalized.customThemes[0].id, "classic");
  assert.notEqual(normalized.customThemes[1].id, normalized.customThemes[2].id);
  assert.equal(findActiveTheme(normalized).id, DEFAULT_THEME_ID);
});

test("theme JSON export & import roundtrip, renaming conflicts and rejecting bad input", () => {
  const nord = BUILTIN_THEMES.find((t) => t.id === "nord");
  assert.ok(nord);
  const custom = cloneThemeForCustomization(nord, BUILTIN_THEMES, "午夜海风");
  const json = serializeThemeExport(custom);

  const imported = parseImportedThemeJson(json, [...BUILTIN_THEMES, custom]);
  assert.equal(imported.ok, true);
  if (imported.ok) {
    assert.notEqual(imported.theme.id, custom.id);
    assert.equal(imported.theme.name, "午夜海风 (2)");
    assert.equal(imported.theme.light.canvas, nord.light.canvas);
    assert.equal(imported.theme.dark.canvas, nord.dark.canvas);
    assert.equal(imported.theme.builtin, false);
  }

  // Single-mode import auto-derives the missing mode
  const singleMode = parseImportedThemeJson(
    JSON.stringify({
      name: "纯浅色导入",
      light: {
        canvas: "#fffdf7",
        sidebar: "#f3efe4",
        surface: "#eae4d4",
        textPrimary: "#231f1a",
        textSecondary: "#686055",
        accent: "#b45309",
      },
    }),
    BUILTIN_THEMES,
  );
  assert.equal(singleMode.ok, true);
  if (singleMode.ok) {
    assert.ok(contrastRatio(singleMode.theme.dark.textPrimary, singleMode.theme.dark.canvas) >= 7);
  }

  assert.equal(parseImportedThemeJson("{bad json", BUILTIN_THEMES).ok, false);
  assert.equal(parseImportedThemeJson("{}", BUILTIN_THEMES).ok, false);
});

test("cloneThemeForCustomization never stacks repeated suffixes on chained clones", () => {
  const classic = BUILTIN_THEMES[0];
  const first = cloneThemeForCustomization(classic, BUILTIN_THEMES);
  assert.equal(first.name, "经典原生 · 自定义");

  const second = cloneThemeForCustomization(first, [...BUILTIN_THEMES, first]);
  assert.equal(second.name, "经典原生 · 自定义 2");

  const third = cloneThemeForCustomization(
    { ...second, name: "经典原生 副本 副本" },
    [...BUILTIN_THEMES, first, second],
  );
  assert.equal(third.name, "经典原生 · 自定义 3");
});

test("all prefers-color-scheme: dark CSS rules respect explicit data-keyline-appearance overrides", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const walkCss = (dir, out = []) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walkCss(full, out);
      else if (full.endsWith(".css")) out.push(full);
    }
    return out;
  };

  const cssFiles = [
    ...walkCss(join(repoRoot, "src")),
    ...walkCss(join(repoRoot, "packages/ui")),
  ];

  const violations = [];
  for (const file of cssFiles) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (!/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/.test(lines[i])) continue;
      let depth = 0;
      let j = i;
      let block = "";
      for (; j < lines.length; j += 1) {
        block += `${lines[j]}\n`;
        for (const ch of lines[j]) {
          if (ch === "{") depth += 1;
          else if (ch === "}") depth -= 1;
        }
        if (depth === 0 && j > i) break;
      }
      const after = lines.slice(j + 1, j + 10).join("\n");
      const hasGuard = block.includes("data-keyline-appearance");
      const hasExplicitDark = after.includes('data-keyline-appearance="dark"');
      if (!hasGuard || !hasExplicitDark) {
        violations.push(`${file.replace(`${repoRoot}/`, "")}:${i + 1}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found dark-mode CSS blocks that ignore data-keyline-appearance: ${violations.join(", ")}`,
  );
});
