#!/usr/bin/env node
/**
 * Keyline Workspace Bilingual (zh-CN / en-US) Audit Script
 *
 * Scans Keyline (UI + Rust/Obj-C host), Keyline-Cloud (API + Web),
 * all .kplugin capability plugins, and all @keyline/sdk extensions
 * for missing translations, untranslated UI copy, hardcoded zh-CN formatters,
 * and placeholder mismatches.
 *
 * Usage:
 *   node scripts/audit-i18n.mjs [--root /path/to/Keyline] [--repo Keyline-Terminal] [--json]
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function parseArgs(argv) {
  const opts = { json: false, repo: null, root: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--repo" && argv[i + 1]) opts.repo = argv[++i];
    else if (arg === "--root" && argv[i + 1]) opts.root = resolve(argv[++i]);
  }
  return opts;
}

function resolveWorkspaceDevDir(explicitRoot) {
  if (explicitRoot) {
    const devDir = join(explicitRoot, ".worktrees", "dev");
    if (existsSync(devDir)) return devDir;
    return explicitRoot;
  }
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  let cur = resolve(scriptDir, "..");
  for (let i = 0; i < 6; i += 1) {
    const candidate = join(cur, ".worktrees", "dev");
    if (existsSync(candidate) && existsSync(join(candidate, "Keyline"))) {
      return candidate;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolve(scriptDir, "..");
}

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules"
      || entry.name === "dist"
      || entry.name === "target"
      || entry.name === ".git"
      || entry.name === ".worktrees"
      || entry.name === "binaries"
      || entry.name === "runtime-dist"
      || entry.name === "coverage"
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripJsCommentsPreserveLines(source) {
  let out = "";
  let i = 0;
  let state = "code"; // code | single | double | template | line_comment | block_comment
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line_comment";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block_comment";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === "`") state = "template";
      out += ch;
      i += 1;
    } else if (state === "line_comment") {
      if (ch === "\n") {
        state = "code";
        out += "\n";
      } else {
        out += " ";
      }
      i += 1;
    } else if (state === "block_comment") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        i += 2;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      i += 1;
    } else if (state === "single" || state === "double" || state === "template") {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (
        (state === "single" && ch === "'")
        || (state === "double" && ch === '"')
        || (state === "template" && ch === "`")
      ) {
        state = "code";
      }
      i += 1;
    }
  }
  return out;
}

function extractPlaceholders(text) {
  const set = new Set();
  for (const m of text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    set.add(m[1]);
  }
  return [...set].sort();
}

function findMatchingParen(src, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelArgs(argStr) {
  const args = [];
  let start = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let quote = null;
  for (let i = 0; i < argStr.length; i += 1) {
    const ch = argStr[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen -= 1;
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace -= 1;
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket -= 1;
    else if (ch === "," && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      args.push(argStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argStr.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

function parseSimpleStringLiteral(expr) {
  if (!expr) return null;
  if ((expr.startsWith('"') && expr.endsWith('"')) || (expr.startsWith("'") && expr.endsWith("'"))) {
    return expr.slice(1, -1);
  }
  return null;
}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source[i] === "\n") line += 1;
  }
  return line;
}

function maskRange(chars, start, end) {
  for (let i = start; i < end; i += 1) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

/**
 * Audits JS/TS/TSX source files for:
 *  - Unwrapped CJK strings outside bilingual wrappers (tr/t/trFor/pickLocale/translate/zh:en maps/isEn ternaries)
 *  - Placeholder mismatches between zh and en in tr("...", "...") calls
 *  - Hardcoded .toLocale*String("zh-CN") calls
 */
