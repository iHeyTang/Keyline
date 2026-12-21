import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { PersonalResources, ResourceAccess, sharingChanged } from "./PersonalResources";
import { SettingsGroup } from "../settings/controls";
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

export function PersonalFiles({ resourceRequest, canShare = true, standalone = false }: {
  resourceRequest?: object;
  canShare?: boolean;
  standalone?: boolean;
}) {
  const { tr } = useI18n();
  const library = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(Boolean(resourceRequest));
  useEffect(() => {
    if (standalone || !resourceRequest) return;
    setOpen(true);
    // On desktop useSettingsJump handles scroll and focus for all settings links.
    const element = library.current;
    if (element?.closest(".m-scroll")) {
      const frame = requestAnimationFrame(() => element.scrollIntoView({ block: "start" }));
      return () => cancelAnimationFrame(frame);
    }
  }, [resourceRequest, standalone]);
  const contents = <>
    <TeamFiles onChange={sharingChanged} canShare={canShare} />
    <PersonalResources canShare={canShare} />
  </>;
  if (standalone) return <div className="kl-personal-library is-page">{contents}</div>;
  return (
    <SettingsGroup>
      <details ref={library} open={open} data-settings-target="personal-files"
        className="kl-personal-library" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{tr("我的共享资源", "My Shared Resources")}</summary>
        {open && contents}
      </details>
    </SettingsGroup>
  );
}

export function TeamFiles({ spaceId, onChange, canShare = true }: { spaceId?: string; onChange: () => void; canShare?: boolean }) {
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
  const owner = !spaceId;
  const rpc = <T,>(method: string, args = {}) => invoke<T>("agent_workspace_rpc", {
    method: owner ? method.replace(/^team_/, "personal_") : method, args: { spaceId, ...args },
  });
  useEffect(() => {
    const reload = () => setRefresh(n => n + 1);
    window.addEventListener("keyline-sharing-change", reload);
    return () => window.removeEventListener("keyline-sharing-change", reload);
  }, []);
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
        if (pending) setPage(1);
        setPending(undefined);
        onChange();
      }
    } catch (e) {
      setOperationError(e instanceof Error ? e.message : String(e));
      // A second device may have used some of the owner’s remaining capacity.
      if (changes) {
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
  const personal = files?.personal;
  const left = personal?.storageMB == null ? Infinity : Math.max(0, personal.storageMB * 1024 ** 2 - personal.usedBytes);
  const max = Math.min(TEAM_FILE_MAX, files?.maxFileBytes ?? 0);
  return (
    <div className="kl-team-body">
      <div className="kl-team-row">
        <div className="kl-team-copy">
          {owner && <strong>{tr("我的中转文件", "My transfer files")}</strong>}
          {files && (
            <small>
              {!canShare
                ? owner
                  ? tr("开通个人云服务后可上传或分享文件。已有文件仍可下载和删除。", "Activate personal cloud to upload or share files. You can still download or delete existing files.")
                  : tr("接收和下载免费。上传并分享文件需开通个人云服务。", "Downloads are free. Activate personal cloud to upload and share files.")
                : !personal
                ? tr("旧版云服务仅支持下载，请升级后再分享。", "Downloads only. Update the cloud service to share files.")
                : tr(
                    "{left}，单个文件最大 {max}。新文件保留 {days} 天。",
                    "{left}. Up to {max} per file. Kept for {days} days.",
                    { left: Number.isFinite(left) ? tr("个人剩余 {amount}", "{amount} available", {amount: bytes(left)}) : tr("个人容量不限", "Unlimited personal storage"), max: bytes(max), days: personal.retentionDays },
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
      {personal && canShare && (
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
                {owner ? tr("上传后仅自己可见。分享给多个团队只占一份个人容量。", "Private by default. Sharing the same file with more teams uses no extra storage.")
                  : tr("新上传占用你的个人容量。已有文件可从「我的共享资源」分享，无需重复上传。", "New uploads use your storage. Share existing files from My Shared Resources without uploading again.")}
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
                {busy ? tr("处理中…", "Working…") : owner ? tr("上传", "Upload") : tr("上传并分享", "Upload & share")}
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
                      "个人中转容量不足，请清理个人文件或扩容。",
                      "Your personal transfer storage is full. Free up space or upgrade.",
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
      {loading && (!files || files.page !== page) ? (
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
            {owner && (
              <ResourceAccess canShare={canShare} grants={(f.sharedWith ?? []).map(id => ({ spaceId: id }))} disabled={busy || loading}
                onSet={(id, existing) => void perform(() => existing
                  ? invoke("agent_workspace_rpc", { method: "team_file_remove", args: { spaceId: id, attachmentId: f.attachmentId } })
                  : rpc("personal_file_share", { spaceId: id, attachmentId: f.attachmentId }), true)} />
            )}
            {personal && f.canDelete && (
              <Button size="small" variant="text" disabled={busy || loading} onClick={() => setRemoving(f)}>
                {owner ? tr("删除原件", "Delete original") : tr("取消分享", "Stop sharing")}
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
        title={owner ? tr("删除原件并撤销全部分享？", "Delete the original and revoke all access?") : tr("取消向这个团队分享？", "Stop sharing with this team?")}
        description={owner
          ? tr("「{name}」的云端原件将被删除，所有团队将无法继续下载。", "The original of “{name}” will be deleted for all teams.", { name: removing?.filename ?? "" })
          : tr("「{name}」仍保留在上传者的个人中转文件里，其他团队的访问权限不变。", "“{name}” stays in the uploader’s files. Access for other teams is unchanged.", { name: removing?.filename ?? "" })}
        confirmLabel={owner ? tr("删除原件", "Delete original") : tr("取消分享", "Stop sharing")}
        cancelLabel={tr("取消", "Cancel")}
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          if (removing) void perform(() => rpc("team_file_remove", { attachmentId: removing.attachmentId }), true);
        }}
      />
    </div>
  );
}
