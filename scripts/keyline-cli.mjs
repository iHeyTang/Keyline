#!/usr/bin/env node
/**
 * Keyline Local CLI — bidirectional bridge (when Keyline is running) + keyline:// deep-link fallback.
 *
 * Usage:
 *   node scripts/keyline-cli.mjs status [--json]
 *   node scripts/keyline-cli.mjs task "帮我检查生产日志" [--title "..."] [--project "<id>"] [--json]
 *   node scripts/keyline-cli.mjs plugin list [--json]
 *   node scripts/keyline-cli.mjs plugin inspect <file.kplugin|dir> [--json]
 *   node scripts/keyline-cli.mjs plugin install <file.kplugin|dir> [--disable] [--json]
 *   node scripts/keyline-cli.mjs plugin enable <slug> [--json]
 *   node scripts/keyline-cli.mjs plugin disable <slug> [--json]
 *   node scripts/keyline-cli.mjs plugin uninstall <slug> [--purge-data] [--json]
 *   node scripts/keyline-cli.mjs tool list [--json]
 *   node scripts/keyline-cli.mjs tool inspect <file.ktool|dir> [--json]
 *   node scripts/keyline-cli.mjs tool install <file.ktool|dir> [--json]
 *   node scripts/keyline-cli.mjs tool run <slug> [--param key=value] [--json]
 *   node scripts/keyline-cli.mjs pack inspect <file.kpack> [--slug <slug>] [--json]
 *   node scripts/keyline-cli.mjs pack install <file.kpack> [--slug <slug>] [--conflict overwrite|skip|rename_copy] [--json]
 *   node scripts/keyline-cli.mjs backup [--out <file.keyline-backup>] [--passphrase "..."]
 *   node scripts/keyline-cli.mjs diagnostics [--out <file.zip>]
 *   node scripts/keyline-cli.mjs audit [--limit 20] [--json]
 *   node scripts/keyline-cli.mjs rpc <method> [--args '{"..."}'] [--json]
 *   node scripts/keyline-cli.mjs cloud status [--json]
 *   node scripts/keyline-cli.mjs cloud pair-code [--json]
 *   node scripts/keyline-cli.mjs cloud login --code <HANDOFF_CODE> [--server <URL>] [--json]
 *   node scripts/keyline-cli.mjs cloud login --email <EMAIL> [--code <OTP>] [--server <URL>] [--json]
 *   node scripts/keyline-cli.mjs cloud logout [--json]
 *   node scripts/keyline-cli.mjs wake <watchId> [--payload '{"..."}'] [--json]
 *   node scripts/keyline-cli.mjs run <playbook-slug> [--tool <slug>] [--param key=value]
 *   node scripts/keyline-cli.mjs open [tasks|chat|inbox|partners|automations|tools|settings] [--settings-page usage|backup]
 *
 * Options:
 *   --print-url       Print the constructed keyline:// URL instead of opening it.
 *   --bridge <path>   Explicit path to cli-bridge.json (or set KEYLINE_CLI_BRIDGE_FILE).
 *   --json            Emit machine-readable JSON to stdout.
 */

import { pathToFileURL } from "node:url";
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

  throw new Error(`未知子命令：${command}。支持：status | task | plugin | tool | pack | backup | diagnostics | audit | rpc | wake | run | open`);
}

export function candidateCliBridgePaths(explicitPath) {
  const paths = [];
  if (explicitPath) paths.push(explicitPath);
  if (process.env.KEYLINE_CLI_BRIDGE_FILE) paths.push(process.env.KEYLINE_CLI_BRIDGE_FILE);
  if (process.env.KEYLINE_DATA_DIR) {
    paths.push(path.join(path.resolve(process.env.KEYLINE_DATA_DIR), "cli-bridge.json"));
  }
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
    signal: AbortSignal.timeout(60_000),
  });
  const payload = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
  if (!resp.ok || payload?.ok === false) {
    throw new Error(payload?.error || `Keyline CLI bridge error (HTTP ${resp.status})`);
  }
  return payload;
}

