import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  SkillPackageFile,
  SkillPackageFileContent,
  SkillResourceSummary,
  SkillUpstreamSource,
} from "../../packages/agent/protocol";
import { Button, Modal, Switch } from "../../packages/ui/index.js";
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
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 30 * 86_400) return `${Math.floor(diffSec / 86_400)} 天前`;
  return new Date(ts).toLocaleDateString("zh-CN");
}

function summarizeResourceText(summary?: SkillResourceSummary, fileCount?: number): string {
  const parts: string[] = [];
  if (summary) {
    if (summary.scripts > 0) parts.push(`${summary.scripts} 个脚本`);
    if (summary.references > 0) parts.push(`${summary.references} 份文档`);
    if (summary.assets > 0) parts.push(`${summary.assets} 个资源`);
  }
  if (parts.length > 0) return `${fileCount ?? 1} 个文件（${parts.join(" · ")}）`;
  if ((fileCount ?? 1) > 1) return `${fileCount} 个文件`;
  return "";
}

const KIND_LABELS: Record<SkillPackageFile["kind"], string> = {
  skill_doc: "入口",
  script: "脚本",
  reference: "文档",
  asset: "资源",
  other: "文件",
};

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
  return "无法读取该文件内容。";
}

interface SkillPackageModalProps {
  skill: SkillPackageInfo | null;
  busy?: boolean;
  enabled?: boolean;
  enabledLabel?: string;
  onToggleEnabled?: (enabled: boolean) => void;
  onClose: () => void;
  onReveal?: (id: string) => void;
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
  onCheckUpdate,
  onSyncUpstream,
  onRemove,
  extraFooterActions,
}: SkillPackageModalProps) {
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

  const primaryDocPath = useMemo(() => {
    const doc = files.find((f) => f.kind === "skill_doc");
    return doc?.relativePath ?? "SKILL.md";
  }, [files]);

  const [selectedPath, setSelectedPath] = useState<string>("SKILL.md");
  const [rawView, setRawView] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState("");
  const [fileContent, setFileContent] = useState<SkillPackageFileContent | null>(null);

  useEffect(() => {
    if (!skill) return;
    setSelectedPath(primaryDocPath);
    setRawView(false);
    setFileError("");
    setFileContent(null);
  }, [skill?.id, primaryDocPath]);

  const selectedFile = useMemo(
    () => files.find((f) => f.relativePath === selectedPath) ?? files[0],
    [files, selectedPath],
  );

  const isPrimaryDoc = selectedFile?.kind === "skill_doc";
  const hasMultipleFiles = files.length > 1;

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

  if (!skill) return null;

  const canRenderMarkdown = selectedFile ? isMarkdownPath(selectedFile.relativePath) : true;
  const upstream = skill.upstream;
  const sourceLabel = skill.source === "builtin"
    ? "内置技能"
    : upstream?.bundledPreset
      ? "内置精选"
      : "自定义技能";
  const resourceText = summarizeResourceText(skill.resourceSummary, skill.fileCount ?? files.length);
  const metaParts: string[] = [sourceLabel, skill.id];
  if (resourceText) metaParts.push(resourceText);
  if (upstream) {
    if (upstream.kind === "skillhub") {
      metaParts.push(`来源 SkillHub${upstream.installedVersion ? ` · v${upstream.installedVersion}` : ""}`);
    } else {
      metaParts.push(`来源 ${upstream.repoSlug ?? upstream.repoUrl}`);
    }
  }

  return (
    <Modal
      open
      className={hasMultipleFiles ? "skill-pkg-modal skill-pkg-modal-wide" : "skill-pkg-modal"}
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
                打开目录
              </Button>
            )}
            {upstream && onCheckUpdate && (
              <Button variant="text" disabled={busy} onClick={() => onCheckUpdate(skill.id)}>
                检查更新
              </Button>
            )}
            {skill.source === "custom" && onRemove && (
              <Button variant="text" disabled={busy} onClick={() => onRemove(skill)}>
                移除
              </Button>
            )}
          </div>
          <div className="skill-pkg-footer-right">
            {extraFooterActions}
            <Button variant="capsule" onClick={onClose}>完成</Button>
          </div>
        </div>
      )}
    >
      <div className="skill-pkg-meta-line">
        <span className="skill-pkg-meta-text" title={skill.packageDir ? `${metaParts.join(" · ")}\n${skill.packageDir}` : metaParts.join(" · ")}>
          {metaParts.join(" · ")}
        </span>
        <div className="skill-pkg-meta-actions">
          {upstream?.localModified && (
            <span className="skill-pkg-pill skill-pkg-pill-warn">本地已修改</span>
          )}
          {onToggleEnabled && (
            <label className="skill-pkg-enable-toggle">
              <span>{enabledLabel ?? (enabled ? "已启用" : "未启用")}</span>
              <Switch
                aria-label={enabledLabel ?? `启用${skill.name || skill.id}`}
                checked={Boolean(enabled)}
                disabled={busy}
                onChange={(event) => onToggleEnabled(event.target.checked)}
              />
            </label>
          )}
        </div>
      </div>

      {upstream && (upstream.updateAvailable || upstream.lastCheckError) && (
        <div className={upstream.updateAvailable ? "skill-pkg-banner is-update" : "skill-pkg-banner is-error"}>
          <div className="skill-pkg-banner-copy">
            {upstream.updateAvailable ? (
              <>
                <span className="skill-pkg-banner-title">
                  {upstream.kind === "skillhub" && upstream.upstreamVersion
                    ? `上游有新版本 v${upstream.upstreamVersion}`
                    : "上游有新版本"}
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
              立即更新
            </Button>
          )}
        </div>
      )}

      <div className={hasMultipleFiles ? "skill-pkg-body skill-pkg-body-split" : "skill-pkg-body"}>
        {hasMultipleFiles && (
          <aside className="skill-pkg-tree" aria-label="技能目录文件">
            {files.map((file) => {
              const active = file.relativePath === selectedFile?.relativePath;
              return (
                <button
                  key={file.relativePath}
                  type="button"
                  className={active ? "skill-pkg-file is-active" : "skill-pkg-file"}
                  onClick={() => {
                    setSelectedPath(file.relativePath);
                    setRawView(false);
                  }}
                  title={file.relativePath}
                >
                  <span className="skill-pkg-file-kind">{KIND_LABELS[file.kind]}</span>
                  <span className="skill-pkg-file-path">{file.relativePath}</span>
                  <span className="skill-pkg-file-size">{formatSkillFileSize(file.size)}</span>
                </button>
              );
            })}
          </aside>
        )}

        <section className="skill-pkg-preview" aria-label="文件内容预览">
          {selectedFile && (
            <div className="skill-pkg-preview-head">
              <div className="skill-pkg-preview-title">
                <span className="skill-pkg-preview-path">{selectedFile.relativePath}</span>
                <span className="skill-pkg-preview-size">{formatSkillFileSize(selectedFile.size)}</span>
                {selectedFile.executable && (
                  <span className="skill-pkg-pill">可执行</span>
                )}
              </div>
              {canRenderMarkdown && (
                <button
                  type="button"
                  className="skill-pkg-mode-toggle"
                  onClick={() => setRawView((prev) => !prev)}
                >
                  {rawView ? "预览" : "源码"}
                </button>
              )}
            </div>
          )}

          <div className="skill-pkg-preview-scroll">
            {loadingFile && !fileContent ? (
              <p className="skill-pkg-placeholder">正在读取文件…</p>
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
                <p className="skill-pkg-binary-title">二进制资源文件</p>
                <p className="skill-pkg-binary-meta">
                  {fileContent.relativePath} · {formatSkillFileSize(fileContent.size)}
                </p>
                {skill.source === "custom" && onReveal && (
                  <Button variant="capsule" onClick={() => onReveal(skill.id)}>
                    在访达中查看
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
                  {loadingFile ? "加载中…" : "加载更多"}
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
    </Modal>
  );
}
