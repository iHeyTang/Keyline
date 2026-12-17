import type { AgentContextResource, AgentProfile, Channel } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface ContextResourceSnapshot {
  appId?: string | null;
  region?: string | null;
  selectedText?: string | null;
  selectedImage?: { id: string; name: string; type: string } | null;
  selectedFiles?: { id: string; name: string; type?: string | null }[] | null;
  selectedFolders?: { id: string; name: string; path: string; entryCount?: number }[] | null;
}

export interface DetectedResources {
  resources: AgentContextResource[];
  fileExtensions: string[];
  summary: string;
}

export interface MatchedContextAgent {
  kind: "agent" | "channel";
  id: string;
  agent?: AgentProfile;
  channel?: Channel;
  title: string;
  subtitle: string;
  reason: string;
  promptText?: string;
  score: number;
}

export const RESOURCE_LABELS: Record<AgentContextResource, string> = {
  get code() { return tr("代码 / JSON", "Code / JSON"); },
  get text() { return tr("文本", "Text"); },
  get image() { return tr("图片", "Image"); },
  get file() { return tr("文件", "File"); },
  get folder() { return tr("文件夹", "Folder"); },
  get url() { return tr("链接", "Link"); },
};

const CODE_APP_HINTS = [
  "com.microsoft.vscode",
  "com.todesktop.230313mzl4w4u92", // Cursor
  "com.apple.dt.xcode",
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "dev.warp.warp-stable",
  "com.jetbrains.",
  "com.mitchellh.ghostty",
  "net.kovidgoyal.kitty",
  "dev.zed.zed",
];

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".heic", ".bmp", ".tiff"]);
const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".py", ".go", ".java", ".kt", ".swift",
  ".c", ".cpp", ".h", ".hpp", ".cs", ".rb", ".php", ".json", ".toml", ".yaml", ".yml",
  ".sh", ".zsh", ".sql", ".css", ".scss", ".html", ".xml", ".diff", ".patch", ".dockerfile",
]);

function fileExtension(name: string): string | null {
  const clean = name.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot <= 0 || dot === clean.length - 1) return null;
  const ext = clean.slice(dot);
  return ext.length <= 16 ? ext : null;
}

function looksLikeCodeOrJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") return true;
    } catch { /* continue heuristic check */ }
  }
  if (/```[\s\S]*```/.test(trimmed)) return true;
  if (/\b(TypeError|SyntaxError|ReferenceError|RangeError|Traceback|Exception|NullPointerException|panic:|thread '.*' panicked|ERR_[A-Z0-9_]+|Exit code \d+)\b/.test(trimmed)) {
    return true;
  }
  const codeSignals = [
    /^\s*(import|export|const|let|var|function|class|interface|type|fn|pub fn|struct|enum|impl|def|async def|from\s+\S+\s+import|SELECT\s+.+\s+FROM)\b/m,
    /=>\s*\{/,
    /\breturn\s+[^;\n]+;/,
    /^\s*diff --git\s/m,
    /^\s*@@\s+-\d+/m,
  ];
  return codeSignals.some((re) => re.test(trimmed));
}

export function detectContextResources(snapshot: ContextResourceSnapshot): DetectedResources {
  const set = new Set<AgentContextResource>();
  const exts = new Set<string>();
  const text = snapshot.selectedText?.trim() ?? "";
  const appId = (snapshot.appId ?? "").toLowerCase();

  if (snapshot.selectedImage) {
    set.add("image");
  }
  if (snapshot.selectedFiles?.length) {
    set.add("file");
    for (const file of snapshot.selectedFiles) {
      const ext = fileExtension(file.name);
      if (ext) {
        exts.add(ext);
        if (IMAGE_EXTENSIONS.has(ext)) set.add("image");
        if (CODE_EXTENSIONS.has(ext)) set.add("code");
      }
    }
  }
  if (snapshot.selectedFolders?.length) {
    set.add("folder");
  }
  if (text) {
    if (/^https?:\/\/\S+$/i.test(text) && !/\s/.test(text)) {
      set.add("url");
    } else if (snapshot.region === "link") {
      set.add("url");
    }
    if (looksLikeCodeOrJson(text) || CODE_APP_HINTS.some((hint) => appId.startsWith(hint))) {
      set.add("code");
    }
    set.add("text");
  }

  const resources = [...set];
  const fileExtensions = [...exts];
  const labels = resources.map((r) => RESOURCE_LABELS[r]);
  const fileCount = snapshot.selectedFiles?.length ?? 0;
  const folderCount = snapshot.selectedFolders?.length ?? 0;
  const extPart = fileExtensions.length ? ` (${fileExtensions.slice(0, 3).join(" ")})` : "";
  const summary = fileCount > 0 && folderCount > 0
    ? tr(
      "{fileCount} 个文件、{folderCount} 个文件夹",
      "{fileCount} {fileWord}, {folderCount} {folderWord}",
      {
        fileCount,
        folderCount,
        fileWord: fileCount === 1 ? "file" : "files",
        folderWord: folderCount === 1 ? "folder" : "folders",
      },
    )
    : folderCount > 0
      ? (folderCount === 1
        ? tr("文件夹：{name}", "Folder: {name}", { name: snapshot.selectedFolders![0]!.name })
        : tr("{folderCount} 个文件夹", "{folderCount} folders", { folderCount }))
      : fileCount > 0
        ? (fileCount === 1
          ? tr("{fileCount} 个文件{extPart}", "1 file{extPart}", { fileCount, extPart })
          : tr("{fileCount} 个文件{extPart}", "{fileCount} files{extPart}", { fileCount, extPart }))
        : labels.length
          ? labels.join(" · ")
          : tr("选中内容", "Selected content");
  return { resources, fileExtensions, summary };
}

