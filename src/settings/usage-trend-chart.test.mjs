import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_USAGE_RANGE_DAYS,
  buildUsageTrendTooltip,
  computeUsageTooltipPosition,
  formatUsageCost,
  formatUsageHourlyWindow,
  formatUsageShortDate,
  formatUsageTokens,
} from "./usage-trend-chart.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

test("formatUsageHourlyWindow formats local hour buckets into readable ranges", () => {
  assert.equal(formatUsageHourlyWindow("2026-12-16 00:00"), "12/16 00:00–01:00");
  assert.equal(formatUsageHourlyWindow("2026-12-16 14:00"), "12/16 14:00–15:00");
  assert.equal(formatUsageHourlyWindow("2026-12-16 23:00"), "12/16 23:00–24:00");
  assert.equal(formatUsageHourlyWindow("custom-label"), "custom-label");
});

test("formatUsageTokens, formatUsageCost, and formatUsageShortDate format values consistently", () => {
  assert.equal(formatUsageTokens(0), "0");
  assert.equal(formatUsageTokens(850), "850");
  assert.equal(formatUsageTokens(1_500), "1.5K");
  assert.equal(formatUsageTokens(44_750_000), "44.75M");
  assert.equal(formatUsageTokens(30_470_000_000), "30.47B");
  assert.equal(formatUsageCost(0), "$0.00");
  assert.equal(formatUsageCost(0.004), "<$0.01");
  assert.equal(formatUsageCost(1.25), "$1.25");
  assert.equal(formatUsageShortDate("2026-12-14"), "12/14");
});

test("buildUsageTrendTooltip builds structured metrics, emphasizes active metric, and handles empty buckets", () => {
  const peakDay = {
    key: "2026-12-14",
    tooltipLabel: "2026-12-14",
    axisLabel: "12/14",
    runs: 495,
    inputTokens: 30_430_000_000,
    outputTokens: 40_000_000,
    estimatedCostUsd: 0,
  };

  const tokenTip = buildUsageTrendTooltip(peakDay, false, "tokens");
  assert.equal(tokenTip.title, "2026-12-14");
  assert.equal(tokenTip.emptyLabel, undefined);
  assert.deepEqual(tokenTip.rows, [
    { label: "Token", value: "30.47B", emphasized: true },
    { label: "输入 / 输出", value: "入 30.43B · 出 40.00M" },
    { label: "调用次数", value: "495 次", emphasized: false },
  ]);
  assert.match(tokenTip.ariaLabel, /2026-12-14/);
  assert.match(tokenTip.ariaLabel, /30\.47B tokens/);
  assert.match(tokenTip.ariaLabel, /495 次调用/);

  const runsTip = buildUsageTrendTooltip({ ...peakDay, estimatedCostUsd: 2.5 }, false, "runs");
  assert.equal(runsTip.rows[0]?.emphasized, false);
  assert.equal(runsTip.rows[2]?.emphasized, true);
  assert.deepEqual(runsTip.rows[3], { label: "API 费用", value: "$2.50" });

  const emptyHour = {
    key: "2026-12-16 03:00",
    tooltipLabel: "2026-12-16 03:00",
    axisLabel: "03:00",
    runs: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
  };
  const emptyTip = buildUsageTrendTooltip(emptyHour, true, "tokens");
  assert.equal(emptyTip.title, "12/16 03:00–04:00");
  assert.equal(emptyTip.emptyLabel, "无调用记录");
  assert.deepEqual(emptyTip.rows, []);
  assert.equal(emptyTip.ariaLabel, "12/16 03:00–04:00：无调用记录");
});

test("computeUsageTooltipPosition centers above column, clamps inside chart edges, and flips below near top", () => {
  const bounds = { left: 0, top: 0, right: 900, bottom: 700 };
  const chartBounds = { left: 200, right: 720 };

  // Middle bar -> centered cleanly above column
  const centerPos = computeUsageTooltipPosition({
    anchor: { left: 430, top: 300, right: 490, bottom: 382, width: 60, height: 82 },
    tooltipWidth: 200,
    tooltipHeight: 80,
    bounds,
    horizontalBounds: chartBounds,
  });
  assert.deepEqual(centerPos, { x: 360, y: 212, side: "up" });

  // Leftmost bar -> clamped to chart left edge instead of protruding over sidebar
  const leftPos = computeUsageTooltipPosition({
    anchor: { left: 214, top: 300, right: 274, bottom: 382, width: 60, height: 82 },
    tooltipWidth: 200,
    tooltipHeight: 80,
    bounds,
    horizontalBounds: chartBounds,
  });
  assert.deepEqual(leftPos, { x: 200, y: 212, side: "up" });

  // Rightmost bar -> clamped to chart right edge
  const rightPos = computeUsageTooltipPosition({
    anchor: { left: 646, top: 300, right: 706, bottom: 382, width: 60, height: 82 },
    tooltipWidth: 200,
    tooltipHeight: 80,
    bounds,
    horizontalBounds: chartBounds,
  });
  assert.deepEqual(rightPos, { x: 520, y: 212, side: "up" });

  // Near top edge of viewport -> flips cleanly below the bars
  const topFlipPos = computeUsageTooltipPosition({
    anchor: { left: 430, top: 40, right: 490, bottom: 122, width: 60, height: 82 },
    tooltipWidth: 200,
    tooltipHeight: 80,
    bounds,
    horizontalBounds: chartBounds,
  });
  assert.deepEqual(topFlipPos, { x: 360, y: 130, side: "down" });

  // Narrow chart narrower than tooltip -> falls back to viewport inset clamping
  const narrowPos = computeUsageTooltipPosition({
    anchor: { left: 20, top: 300, right: 50, bottom: 382, width: 30, height: 82 },
    tooltipWidth: 220,
    tooltipHeight: 80,
    bounds: { left: 0, top: 0, right: 300, bottom: 700 },
    horizontalBounds: { left: 10, right: 180 },
  });
  assert.equal(narrowPos.x, 8);
  assert.equal(narrowPos.side, "up");
});

