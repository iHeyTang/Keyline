import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  SkillAvailabilityResult,
  SkillPackageFile,
  SkillPackageFileContent,
  SkillRequires,
  SkillResourceSummary,
  SkillUpstreamSource,
} from "../../packages/agent/protocol";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
import {
  buildSkillFileTree,
  collectAncestorDirPaths,
  type SkillFileTreeNode,
} from "./skill-file-tree";
import {
  formatSkillUpstreamLabel,
  resolveSkillUpstreamUrl,
} from "./skill-upstream-url";
import { getIntlLocale, tr, useI18n } from "./i18n";
import { fileManagerName } from "./platform-copy";
import "./skill-package.css";

export interface SkillPackageInfo {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  source: "builtin" | "custom";
  instructions: string;
  packageDir?: string;
  fileCount?: number;
  resourceSummary?: SkillResourceSummary;
  files?: SkillPackageFile[];
  upstream?: SkillUpstreamSource;
  requires?: SkillRequires;
  warnings?: string[];
  availability?: SkillAvailabilityResult;
  projectId?: string | null;
  spaceLocal?: boolean;
}

export function formatSkillFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatSkillRelativeTime(input?: number | string): string {
  if (input === undefined || input === null || input === "") return "";
  const ts = typeof input === "number" ? input : Date.parse(input);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return tr("刚刚", "Just now");
  if (diffSec < 3600) return tr("{n} 分钟前", "{n}m ago", { n: Math.floor(diffSec / 60) });
  if (diffSec < 86_400) return tr("{n} 小时前", "{n}h ago", { n: Math.floor(diffSec / 3600) });
  if (diffSec < 30 * 86_400) return tr("{n} 天前", "{n}d ago", { n: Math.floor(diffSec / 86_400) });
  return new Date(ts).toLocaleDateString(getIntlLocale());
}

function summarizeResourceText(summary?: SkillResourceSummary, fileCount?: number): string {
  const parts: string[] = [];
  if (summary) {
    if (summary.scripts > 0) {
      parts.push(
        tr("{count} 个脚本", summary.scripts === 1 ? "{count} script" : "{count} scripts", {
          count: summary.scripts,
        }),
      );
    }
    if (summary.references > 0) {
      parts.push(
        tr("{count} 份文档", summary.references === 1 ? "{count} doc" : "{count} docs", {
          count: summary.references,
        }),
      );
    }
    if (summary.assets > 0) {
      parts.push(
        tr("{count} 个资源", summary.assets === 1 ? "{count} asset" : "{count} assets", {
          count: summary.assets,
        }),
      );
    }
  }
  const total = fileCount ?? 1;
  if (parts.length > 0) {
    return tr(
      "{count} 个文件（{details}）",
      total === 1 ? "{count} file ({details})" : "{count} files ({details})",
      { count: total, details: parts.join(" · ") },
    );
  }
  if (total > 1) return tr("{count} 个文件", "{count} files", { count: total });
  return tr("1 个文件", "1 file");
}

const ALLOWED_MARKDOWN_ELEMENTS = [
  "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "code", "pre", "em", "strong", "del",
  "blockquote", "br", "hr",
  "table", "thead", "tbody", "tr", "th", "td",
];

function isMarkdownPath(relativePath: string): boolean {
  return /\.(?:md|mdx|markdown)$/i.test(relativePath);
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return tr("无法读取该文件内容。", "Unable to read this file.");
}

function TreeChevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={expanded ? "skill-pkg-tree-chevron is-expanded" : "skill-pkg-tree-chevron"}
      aria-hidden="true"
    >
      <path d="M4.2 2.8 7.6 6 4.2 9.2" />
    </svg>
  );
}

function FolderGlyph({ expanded }: { expanded: boolean }) {
  return expanded ? (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className="skill-pkg-tree-icon is-folder" aria-hidden="true">
      <path d="M2 5.2A1.2 1.2 0 0 1 3.2 4h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 6.6v.6H3.3a1.1 1.1 0 0 0-1.08.9L1.7 11.4A1.2 1.2 0 0 0 2.88 12.8h10.24a1.2 1.2 0 0 0 1.18-.98l.65-3.4a1 1 0 0 0-.98-1.22H3.3" />
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className="skill-pkg-tree-icon is-folder" aria-hidden="true">
      <path d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.9l1.4 1.5h4.9A1.4 1.4 0 0 1 14 5.9v5.7a1.4 1.4 0 0 1-1.4 1.4H3.4A1.4 1.4 0 0 1 2 11.6V4.4Z" />
    </svg>
  );
}

