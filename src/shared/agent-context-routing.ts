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
  const matches: MatchedContextAgent[] = [];

  const active = agents.filter((agent) => !agent.archived);
  const primary = active.find((a) => a.id === "agent:general" || a.id === "agent:coordinator" || a.slug === "assistant")
    ?? active[0];

  if (primary) {
    const specificResources = detected.resources.filter((r) => r !== "text");
    const score = specificResources.length > 0 ? 30 + specificResources.length * 8 : 26;
    const reason = specificResources.length > 0
      ? tr("响应{types}", "Handles {types}", { types: specificResources.map((r) => RESOURCE_LABELS[r]).join("/") })
      : tr("响应文本", "Handles text");

    matches.push({
      kind: "agent",
      id: `ctx-agent:${primary.id}`,
      agent: primary,
      title: primary.name,
      subtitle: primary.description,
      reason,
      promptText: text.trim() || undefined,
      score,
    });
  }

  // Append active team channels if any of their members matched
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
