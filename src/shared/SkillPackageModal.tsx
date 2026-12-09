import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import type {
  SkillPackageFile,
  SkillPackageFileContent,
  SkillResourceSummary,
  SkillUpstreamSource,
} from "../../packages/agent/protocol";
import { Button, Modal } from "../../packages/ui/index.js";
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

export function formatSkillResourceBadges(
  summary?: SkillResourceSummary,
  fileCount?: number,
): string[] {
  const badges: string[] = [];
  if (summary) {
    if (summary.scripts > 0) badges.push(`scripts ${summary.scripts}`);
    if (summary.references > 0) badges.push(`references ${summary.references}`);
    if (summary.assets > 0) badges.push(`assets ${summary.assets}`);
    if (summary.other > 0) badges.push(`其他 ${summary.other}`);
  }
  if (badges.length === 0 && (fileCount ?? 0) > 1) {
    badges.push(`${fileCount} 个文件`);
  }
  return badges;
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

const KIND_LABELS: Record<SkillPackageFile["kind"], string> = {
  skill_doc: "入口",
  script: "脚本",
  reference: "文档",
  asset: "资源",
  other: "文件",
};

const ALLOWED_MARKDOWN_ELEMENTS = [
  "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "code", "pre", "em", "strong", "blockquote", "br", "hr",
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
  onClose: () => void;
  onReveal?: (id: string) => void;
  onReload?: () => void;
  onCheckUpdate?: (id: string) => void;
  onSyncUpstream?: (id: string) => void;
  onRemove?: (skill: SkillPackageInfo) => void;
  extraFooterActions?: ReactNode;
}

export function SkillPackageModal({
  skill,
  busy = false,
  onClose,
  onReveal,
  onReload,
  onCheckUpdate,
  onSyncUpstream,
  onRemove,
  extraFooterActions,
}: SkillPackageModalProps) {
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
      if (!cancelled) {
        setFileContent(res);
      }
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
      setFileContent((prev) => (prev ? {
        ...next,
        content: prev.content + next.content,
      } : next));
    } catch (err) {
      setFileError(errorText(err));
    } finally {
      setLoadingFile(false);
    }
  };

  if (!skill) return null;

  const resourceBadges = formatSkillResourceBadges(skill.resourceSummary, skill.fileCount ?? files.length);
  const canRenderMarkdown = selectedFile ? isMarkdownPath(selectedFile.relativePath) : true;
  const upstream = skill.upstream;

  return (
    <Modal
      open
      className={hasMultipleFiles ? "skill-pkg-modal skill-pkg-modal-wide" : "skill-pkg-modal"}
      title={skill.name || skill.id}
      description={skill.description}
      onCancel={onClose}
      actions={(
        <div className="skill-pkg-footer">
          <div className="skill-pkg-footer-left">
            {skill.source === "custom" && onReveal && (
              <Button variant="text" disabled={busy} onClick={() => onReveal(skill.id)}>
                在访达中打开
              </Button>
            )}
            {skill.source === "custom" && onReload && (
              <Button variant="text" disabled={busy} onClick={onReload}>
                重新读取
              </Button>
            )}
            {upstream && onCheckUpdate && (
              <Button variant="text" disabled={busy} onClick={() => onCheckUpdate(skill.id)}>
                检查上游更新
              </Button>
            )}
            {skill.source === "custom" && onRemove && (
              <Button variant="text" disabled={busy} onClick={() => onRemove(skill)}>
                移除技能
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
      <div className="skill-pkg-meta-bar">
        <span className="skill-pkg-badge skill-pkg-badge-id">{skill.id}</span>
        <span className="skill-pkg-badge">
          {skill.source === "builtin" ? "内置技能" : `${skill.fileCount ?? files.length} 个文件`}
        </span>
        {resourceBadges.map((badge) => (
          <span key={badge} className="skill-pkg-badge skill-pkg-badge-res">{badge}</span>
        ))}
        {skill.packageDir && (
          <span className="skill-pkg-dir" title={skill.packageDir}>
            {skill.packageDir}
          </span>
        )}
      </div>

      {upstream && (
        <div className={upstream.updateAvailable ? "skill-pkg-upstream is-outdated" : "skill-pkg-upstream"}>
          <div className="skill-pkg-upstream-copy">
            <div className="skill-pkg-upstream-line">
              <span className="skill-pkg-upstream-repo">
                {upstream.repoSlug ?? upstream.repoUrl}
              </span>
              <span className="skill-pkg-upstream-meta">
                {upstream.ref} · {upstream.installedCommitSha.slice(0, 7)}
                {upstream.license ? ` · ${upstream.license}` : ""}
              </span>
              {upstream.localModified && (
                <span className="skill-pkg-badge skill-pkg-badge-warn">本地已修改</span>
              )}
              {upstream.updateAvailable ? (
                <span className="skill-pkg-badge skill-pkg-badge-update">发现新版本</span>
              ) : upstream.lastCheckedAt ? (
                <span className="skill-pkg-upstream-checked">
                  已是最新（{formatSkillRelativeTime(upstream.lastCheckedAt)}检查）
                </span>
              ) : null}
            </div>
            {upstream.updateAvailable && upstream.upstreamCommitMessage && (
              <span className="skill-pkg-upstream-commit" title={upstream.upstreamCommitMessage}>
                上游最新提交：{upstream.upstreamCommitMessage}
                {upstream.upstreamUpdatedAt ? `（${formatSkillRelativeTime(upstream.upstreamUpdatedAt)}）` : ""}
              </span>
            )}
            {upstream.lastCheckError && (
              <span className="skill-pkg-upstream-err">{upstream.lastCheckError}</span>
            )}
          </div>
          {upstream.updateAvailable && onSyncUpstream && (
            <Button
              variant="filled"
              size="small"
              disabled={busy}
              onClick={() => onSyncUpstream(skill.id)}
            >
              一键同步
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
                  <span className={`skill-pkg-file-kind is-${file.kind}`}>
                    {KIND_LABELS[file.kind]}
                  </span>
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
                  <span className="skill-pkg-badge skill-pkg-badge-exec">可执行</span>
                )}
              </div>
              {canRenderMarkdown && (
                <button
                  type="button"
                  className="skill-pkg-mode-toggle"
                  onClick={() => setRawView((prev) => !prev)}
                >
                  {rawView ? "渲染预览" : "源码"}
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
                <ReactMarkdown skipHtml unwrapDisallowed allowedElements={ALLOWED_MARKDOWN_ELEMENTS}>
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
                    在访达中查看文件
                  </Button>
                )}
              </div>
            ) : fileContent && canRenderMarkdown && !rawView ? (
              <div className="skill-pkg-markdown">
                <ReactMarkdown skipHtml unwrapDisallowed allowedElements={ALLOWED_MARKDOWN_ELEMENTS}>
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
                  {loadingFile ? "加载中…" : "加载更多内容"}
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
    </Modal>
  );
}