function FileGlyph({ kind, name }: { kind: SkillPackageFile["kind"]; name: string }) {
  if (kind === "script") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className="skill-pkg-tree-icon" aria-hidden="true">
        <path d="M5.2 5.2 2.4 8l2.8 2.8M10.8 5.2 13.6 8l-2.8 2.8M9 3.6 7 12.4" />
      </svg>
    );
  }
  if (kind === "asset") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className="skill-pkg-tree-icon" aria-hidden="true">
        <rect x="2.5" y="2.8" width="11" height="10.4" rx="1.6" />
        <circle cx="6" cy="6.2" r="1" />
        <path d="m3.3 11.4 2.9-2.8 2.1 2 1.7-1.6 2.7 2.4" />
      </svg>
    );
  }
  if (kind === "skill_doc" || kind === "reference" || isMarkdownPath(name)) {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className={kind === "skill_doc" ? "skill-pkg-tree-icon is-entry" : "skill-pkg-tree-icon"} aria-hidden="true">
        <path d="M4 2.3h5.3L12.5 5.5v8.2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.3a1 1 0 0 1 1-1Z" />
        <path d="M9.2 2.4v3.2h3.2M5.4 8.2h5.2M5.4 10.8h3.6" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" className="skill-pkg-tree-icon" aria-hidden="true">
      <path d="M4 2.3h5.3L12.5 5.5v8.2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.3a1 1 0 0 1 1-1Z" />
      <path d="M9.2 2.4v3.2h3.2" />
    </svg>
  );
}

function ExternalLinkGlyph() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="skill-pkg-source-link-icon"
      aria-hidden="true"
    >
      <path d="M6.2 3.8h6v6" />
      <path d="M12 4 4.2 11.8" />
    </svg>
  );
}

interface SkillPackageModalProps {
  skill: SkillPackageInfo | null;
  busy?: boolean;
  enabled?: boolean;
  enabledLabel?: string;
  onToggleEnabled?: (enabled: boolean) => void;
  onClose: () => void;
  onReveal?: (id: string) => void;
  onOpenSource?: (url: string) => void;
  onCheckUpdate?: (id: string) => void;
  onSyncUpstream?: (id: string) => void;
  onRemove?: (skill: SkillPackageInfo) => void;
  extraFooterActions?: ReactNode;
}

function isClickOutsideDialog(event: MouseEvent<HTMLDialogElement>): boolean {
  if (event.target !== event.currentTarget) return false;
  const rect = event.currentTarget.getBoundingClientRect();
  return (
    event.clientX < rect.left
    || event.clientX > rect.right
    || event.clientY < rect.top
    || event.clientY > rect.bottom
  );
}