function renderTemplate(template: string | undefined, input: string): string | undefined {
  const cleanInput = input.trim();
  if (!template || !template.trim()) return cleanInput || undefined;
  if (template.includes("{{input}}")) {
    return template.replaceAll("{{input}}", cleanInput);
  }
  return cleanInput ? `${template.trim()}\n\n${cleanInput}` : template.trim();
}

export function matchContextAgents(
  snapshot: ContextResourceSnapshot,
  agents: AgentProfile[],
  channels: Channel[] = [],
): { detected: DetectedResources; matches: MatchedContextAgent[] } {
  const detected = detectContextResources(snapshot);
  if (detected.resources.length === 0) {
    return { detected, matches: [] };
  }
  const text = snapshot.selectedText ?? "";
  const lowerText = text.toLowerCase();
  const matches: MatchedContextAgent[] = [];

  for (const agent of agents) {
    if (agent.archived) continue;
    const rules = agent.contextRules;
    if (rules && !rules.enabled) continue;

    let score = 0;
    const reasons: string[] = [];

    // 1) Exact file extension match (strongest signal)
    const extHits = (rules?.extensions ?? []).filter((ext) => detected.fileExtensions.includes(ext.toLowerCase()));
    if (extHits.length > 0) {
      score += 60 + extHits.length * 10;
      reasons.push(tr("匹配 {exts}", "Matches {exts}", { exts: extHits.slice(0, 2).join("/") }));
    }

    // 2) Keyword match inside selected text
    const kwHits = (rules?.keywords ?? []).filter((kw) => kw && lowerText.includes(kw.toLowerCase()));
    if (kwHits.length > 0) {
      score += 35 + Math.min(20, kwHits.length * 8);
      reasons.push(tr("命中规则「{keyword}」", "Matches rule \"{keyword}\"", { keyword: kwHits[0] }));
    }

    // 3) Resource type match
    const isGeneralist = Boolean(agent.isSecretary || agent.id === "agent:general");
    const declaredResources = rules?.resources ?? ["text", "image", "file", "folder", "url"];
    const specificResources = detected.resources.filter((r) => r !== "text");
    const matchedSpecific = specificResources.filter((r) => (
      declaredResources.includes(r)
      || (r === "folder" && (declaredResources.includes("file") || isGeneralist))
    ));
    if (matchedSpecific.length > 0) {
      score += 30 + matchedSpecific.length * 8;
      if (reasons.length === 0) {
        reasons.push(tr("响应{types}", "Handles {types}", { types: matchedSpecific.map((r) => RESOURCE_LABELS[r]).join("/") }));
      }
    } else if (specificResources.length === 0 && detected.resources.includes("text") && declaredResources.includes("text")) {
      score += isGeneralist ? 26 : 16;
      if (reasons.length === 0) {
        reasons.push(tr("响应文本", "Handles text"));
      }
    } else if (isGeneralist && (declaredResources.includes("text") || detected.resources.includes("folder"))) {
      // Keep coordinator/generalist available as a low-priority fallback
      score += 12;
      if (reasons.length === 0) {
        reasons.push(tr("通用处理", "General support"));
      }
    }

    if (score <= 0) continue;

    // Slight specificity bonus so specialists outrank generalist when specialized resources match
    if (!isGeneralist && (extHits.length > 0 || kwHits.length > 0 || matchedSpecific.includes("code"))) {
      score += 12;
    }

    matches.push({
      kind: "agent",
      id: `ctx-agent:${agent.id}`,
      agent,
      title: agent.name,
      subtitle: rules?.actionLabel || agent.roleTitle || agent.description,
      reason: reasons[0] ?? tr("规则匹配", "Rule match"),
      promptText: renderTemplate(rules?.promptTemplate, text),
      score,
    });
  }

  matches.sort((a, b) => b.score - a.score);

  // Append active team channels if any of their members matched with high score
  const matchedIds = new Set(matches.slice(0, 4).map((m) => m.agent?.id).filter(Boolean));
  for (const ch of channels) {
    if (ch.kind !== "team" || ch.archived) continue;
    const memberHit = ch.members?.some((m) => matchedIds.has(m.agentId));
    if (memberHit) {
      const memberCount = ch.members?.length ?? 1;
      matches.push({
        kind: "channel",
        id: `ctx-channel:${ch.id}`,
        channel: ch,
        title: tr("派给群聊「{title}」", "Send to group \"{title}\"", { title: ch.title }),
        subtitle: memberCount === 1
          ? tr("{count} 位协作伙伴共同处理", "1 Partner collaborating", { count: memberCount })
          : tr("{count} 位协作伙伴共同处理", "{count} Partners collaborating", { count: memberCount }),
        reason: tr("协作群聊", "Group Chat"),
        promptText: text.trim() || undefined,
        score: 10,
      });
    }
  }

  return { detected, matches: matches.slice(0, 6) };
}
