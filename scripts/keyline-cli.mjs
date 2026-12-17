#!/usr/bin/env node
/**
 * Keyline Local CLI — bidirectional bridge (when Keyline is running) + keyline:// deep-link fallback.
 *
 * Usage:
 *   node scripts/keyline-cli.mjs status [--json]
 *   node scripts/keyline-cli.mjs task "帮我检查生产日志" [--title "..."] [--project "<id>"] [--json]
 *   node scripts/keyline-cli.mjs tool run <slug> [--param key=value] [--json]
 *   node scripts/keyline-cli.mjs backup [--out <file.keyline-backup>] [--passphrase "..."]
 *   node scripts/keyline-cli.mjs diagnostics [--out <file.zip>]
 *   node scripts/keyline-cli.mjs audit [--limit 20] [--json]
 *   node scripts/keyline-cli.mjs rpc <method> [--args '{"..."}'] [--json]
 *   node scripts/keyline-cli.mjs wake <watchId> [--payload '{"..."}'] [--json]
 *   node scripts/keyline-cli.mjs run <playbook-slug> [--tool <slug>] [--param key=value]
 *   node scripts/keyline-cli.mjs open [tasks|chat|inbox|partners|automations|tools|settings] [--settings-page usage|backup]
 *
 * Options:
 *   --print-url       Print the constructed keyline:// URL instead of opening it.
 *   --bridge <path>   Explicit path to cli-bridge.json (or set KEYLINE_CLI_BRIDGE_FILE).
 *   --json            Emit machine-readable JSON to stdout.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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
    } else if (token === "--json" || token === "--wait") {
      flags.set(token.slice(2), "true");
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

  throw new Error(`未知子命令：${command}。支持：status | task | tool | backup | diagnostics | audit | rpc | run | open`);
}

export function candidateCliBridgePaths(explicitPath) {
  const paths = [];
  if (explicitPath) paths.push(explicitPath);
  if (process.env.KEYLINE_CLI_BRIDGE_FILE) paths.push(process.env.KEYLINE_CLI_BRIDGE_FILE);
  const home = os.homedir();
  if (process.platform === "darwin") {
    paths.push(
      path.join(home, "Library", "Application Support", "dev.keyline.launcher.dev", "agent", "cli-bridge.json"),
      path.join(home, "Library", "Application Support", "dev.keyline.launcher", "agent", "cli-bridge.json"),
      path.join(home, "Library", "Application Support", "com.keyline.desktop.dev", "agent", "cli-bridge.json"),
      path.join(home, "Library", "Application Support", "com.keyline.desktop", "agent", "cli-bridge.json"),
      path.join(home, "Library", "Application Support", "Keyline", "agent", "cli-bridge.json"),
    );
  } else if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    paths.push(
      path.join(appData, "dev.keyline.launcher.dev", "agent", "cli-bridge.json"),
      path.join(appData, "dev.keyline.launcher", "agent", "cli-bridge.json"),
      path.join(appData, "com.keyline.desktop.dev", "agent", "cli-bridge.json"),
      path.join(appData, "com.keyline.desktop", "agent", "cli-bridge.json"),
      path.join(appData, "Keyline", "agent", "cli-bridge.json"),
    );
  } else {
    paths.push(path.join(home, ".local", "share", "keyline", "agent", "cli-bridge.json"));
  }
  return paths;
}

export function discoverCliBridge(explicitPath) {
  for (const filePath of candidateCliBridgePaths(explicitPath)) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed.port === "number" && parsed.port > 0 && typeof parsed.token === "string") {
        return { ...parsed, manifestPath: filePath };
      }
    } catch {
      // Ignore malformed or stale bridge manifests
    }
  }
  return null;
}

export async function callCliBridge(bridge, endpoint, body) {
  const url = `http://${bridge.host || "127.0.0.1"}:${bridge.port}${endpoint}`;
  const resp = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
  if (!resp.ok || payload?.ok === false) {
    throw new Error(payload?.error || `Keyline CLI bridge error (HTTP ${resp.status})`);
  }
  return payload;
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = new Map();
  const params = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--print-url" || token === "--json" || token === "--wait") {
      flags.set(token.slice(2), "true");
    } else if (token === "--param" && i + 1 < argv.length) {
      const raw = argv[++i];
      const idx = raw.indexOf("=");
      if (idx > 0) params[raw.slice(0, idx).trim()] = raw.slice(idx + 1);
    } else if (token.startsWith("--") && i + 1 < argv.length) {
      flags.set(token.slice(2), argv[++i]);
    } else {
      positional.push(token);
    }
  }
  return { positional, flags, params };
}

export async function runKeylineCli(argv) {
  const { positional, flags, params } = parseCliArgs(argv);
  const cmd = (positional[0] || "open").toLowerCase();
  const asJson = flags.get("json") === "true";
  const bridge = discoverCliBridge(flags.get("bridge"));

  const requireBridge = () => {
    if (!bridge) {
      throw new Error("未检测到正在运行的 Keyline 本地桥接服务（cli-bridge.json）。请先启动 Keyline，或改用 --print-url 生成 keyline:// 链接。");
    }
    return bridge;
  };

  if (cmd === "status") {
    const res = await callCliBridge(requireBridge(), "/health");
    return { output: asJson ? JSON.stringify(res, null, 2) : `Keyline v${res.version} 运行中 (PID ${res.pid}, uptime ${Math.round((res.uptimeMs || 0) / 1000)}s)`, data: res };
  }

  if (cmd === "rpc") {
    const method = positional[1]?.trim();
    if (!method) throw new Error("用法：keyline rpc <method> [--args '{\"...\"}']");
    const parsedArgs = flags.get("args") ? JSON.parse(flags.get("args")) : {};
    const res = await callCliBridge(requireBridge(), "/rpc", { method, args: parsedArgs });
    return { output: JSON.stringify(res.result, null, 2), data: res.result };
  }

  if (cmd === "tool" && (positional[1] || "").toLowerCase() === "run") {
    const slug = positional[2]?.trim();
    if (!slug) throw new Error("用法：keyline tool run <slug> [--param key=value]");
    const res = await callCliBridge(requireBridge(), "/rpc", {
      method: "tool_run",
      args: { toolId: slug, input: params },
    });
    return { output: JSON.stringify(res.result, null, 2), data: res.result };
  }

  if (cmd === "backup") {
    const res = await callCliBridge(requireBridge(), "/rpc", {
      method: "workspace_backup_export_v2",
      args: {
        includeToolData: true,
        ...(flags.get("passphrase") ? { passphrase: flags.get("passphrase") } : {}),
      },
    });
    const outPath = flags.get("out") || path.resolve(process.cwd(), res.result.filename);
    fs.writeFileSync(outPath, Buffer.from(res.result.base64, "base64"));
    const summary = { path: outPath, sizeBytes: res.result.sizeBytes, counts: res.result.manifest?.counts };
    return { output: asJson ? JSON.stringify(summary, null, 2) : `已导出完整工作区备份：${outPath} (${res.result.sizeBytes} bytes)`, data: summary };
  }

  if (cmd === "diagnostics") {
    const res = await callCliBridge(requireBridge(), "/rpc", {
      method: "app_diagnostics_export",
      args: {},
    });
    const outPath = flags.get("out") || res.result.path;
    if (flags.get("out")) {
      fs.writeFileSync(outPath, Buffer.from(res.result.base64, "base64"));
    }
    const summary = { path: outPath, sizeBytes: res.result.sizeBytes, counts: res.result.counts };
    return { output: asJson ? JSON.stringify(summary, null, 2) : `已导出脱敏诊断包：${outPath} (${res.result.sizeBytes} bytes)`, data: summary };
  }

  if (cmd === "audit") {
    const limit = Number(flags.get("limit")) || 20;
    const res = await callCliBridge(requireBridge(), "/rpc", {
      method: "audit_trail_list",
      args: { limit },
    });
    return { output: JSON.stringify(res.result, null, 2), data: res.result };
  }

  if (cmd === "wake") {
    const watchId = positional[1]?.trim() || flags.get("watch") || "";
    const token = flags.get("token") || "";
    if (!watchId && !token) {
      throw new Error('请提供要唤醒的监听 ID 或令牌，例如：keyline wake aw_xxxx --payload \'{"approved":true}\'');
    }
    let payload;
    const rawPayload = flags.get("payload");
    if (rawPayload !== undefined) {
      try {
        payload = JSON.parse(rawPayload);
      } catch {
        payload = rawPayload;
      }
    }
    const res = await callCliBridge(requireBridge(), "/rpc", {
      method: "wakeup_watch_signal",
      args: {
        ...(watchId ? { watchId } : {}),
        ...(token ? { token } : {}),
        ...(payload !== undefined ? { payload } : {}),
      },
    });
    return {
      output: asJson ? JSON.stringify(res.result, null, 2) : (res.result?.ok ? `已触发异步唤醒：${res.result.watch?.label || watchId || "ok"}` : `触发失败：${res.result?.error || "未知错误"}`),
      data: res.result,
    };
  }

  if (cmd === "task" && bridge && flags.get("print-url") !== "true") {
    const text = positional.slice(1).join(" ").trim() || flags.get("text") || "";
    if (!text) throw new Error('请提供任务内容，例如：keyline task "整理本周接口变更"');
    const res = await callCliBridge(bridge, "/rpc", {
      method: "matter_create",
      args: {
        title: flags.get("title") || text.slice(0, 60),
        text,
        ...(flags.get("project") ? { projectId: flags.get("project") } : {}),
        ...(flags.get("agent") ? { assigneeAgentId: flags.get("agent") } : {}),
      },
    });
    return { output: asJson ? JSON.stringify(res.result, null, 2) : `已通过本地桥接派发任务：${res.result?.id || "ok"}`, data: res.result };
  }

  // Fallback: keyline:// deep link
  const { url, printOnly } = buildKeylineDeepLink(argv);
  if (printOnly) {
    return { output: url, data: { url } };
  }
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const openArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const res = spawnSync(opener, openArgs, { stdio: "inherit" });
  if ((res.status ?? 0) !== 0) {
    throw new Error(`无法拉起 Keyline 深度链接：${url}`);
  }
  return { output: url, data: { url } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runKeylineCli(process.argv.slice(2))
    .then(({ output }) => {
      if (output) process.stdout.write(`${output}\n`);
      process.exit(0);
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