const CLI_BOOLEAN_FLAGS = new Set([
  "--print-url",
  "--json",
  "--wait",
  "--disable",
  "--enable",
  "--purge-data",
]);

function resolveLocalCliPath(rawPath) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function formatContributionCounts(summary) {
  if (!summary || typeof summary !== "object") return "无";
  const labels = [
    ["connectors", "连接器"],
    ["accounts", "账号"],
    ["skills", "配套技能"],
    ["actions", "动作"],
    ["resources", "资源"],
    ["eventSources", "事件源"],
    ["webApps", "网页应用"],
    ["workspaceHooks", "工作区钩子"],
    ["workspaceDiff", "Diff提供者"],
    ["workspacePanels", "面板"],
    ["contextActions", "上下文动作"],
    ["statusBadges", "状态徽章"],
    ["projectSettings", "项目配置"],
    ["executionBackends", "执行后端"],
    ["agentTools", "Agent工具"],
    ["microTools", "小工具"],
  ];
  const parts = [];
  for (const [key, label] of labels) {
    const count = Number(summary[key] || 0);
    if (count > 0) parts.push(`${label}×${count}`);
  }
  return parts.length > 0 ? parts.join("、") : "基础能力";
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = new Map();
  const params = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (CLI_BOOLEAN_FLAGS.has(token)) {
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

  if (cmd === "cloud") {
    const sub = (positional[1] || "status").toLowerCase();
    if (sub === "status") {
      const res = await callCliBridge(requireBridge(), "/rpc", { method: "cloud_status_get", args: {} });
      const s = res.result || {};
      const summary = s.signedIn
        ? `已登录 Keyline 云：${s.user?.email || s.user?.id || "?"} | 设备：${s.deviceName} (${s.deviceId}) | 状态：${s.wsStatus} | 服务器：${s.serverUrl}`
        : `未登录 Keyline 云 | 设备：${s.deviceName || "?"} (${s.deviceId || "?"}) | 服务器：${s.serverUrl || "?"}`;
      return { output: asJson ? JSON.stringify(s, null, 2) : summary, data: s };
    }
    if (sub === "pair-code" || sub === "handoff") {
      const res = await callCliBridge(requireBridge(), "/rpc", { method: "cloud_auth_handoff_create", args: {} });
      const r = res.result || {};
      const lines = [
        `一次性无头配对口令：${r.code}`,
        `有效期：${r.expiresInSeconds || 300} 秒（服务器：${r.serverUrl || ""}）`,
        `可在目标服务器执行：keyline cloud login --code ${r.code}${r.serverUrl ? ` --server ${r.serverUrl}` : ""}`,
      ];
      return { output: asJson ? JSON.stringify(r, null, 2) : lines.join("\n"), data: r };
    }
    if (sub === "login") {
      const serverUrl = flags.get("server")?.trim() || undefined;
      const email = flags.get("email")?.trim() || undefined;
      const code = flags.get("code")?.trim() || positional[2]?.trim() || undefined;
      if (email && !code) {
        const res = await callCliBridge(requireBridge(), "/rpc", {
          method: "cloud_auth_send_code",
          args: {
            email,
            ...(flags.get("invite")?.trim() ? { inviteCode: flags.get("invite").trim() } : {}),
            ...(serverUrl ? { serverUrl } : {}),
          },
        });
        const r = res.result || {};
        const msg = r.sent
          ? `验证码已发送至 ${email}，请运行：keyline cloud login --email ${email} --code <6位验证码>${serverUrl ? ` --server ${serverUrl}` : ""}`
          : (r.message || "发送验证码失败，可能需要图形验证或邀请码。");
        return { output: asJson ? JSON.stringify(r, null, 2) : msg, data: r };
      }
      if (email && code) {
        const res = await callCliBridge(requireBridge(), "/rpc", {
          method: "cloud_auth_verify_code",
          args: {
            email,
            code,
            ...(flags.get("invite")?.trim() ? { inviteCode: flags.get("invite").trim() } : {}),
            ...(serverUrl ? { serverUrl } : {}),
          },
        });
        const s = res.result || {};
        return {
          output: asJson ? JSON.stringify(s, null, 2) : `登录成功：${s.user?.email || email} (${s.deviceName || s.deviceId})`,
          data: s,
        };
      }
      if (code) {
        const res = await callCliBridge(requireBridge(), "/rpc", {
          method: "cloud_auth_handoff_redeem",
          args: {
            code,
            ...(serverUrl ? { serverUrl } : {}),
          },
        });
        const s = res.result || {};
        return {
          output: asJson ? JSON.stringify(s, null, 2) : `配对登录成功：${s.user?.email || s.user?.id || "ok"} (${s.deviceName || s.deviceId})`,
          data: s,
        };
      }
      throw new Error("用法：keyline cloud login --code <配对口令> [--server <URL>] 或 --email <邮箱> [--code <6位验证码>]");
    }
    if (sub === "logout") {
      const res = await callCliBridge(requireBridge(), "/rpc", { method: "cloud_auth_logout", args: {} });
      return { output: asJson ? JSON.stringify(res.result, null, 2) : "已退出 Keyline 云登录。", data: res.result };
    }
    throw new Error(`未知 cloud 子命令：${sub}。支持：status | pair-code | login | logout`);
  }

  if (cmd === "plugin") {
    const sub = (positional[1] || "list").toLowerCase();
    if (sub === "list") {
      const res = await callCliBridge(requireBridge(), "/rpc", { method: "plugins_list", args: {} });
      const plugins = Array.isArray(res.result) ? res.result : [];
      const lines = plugins.length === 0
        ? ["当前未安装任何插件。"]
        : plugins.map((p) => {
            const state = p.enabled ? (p.running ? "enabled/running" : "enabled") : "disabled";
            const name = p.manifest?.name || p.slug;
            const version = p.manifest?.version || "?";
            const risk = p.manifest?.riskLevel === "elevated" ? " [elevated]" : "";
            return `[${state}] ${p.slug} v${version}${risk} — ${name}`;
          });
      return { output: asJson ? JSON.stringify(plugins, null, 2) : lines.join("\n"), data: plugins };
    }
    if (sub === "inspect" || sub === "install") {
      const rawTarget = positional[2]?.trim() || flags.get("path") || "";
      if (!rawTarget) {
        throw new Error(`用法：keyline plugin ${sub} <file.kplugin|dir>${sub === "install" ? " [--disable]" : ""} [--json]`);
      }
      const targetPath = resolveLocalCliPath(rawTarget);
      if (!fs.existsSync(targetPath)) {
        throw new Error(`找不到指定的插件路径：${targetPath}`);
      }
      const isDir = fs.statSync(targetPath).isDirectory();
      const sourceArgs = isDir ? { directoryPath: targetPath } : { archivePath: targetPath };
      if (sub === "inspect") {
        const res = await callCliBridge(requireBridge(), "/rpc", {
          method: "plugin_inspect",
          args: sourceArgs,
        });
        const p = res.result;
        const summary = [
          `插件：${p.name} (${p.slug} v${p.version})${p.isUpgrade ? ` [升级自 v${p.existingVersion || "?"}]` : ""}`,
          `风险等级：${p.riskLevel} | 权限：${(p.permissions || []).join(", ") || "无"}`,
          `能力：${formatContributionCounts(p.contributionSummary)} | 校验：${p.checksumVerified ? "SHA-256 通过" : "未含校验和"}`,
        ].join("\n");
        return { output: asJson ? JSON.stringify(p, null, 2) : summary, data: p };
      }
      const enable = flags.get("disable") !== "true";
      const res = await callCliBridge(requireBridge(), "/rpc", {
        method: "plugin_import",
        args: { ...sourceArgs, enable },
      });
      const saved = res.result;
      const summary = `已安装插件：${saved.manifest?.name || saved.slug} (${saved.slug} v${saved.manifest?.version || "?"}) [${saved.enabled ? "已启用" : "已禁用"}]${saved.checksumVerified ? " (SHA-256 校验通过)" : ""}`;
      return { output: asJson ? JSON.stringify(saved, null, 2) : summary, data: saved };
    }
    if (sub === "enable" || sub === "disable") {
      const slug = positional[2]?.trim();
      if (!slug) throw new Error(`用法：keyline plugin ${sub} <slug> [--json]`);
      const enabled = sub === "enable";
      const res = await callCliBridge(requireBridge(), "/rpc", {
        method: "plugin_toggle",
        args: { slug, enabled },
      });
      const updated = res.result;
      return {
        output: asJson ? JSON.stringify(updated, null, 2) : `已${enabled ? "启用" : "停用"}插件：${updated.slug} (v${updated.manifest?.version || "?"})`,
        data: updated,
      };
    }
    if (sub === "uninstall" || sub === "remove") {
      const slug = positional[2]?.trim();
      if (!slug) throw new Error("用法：keyline plugin uninstall <slug> [--purge-data] [--json]");
      const purgeData = flags.get("purge-data") === "true";
      const res = await callCliBridge(requireBridge(), "/rpc", {
        method: "plugin_uninstall",
        args: { slug, purgeData },
      });
      return {
        output: asJson ? JSON.stringify(res.result, null, 2) : `已卸载插件：${slug}${purgeData ? "（并清空托管数据）" : ""}`,
        data: res.result,
      };
    }
    throw new Error(`未知 plugin 子命令：${sub}。支持：list | inspect | install | enable | disable | uninstall`);
  }

  if (cmd === "tool") {
    const sub = (positional[1] || "list").toLowerCase();
    if (sub === "list") {
      const res = await callCliBridge(requireBridge(), "/rpc", { method: "tools_list", args: {} });
      const tools = Array.isArray(res.result) ? res.result : [];
      const lines = tools.length === 0
        ? ["当前未安装任何小工具。"]
        : tools.map((t) => `[${t.enabled ? "enabled" : "disabled"}] ${t.slug} v${t.version || "?"} (${t.sourceKind || "custom"}) — ${t.title}`);
      return { output: asJson ? JSON.stringify(tools, null, 2) : lines.join("\n"), data: tools };
    }
    if (sub === "inspect" || sub === "install") {
      const rawTarget = positional[2]?.trim() || flags.get("path") || "";
      if (!rawTarget) {
        throw new Error(`用法：keyline tool ${sub} <file.ktool|dir> [--json]`);
      }
      const targetPath = resolveLocalCliPath(rawTarget);
      if (!fs.existsSync(targetPath)) {
        throw new Error(`找不到指定的小工具路径：${targetPath}`);
      }
      const isDir = fs.statSync(targetPath).isDirectory();
      if (sub === "inspect") {
        const res = await callCliBridge(requireBridge(), "/rpc", {
          method: "tool_inspect_import",
          args: isDir ? { sourceDir: targetPath } : { archivePath: targetPath },
        });
        const p = res.result;
        const summary = [
          `小工具：${p.title} (${p.slug} v${p.version})${p.isUpgrade ? ` [升级自 v${p.existingVersion || "?"}]` : ""}`,
          `风险等级：${p.riskLevel} | 权限：${(p.permissions || []).join(", ") || "标准沙盒"} | 校验：${p.checksumVerified ? "SHA-256 通过" : "未含校验和"}`,
        ].join("\n");
        return { output: asJson ? JSON.stringify(p, null, 2) : summary, data: p };
      }
      const res = await callCliBridge(requireBridge(), "/rpc", {
        method: isDir ? "tool_import_package" : "tool_import_ktool",
        args: isDir ? { sourceDir: targetPath } : { archivePath: targetPath },
      });
      const saved = res.result;
      return {
        output: asJson ? JSON.stringify(saved, null, 2) : `已安装小工具：${saved.title} (${saved.slug} v${saved.version || "?"})`,
        data: saved,
      };
    }
    if (sub === "run") {
      const slug = positional[2]?.trim();
      if (!slug) throw new Error("用法：keyline tool run <slug> [--param key=value]");
      const res = await callCliBridge(requireBridge(), "/rpc", {
        method: "tool_run",
        args: { toolId: slug, input: params },
      });
      return { output: JSON.stringify(res.result, null, 2), data: res.result };
    }
    throw new Error(`未知 tool 子命令：${sub}。支持：list | inspect | install | run`);
  }

  if (cmd === "pack") {
    const sub = (positional[1] || "").toLowerCase();
    if (sub === "inspect" || sub === "install") {
      const rawTarget = positional[2]?.trim() || flags.get("path") || "";
      const cloudSlug = flags.get("slug")?.trim() || "";
      if (!rawTarget && !cloudSlug) {
        throw new Error(`用法：keyline pack ${sub} <file.kpack> [--slug <slug>]${sub === "install" ? " [--conflict overwrite|skip|rename_copy]" : ""} [--json]`);
      }
      let sourceArgs;
      if (rawTarget) {
        const targetPath = resolveLocalCliPath(rawTarget);
        if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
          throw new Error(`找不到指定的 .kpack 文件：${targetPath}`);
        }
        sourceArgs = { archivePath: targetPath };
      } else {
        sourceArgs = { slug: cloudSlug };
      }
      if (sub === "inspect") {
        const res = await callCliBridge(requireBridge(), "/rpc", {
          method: "marketplace_inspect_template",
          args: sourceArgs,
        });
        const preview = res.result?.preview;
        const m = preview?.manifest;
        const counts = m?.counts || {};
        const summary = [
          `合集包：${m?.title || "?"} (${m?.slug || "?"} v${m?.version || "?"})`,
          `包含内容：插件 ${counts.plugins || 0} · 小工具 ${counts.tools || 0} · 伙伴 ${counts.partners || 0} · 快捷流程 ${counts.playbooks || 0} · 技能 ${counts.skills || 0} · 自动化 ${counts.automations || 0}`,
          `校验：${preview?.checksumVerified ? "SHA-256 通过" : "未含校验和"}`,
        ].join("\n");
        return { output: asJson ? JSON.stringify(res.result, null, 2) : summary, data: res.result };
      }
      const conflictMode = flags.get("conflict") || "rename_copy";
      if (!["overwrite", "skip", "rename_copy"].includes(conflictMode)) {
        throw new Error(`无效的 --conflict 参数：${conflictMode}（支持 overwrite | skip | rename_copy）`);
      }
      const res = await callCliBridge(requireBridge(), "/rpc", {
        method: "marketplace_install_remix",
        args: { ...sourceArgs, conflictMode },
      });
      const installed = res.result;
      const c = installed?.created || {};
      const summary = `已安装合集包：${installed?.templateTitle || installed?.templateSlug || "ok"}（插件 ${c.plugins?.length || 0} · 小工具 ${c.tools?.length || 0} · 伙伴 ${c.partners?.length || 0} · 流程 ${c.playbooks?.length || 0} · 技能 ${c.skills?.length || 0} · 自动化 ${c.automations?.length || 0}）`;
      return { output: asJson ? JSON.stringify(installed, null, 2) : summary, data: installed };
    }
    throw new Error(`未知 pack 子命令：${sub || "(空)"}。支持：inspect | install`);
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
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const openArgs = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const res = spawnSync(opener, openArgs, { stdio: "inherit" });
  if (res.error || res.status !== 0) {
    throw new Error(`无法拉起 Keyline 深度链接：${url}`);
  }
  return { output: url, data: { url } };
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href)) {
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
