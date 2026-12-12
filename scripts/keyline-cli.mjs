#!/usr/bin/env node
/**
 * Keyline Local CLI — invokes Keyline via keyline:// deep links.
 *
 * Usage:
 *   node scripts/keyline-cli.mjs task "帮我检查生产日志" [--title "..."] [--project "<id>"]
 *   node scripts/keyline-cli.mjs run <playbook-slug> [--tool <slug>] [--param key=value]
 *   node scripts/keyline-cli.mjs open [tasks|chat|inbox|partners|automations|tools|settings] [--settings-page usage|backup]
 *
 * Options:
 *   --print-url   Print the constructed keyline:// URL instead of opening it.
 */

import { spawnSync } from "node:child_process";

export function buildKeylineDeepLink(argv) {
  const args = [...argv];
  let printOnly = false;
  const positional = [];
  const flags = new Map();
  const params = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--print-url") {
      printOnly = true;
    } else if (token === "--param" && i + 1 < args.length) {
      params.push(args[++i]);
    } else if (token.startsWith("--") && i + 1 < args.length) {
      flags.set(token.slice(2), args[++i]);
    } else {
      positional.push(token);
    }
  }

  const command = (positional[0] || "open").toLowerCase();
  const query = new URLSearchParams();

  if (command === "task") {
    const text = positional.slice(1).join(" ").trim() || flags.get("text") || "";
    if (!text) {
      throw new Error('请提供任务内容，例如：keyline task "整理本周接口变更"');
    }
    query.set("text", text);
    if (flags.get("title")) query.set("title", flags.get("title"));
    if (flags.get("project")) query.set("project", flags.get("project"));
    if (flags.get("agent")) query.set("agent", flags.get("agent"));
    return { url: `keyline://task?${query.toString()}`, printOnly };
  }

  if (command === "run") {
    const slug = positional[1]?.trim() || flags.get("playbook") || "";
    const tool = flags.get("tool") || "";
    if (!slug && !tool) {
      throw new Error("请提供要运行的流程 slug 或 --tool <slug>，例如：keyline run daily-brief");
    }
    if (slug) query.set("playbook", slug.replace(/^\/+/, ""));
    if (tool) query.set("tool", tool);
    if (flags.get("text")) query.set("text", flags.get("text"));
    if (flags.get("project")) query.set("project", flags.get("project"));
    for (const entry of params) {
      const idx = entry.indexOf("=");
      if (idx > 0) {
        query.set(`param_${entry.slice(0, idx).trim()}`, entry.slice(idx + 1));
      }
    }
    return { url: `keyline://run?${query.toString()}`, printOnly };
  }

  if (command === "open") {
    const section = positional[1]?.trim() || flags.get("section") || "tasks";
    query.set("section", section);
    if (flags.get("settings-page")) query.set("settingsPage", flags.get("settings-page"));
    if (flags.get("task-id")) query.set("taskId", flags.get("task-id"));
    return { url: `keyline://open?${query.toString()}`, printOnly };
  }

  throw new Error(`未知子命令：${command}。支持：task | run | open`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { url, printOnly } = buildKeylineDeepLink(process.argv.slice(2));
    if (printOnly) {
      process.stdout.write(`${url}\n`);
      process.exit(0);
    }
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const openArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const res = spawnSync(opener, openArgs, { stdio: "inherit" });
    process.exit(res.status ?? 0);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
