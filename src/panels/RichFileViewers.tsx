import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { AgentMarkdown } from "./AgentMarkdown";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { HTML_PREVIEW_MAX_BYTES, type HtmlPreviewMode } from "./html-preview-frame";
import { SandboxedHtmlFrame } from "./SandboxedHtmlFrame";
import {
  ARCHIVE_HORIZONTAL_DEFAULT_PX,
  canSniffAsPlainText,
  clampArchiveSplitSize,
  computeArchiveSidebarInitialHeight,
  detectArtifactPreviewKind,
  fileExtension,
  formatArtifactSize,
  inferPreviewMimeType,
  isLikelyUtf8Text,
  parseDelimitedTable,
  resolvePreviewTextForCopy,
  type ArtifactPreviewKind,
} from "./artifact-preview-model";
import {
  columnIndexToLabel,
  parseDocxBytes,
  parseEmlBytes,
  parseEpubBytes,
  parseIworkBytes,
  parseOdpBytes,
  parseOdsBytes,
  parseOdtBytes,
  parsePptxBytes,
  parseRtfBytes,
  parseXlsxBytes,
  sniffLegacyDocFormat,
  type ParsedEmail,
  type ParsedEpub,
  type ParsedPresentation,
  type ParsedRichDocument,
  type ParsedSpreadsheet,
  type RichDocBlock,
  type RichInlineNode,
  type RichTextRun,
} from "./rich-document-parsers";

const ARCHIVE_TEXT_PREVIEW_BYTES = 256 * 1024;

/* --------------------------------------------------------------------------
   Shared Media Blob URL Hook (Revokes cleanly on unmount / change)
   -------------------------------------------------------------------------- */

function useMediaBlobUrls(media: Map<string, { bytes: Uint8Array; mimeType: string }>): Map<string, string> {
  const [urls, setUrls] = useState<Map<string, string>>(() => new Map());

  useEffect(() => {
    if (media.size === 0) {
      setUrls(new Map());
      return;
    }
    const created = new Map<string, string>();
    for (const [key, item] of media) {
      const blob = new Blob([item.bytes.slice().buffer], { type: item.mimeType });
      created.set(key, URL.createObjectURL(blob));
    }
    setUrls(created);
    return () => {
      for (const url of created.values()) {
        URL.revokeObjectURL(url);
      }
    };
  }, [media]);

  return urls;
}

/* --------------------------------------------------------------------------
   Rich Document Renderer (DOCX, ODT, RTF, EPUB chapters)
   -------------------------------------------------------------------------- */

function renderStyledRun(run: RichTextRun, key: string, showRevisions: boolean, onOpenLink: (href: string) => void): ReactNode {
  if (run.revision === "del" && !showRevisions) return null;

  const style: CSSProperties = {};
  if (run.color) style.color = run.color;
  if (run.highlight) style.backgroundColor = run.highlight;

  let content: ReactNode = run.text;
  if (run.code) content = <code className="agent-rich-code">{content}</code>;
  if (run.bold) content = <strong>{content}</strong>;
  if (run.italic) content = <em>{content}</em>;
  if (run.underline) content = <span className="agent-rich-underline">{content}</span>;
  if (run.strike) content = <s>{content}</s>;
  if (run.superscript) content = <sup>{content}</sup>;
  if (run.subscript) content = <sub>{content}</sub>;

  if (run.revision === "ins" && showRevisions) {
    content = <ins className="agent-rich-ins">{content}</ins>;
  } else if (run.revision === "del" && showRevisions) {
    content = <del className="agent-rich-del">{content}</del>;
  }

  if (run.href) {
    return (
      <a
        key={key}
        className="agent-rich-link"
        href={run.href}
        style={Object.keys(style).length ? style : undefined}
        onClick={(e) => {
          e.preventDefault();
          onOpenLink(run.href!);
        }}
      >
        {content}
      </a>
    );
  }

  if (Object.keys(style).length > 0) {
    return (
      <span key={key} className={run.highlight ? "agent-rich-highlight" : undefined} style={style}>
        {content}
      </span>
    );
  }

  return <span key={key}>{content}</span>;
}

function hasVisibleInlinesForMode(inlines: RichInlineNode[], showRevisions: boolean): boolean {
  for (const node of inlines) {
    if (node.type === "image" || node.type === "footnoteRef") return true;
    if (node.type === "run") {
      if (node.run.revision === "del" && !showRevisions) continue;
      if (node.run.text.length > 0) return true;
    }
  }
  return false;
}

function renderInlines(
  inlines: RichInlineNode[],
  mediaUrls: Map<string, string>,
  showRevisions: boolean,
  onOpenLink: (href: string) => void,
  prefix: string,
): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < inlines.length; i += 1) {
    const node = inlines[i]!;
    const key = `${prefix}-${i}`;
    if (node.type === "run") {
      const rendered = renderStyledRun(node.run, key, showRevisions, onOpenLink);
      if (rendered !== null) out.push(rendered);
    } else if (node.type === "break") {
      out.push(<br key={key} />);
    } else if (node.type === "tab") {
      out.push(<span key={key} className="agent-rich-tab">{"\u00a0\u00a0\u00a0\u00a0"}</span>);
    } else if (node.type === "footnoteRef") {
      out.push(
        <sup key={key} className="agent-rich-fn-ref" title={`脚注 ${node.label}`}>
          [{node.label}]
        </sup>,
      );
    } else if (node.type === "image") {
      const url = mediaUrls.get(node.image.mediaPath);
      if (url) {
        const imgStyle: CSSProperties | undefined = node.image.widthPx
          ? { maxWidth: `min(100%, ${Math.max(40, Math.min(node.image.widthPx, 920))}px)` }
          : undefined;
        out.push(
          <img
            key={key}
            className="agent-rich-img"
            src={url}
            alt={node.image.alt || ""}
            style={imgStyle}
          />,
        );
      }
    }
  }
  return out;
}