test("UsageTrendChart renders full-height hover columns without native title attributes and CSS rules align", async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "keyline-usage-trend-ssr-"));
  const outFile = path.join(tempDir, "UsageTrendChart.mjs");
  const externalUrlMap = new Map([
    ["react", pathToFileURL(requireFromRepo.resolve("react")).href],
    ["react/jsx-runtime", pathToFileURL(requireFromRepo.resolve("react/jsx-runtime")).href],
  ]);
  try {
    await build({
      entryPoints: [path.join(HERE, "UsageTrendChart.tsx")],
      bundle: true,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      plugins: [
        {
          name: "usage-trend-ssr-externals",
          setup(buildCtx) {
            buildCtx.onResolve({ filter: /^(?:react|react\/jsx-runtime)$/ }, (args) => ({
              path: externalUrlMap.get(args.path) ?? args.path,
              external: true,
            }));
          },
        },
      ],
      outfile: outFile,
    });
    const { UsageTrendChart } = await import(pathToFileURL(outFile).href);
    const html = renderToStaticMarkup(
      React.createElement(UsageTrendChart, {
        chartMetric: "tokens",
        isHourly: false,
        maxChartVal: 30_470_000_000,
        chartPoints: [
          {
            key: "2026-12-10",
            tooltipLabel: "2026-12-10",
            axisLabel: "12/10",
            runs: 12,
            inputTokens: 10_000_000,
            outputTokens: 2_000_000,
            estimatedCostUsd: 0,
          },
          {
            key: "2026-12-14",
            tooltipLabel: "2026-12-14",
            axisLabel: "12/14",
            runs: 495,
            inputTokens: 30_430_000_000,
            outputTokens: 40_000_000,
            estimatedCostUsd: 0,
          },
          {
            key: "2026-12-16",
            tooltipLabel: "2026-12-16",
            axisLabel: "12/16",
            runs: 0,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0,
          },
        ],
      }),
    );

    assert.match(html, /class="usage-chart-wrap"/);
    assert.match(html, /class="usage-chart-col"[^>]*aria-label="2026-12-10：12\.00M tokens/);
    assert.match(html, /class="usage-chart-col"[^>]*aria-label="2026-12-14：30\.47B tokens/);
    assert.match(html, /class="usage-chart-col is-empty-col"[^>]*aria-label="2026-12-16：无调用记录"/);
    assert.doesNotMatch(html, /\stitle="/, "should not rely on native HTML title attributes");
    assert.match(html, /峰值 30\.47B tokens/);

    const css = readFileSync(path.join(HERE, "settings.css"), "utf8");
    assert.match(css, /\.usage-chart-col\s*\{[^}]*height:\s*100%/s);
    assert.match(css, /\.usage-chart-bar\s*\{[^}]*pointer-events:\s*none/s);
    assert.match(css, /\.keyline-tooltip\.usage-chart-tooltip\[popover\]\s*\{[^}]*width:\s*max-content/s);
    assert.match(css, /\.keyline-tooltip\.usage-chart-tooltip\[popover\]:popover-open\s*\{[^}]*display:\s*block/s);
    assert.match(css, /\.keyline-tooltip\.usage-chart-tooltip:not\(\[popover\]\)\s*\{[^}]*display:\s*block/s);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("UsageAnalyticsPreferences defaults to the rolling 24-hour range", () => {
  assert.equal(DEFAULT_USAGE_RANGE_DAYS, 1);
  const src = readFileSync(path.join(HERE, "UsageBackupSettings.tsx"), "utf8");
  assert.match(src, /useState<UsageRangeDays>\(DEFAULT_USAGE_RANGE_DAYS\)/);
});