export function SkillPackageModal({
  skill,
  busy = false,
  enabled,
  enabledLabel,
  onToggleEnabled,
  onClose,
  onReveal,
  onOpenSource,
  onCheckUpdate,
  onSyncUpstream,
  onRemove,
  extraFooterActions,
}: SkillPackageModalProps) {
  const { tr } = useI18n();
  const modalRef = useRef<HTMLDialogElement>(null);
  const backdropPressRef = useRef(false);
  const files = useMemo<SkillPackageFile[]>(() => {
    if (!skill) return [];
    if (Array.isArray(skill.files) && skill.files.length > 0) return skill.files;
    return [{
      relativePath: "SKILL.md",
      size: skill.instructions.length,
      kind: "skill_doc",
      executable: false,
    }];
  }, [skill]);

  const fileTree = useMemo(() => buildSkillFileTree(files), [files]);
  const hasAnyDir = useMemo(() => fileTree.some((node) => node.type === "dir"), [fileTree]);

  const primaryDocPath = useMemo(() => {
    const doc = files.find((f) => f.kind === "skill_doc");
    return doc?.relativePath ?? "SKILL.md";
  }, [files]);

  const [selectedPath, setSelectedPath] = useState<string>("SKILL.md");
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [rawView, setRawView] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState("");
  const [fileContent, setFileContent] = useState<SkillPackageFileContent | null>(null);

  useLayoutEffect(() => {
    if (!skill) return;
    // Keep keyboard focus inside the dialog root on open instead of auto-focusing
    // the upstream source link or enable switch with a visible focus ring.
    modalRef.current?.focus({ preventScroll: true });
  }, [skill?.id]);

  useEffect(() => {
    if (!skill) return;
    setSelectedPath(primaryDocPath);
    setCollapsedDirs(new Set());
    setRawView(false);
    setFileError("");
    setFileContent(null);
  }, [skill?.id, primaryDocPath]);

  const selectedFile = useMemo(
    () => files.find((f) => f.relativePath === selectedPath) ?? files[0],
    [files, selectedPath],
  );

  const isPrimaryDoc = selectedFile?.kind === "skill_doc";

  useEffect(() => {
    if (!skill || !selectedFile) return;
    if (isPrimaryDoc && !rawView) {
      setFileContent(null);
      setFileError("");
      setLoadingFile(false);
      return;
    }
    let cancelled = false;
    setLoadingFile(true);
    setFileError("");
    void invoke<SkillPackageFileContent>("agent_skill_read_file", {
      id: skill.id,
      relativePath: selectedFile.relativePath,
      offset: 0,
    }).then((res) => {
      if (!cancelled) setFileContent(res);
    }).catch((err) => {
      if (!cancelled) {
        setFileContent(null);
        setFileError(errorText(err));
      }
    }).finally(() => {
      if (!cancelled) setLoadingFile(false);
    });
    return () => { cancelled = true; };
  }, [skill?.id, selectedFile?.relativePath, isPrimaryDoc, rawView]);

  const handleLoadMore = async () => {
    if (!skill || !selectedFile || !fileContent || fileContent.nextOffset === null || loadingFile) return;
    setLoadingFile(true);
    setFileError("");
    try {
      const next = await invoke<SkillPackageFileContent>("agent_skill_read_file", {
        id: skill.id,
        relativePath: selectedFile.relativePath,
        offset: fileContent.nextOffset,
      });
      setFileContent((prev) => (prev ? { ...next, content: prev.content + next.content } : next));
    } catch (err) {
      setFileError(errorText(err));
    } finally {
      setLoadingFile(false);
    }
  };

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const selectFile = (relativePath: string) => {
    setSelectedPath(relativePath);
    setRawView(false);
    const ancestors = collectAncestorDirPaths(relativePath);
    if (ancestors.length > 0) {
      setCollapsedDirs((prev) => {
        if (!ancestors.some((dir) => prev.has(dir))) return prev;
        const next = new Set(prev);
        for (const dir of ancestors) next.delete(dir);
        return next;
      });
    }
  };

  if (!skill) return null;

  const canRenderMarkdown = selectedFile ? isMarkdownPath(selectedFile.relativePath) : true;
  const upstream = skill.upstream;
  const upstreamUrl = resolveSkillUpstreamUrl(upstream);
  const upstreamLabel = upstream ? formatSkillUpstreamLabel(upstream) : "";
  const sourceLabel = skill.source === "builtin" ? tr("内置技能", "Built-in Skill") : tr("自定义技能", "Custom Skill");
  const resourceText = summarizeResourceText(skill.resourceSummary, skill.fileCount ?? files.length);
  const metaParts: string[] = [sourceLabel, skill.id];
  if (resourceText) metaParts.push(resourceText);

  const handleOpenSource = () => {
    if (!upstreamUrl) return;
    if (onOpenSource) {
      onOpenSource(upstreamUrl);
      return;
    }
    void invoke("agent_runtime_open_url", { url: upstreamUrl }).catch(() => {});
  };

  const renderTreeNodes = (nodes: SkillFileTreeNode[], depth: number): ReactNode => nodes.map((node) => {
    if (node.type === "dir") {
      const expanded = !collapsedDirs.has(node.path);
      return (
        <div key={`dir:${node.path}`} className="skill-pkg-tree-branch">
          <button
            type="button"
            role="treeitem"
            aria-expanded={expanded}
            className="skill-pkg-tree-row skill-pkg-tree-dir"
            style={{ "--tree-depth": depth } as CSSProperties}
            onClick={() => toggleDir(node.path)}
            title={node.path}
          >
            <TreeChevron expanded={expanded} />
            <FolderGlyph expanded={expanded} />
            <span className="skill-pkg-tree-name">{node.name}</span>
            <span className="skill-pkg-tree-count">{node.fileCount}</span>
          </button>
          {expanded && (
            <div
              className="skill-pkg-tree-group"
              role="group"
              style={{ "--tree-guide-depth": depth } as CSSProperties}
            >
              {renderTreeNodes(node.children, depth + 1)}
            </div>
          )}
        </div>
      );
    }

    const active = node.path === selectedFile?.relativePath;
    return (
      <button
        key={`file:${node.path}`}
        type="button"
        role="treeitem"
        aria-selected={active}
        className={
          active
            ? (hasAnyDir ? "skill-pkg-tree-row skill-pkg-tree-file is-active" : "skill-pkg-tree-row skill-pkg-tree-file is-flat is-active")
            : (hasAnyDir ? "skill-pkg-tree-row skill-pkg-tree-file" : "skill-pkg-tree-row skill-pkg-tree-file is-flat")
        }
        style={{ "--tree-depth": depth } as CSSProperties}
        onClick={() => selectFile(node.path)}
        title={node.path}
      >
        {hasAnyDir && <span className="skill-pkg-tree-spacer" aria-hidden="true" />}
        <FileGlyph kind={node.file.kind} name={node.name} />
        <span className="skill-pkg-tree-name">{node.name}</span>
        <span className="skill-pkg-tree-size">{formatSkillFileSize(node.file.size)}</span>
      </button>
    );
  });

  return (
    <Modal
      ref={modalRef}
      open
      tabIndex={-1}
      className="skill-pkg-modal"
      title={skill.name || skill.id}
      description={skill.description}
      onCancel={onClose}
      onMouseDown={(event: MouseEvent<HTMLDialogElement>) => {
        backdropPressRef.current = isClickOutsideDialog(event);
      }}
      onClick={(event: MouseEvent<HTMLDialogElement>) => {
        const shouldClose = backdropPressRef.current && isClickOutsideDialog(event);
        backdropPressRef.current = false;
        if (shouldClose) onClose();
      }}
      actions={(
        <div className="skill-pkg-footer">
          <div className="skill-pkg-footer-left">
            {skill.source === "custom" && onReveal && (
              <Button variant="text" disabled={busy} onClick={() => onReveal(skill.id)}>
                {tr("打开目录", "Open Folder")}
              </Button>
            )}
            {upstream && onCheckUpdate && (
              <Button variant="text" disabled={busy} onClick={() => onCheckUpdate(skill.id)}>
                {tr("检查更新", "Check for Updates")}
              </Button>
            )}
            {skill.source === "custom" && onRemove && (
              <Button variant="text" disabled={busy} onClick={() => onRemove(skill)}>
                {tr("移除", "Remove")}
              </Button>
            )}
          </div>
          <div className="skill-pkg-footer-right">
            {extraFooterActions}
            <Button variant="capsule" onClick={onClose}>{tr("完成", "Done")}</Button>
          </div>
        </div>
      )}
    >
      <div className="skill-pkg-meta-line">
        <div className="skill-pkg-meta-info">
          <span className="skill-pkg-meta-text" title={skill.packageDir ? `${metaParts.join(" · ")}\n${skill.packageDir}` : metaParts.join(" · ")}>
            {metaParts.join(" · ")}
          </span>
          {upstream && (
            <>
              <span className="skill-pkg-meta-sep" aria-hidden="true">·</span>
              <span className="skill-pkg-meta-source">
                <span className="skill-pkg-meta-source-prefix">{tr("来源", "Source")}</span>
                {upstreamUrl ? (
                  <button
                    type="button"
                    className="skill-pkg-source-link"
                    onClick={handleOpenSource}
                    title={tr("在浏览器中打开 {url}", "Open {url} in browser", { url: upstreamUrl })}
                    aria-label={tr("在浏览器中打开来源 {label}", "Open source {label} in browser", { label: upstreamLabel })}
                  >
                    <span className="skill-pkg-source-link-label">{upstreamLabel}</span>
                    <ExternalLinkGlyph />
                  </button>
                ) : (
                  <span className="skill-pkg-meta-source-static" title={upstream.repoUrl}>
                    {upstreamLabel}
                  </span>
                )}
                {upstream.kind === "skillhub" && upstream.installedVersion && (
                  <span className="skill-pkg-meta-version">· v{upstream.installedVersion}</span>
                )}
              </span>
            </>
          )}
        </div>
        <div className="skill-pkg-meta-actions">
          {upstream?.localModified && (
            <span className="skill-pkg-pill skill-pkg-pill-warn">{tr("本地已修改", "Locally Modified")}</span>
          )}
          {skill.requires && skill.availability && skill.availability.status !== "active" && (
            <span
              className="skill-pkg-pill skill-pkg-pill-warn"
              title={skill.availability.reason}
            >
              {skill.availability.status === "hidden"
                ? tr("本机不适用", "Unavailable here")
                : tr("缺依赖·仅参考", "Ref only")}
            </span>
          )}
          {skill.source === "builtin" && !onToggleEnabled && (
            <span className="skill-pkg-pill">{tr("默认对我的伙伴开启 · 只读", "Enabled for your Partner by default · Read-only")}</span>
          )}
          {onToggleEnabled && (
            <label className="skill-pkg-enable-toggle">
              <span>{enabledLabel ?? (enabled ? tr("已启用", "Enabled") : tr("未启用", "Disabled"))}</span>
              <Switch
                aria-label={enabledLabel ?? tr("启用{name}", "Enable {name}", { name: skill.name || skill.id })}
                checked={Boolean(enabled)}
                disabled={busy}
                onChange={(event) => onToggleEnabled(event.target.checked)}
              />
            </label>
          )}
        </div>
      </div>

      {((skill.requires && skill.availability && skill.availability.status !== "active" && skill.availability.reason)
        || (skill.warnings && skill.warnings.length > 0)) && (
        <div
          className="skill-pkg-notice-strip"
          style={{
            marginBottom: 10,
            padding: "8px 12px",
            borderRadius: 8,
            fontSize: 12,
            lineHeight: 1.5,
            background: "color-mix(in srgb, var(--keyline-status-warning, #f59e0b) 10%, transparent)",
            color: "var(--keyline-text-primary)",
          }}
        >
          {skill.requires && skill.availability && skill.availability.status !== "active" && skill.availability.reason && (
            <div>
              {skill.availability.status === "hidden"
                ? tr("本机暂不适用：{reason}", "Unavailable on this device: {reason}", { reason: skill.availability.reason })
                : tr("本机缺依赖（仅作流程参考）：{reason}", "Missing local dependencies (reference only): {reason}", { reason: skill.availability.reason })}
            </div>
          )}
          {skill.warnings?.map((warn, idx) => (
            <div key={idx}>{warn}</div>
          ))}
        </div>
      )}

      {upstream && (upstream.updateAvailable || upstream.lastCheckError) && (
        <div className={upstream.updateAvailable ? "skill-pkg-banner is-update" : "skill-pkg-banner is-error"}>
          <div className="skill-pkg-banner-copy">
            {upstream.updateAvailable ? (
              <>
                <span className="skill-pkg-banner-title">
                  {upstream.kind === "skillhub" && upstream.upstreamVersion
                    ? tr("上游有新版本 v{version}", "New upstream version v{version}", { version: upstream.upstreamVersion })
                    : tr("上游有新版本", "Upstream update available")}
                  {upstream.upstreamUpdatedAt ? ` · ${formatSkillRelativeTime(upstream.upstreamUpdatedAt)}` : ""}
                </span>
                {upstream.upstreamCommitMessage && (
                  <span className="skill-pkg-banner-sub" title={upstream.upstreamCommitMessage}>
                    {upstream.upstreamCommitMessage}
                  </span>
                )}
              </>
            ) : (
              <span className="skill-pkg-banner-sub">{upstream.lastCheckError}</span>
            )}
          </div>
          {upstream.updateAvailable && onSyncUpstream && (
            <Button
              variant="filled"
              size="small"
              disabled={busy}
              onClick={() => onSyncUpstream(skill.id)}
            >
              {tr("立即更新", "Update Now")}
            </Button>
          )}
        </div>
      )}

      <div className="skill-pkg-body">
        <aside className="skill-pkg-tree" aria-label={tr("技能目录结构", "Skill directory structure")}>
          <div className="skill-pkg-tree-head">
            <span className="skill-pkg-tree-root-label" title={skill.packageDir || skill.id}>
              {skill.id}
            </span>
            <span className="skill-pkg-tree-total">
              {tr("{count} 个文件", files.length === 1 ? "{count} file" : "{count} files", { count: files.length })}
            </span>
          </div>
          <div
            className="skill-pkg-tree-scroll"
            role="tree"
            aria-label={tr("{name} 文件树", "{name} file tree", { name: skill.name || skill.id })}
          >
            {renderTreeNodes(fileTree, 0)}
          </div>
        </aside>

        <section className="skill-pkg-preview" aria-label={tr("文件内容预览", "File content preview")}>
          {selectedFile && (
            <div className="skill-pkg-preview-head">
              <div className="skill-pkg-preview-title">
                <span className="skill-pkg-preview-path" title={selectedFile.relativePath}>
                  {selectedFile.relativePath}
                </span>
                <span className="skill-pkg-preview-size">{formatSkillFileSize(selectedFile.size)}</span>
                {selectedFile.executable && (
                  <span className="skill-pkg-pill">{tr("可执行", "Executable")}</span>
                )}
              </div>
              {canRenderMarkdown && (
                <button
                  type="button"
                  className="skill-pkg-mode-toggle"
                  onClick={() => setRawView((prev) => !prev)}
                >
                  {rawView ? tr("预览", "Preview") : tr("源码", "Source")}
                </button>
              )}
            </div>
          )}

          <div className="skill-pkg-preview-scroll">
            {loadingFile && !fileContent ? (
              <p className="skill-pkg-placeholder">{tr("正在读取文件…", "Reading file…")}</p>
            ) : fileError ? (
              <p className="skill-pkg-error" role="alert">{fileError}</p>
            ) : isPrimaryDoc && !rawView ? (
              <div className="skill-pkg-markdown">
                <ReactMarkdown
                  skipHtml
                  unwrapDisallowed
                  allowedElements={ALLOWED_MARKDOWN_ELEMENTS}
                  remarkPlugins={[[remarkGfm, { singleTilde: false }]]}
                >
                  {skill.instructions}
                </ReactMarkdown>
              </div>
            ) : fileContent?.isBinary ? (
              <div className="skill-pkg-binary">
                <p className="skill-pkg-binary-title">{tr("二进制资源文件", "Binary asset file")}</p>
                <p className="skill-pkg-binary-meta">
                  {fileContent.relativePath} · {formatSkillFileSize(fileContent.size)}
                </p>
                {skill.source === "custom" && onReveal && (
                  <Button variant="capsule" onClick={() => onReveal(skill.id)}>
                    {tr("在{fm}中查看", "Show in {fm}", { fm: fileManagerName() })}
                  </Button>
                )}
              </div>
            ) : fileContent && canRenderMarkdown && !rawView ? (
              <div className="skill-pkg-markdown">
                <ReactMarkdown
                  skipHtml
                  unwrapDisallowed
                  allowedElements={ALLOWED_MARKDOWN_ELEMENTS}
                  remarkPlugins={[[remarkGfm, { singleTilde: false }]]}
                >
                  {fileContent.content}
                </ReactMarkdown>
              </div>
            ) : (
              <pre className="skill-pkg-code">
                <code>{fileContent?.content ?? ""}</code>
              </pre>
            )}

            {fileContent && !fileContent.isBinary && fileContent.nextOffset !== null && (
              <div className="skill-pkg-more">
                <Button variant="text" disabled={loadingFile} onClick={() => { void handleLoadMore(); }}>
                  {loadingFile ? tr("加载中…", "Loading…") : tr("加载更多", "Load More")}
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
    </Modal>
  );
}