function auditJsSourceFile(filePath, repoRoot, findings, options = {}) {
  const rel = relative(repoRoot, filePath);
  if (options.skipFiles?.has(rel)) return;
  const raw = readFileSync(filePath, "utf8");
  const clean = stripJsCommentsPreserveLines(raw);

  // 1. Check hardcoded "zh-CN" in toLocale*String calls
  for (const match of clean.matchAll(/\.toLocale(?:Date|Time)?String\(\s*["']zh-CN["']/g)) {
    findings.push({
      file: rel,
      line: lineNumberAt(clean, match.index),
      kind: "hardcoded_locale_formatter",
      snippet: match[0],
    });
  }

  // 2. Mask known bilingual helper calls & check {var} placeholder parity
  const chars = clean.split("");
  const helperRe = /(?:\b(?:i18nTr|globalTr|translateForLocale|tr[A-Z][A-Za-z0-9_]*|tr|pickLocale|translate|t|bilingual|l|loc|localize|msg)|trRef\.current)\s*\(/g;
  let m;
  while ((m = helperRe.exec(clean)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(clean, openIdx);
    if (closeIdx === -1) continue;
    const fnName = m[0].replace(/\s*\($/, "");
    const inner = clean.slice(openIdx + 1, closeIdx);
    const args = splitTopLevelArgs(inner);

    const zhIdx = fnName === "trFor" || fnName === "translateForLocale" ? 1 : 0;
    const enIdx = fnName === "trFor" || fnName === "translateForLocale" ? 2 : 1;
    const varsIdx = enIdx + 1;
    if (args.length >= enIdx + 1) {
      const zhLit = parseSimpleStringLiteral(args[zhIdx]);
      const enLit = parseSimpleStringLiteral(args[enIdx]);
      if (zhLit && enLit && CJK_RE.test(zhLit)) {
        const zhVars = extractPlaceholders(zhLit);
        const enVars = extractPlaceholders(enLit);
        const varsArg = args[varsIdx] || "";
        // Only flag if en uses a placeholder not present in zh AND not explicitly passed in vars object
        if (varsArg) {
          const allUsed = [...new Set([...zhVars, ...enVars])];
          const missing = allUsed.filter((v) => !new RegExp(`\\b${v}\\b`).test(varsArg));
          if (missing.length > 0) {
            findings.push({
              file: rel,
              line: lineNumberAt(clean, m.index),
              kind: "placeholder_mismatch",
              snippet: `${fnName}: missing var(s) {${missing.join(",")}} in vars object`,
            });
          }
        } else if (zhVars.length > 0 || enVars.length > 0) {
          if (zhVars.join(",") !== enVars.join(",")) {
            findings.push({
              file: rel,
              line: lineNumberAt(clean, m.index),
              kind: "placeholder_mismatch",
              snippet: `${fnName}: zh={${zhVars.join(",")}} vs en={${enVars.join(",")}}`,
            });
          }
        }
      }
      maskRange(chars, m.index, closeIdx + 1);
    }
  }

  // Mask bilingual object literals that contain both zh and en keys (e.g. { zh: "...", en: "..." })
  const maskedPass1 = chars.join("");
  const lines = maskedPass1.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (!CJK_RE.test(line)) continue;
    const trimmed = line.trim();

    // Skip lines with explicit ignore pragma or clearly part of bilingual maps, language switches,
    // search keywords, protocol/legacy matchers, or CJK detection regexes
    if (
      /i18n-audit-ignore/.test(raw.split("\n")[idx] || "")
      || /^\s*\*\s/.test(line)
      || /\b(?:zh|zhCN|zh_CN|zhTitle|zhSubtitle|zhLabel|zhName|zhDesc|zhText|zhWeekdays|WEEKDAYS_ZH|chinese)\s*[:=]/i.test(line)
      || /\b(?:labelEn|titleEn|descEn|nameEn|enLabel)\s*:/.test(line)
      || /["']zh(?:-CN)?["']\s*:/.test(line)
      || /\bkeywords\s*[:=]\s*\[/.test(line)
      || /(?:KEYWORDS|INTENT_PREFIXES|REMOTE_APPROVAL_PLATFORM_ZH)\b/.test(line)
      || /\btokens\s*:\s*\[/.test(line)
      || /\bmatchesSimple\s*\(/.test(line)
      || /\/[^/\n]*[\u3400-\u9fff][^/\n]*\/[gimsuy]*/.test(line)
      || /\b(?:isEn|isEnglish|english|locale\s*[!=]==?\s*["'](?:en|zh))/i.test(line)
      || /\b(?:getLocale|useLocale)\(\)\s*[!=]==?\s*["']/.test(line)
      || /["'](?:简体中文|中文|English)["']/.test(line)
      || />(?:简体中文|中文|中文（简体）)</.test(line)
      // Tuple form: [count, "中文", "english"]
      || /^\s*\[[^,]+,\s*["'][^"']*[\u3400-\u9fff][^"']*["']\s*,\s*["'][A-Za-z0-9 _-]+["']\s*\]/.test(line)
      // Comparison-only / switch-case / substring-matcher checks (not rendering UI copy)
      || /^\s*case\s+["'][^"']+["']\s*:/.test(line)
      || (/(?:===|!==|\.includes\(|\.startsWith\(|\.endsWith\()/.test(line) && !/(?:return\s+["'`][^"'`]*[\u3400-\u9fff]|:\s*["'`][^"'`]*[\u3400-\u9fff]|(?<![!=<>])=(?!=)\s*["'`][^"'`]*[\u3400-\u9fff])/.test(line))
    ) {
      continue;
    }

    // Check surrounding lines for bilingual context (e.g. multi-line JSX `isEn ? (...) : (...)`,
    // `documentElement?.lang?.toLowerCase().startsWith("en")`, or `{ zh: ..., en: ... }`)
    const windowText = lines.slice(Math.max(0, idx - 12), Math.min(lines.length, idx + 8)).join("\n");
    if (
      /\bisEn\s*\?/.test(windowText)
      || /\b(?:isEnglish|isEnLocale)\b/.test(windowText)
      || /\.lang\??\.toLowerCase\(\)\.startsWith\(\s*["']en["']\s*\)/.test(windowText)
      || /locale\s*[!=]==?\s*["'](?:en-US|zh-CN)["']/.test(windowText)
      || /\btokens\s*:\s*\[/.test(windowText)
      || /REMOTE_APPROVAL_PLATFORM_ZH/.test(windowText)
      || /localizeKeyToken/.test(windowText)
      || (/\bzh\s*:/.test(windowText) && /\ben\s*:/.test(windowText))
      || (/["']zh-CN["']\s*:/.test(windowText) && /["']en-US["']\s*:/.test(windowText))
    ) {
      continue;
    }

    findings.push({
      file: rel,
      line: idx + 1,
      kind: "unwrapped_cjk",
      snippet: trimmed.slice(0, 140),
    });
  }
}

function auditHtmlFile(filePath, repoRoot, findings) {
  const rel = relative(repoRoot, filePath);
  const raw = readFileSync(filePath, "utf8");
  // Remove HTML comments, <script>, and <style> blocks
  const stripped = raw
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => m.replace(/[^\n]/g, " "))
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => m.replace(/[^\n]/g, " "));
  const lines = stripped.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (!CJK_RE.test(line)) continue;
    // Allow elements tagged with data-i18n / data-i18n-title / data-i18n-placeholder / data-i18n-aria-label
    // or <title> when runtime JS updates document.title
    if (/data-i18n(?:-title|-placeholder|-aria-label|-html)?=/.test(line) || /<title\b/i.test(line)) {
      continue;
    }
    const prevLine = lines[idx - 1] || "";
    if (/data-i18n(?:-title|-placeholder|-aria-label|-html)?=/.test(prevLine)) {
      continue;
    }
    findings.push({
      file: rel,
      line: idx + 1,
      kind: "html_static_cjk",
      snippet: line.trim().slice(0, 140),
    });
  }
}

function auditRustFile(filePath, repoRoot, findings) {
  const rel = relative(repoRoot, filePath);
  if (rel.endsWith("i18n.rs") || rel.endsWith("coexistence.rs")) return;
  const raw = readFileSync(filePath, "utf8");
  // Truncate at #[cfg(test)] or `mod tests {`
  const testIdx = raw.search(/#\[cfg\([^\]]*test[^\]]*\)\]|^\s*mod\s+tests\s*\{/m);
  const prod = testIdx >= 0 ? raw.slice(0, testIdx) : raw;
  const clean = stripJsCommentsPreserveLines(prod);

  const chars = clean.split("");
  const trRe = /\b(?:crate::i18n::|i18n::)?(?:tr|localized|KL_TR)\s*\(/g;
  let m;
  while ((m = trRe.exec(clean)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(clean, openIdx);
    if (closeIdx !== -1) maskRange(chars, m.index, closeIdx + 1);
  }
  const lines = chars.join("").split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (!CJK_RE.test(line)) continue;
    // Skip comparison / keyword matching lines in Rust (e.g. message.contains("麦克风"), prefix lists)
    if (/\.contains\(|for\s+prefix\s+in\s+\[/.test(line)) continue;
    const win = lines.slice(Math.max(0, idx - 10), Math.min(lines.length, idx + 6)).join("\n");
    if (/\bis_en\(\)/.test(win) || /\bkeyline_is_english\(\)/.test(win)) continue;
    findings.push({
      file: rel,
      line: idx + 1,
      kind: "rust_unwrapped_cjk",
      snippet: line.trim().slice(0, 140),
    });
  }
}

function auditKpluginManifest(repoDir, findings) {
  const manifestPath = join(repoDir, "manifest.json");
  if (!existsSync(manifestPath)) return;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    findings.push({ file: "manifest.json", line: 1, kind: "invalid_json", snippet: String(err) });
    return;
  }

  const en = manifest.i18n?.["en-US"] ?? manifest.i18n?.en;
  const check = (path, zhVal, enVal) => {
    if (typeof zhVal === "string" && CJK_RE.test(zhVal) && (!enVal || typeof enVal !== "string" || !enVal.trim())) {
      findings.push({
        file: "manifest.json",
        line: 1,
        kind: "missing_manifest_en",
        snippet: `${path} missing en-US translation (zh="${zhVal.slice(0, 60)}")`,
      });
    }
  };

  check("name", manifest.name, en?.name);
  check("shortName", manifest.shortName, en?.shortName);
  check("category", manifest.category, en?.category);
  check("tagline", manifest.tagline, en?.tagline);
  check("riskNotice", manifest.riskNotice, en?.riskNotice);
  check(
    "runtime.sidecar.install.description",
    manifest.runtime?.sidecar?.install?.description,
    en?.sidecarInstallDescription,
  );

  const c = manifest.contributes ?? {};
  for (const p of c.workspacePanels ?? []) {
    check(`workspacePanels.${p.id}.title`, p.title, en?.workspacePanels?.[p.id]?.title);
  }
  for (const a of c.contextActions ?? []) {
    check(`contextActions.${a.id}.label`, a.label, en?.contextActions?.[a.id]?.label);
  }
  (c.workspaceHooks ?? []).forEach((h, idx) => {
    const ov = en?.workspaceHooks?.[String(idx)] ?? (h.label ? en?.workspaceHooks?.[h.label] : undefined);
    check(`workspaceHooks[${idx}].label`, h.label, ov?.label);
  });
  for (const b of c.statusBadges ?? []) {
    check(`statusBadges.${b.id}.label`, b.label, en?.statusBadges?.[b.id]?.label);
  }
  for (const sec of c.projectSettings ?? []) {
    const secEn = en?.projectSettings?.[sec.id];
    check(`projectSettings.${sec.id}.title`, sec.title, secEn?.title);
    check(`projectSettings.${sec.id}.description`, sec.description, secEn?.description);
    for (const f of sec.fields ?? []) {
      const fEn = secEn?.fields?.[f.key];
      check(`projectSettings.${sec.id}.fields.${f.key}.label`, f.label, fEn?.label);
      check(`projectSettings.${sec.id}.fields.${f.key}.placeholder`, f.placeholder, fEn?.placeholder);
      check(`projectSettings.${sec.id}.fields.${f.key}.help`, f.help, fEn?.help);
    }
    for (const f of sec.secretFields ?? []) {
      const fEn = secEn?.secretFields?.[f.key];
      check(`projectSettings.${sec.id}.secretFields.${f.key}.label`, f.label, fEn?.label);
      check(`projectSettings.${sec.id}.secretFields.${f.key}.placeholder`, f.placeholder, fEn?.placeholder);
      check(`projectSettings.${sec.id}.secretFields.${f.key}.help`, f.help, fEn?.help);
    }
  }
  (c.connectors ?? []).forEach((conn, idx) => {
    const cEn = en?.connectors?.[String(idx)] ?? en?.connectors?.[conn.role];
    for (const f of conn.configFields ?? []) {
      const fEn = cEn?.configFields?.[f.key];
      check(`connectors[${idx}].configFields.${f.key}.label`, f.label, fEn?.label);
      check(`connectors[${idx}].configFields.${f.key}.placeholder`, f.placeholder, fEn?.placeholder);
      check(`connectors[${idx}].configFields.${f.key}.help`, f.help, fEn?.help);
    }
    for (const f of conn.secretFields ?? []) {
      const fEn = cEn?.secretFields?.[f.key];
      check(`connectors[${idx}].secretFields.${f.key}.label`, f.label, fEn?.label);
      check(`connectors[${idx}].secretFields.${f.key}.placeholder`, f.placeholder, fEn?.placeholder);
      check(`connectors[${idx}].secretFields.${f.key}.help`, f.help, fEn?.help);
    }
  });
  for (const t of c.agentTools ?? []) {
    check(`agentTools.${t.name}.description`, t.description, en?.agentTools?.[t.name]?.description);
  }
  for (const mt of c.microTools ?? []) {
    check(`microTools.${mt.slug}.title`, mt.title, en?.microTools?.[mt.slug]?.title);
    check(`microTools.${mt.slug}.description`, mt.description, en?.microTools?.[mt.slug]?.description);
  }

  // Check README.en.md companion when README.md has CJK
  const readmeZh = join(repoDir, "README.md");
  if (existsSync(readmeZh) && CJK_RE.test(readFileSync(readmeZh, "utf8"))) {
    if (!existsSync(join(repoDir, "README.en.md")) && !existsSync(join(repoDir, "README.en-US.md"))) {
      findings.push({
        file: "README.md",
        line: 1,
        kind: "missing_en_readme",
        snippet: "README.md contains Chinese copy without README.en.md companion",
      });
    }
  }
}

function auditKextManifest(repoDir, findings) {
  const manifestPath = join(repoDir, "keyline-extension.json");
  if (!existsSync(manifestPath)) return;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    findings.push({ file: "keyline-extension.json", line: 1, kind: "invalid_json", snippet: String(err) });
    return;
  }
  const en = manifest.i18n?.["en-US"] ?? manifest.i18n?.en;
  const check = (path, zhVal, enVal) => {
    if (typeof zhVal === "string" && CJK_RE.test(zhVal) && (!enVal || typeof enVal !== "string" || !enVal.trim())) {
      findings.push({
        file: "keyline-extension.json",
        line: 1,
        kind: "missing_manifest_en",
        snippet: `${path} missing en-US translation (zh="${zhVal.slice(0, 60)}")`,
      });
    }
  };
  check("title", manifest.title, en?.title);
  check("description", manifest.description, en?.description);
  check("enterLabel", manifest.enterLabel, en?.enterLabel);
  if (Array.isArray(manifest.commands)) {
    for (const cmd of manifest.commands) {
      const cmdEn = en?.commands?.[cmd.id];
      check(`commands.${cmd.id}.title`, cmd.title, cmdEn?.title);
      check(`commands.${cmd.id}.description`, cmd.description, cmdEn?.description);
    }
  }
}

function auditRepo(repoName, repoDir) {
  const findings = [];
  const isCodeExt = (name) => /\.(?:ts|tsx|js|jsx|mjs)$/.test(name) && !/\.test\.[a-z]+$/.test(name);

  if (repoName === "Keyline") {
    const skipFiles = new Set([
      "src/shared/i18n.ts",
      "src/shared/i18n-sync.ts",
      "src/shared/ime-pinyin-spaces.ts",
      "src/shared/search.ts",
      "src/shared/partner-presets.ts",
      "src/shared/quick-tools.ts",
      "src/shared/launcher-local-search.ts",
      "src/shared/external-message-origin.ts",
      "src/panels/context-handoff.ts",
      "src/panels/matter-partner-summon.ts",
      "src/panels/rich-document-parsers.ts",
      "src/panels/agent-chart-renderer.ts",
    ]);
    for (const file of walkFiles(join(repoDir, "src"), (_full, name) => isCodeExt(name))) {
      auditJsSourceFile(file, repoDir, findings, { skipFiles });
    }
    for (const file of walkFiles(join(repoDir, "packages", "ui"), (_full, name) => isCodeExt(name))) {
      auditJsSourceFile(file, repoDir, findings);
    }
    for (const file of walkFiles(join(repoDir, "src-tauri", "src"), (_full, name) => name.endsWith(".rs") || name.endsWith(".m"))) {
      auditRustFile(file, repoDir, findings);
    }
  } else if (repoName === "Keyline-Cloud") {
    const skipFiles = new Set(["src/i18n.ts", "web/src/i18n.ts"]);
    for (const file of walkFiles(join(repoDir, "src"), (_full, name) => isCodeExt(name))) {
      auditJsSourceFile(file, repoDir, findings, { skipFiles });
    }
    for (const file of walkFiles(join(repoDir, "web", "src"), (_full, name) => isCodeExt(name))) {
      auditJsSourceFile(file, repoDir, findings, { skipFiles });
    }
  } else if (existsSync(join(repoDir, "manifest.json"))) {
    auditKpluginManifest(repoDir, findings);
    const skipFiles = new Set(["lib/i18n.mjs", "ui/i18n.js", "i18n.mjs"]);
    for (const file of walkFiles(repoDir, (full, name) => {
      const rel = relative(repoDir, full);
      if (rel.startsWith("scripts/") || rel.startsWith("test/") || rel.startsWith("sidecar/")) return false;
      return isCodeExt(name);
    })) {
      auditJsSourceFile(file, repoDir, findings, { skipFiles });
    }
    for (const file of walkFiles(join(repoDir, "ui"), (_full, name) => name.endsWith(".html"))) {
      auditHtmlFile(file, repoDir, findings);
    }
  } else if (existsSync(join(repoDir, "keyline-extension.json"))) {
    auditKextManifest(repoDir, findings);
    const skipFiles = new Set(["src/i18n.js", "src/i18n.ts"]);
    for (const file of walkFiles(repoDir, (full, name) => {
      const rel = relative(repoDir, full);
      if (rel.startsWith("scripts/") || rel.startsWith("test/") || rel === "vite.config.js" || rel === "esbuild.config.js") return false;
      return isCodeExt(name);
    })) {
      auditJsSourceFile(file, repoDir, findings, { skipFiles });
    }
    const indexHtml = join(repoDir, "index.html");
    if (existsSync(indexHtml)) {
      auditHtmlFile(indexHtml, repoDir, findings);
    }
  }

  return findings;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const devDir = resolveWorkspaceDevDir(opts.root);

  const repoEntries = [];
  const hasSiblingRepos = existsSync(devDir)
    && readdirSync(devDir).some((n) => n === "Keyline" || n.startsWith("Keyline-"));
  if (hasSiblingRepos) {
    for (const entry of readdirSync(devDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      if (entry.name !== "Keyline" && !entry.name.startsWith("Keyline-")) continue;
      if (opts.repo && entry.name !== opts.repo) continue;
      const full = join(devDir, entry.name);
      if (!existsSync(join(full, "package.json")) && !existsSync(join(full, "manifest.json"))) continue;
      repoEntries.push({ name: entry.name, dir: full });
    }
  } else {
    repoEntries.push({ name: "Keyline", dir: devDir });
  }

  const report = {
    scannedAt: new Date().toISOString(),
    devDir,
    totalFindings: 0,
    repos: {},
  };

  for (const repo of repoEntries) {
    const findings = auditRepo(repo.name, repo.dir);
    report.repos[repo.name] = {
      count: findings.length,
      findings,
    };
    report.totalFindings += findings.length;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`Keyline Bilingual Audit (${report.scannedAt})`);
    console.log(`Root: ${devDir}`);
    for (const [name, info] of Object.entries(report.repos)) {
      const icon = info.count === 0 ? "PASS" : "FAIL";
      console.log(`  [${icon}] ${name}: ${info.count} finding(s)`);
      for (const f of info.findings.slice(0, 12)) {
        console.log(`         ${f.file}:${f.line} [${f.kind}] ${f.snippet}`);
      }
      if (info.findings.length > 12) {
        console.log(`         ... and ${info.findings.length - 12} more`);
      }
    }
    console.log(`Total findings: ${report.totalFindings}`);
  }

  process.exitCode = report.totalFindings > 0 ? 1 : 0;
}

main();
