import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { Button, ConfirmModal } from "../../packages/ui/index.js";
import { TEAM_FILE_MAX, type TeamFile, type TeamFiles as FilePage } from "../../packages/agent/team-relay.ts";
import { formatDateTime, formatNumber, useI18n } from "../shared/i18n";
import { isWebShellDocument } from "../shared/mobile-web";

function bytes(n: number) {
  const unit = n >= 2 ** 30 ? 3 : n >= 2 ** 20 ? 2 : n >= 1024 ? 1 : 0;
  return formatNumber(n / 1024 ** unit, { maximumFractionDigits: 2 }) + " " + ["B", "KiB", "MiB", "GiB"][unit];
}

async function uploadBody(file: File) {
  if (isWebShellDocument()) return { file };
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.readAsDataURL(file);
  });
  return { data };
}

export function TeamFiles({ spaceId, onChange }: { spaceId: string; onChange: () => void }) {
  const { tr } = useI18n();
  const [files, setFiles] = useState<FilePage>();
  const [refresh, setRefresh] = useState(0);
  const [page, setPage] = useState(1);
  const [operationError, setOperationError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<File>();
  const [removing, setRemoving] = useState<TeamFile>();
  const input = useRef<HTMLInputElement>(null);
  const rpc = <T,>(method: string, args = {}) => invoke<T>("agent_workspace_rpc", { method, args: { spaceId, ...args } });
  useEffect(() => {
    let ignore = false;
    setLoading(true);
    setError("");
    rpc<FilePage>("team_files", { page })
      .then((data) => {
        if (ignore) return;
        if (page > 1 && !data.items.length) setPage(page - 1);
        else setFiles(data);
      })
      .catch((e) => {
        if (!ignore) {
          setError(String(e));
          setFiles(undefined);
        }
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, [spaceId, page, refresh]);

  const perform = async (action: () => Promise<void>, changes = false) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setOperationError("");
    try {
      await action();
      if (changes) {
        setPage(1);
        setRefresh((v) => v + 1);
        setPending(undefined);
        onChange();
      }
    } catch (e) {
      setOperationError(e instanceof Error ? e.message : String(e));
      // A second member may have consumed the remaining capacity since the file was chosen.
      if (changes) {
        setRefresh((v) => v + 1);
        onChange();
      }
    } finally {
      setRemoving(undefined);
      setBusy(false);
    }
  };
  const download = async (attachmentId: string) => {
    const { downloadUrl } = await rpc<{ downloadUrl: string }>("team_file_download", { attachmentId });
    const url = new URL(downloadUrl);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error(tr("下载链接无效", "Invalid download URL"));
    if (!isWebShellDocument()) return invoke<void>("agent_runtime_open_url", { url: url.href });
    const link = document.createElement("a");
    link.href = url.href;
    link.download = "";
    link.rel = "noreferrer";
    link.click();
  };
  const left = files ? Math.max(0, files.teamStorageMB * 1024 ** 2 - files.teamUsedBytes) : 0;
  const max = Math.min(TEAM_FILE_MAX, files?.maxFileBytes ?? 0);
  return (
    <div className="kl-team-body">
      <div className="kl-team-row">
        <div className="kl-team-copy">
          {files && (
            <small>
              {!files.teamStorageMB
                ? tr(
                    "中转已停用，已有文件到期前仍可下载。",
                    "Transfer disabled. You can still download existing files until they expire.",
                  )
                : tr(
                    "团队剩余 {left}，单个文件最大 {max}。新文件保留 {days} 天。",
                    "{left} available. Up to {max} per file. Kept for {days} days.",
                    { left: bytes(left), max: bytes(max), days: files.teamRetentionDays },
                  )}
            </small>
          )}
        </div>
        <Button
          variant="glass"
          size="small"
          disabled={busy || loading}
          onClick={() => {
            setOperationError("");
            setRefresh((v) => v + 1);
          }}
        >
          {tr("刷新", "Refresh")}
        </Button>
      </div>
      {files && files.teamStorageMB > 0 && (
        <>
          <input
            ref={input}
            type="file"
            hidden
            onChange={(e) => {
              setPending(e.currentTarget.files?.[0]);
              e.currentTarget.value = "";
              setError("");
              setOperationError("");
            }}
          />
          <div className="kl-team-row">
            <div className="kl-team-copy">
              {pending && (
                <strong>
                  {pending.name} · {bytes(pending.size)}
                </strong>
              )}
              <small>
                {tr("仅本团队成员可下载，占用团队容量。", "Members can download this file. Only team storage is used.")}
              </small>
            </div>
            <Button variant="glass" size="small" disabled={busy || loading} onClick={() => input.current?.click()}>
              {pending ? tr("重选", "Change") : tr("选择文件", "Choose file")}
            </Button>
            {pending && (
              <Button
                size="small"
                variant="filled"
                disabled={busy || loading || !pending.size || pending.size > left || pending.size > max}
                onClick={() =>
                  void perform(async () => {
                    await rpc("team_file_upload", {
                      filename: pending.name,
                      mimeType: pending.type,
                      ...(await uploadBody(pending)),
                    });
                  }, true)
                }
              >
                {busy ? tr("处理中…", "Working…") : tr("发送到团队", "Send to team")}
              </Button>
            )}
          </div>
          {pending && (!pending.size || pending.size > max || pending.size > left) && (
            <p className="kl-space-error">
              {!pending.size
                ? tr("空文件无法发送。", "File is empty.")
                : pending.size > max
                  ? tr("超出单文件上限。", "File too large.")
                  : tr(
                      "团队剩余容量不足。请清理文件或联系管理员，个人容量不会被使用。",
                      "Team storage is full. Free up space or contact an admin. Personal storage is untouched.",
                    )}
            </p>
          )}
        </>
      )}
      {operationError && (
        <p role="alert" className="kl-space-error">
          {operationError}
        </p>
      )}
      {error && (
        <p role="alert" className="kl-space-error">
          {error}
        </p>
      )}
      {loading ? (
        <p role="status">{tr("正在读取文件…", "Loading files…")}</p>
      ) : files && !files.items.length ? (
        <p>{tr("暂时没有中转文件。", "No files in transfer.")}</p>
      ) : (
        files?.items.map((f) => (
          <div className="kl-team-row" key={f.attachmentId}>
            <div className="kl-team-copy">
              <strong>{f.filename}</strong>
              <small>
                {f.uploaderName} · {bytes(f.sizeBytes)} ·{" "}
                {tr("{time} 到期", "Expires {time}", {
                  time: formatDateTime(f.expiresAt, { dateStyle: "short", timeStyle: "short" }),
                })}
              </small>
            </div>
            <Button
              size="small"
              variant="glass"
              disabled={busy}
              onClick={() => void perform(() => download(f.attachmentId))}
            >
              {tr("下载", "Download")}
            </Button>
            {f.canDelete && (
              <Button size="small" variant="text" disabled={busy} onClick={() => setRemoving(f)}>
                {tr("删除", "Delete")}
              </Button>
            )}
          </div>
        ))
      )}
      {files && files.total > files.pageSize && (
        <div className="kl-team-row">
          <Button size="small" disabled={loading || page === 1} onClick={() => setPage(page - 1)}>
            {tr("上一页", "Previous")}
          </Button>
          <span>
            {page} / {Math.ceil(files.total / files.pageSize)}
          </span>
          <Button size="small" disabled={loading || page * files.pageSize >= files.total} onClick={() => setPage(page + 1)}>
            {tr("下一页", "Next")}
          </Button>
        </div>
      )}
      <ConfirmModal
        open={!!removing}
        destructive
        busy={busy}
        title={tr("从团队中删除此文件？", "Remove this file for everyone?")}
        description={removing?.filename}
        confirmLabel={tr("删除", "Remove")}
        cancelLabel={tr("取消", "Cancel")}
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          if (removing) void perform(() => rpc("team_file_remove", { attachmentId: removing.attachmentId }), true);
        }}
      />
    </div>
  );
}
