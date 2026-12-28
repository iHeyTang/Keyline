import assert from "node:assert/strict";
import test from "node:test";
import {
  channelShortLabel,
  deriveInstallStageLabel,
  extractLatestActivityLine,
  formatElapsedClock,
  formatInstallDuration,
  shortenHomePath,
} from "./runtime-install-presentation.ts";

test("shortenHomePath collapses macOS, Linux, and Windows home directories to ~", () => {
  assert.equal(
    shortenHomePath("/Users/zhangdehui/.nvm/versions/node/v22.21.1/bin/codex"),
    "~/.nvm/versions/node/v22.21.1/bin/codex",
  );
  assert.equal(shortenHomePath("/home/alice/.local/bin/claude"), "~/.local/bin/claude");
  assert.equal(
    shortenHomePath("C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd"),
    "~\\AppData\\Roaming\\npm\\codex.cmd",
  );
  assert.equal(
    shortenHomePath("D:/Users/bob/.local/bin/claude.exe"),
    "~/.local/bin/claude.exe",
  );
  assert.equal(
    shortenHomePath("C:\\Program Files\\nodejs\\node.exe"),
    "C:\\Program Files\\nodejs\\node.exe",
  );
  assert.equal(shortenHomePath("/opt/homebrew/bin/gemini"), "/opt/homebrew/bin/gemini");
  assert.equal(shortenHomePath(""), "");
});

test("formatInstallDuration and formatElapsedClock render clean Chinese durations and mm:ss clocks", () => {
  assert.equal(formatInstallDuration(400), "< 1 秒");
  assert.equal(formatInstallDuration(14_200), "14 秒");
  assert.equal(formatInstallDuration(60_000), "1 分钟");
  assert.equal(formatInstallDuration(68_000), "1 分 08 秒");

  assert.equal(formatElapsedClock(0), "00:00");
  assert.equal(formatElapsedClock(9_400), "00:09");
  assert.equal(formatElapsedClock(75_000), "01:15");
});

test("extractLatestActivityLine skips leading command line once real output arrives", () => {
  assert.equal(
    extractLatestActivityLine(["$ npm install -g @openai/codex@latest"]),
    "$ npm install -g @openai/codex@latest",
  );
  assert.equal(
    extractLatestActivityLine([
      "$ npm install -g @openai/codex@latest",
      "added 2 packages in 1m",
    ]),
    "added 2 packages in 1m",
  );
});

test("deriveInstallStageLabel produces stage-aware Chinese copy for running jobs", () => {
  assert.equal(channelShortLabel("script"), "官方脚本");
  assert.equal(channelShortLabel("pypi"), "uv / pip");

  assert.match(
    deriveInstallStageLabel({
      action: "upgrade",
      manager: "npm",
      status: "running",
      logs: ["$ npm install -g @openai/codex@latest"],
    }),
    /npm.*最新/,
  );

  assert.match(
    deriveInstallStageLabel({
      action: "upgrade",
      manager: "npm",
      status: "running",
      logs: ["$ npm install -g @openai/codex@latest", "added 2 packages in 1m"],
    }),
    /校验/,
  );

  assert.match(
    deriveInstallStageLabel({
      action: "install",
      manager: "homebrew",
      status: "running",
      logs: ["$ brew install gemini-cli", "==> Pouring gemini-cli--1.0.0.arm64_sonoma.bottle.tar.gz"],
    }),
    /下载/,
  );
});
