import { useEffect, useRef, useState, type PointerEvent } from "react";
import { capturePoint, cropBounds, type CapturePoint } from "../shared/browser-collaboration";
import { useI18n } from "../shared/i18n";

export interface BrowserCaptureSource {
  tabId: string;
  title: string;
  url: string;
  base64: string;
  quick?: boolean;
  imageArea?: { start: CapturePoint; end: CapturePoint };
}

export function BrowserCapture({ source, onAccept, onCancel }: {
  source: BrowserCaptureSource;
  onAccept: (file: File, description: string) => void;
  onCancel: () => void;
}) {
  const { tr } = useI18n();
  const img = useRef<HTMLImageElement>(null);
  const startPoint = useRef<CapturePoint | null>(null);
  const [area, setArea] = useState<{ start: CapturePoint; end: CapturePoint } | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fail = () => setError(tr("无法读取截图，请重新截取。", "Could not read the screenshot. Try capturing again."));
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.stopPropagation();
      onCancel();
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [onCancel]);

  function point(e: PointerEvent<HTMLDivElement>) {
    return capturePoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
  }

  const box = area && cropBounds(area.start, area.end, 10000, 10000);
  function accept(selection = area) {
    const image = img.current;
    if (!image?.naturalWidth || busy) return;
    const { naturalWidth: w, naturalHeight: h } = image;
    const crop = selection ? cropBounds(selection.start, selection.end, w, h) : { x: 0, y: 0, width: w, height: h };
    if (crop.width < 3 || crop.height < 3) {
      setError(tr("请拖动框选更大的区域。", "Drag to select a larger area."));
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = crop.width;
    canvas.height = crop.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return fail();
    ctx.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
    setBusy(true);
    canvas.toBlob((blob) => {
      if (!image.isConnected) return;
      setBusy(false);
      if (!blob?.size) return fail();
      const label = selection
        ? tr("网页框选", "Web selection") + " (" + [crop.x, crop.y, crop.width, crop.height].join(", ") + " / " + w + "×" + h + ")"
        : tr("网页截图", "Web screenshot");
      const name = (selection ? tr("网页选区", "Selection") : tr("网页截图", "Screenshot")) + "-" + new Date().toISOString().slice(11, 23).replace(/[:.]/g, "") + ".png";
      const title = source.title.replace(/[\r\n\[\]]/g, " ").slice(0, 120);
      const url = new URL(source.url);
      // The screenshot is explicitly shared. Do not copy signed query strings into the draft.
      onAccept(new File([blob], name, { type: "image/png" }),
        label + " · " + name + " · " + title + " (" + url.origin + url.pathname + ") · " + source.tabId);
    }, "image/png");
  }

  return (
    <div className="eb-capture" data-quick={source.quick || undefined}>
      <div className="eb-capture-actions">
        <span>{source.quick ? tr("框选后松开鼠标即可引用，Esc 取消", "Drag to quote a region, Esc to cancel")
          : tr("拖动框选，或引用整个视图", "Drag to select or quote the whole view")}</span>
        <button type="button" className="eb-strip-btn" data-tone="ghost" onClick={onCancel}>{tr("取消", "Cancel")}</button>
        {area && <button type="button" className="eb-strip-btn" disabled={busy} onClick={() => { setArea(null); setError(""); }}>{tr("清除选区", "Clear selection")}</button>}
        <button type="button" className="eb-strip-btn" data-tone="primary" disabled={!ready || busy} onClick={() => accept()}>
          {area ? tr("引用选区", "Quote selection") : tr("引用整图", "Quote view")}
        </button>
        {error && <span role="alert">{error}</span>}
      </div>
      <div className="eb-capture-stage">
        <div className="eb-capture-image"
          onPointerDown={(e) => {
            if (!ready || busy || !e.isPrimary || e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            setError("");
            const start = point(e);
            startPoint.current = start;
            setArea({ start, end: start });
          }}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const end = point(e);
            setArea((prev) => prev && { ...prev, end });
          }}
          onPointerUp={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const end = point(e);
            const start = startPoint.current;
            startPoint.current = null;
            if (!start) return;
            const selection = { start, end };
            setArea(selection);
            if (source.quick) accept(selection);
          }}
          onPointerCancel={() => { startPoint.current = null; setArea(null); }}
        >
          <img ref={img} draggable={false} alt={tr("网页截图预览", "Web screenshot preview")}
            src={"data:image/png;base64," + source.base64}
            onLoad={() => {
              setReady(true);
              if (source.imageArea) accept(source.imageArea);
            }} onError={fail} />
          {box && <div className="eb-capture-selection" style={{
            left: box.x / 100 + "%", top: box.y / 100 + "%", width: box.width / 100 + "%", height: box.height / 100 + "%",
          }} />}
        </div>
      </div>
    </div>
  );
}