function renderRichBlocks(
  blocks: RichDocBlock[],
  mediaUrls: Map<string, string>,
  showRevisions: boolean,
  onOpenLink: (href: string) => void,
  prefix: string,
): ReactNode[] {
  const out: ReactNode[] = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const key = `${prefix}-b${i}`;

    if (block.type === "divider") {
      out.push(
        block.pageBreak ? (
          <div key={key} className="agent-rich-page-break" aria-label="分页符">
            <span>分页</span>
          </div>
        ) : (
          <hr key={key} className="agent-rich-hr" />
        ),
      );
      continue;
    }

    if (block.type === "heading") {
      if (!hasVisibleInlinesForMode(block.inlines, showRevisions)) continue;
      const children = renderInlines(block.inlines, mediaUrls, showRevisions, onOpenLink, key);
      const style: CSSProperties | undefined = block.align ? { textAlign: block.align } : undefined;
      const cls = `agent-rich-h agent-rich-h${block.level}`;
      if (block.level === 1) out.push(<h1 key={key} className={cls} style={style}>{children}</h1>);
      else if (block.level === 2) out.push(<h2 key={key} className={cls} style={style}>{children}</h2>);
      else if (block.level === 3) out.push(<h3 key={key} className={cls} style={style}>{children}</h3>);
      else if (block.level === 4) out.push(<h4 key={key} className={cls} style={style}>{children}</h4>);
      else if (block.level === 5) out.push(<h5 key={key} className={cls} style={style}>{children}</h5>);
      else out.push(<h6 key={key} className={cls} style={style}>{children}</h6>);
      continue;
    }

    if (block.type === "paragraph") {
      if (!hasVisibleInlinesForMode(block.inlines, showRevisions)) continue;
      const children = renderInlines(block.inlines, mediaUrls, showRevisions, onOpenLink, key);
      const style: CSSProperties = {};
      if (block.align) style.textAlign = block.align;
      if (block.indentLevel && !block.quote) style.paddingInlineStart = `${block.indentLevel * 18}px`;
      if (block.shading) style.backgroundColor = `${block.shading}26`;
      const cls = block.quote
        ? "agent-rich-quote"
        : block.shading
          ? "agent-rich-p agent-rich-shaded"
          : "agent-rich-p";
      out.push(
        <p key={key} className={cls} style={Object.keys(style).length ? style : undefined}>
          {children}
        </p>,
      );
      continue;
    }

    if (block.type === "list") {
      const visibleItems = block.items.filter(
        (item) => hasVisibleInlinesForMode(item.inlines, showRevisions) || (item.children && item.children.length > 0),
      );
      if (visibleItems.length === 0) continue;
      const hasCustomMarkers = visibleItems.some((item) => Boolean(item.marker));
      const ListTag = block.ordered ? "ol" : "ul";
      out.push(
        <ListTag
          key={key}
          className={hasCustomMarkers ? "agent-rich-list agent-rich-list-custom" : "agent-rich-list"}
        >
          {visibleItems.map((item, idx) => (
            <li
              key={`${key}-li${idx}`}
              className="agent-rich-list-item"
              style={item.level > 0 ? { marginInlineStart: `${item.level * 18}px` } : undefined}
            >
              {hasCustomMarkers && (
                <span className="agent-rich-list-marker" aria-hidden="true">
                  {item.marker || (block.ordered ? `${idx + 1}.` : "•")}
                </span>
              )}
              <div className="agent-rich-list-body">
                {renderInlines(item.inlines, mediaUrls, showRevisions, onOpenLink, `${key}-li${idx}`)}
                {item.children && item.children.length > 0 && renderRichBlocks(
                  item.children,
                  mediaUrls,
                  showRevisions,
                  onOpenLink,
                  `${key}-li${idx}-c`,
                )}
              </div>
            </li>
          ))}
        </ListTag>,
      );
      continue;
    }

    if (block.type === "table") {
      out.push(
        <div key={key} className="agent-rich-table-wrap">
          <table className="agent-rich-table">
            <tbody>
              {block.rows.map((row, rIdx) => (
                <tr key={`${key}-r${rIdx}`} data-header={row.isHeader || undefined}>
                  {row.cells.map((cell, cIdx) => {
                    const CellTag = cell.header || row.isHeader ? "th" : "td";
                    const cellStyle: CSSProperties = {};
                    if (cell.shading) cellStyle.backgroundColor = `${cell.shading}33`;
                    if (cell.vAlign) cellStyle.verticalAlign = cell.vAlign === "center" ? "middle" : cell.vAlign;
                    return (
                      <CellTag
                        key={`${key}-r${rIdx}-c${cIdx}`}
                        colSpan={cell.colSpan}
                        rowSpan={cell.rowSpan}
                        style={Object.keys(cellStyle).length ? cellStyle : undefined}
                      >
                        {cell.blocks.length > 0
                          ? renderRichBlocks(cell.blocks, mediaUrls, showRevisions, onOpenLink, `${key}-r${rIdx}-c${cIdx}`)
                          : "\u00a0"}
                      </CellTag>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
    }
  }

  return out;
}

export function RichDocumentView({
  doc,
  showRevisions = false,
  onOpenLink,
  embedded = false,
}: {
  doc: ParsedRichDocument;
  showRevisions?: boolean;
  onOpenLink: (href: string) => void;
  embedded?: boolean;
}) {
  const mediaUrls = useMediaBlobUrls(doc.media);
  const renderedBlocks = useMemo(
    () => renderRichBlocks(doc.blocks, mediaUrls, showRevisions, onOpenLink, "doc"),
    [doc.blocks, mediaUrls, showRevisions, onOpenLink],
  );

  return (
    <article className={embedded ? "agent-file-document agent-rich-doc agent-zip-doc" : "agent-file-document agent-rich-doc"}>
      {renderedBlocks.length > 0 ? (
        renderedBlocks
      ) : (
        <p className="agent-file-notice">文档内容为空，或仅包含暂不支持直接预览的复杂排版，可点击右上角用系统应用打开。</p>
      )}
      {doc.footnotes.length > 0 && (
        <footer className="agent-rich-footnotes" aria-label="脚注">
          <div className="agent-rich-footnotes-title">注释</div>
          <ol className="agent-rich-footnotes-list">
            {doc.footnotes.map((fn) => (
              <li key={fn.id}>
                <span className="agent-rich-fn-label">[{fn.label}]</span>
                <div className="agent-rich-fn-content">
                  {renderRichBlocks(fn.blocks, mediaUrls, showRevisions, onOpenLink, `fn-${fn.id}`)}
                </div>
              </li>
            ))}
          </ol>
        </footer>
      )}
    </article>
  );
}

/* --------------------------------------------------------------------------
   Spreadsheet Viewer (XLSX, XLSM, ODS)
   -------------------------------------------------------------------------- */

export function SpreadsheetView({ data }: { data: ParsedSpreadsheet }) {
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);

  useEffect(() => {
    setActiveSheetIdx(0);
  }, [data]);

  if (data.sheets.length === 0) {
    return <p className="agent-file-notice" role="status">工作簿中没有可显示的工作表。</p>;
  }

  const sheet = data.sheets[activeSheetIdx] ?? data.sheets[0]!;
  const colCount = sheet.rows[0]?.length ?? 0;

  return (
    <div className="agent-sheet-viewer">
      <div className="agent-sheet-toolbar">
        <div className="agent-sheet-tabs" role="tablist" aria-label="工作表列表">
          {data.sheets.map((s, idx) => (
            <button
              key={`${s.name}-${idx}`}
              type="button"
              role="tab"
              aria-selected={idx === activeSheetIdx}
              className="agent-sheet-tab"
              onClick={() => setActiveSheetIdx(idx)}
            >
              {s.name}
            </button>
          ))}
        </div>
        <span className="agent-sheet-stats">
          {sheet.totalRows} 行 × {sheet.totalCols} 列
        </span>
      </div>
      <div className="agent-sheet-scroll">
        {sheet.rows.length === 0 || colCount === 0 ? (
          <p className="agent-file-notice" style={{ padding: "16px" }}>该工作表为空。</p>
        ) : (
          <table className="agent-sheet-table">
            <thead>
              <tr>
                <th className="agent-sheet-corner" aria-label="行号" />
                {Array.from({ length: colCount }, (_, cIdx) => (
                  <th key={cIdx} className="agent-sheet-col-head">
                    {columnIndexToLabel(cIdx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  <th className="agent-sheet-row-head">{rIdx + 1}</th>
                  {row.map((cell, cIdx) => {
                    if (cell.hidden) return null;
                    return (
                      <td
                        key={cIdx}
                        colSpan={cell.colSpan}
                        rowSpan={cell.rowSpan}
                        data-type={cell.rawType}
                      >
                        {cell.value}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {(sheet.truncatedRows || sheet.truncatedCols) && (
        <div className="agent-sheet-footer-notice">
          当前仅预览前 {sheet.rows.length} 行 × {colCount} 列（共 {sheet.totalRows} 行 × {sheet.totalCols} 列），用系统应用打开可查看完整数据。
        </div>
      )}
    </div>
  );
}

/* --------------------------------------------------------------------------
   Presentation Viewer (PPTX, ODP)
   -------------------------------------------------------------------------- */

export function PresentationView({
  data,
  onOpenLink,
}: {
  data: ParsedPresentation;
  onOpenLink: (href: string) => void;
}) {
  const mediaUrls = useMediaBlobUrls(data.media);
  const hasAnyNotes = useMemo(() => data.slides.some((s) => Boolean(s.notes)), [data.slides]);
  const [showNotes, setShowNotes] = useState(false);

  if (data.slides.length === 0) {
    return <p className="agent-file-notice" role="status">演示文稿中没有可解析的幻灯片内容。</p>;
  }

  return (
    <div className="agent-slides-deck">
      <div className="agent-slides-bar">
        <span>共 {data.slides.length} 页幻灯片</span>
        {hasAnyNotes && (
          <button
            type="button"
            className="agent-slides-notes-toggle"
            aria-pressed={showNotes}
            onClick={() => setShowNotes((v) => !v)}
          >
            {showNotes ? "隐藏备注" : "显示演讲者备注"}
          </button>
        )}
      </div>
      <div className="agent-slides-list">
        {data.slides.map((slide) => (
          <section key={slide.index} className="agent-slide-card" aria-label={`第 ${slide.index} 页幻灯片`}>
            <header className="agent-slide-card-head">
              <span className="agent-slide-num">
                {String(slide.index).padStart(2, "0")} / {String(data.slides.length).padStart(2, "0")}
              </span>
              {slide.title && <h3 className="agent-slide-title">{slide.title}</h3>}
            </header>
            {slide.subtitle && <p className="agent-slide-subtitle">{slide.subtitle}</p>}
            <div className="agent-slide-body agent-rich-doc">
              {renderRichBlocks(slide.blocks, mediaUrls, false, onOpenLink, `slide-${slide.index}`)}
              {slide.images.length > 0 && (
                <div className="agent-slide-images">
                  {slide.images.map((img, idx) => {
                    const url = mediaUrls.get(img.mediaPath);
                    if (!url) return null;
                    return (
                      <img
                        key={`${slide.index}-img-${idx}`}
                        className="agent-slide-img"
                        src={url}
                        alt={img.alt || `第 ${slide.index} 页插图`}
                      />
                    );
                  })}
                </div>
              )}
              {!slide.title && !slide.subtitle && slide.blocks.length === 0 && slide.images.length === 0 && (
                <p className="agent-file-notice">（此页仅包含装饰图形或空白内容）</p>
              )}
            </div>
            {showNotes && slide.notes && (
              <footer className="agent-slide-notes">
                <strong>演讲者备注</strong>
                <p>{slide.notes}</p>
              </footer>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

/* --------------------------------------------------------------------------
   EPUB E-Book Viewer
   -------------------------------------------------------------------------- */

export function EpubView({
  data,
  onOpenLink,
}: {
  data: ParsedEpub;
  onOpenLink: (href: string) => void;
}) {
  const [chapterIdx, setChapterIdx] = useState(0);

  useEffect(() => {
    setChapterIdx(0);
  }, [data]);

  const chapter = data.chapters[chapterIdx] ?? data.chapters[0];
  const chapterDoc = useMemo<ParsedRichDocument | null>(() => {
    if (!chapter) return null;
    return {
      format: "epub",
      title: data.title,
      author: data.author,
      blocks: chapter.blocks,
      footnotes: [],
      media: data.media,
      hasRevisions: false,
      warnings: [],
    };
  }, [chapter, data.author, data.media, data.title]);

  if (!chapterDoc || data.chapters.length === 0) {
    return <p className="agent-file-notice" role="status">电子书中没有可读取的章节内容。</p>;
  }

  return (
    <div className="agent-epub-viewer">
      <div className="agent-epub-nav">
        <button
          type="button"
          className="agent-epub-nav-btn"
          disabled={chapterIdx <= 0}
          onClick={() => setChapterIdx((i) => Math.max(0, i - 1))}
        >
          上一章
        </button>
        <select
          className="agent-epub-select"
          aria-label="选择章节"
          value={chapterIdx}
          onChange={(e) => setChapterIdx(Number(e.target.value))}
        >
          {data.chapters.map((ch, idx) => (
            <option key={`${ch.id}-${idx}`} value={idx}>
              {idx + 1}/{data.chapters.length} · {ch.title}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="agent-epub-nav-btn"
          disabled={chapterIdx >= data.chapters.length - 1}
          onClick={() => setChapterIdx((i) => Math.min(data.chapters.length - 1, i + 1))}
        >
          下一章
        </button>
      </div>
      <div className="agent-epub-scroll">
        <RichDocumentView doc={chapterDoc} onOpenLink={onOpenLink} />
      </div>
    </div>
  );
}

/* --------------------------------------------------------------------------
   EML Email Viewer
   -------------------------------------------------------------------------- */

export function EmailView({ data }: { data: ParsedEmail }) {
  const [mode, setMode] = useState<"html" | "text">(() => (data.htmlBody ? "html" : "text"));

  useEffect(() => {
    setMode(data.htmlBody ? "html" : "text");
  }, [data]);

  return (
    <div className="agent-email-viewer">
      <header className="agent-email-head">
        <h3 className="agent-email-subject">{data.subject}</h3>
        <dl className="agent-email-meta">
          {data.from && (
            <div>
              <dt>发件人</dt>
              <dd>{data.from}</dd>
            </div>
          )}
          {data.to && (
            <div>
              <dt>收件人</dt>
              <dd>{data.to}</dd>
            </div>
          )}
          {data.cc && (
            <div>
              <dt>抄送</dt>
              <dd>{data.cc}</dd>
            </div>
          )}
          {data.date && (
            <div>
              <dt>日期</dt>
              <dd>{data.date}</dd>
            </div>
          )}
        </dl>
        {data.attachments.length > 0 && (
          <div className="agent-email-attachments" aria-label="邮件附件列表">
            {data.attachments.map((att, idx) => (
              <span key={`${att.filename}-${idx}`} className="agent-email-att-pill" title={att.filename}>
                {att.filename} · {formatArtifactSize(att.size)}
              </span>
            ))}
          </div>
        )}
        {data.htmlBody && data.textBody && (
          <div className="agent-email-mode-row">
            <div className="agent-file-mode-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "html"}
                className="agent-file-mode-tab"
                onClick={() => setMode("html")}
              >
                富文本
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "text"}
                className="agent-file-mode-tab"
                onClick={() => setMode("text")}
              >
                纯文本
              </button>
            </div>
          </div>
        )}
      </header>
      <div className="agent-email-body">
        {mode === "html" && data.htmlBody ? (
          <SandboxedHtmlFrame className="agent-file-html-frame" mode="static" html={data.htmlBody} title={data.subject} />
        ) : data.textBody ? (
          <article className="agent-file-document agent-email-plain">
            <pre data-plain-text="true">{data.textBody}</pre>
          </article>
        ) : (
          <p className="agent-file-notice" style={{ padding: "16px" }}>邮件正文为空。</p>
        )}
      </div>
    </div>
  );
}

/* --------------------------------------------------------------------------
   Font Specimen Viewer (TTF, OTF, WOFF, WOFF2)
   -------------------------------------------------------------------------- */

export function FontSpecimenView({ bytes, name }: { bytes: Uint8Array; name: string }) {
  const [family, setFamily] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [sample, setSample] = useState("敏捷的棕色狐狸跃过懒狗 · The quick brown fox jumps over the lazy dog 0123456789");

  useEffect(() => {
    let cancelled = false;
    let loadedFace: FontFace | null = null;
    const uniqueFamily = `keyline-preview-font-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setFamily(null);
    setError("");

    if (typeof FontFace === "undefined" || typeof document === "undefined" || !document.fonts) {
      setError("当前环境不支持字体实时预览。");
      return;
    }

    const face = new FontFace(uniqueFamily, bytes.slice().buffer);
    void face.load()
      .then((ready) => {
        if (cancelled) return;
        loadedFace = ready;
        document.fonts.add(ready);
        setFamily(uniqueFamily);
      })
      .catch(() => {
        if (!cancelled) setError("无法解析该字体文件，可用系统字体册打开查看。");
      });

    return () => {
      cancelled = true;
      if (loadedFace) {
        document.fonts.delete(loadedFace);
      }
    };
  }, [bytes, name]);

  if (error) {
    return <p className="agent-file-notice" role="alert">{error}</p>;
  }
  if (!family) {
    return <p role="status">正在加载字体预览…</p>;
  }

  return (
    <article className="agent-file-document agent-font-specimen">
      <input
        type="text"
        className="agent-font-input"
        aria-label="自定义字体测试文本"
        value={sample}
        onChange={(e) => setSample(e.target.value)}
        placeholder="输入任意文字以测试字体效果…"
      />
      {[40, 28, 20, 14].map((px) => (
        <div key={px} className="agent-font-row">
          <span className="agent-font-size-tag">{px}px</span>
          <p className="agent-font-sample" style={{ fontFamily: `"${family}", sans-serif`, fontSize: `${px}px` }}>
            {sample || "AaBbCc 中文示例 0123456789"}
          </p>
        </div>
      ))}
      <div className="agent-font-charset" style={{ fontFamily: `"${family}", sans-serif` }}>
        <div>ABCDEFGHIJKLMNOPQRSTUVWXYZ</div>
        <div>abcdefghijklmnopqrstuvwxyz</div>
        <div>0123456789 !@#$%^&amp;*()_+-=[]{"{}"};:&apos;&quot;,./?&lt;&gt;</div>
      </div>
    </article>
  );
}

/* --------------------------------------------------------------------------
   Unified Archive Explorer (ZIP, TAR, TAR.GZ / TGZ) with Rich Nested Previews
   -------------------------------------------------------------------------- */

export interface ArchiveBrowserEntry {
  name: string;
  isDirectory: boolean;
  size: number;
}

type ArchiveEntryPreviewState =
  | { kind: "image"; url: string }
  | { kind: "pdf"; url: string }
  | { kind: "rich-doc"; doc: ParsedRichDocument }
  | { kind: "spreadsheet"; data: ParsedSpreadsheet }
  | { kind: "presentation"; data: ParsedPresentation }
  | { kind: "epub"; data: ParsedEpub }
  | { kind: "email"; data: ParsedEmail }
  | { kind: "font"; bytes: Uint8Array; name: string }
  | { kind: "html"; html: string; truncated: boolean; mode: HtmlPreviewMode }
  | { kind: "csv"; headers: string[]; rows: string[][]; truncatedRows: boolean; rawText: string; truncated: boolean }
  | { kind: "text"; text: string; entryKind: ArtifactPreviewKind; truncated: boolean }
  | { kind: "error"; message: string };

function ArchiveCopyGlyph({ copied }: { copied: boolean }) {
  if (copied) {
    return (
      <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none"
        stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.2 8.4 6.5 11.7 13 4.8" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.6" />
      <path d="M10.5 5.5V4.1A1.6 1.6 0 0 0 8.9 2.5H4.1A1.6 1.6 0 0 0 2.5 4.1v4.8a1.6 1.6 0 0 0 1.6 1.6h1.4" />
    </svg>
  );
}

function isMacOsMetadataEntry(name: string): boolean {
  const norm = name.replaceAll("\\", "/");
  return norm.startsWith("__MACOSX/")
    || norm.includes("/__MACOSX/")
    || norm.endsWith("/.DS_Store")
    || norm === ".DS_Store"
    || /(?:^|\/)\._[^/]+$/.test(norm);
}

function tryFormatJsonText(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export function ArchiveExplorerView<T extends ArchiveBrowserEntry>({
  entries,
  extractEntry,
  onOpenLink,
  compact = false,
}: {
  entries: T[];
  extractEntry: (entry: T) => Promise<Uint8Array>;
  onOpenLink: (href: string) => void;
  compact?: boolean;
}) {
  const explorerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startCoord: number; startSize: number; containerSize: number } | null>(null);

  const fileEntries = useMemo(() => {
    const allFiles = entries.filter((e) => !e.isDirectory);
    const cleaned = allFiles.filter((e) => !isMacOsMetadataEntry(e.name));
    return cleaned.length > 0 ? cleaned : allFiles;
  }, [entries]);

  const totalUncompressed = useMemo(
    () => fileEntries.reduce((sum, e) => sum + e.size, 0),
    [fileEntries],
  );
  const [selectedName, setSelectedName] = useState<string>(() => fileEntries[0]?.name ?? "");
  const [entryPreview, setEntryPreview] = useState<ArchiveEntryPreviewState | null>(null);
  const [loadingEntry, setLoadingEntry] = useState(false);
  const [listCollapsed, setListCollapsed] = useState(false);
  const [customSplitSize, setCustomSplitSize] = useState<number | null>(null);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "error">("idle");
  const [copiedPartial, setCopiedPartial] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const copySeqRef = useRef(0);

  const orientation: "vertical" | "horizontal" = compact ? "vertical" : "horizontal";
  const defaultSplitSize = useMemo(
    () => (orientation === "vertical"
      ? computeArchiveSidebarInitialHeight(fileEntries.length)
      : ARCHIVE_HORIZONTAL_DEFAULT_PX),
    [fileEntries.length, orientation],
  );
  const activeSplitSize = customSplitSize ?? defaultSplitSize;

  useEffect(() => {
    setCustomSplitSize(null);
    setListCollapsed(false);
  }, [orientation, entries]);

  const handleResizerPointerDown = useCallback((e: PointerEvent<HTMLDivElement>) => {
    const explorer = explorerRef.current;
    if (!explorer) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = explorer.getBoundingClientRect();
    const containerSize = orientation === "vertical" ? rect.height : rect.width;
    const sidebarEl = explorer.querySelector<HTMLElement>(".agent-zip-sidebar");
    const currentActual = sidebarEl
      ? (orientation === "vertical" ? sidebarEl.getBoundingClientRect().height : sidebarEl.getBoundingClientRect().width)
      : activeSplitSize;
    dragRef.current = {
      startCoord: orientation === "vertical" ? e.clientY : e.clientX,
      startSize: currentActual,
      containerSize,
    };
    setDraggingSplit(true);
  }, [activeSplitSize, orientation]);

  const handleResizerPointerMove = useCallback((e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const coord = orientation === "vertical" ? e.clientY : e.clientX;
    const next = clampArchiveSplitSize(drag.startSize + (coord - drag.startCoord), drag.containerSize, orientation);
    setCustomSplitSize(next);
  }, [orientation]);

  const finishResizerDrag = useCallback((e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    setDraggingSplit(false);
  }, []);

  const handleResizerKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    const step = 28;
    const decKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
    const incKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
    if (e.key !== decKey && e.key !== incKey && e.key !== "Home") return;
    e.preventDefault();
    if (e.key === "Home") {
      setCustomSplitSize(null);
      return;
    }
    const rect = explorerRef.current?.getBoundingClientRect();
    const containerSize = rect ? (orientation === "vertical" ? rect.height : rect.width) : 600;
    const delta = e.key === incKey ? step : -step;
    setCustomSplitSize(clampArchiveSplitSize(activeSplitSize + delta, containerSize, orientation));
  }, [activeSplitSize, orientation]);

  const selectedEntry = useMemo(
    () => fileEntries.find((e) => e.name === selectedName) ?? fileEntries[0],
    [fileEntries, selectedName],
  );

  useEffect(() => {
    if (!selectedEntry) {
      setEntryPreview(null);
      return;
    }
    const entryKind = detectArtifactPreviewKind({ name: selectedEntry.name, mimeType: "" });
    if (entryKind === "zip" || entryKind === "archive" || entryKind === "video" || entryKind === "audio") {
      setEntryPreview({ kind: "error", message: "此条目格式不支持在压缩包内直接展开，可保存压缩包后解压查看。" });
      return;
    }
    if (entryKind === "unsupported" && !canSniffAsPlainText(selectedEntry.name)) {
      setEntryPreview({ kind: "error", message: "此条目为二进制文件，请保存压缩包后解压查看。" });
      return;
    }

    let cancelled = false;
    let blobUrl: string | undefined;
    setLoadingEntry(true);
    setEntryPreview(null);

    void extractEntry(selectedEntry)
      .then(async (extracted) => {
        if (cancelled) return;
        const ext = fileExtension(selectedEntry.name);

        if (entryKind === "image") {
          const blob = new Blob([extracted.slice().buffer], {
            type: inferPreviewMimeType({ name: selectedEntry.name, mimeType: "" }),
          });
          blobUrl = URL.createObjectURL(blob);
          setEntryPreview({ kind: "image", url: blobUrl });
          return;
        }
        if (entryKind === "pdf") {
          const blob = new Blob([extracted.slice().buffer], { type: "application/pdf" });
          blobUrl = URL.createObjectURL(blob);
          setEntryPreview({ kind: "pdf", url: blobUrl });
          return;
        }
        if (entryKind === "docx") {
          const doc = ext === "odt" ? await parseOdtBytes(extracted) : await parseDocxBytes(extracted);
          if (!cancelled) setEntryPreview({ kind: "rich-doc", doc });
          return;
        }
        if (entryKind === "rtf") {
          setEntryPreview({ kind: "rich-doc", doc: parseRtfBytes(extracted) });
          return;
        }
        if (entryKind === "legacy-doc") {
          const sniff = sniffLegacyDocFormat(extracted);
          if (sniff === "docx") {
            const doc = await parseDocxBytes(extracted);
            if (!cancelled) setEntryPreview({ kind: "rich-doc", doc });
          } else if (sniff === "rtf") {
            setEntryPreview({ kind: "rich-doc", doc: parseRtfBytes(extracted) });
          } else if (sniff === "html") {
            setEntryPreview({ kind: "html", html: new TextDecoder("utf-8", { fatal: false }).decode(extracted), truncated: false, mode: "static" });
          } else if (sniff === "text") {
            const truncated = extracted.byteLength > ARCHIVE_TEXT_PREVIEW_BYTES;
            const slice = truncated ? extracted.subarray(0, ARCHIVE_TEXT_PREVIEW_BYTES) : extracted;
            setEntryPreview({ kind: "text", text: new TextDecoder("utf-8", { fatal: false }).decode(slice), entryKind: "text", truncated });
          } else {
            setEntryPreview({ kind: "error", message: "压缩包内的旧版二进制 .doc 文件暂不支持直接展开，请保存压缩包后解压查看。" });
          }
          return;
        }
        if (entryKind === "spreadsheet") {
          const data = ext === "ods" ? await parseOdsBytes(extracted) : await parseXlsxBytes(extracted);
          if (!cancelled) setEntryPreview({ kind: "spreadsheet", data });
          return;
        }
        if (entryKind === "presentation") {
          const data = ext === "odp" ? await parseOdpBytes(extracted) : await parsePptxBytes(extracted);
          if (!cancelled) setEntryPreview({ kind: "presentation", data });
          return;
        }
        if (entryKind === "iwork") {
          const parsed = await parseIworkBytes(extracted);
          if (cancelled) return;
          if (parsed.kind === "pdf") {
            blobUrl = URL.createObjectURL(new Blob([parsed.bytes.slice().buffer], { type: "application/pdf" }));
            setEntryPreview({ kind: "pdf", url: blobUrl });
          } else if (parsed.kind === "image") {
            blobUrl = URL.createObjectURL(new Blob([parsed.bytes.slice().buffer], { type: parsed.mimeType }));
            setEntryPreview({ kind: "image", url: blobUrl });
          } else {
            setEntryPreview({ kind: "error", message: "该 iWork 文件未包含内嵌预览图，请保存压缩包后解压查看。" });
          }
          return;
        }
        if (entryKind === "epub") {
          const data = await parseEpubBytes(extracted);
          if (!cancelled) setEntryPreview({ kind: "epub", data });
          return;
        }
        if (entryKind === "email") {
          setEntryPreview({ kind: "email", data: parseEmlBytes(extracted) });
          return;
        }
        if (entryKind === "font") {
          setEntryPreview({ kind: "font", bytes: extracted, name: selectedEntry.name });
          return;
        }

        if (entryKind === "unsupported" && !isLikelyUtf8Text(extracted)) {
          setEntryPreview({ kind: "error", message: "此条目为二进制格式，暂不支持直接展开，请保存压缩包后解压查看。" });
          return;
        }

        if (entryKind === "html") {
          if (extracted.byteLength > HTML_PREVIEW_MAX_BYTES) {
            setEntryPreview({ kind: "error", message: "此 HTML 条目超过 16 MiB 内置预览上限，请保存压缩包后解压查看。" });
            return;
          }
          setEntryPreview({
            kind: "html",
            html: new TextDecoder("utf-8", { fatal: false }).decode(extracted),
            truncated: false,
            mode: "interactive",
          });
          return;
        }

        const truncated = extracted.byteLength > ARCHIVE_TEXT_PREVIEW_BYTES;
        const slice = truncated ? extracted.subarray(0, ARCHIVE_TEXT_PREVIEW_BYTES) : extracted;
        const decoded = new TextDecoder("utf-8", { fatal: false }).decode(slice);

        if (entryKind === "csv") {
          const parsed = parseDelimitedTable(decoded, ext === "tsv" ? "\t" : ",", 200);
          if (parsed.headers.length > 0) {
            setEntryPreview({ kind: "csv", ...parsed, rawText: decoded, truncated });
            return;
          }
        }
        const formatted = ext === "json" && !truncated ? tryFormatJsonText(decoded) : decoded;
        setEntryPreview({ kind: "text", text: formatted, entryKind, truncated });
      })
      .catch((err) => {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "无法解压预览此文件。";
          setEntryPreview({ kind: "error", message: msg });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingEntry(false);
      });

    return () => {
      cancelled = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [extractEntry, selectedEntry]);

  useEffect(() => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyStatus("idle");
    setCopiedPartial(false);
  }, [selectedEntry?.name, entries]);

  useEffect(() => () => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
  }, []);

  const copyableEntry = useMemo(() => {
    if (!entryPreview) return null;
    if (entryPreview.kind === "text" && entryPreview.text.length > 0) {
      return { text: entryPreview.text, truncated: entryPreview.truncated };
    }
    if (entryPreview.kind === "html" && entryPreview.html.length > 0) {
      return { text: entryPreview.html, truncated: entryPreview.truncated };
    }
    if (entryPreview.kind === "csv" && entryPreview.rawText.length > 0) {
      return { text: entryPreview.rawText, truncated: entryPreview.truncated };
    }
    return null;
  }, [entryPreview]);

  const handleCopyEntry = useCallback(async () => {
    if (!selectedEntry || !copyableEntry || copyStatus === "copying") return;
    const seq = ++copySeqRef.current;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (copyableEntry.truncated) {
      setCopyStatus("copying");
    }
    try {
      const resolved = await resolvePreviewTextForCopy({
        text: copyableEntry.text,
        truncated: copyableEntry.truncated,
        fileSize: selectedEntry.size,
        loadFullBytes: () => extractEntry(selectedEntry),
      });
      if (copySeqRef.current !== seq) return;
      await copyTextToClipboard(resolved.text);
      if (copySeqRef.current !== seq) return;
      setCopiedPartial(!resolved.copiedFullFile);
      setCopyStatus("copied");
      copyTimerRef.current = window.setTimeout(() => {
        setCopyStatus("idle");
        setCopiedPartial(false);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      if (copySeqRef.current !== seq) return;
      setCopiedPartial(false);
      setCopyStatus("error");
      copyTimerRef.current = window.setTimeout(() => {
        setCopyStatus("idle");
        copyTimerRef.current = null;
      }, 2000);
    }
  }, [copyStatus, copyableEntry, extractEntry, selectedEntry]);

  const explorerStyle = useMemo<CSSProperties>(
    () => ({ "--zip-split-size": `${activeSplitSize}px` } as CSSProperties),
    [activeSplitSize],
  );

  if (fileEntries.length === 0) {
    return <p role="status">压缩包内没有可列出的文件，可保存到本地后解压查看。</p>;
  }

  const isPaneFullBleed = entryPreview?.kind === "pdf"
    || entryPreview?.kind === "html"
    || entryPreview?.kind === "spreadsheet"
    || entryPreview?.kind === "epub"
    || entryPreview?.kind === "email";

  return (
    <div
      ref={explorerRef}
      className="agent-zip-explorer"
      data-orientation={orientation}
      data-collapsed={listCollapsed || undefined}
      data-dragging={draggingSplit || undefined}
      style={explorerStyle}
    >
      <div className="agent-zip-sidebar">
        <div className="agent-zip-summary">
          <span className="agent-zip-summary-text">
            共 {fileEntries.length} 个文件 · 解压约 {formatArtifactSize(totalUncompressed)}
          </span>
          {orientation === "vertical" && (
            <button
              type="button"
              className="agent-zip-collapse-btn"
              aria-expanded={!listCollapsed}
              onClick={() => setListCollapsed((v) => !v)}
            >
              {listCollapsed ? "展开列表" : "收起"}
            </button>
          )}
        </div>
        {!listCollapsed && (
          <div className="agent-zip-list" role="listbox" aria-label="压缩包文件列表">
            {fileEntries.map((entry) => {
              const active = selectedEntry?.name === entry.name;
              return (
                <button
                  key={entry.name}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className="agent-zip-entry"
                  data-active={active || undefined}
                  onClick={() => setSelectedName(entry.name)}
                >
                  <span className="agent-zip-entry-name" title={entry.name}>{entry.name}</span>
                  <span className="agent-zip-entry-size">{formatArtifactSize(entry.size)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      {!listCollapsed && (
        <div
          className="agent-zip-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation={orientation === "vertical" ? "horizontal" : "vertical"}
          aria-label={orientation === "vertical" ? "拖拽调整压缩包文件列表高度，双击重置" : "拖拽调整压缩包文件列表宽度，双击重置"}
          aria-valuenow={activeSplitSize}
          title={orientation === "vertical" ? "拖拽调整高度（双击重置）" : "拖拽调整宽度（双击重置）"}
          onPointerDown={handleResizerPointerDown}
          onPointerMove={handleResizerPointerMove}
          onPointerUp={finishResizerDrag}
          onPointerCancel={finishResizerDrag}
          onDoubleClick={() => setCustomSplitSize(null)}
          onKeyDown={handleResizerKeyDown}
        >
          <span className="agent-zip-resizer-grip" aria-hidden="true" />
        </div>
      )}
      <div className="agent-zip-pane">
        {selectedEntry && (
          <div className="agent-zip-pane-head">
            <strong title={selectedEntry.name}>{selectedEntry.name}</strong>
            <div className="agent-zip-pane-head-actions">
              <span>{formatArtifactSize(selectedEntry.size)}</span>
              {copyableEntry && (
                <Tooltip
                  content={
                    copyStatus === "copying"
                      ? "正在复制…"
                      : copyStatus === "copied"
                        ? (copiedPartial ? "已复制前 256 KiB" : "已复制")
                        : copyStatus === "error"
                          ? "复制失败，请重试"
                          : "复制内容"
                  }
                  placement="down"
                  renderAnchor={(props) => (
                    <Button
                      {...props}
                      iconOnly
                      variant="text"
                      size="small"
                      className="agent-file-copy-btn agent-zip-copy-btn"
                      data-copied={copyStatus === "copied" || undefined}
                      data-copy-error={copyStatus === "error" || undefined}
                      aria-label={copyStatus === "copied" ? "已复制" : `复制 ${selectedEntry.name} 内容`}
                      disabled={copyStatus === "copying"}
                      onClick={() => { void handleCopyEntry(); }}
                    >
                      <ArchiveCopyGlyph copied={copyStatus === "copied"} />
                    </Button>
                  )}
                />
              )}
            </div>
          </div>
        )}
        <div className="agent-zip-pane-body" data-full-bleed={isPaneFullBleed || undefined}>
          {loadingEntry ? (
            <p role="status">正在读取条目…</p>
          ) : !entryPreview ? null : entryPreview.kind === "error" ? (
            <p className="agent-file-notice">{entryPreview.message}</p>
          ) : entryPreview.kind === "image" ? (
            <div className="agent-zip-image-wrap">
              <img src={entryPreview.url} alt={selectedEntry?.name ?? ""} />
            </div>
          ) : entryPreview.kind === "pdf" ? (
            <iframe className="agent-file-pdf" src={entryPreview.url} title={selectedEntry?.name ?? "PDF"} />
          ) : entryPreview.kind === "html" ? (
            <SandboxedHtmlFrame
              className="agent-file-html-frame"
              mode={entryPreview.mode}
              html={entryPreview.html}
              title={selectedEntry?.name ?? "HTML"}
            />
          ) : entryPreview.kind === "rich-doc" ? (
            <RichDocumentView doc={entryPreview.doc} onOpenLink={onOpenLink} embedded />
          ) : entryPreview.kind === "spreadsheet" ? (
            <SpreadsheetView data={entryPreview.data} />
          ) : entryPreview.kind === "presentation" ? (
            <PresentationView data={entryPreview.data} onOpenLink={onOpenLink} />
          ) : entryPreview.kind === "epub" ? (
            <EpubView data={entryPreview.data} onOpenLink={onOpenLink} />
          ) : entryPreview.kind === "email" ? (
            <EmailView data={entryPreview.data} />
          ) : entryPreview.kind === "font" ? (
            <FontSpecimenView bytes={entryPreview.bytes} name={entryPreview.name} />
          ) : entryPreview.kind === "csv" ? (
            <div className="agent-csv-wrap">
              <table className="agent-csv-table">
                <thead>
                  <tr>
                    {entryPreview.headers.map((header, idx) => (
                      <th key={idx}>{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {entryPreview.rows.map((cells, rIdx) => (
                    <tr key={rIdx}>
                      {entryPreview.headers.map((_, cIdx) => (
                        <td key={cIdx}>{cells[cIdx] ?? ""}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {entryPreview.truncatedRows && (
                <p className="agent-file-notice">表格已截断显示前 200 行。</p>
              )}
            </div>
          ) : entryPreview.entryKind === "markdown" ? (
            <div className="agent-file-document agent-zip-doc">
              <AgentMarkdown text={entryPreview.text} incomplete={false} onOpenLink={onOpenLink} />
            </div>
          ) : (
            <div className="agent-file-document agent-zip-doc">
              <pre>{entryPreview.text || "（空文件）"}</pre>
              {entryPreview.truncated && (
                <p className="agent-file-notice">已显示前 {ARCHIVE_TEXT_PREVIEW_BYTES / 1024} KiB。</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
