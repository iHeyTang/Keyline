import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Button, ConfirmModal } from "../../packages/ui/index.js";
import { formatNumber, useI18n } from "../shared/i18n";
import { isWebShellDocument } from "../shared/mobile-web";
import { useTeamDirectory } from "./use-team-directory";
import "./team-hub.css";
import "./personal-resources.css";

type Grant = { spaceId: string; slug?: string };
type Resource = {
  id: string; title: string; version: string; packSizeBytes: number; shares: Grant[];
};

function rpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export function sharingChanged() {
  window.dispatchEvent(new Event("keyline-sharing-change"));
}

export function ResourceAccess({ grants, onSet, disabled, canShare = true }: {
  canShare?: boolean;
  grants: Grant[];
  onSet: (spaceId: string, existing?: Grant) => void;
  disabled: boolean;
}) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  const directory = useTeamDirectory(open ? "sharing" : undefined);
  // Joining or leaving a team no longer remounts the account's cloud services page.
  useEffect(() => {
    if (!open) return;
    window.addEventListener("keyline-sharing-change", directory.refresh);
    return () => window.removeEventListener("keyline-sharing-change", directory.refresh);
  }, [open, directory.refresh]);
  const teamCount = new Set(grants.map(g => g.spaceId)).size;
  if (!canShare && !teamCount) return null;
  return (
    <>
      <Button size="small" variant="glass" aria-expanded={open} disabled={disabled} onClick={() => setOpen(!open)}>
        {teamCount ? tr("已分享给 {n} 个团队", "Shared with {n} teams", { n: teamCount }) : tr("分享给团队", "Share with team")}
      </Button>
      {open && (
        <div className="kl-resource-access">
          {directory.error ? <p className="kl-space-error" role="alert">{directory.error}</p>
            : directory.loading ? <p role="status">{tr("正在读取团队…", "Loading teams…")}</p>
            : !directory.teams.length && <p>{tr("请先创建或加入团队。", "Create or join a team first.")}</p>}
          {directory.teams.map(team => {
            const grant = grants.find(g => g.spaceId === team.id);
            if (!grant && !canShare) return null;
            return (
              <div key={team.id} className="kl-team-row">
                <span className="kl-team-copy">{team.name}</span>
                <Button size="small" variant={grant ? "text" : "glass"} disabled={disabled}
                  onClick={() => onSet(team.id, grant)}>
                  {grant ? tr("取消分享", "Stop sharing") : tr("分享", "Share")}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

async function saveArchive(id: string) {
  const { filename, archiveBase64 } = await rpc<{ filename: string; archiveBase64: string }>("personal_resource_download", { id });
  if (!isWebShellDocument()) return invoke("tool_save_file", { suggestedName: filename, base64: archiveBase64 });
  const bytes = Uint8Array.from(atob(archiveBase64), c => c.charCodeAt(0));
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

export function PersonalResources({ canShare = true }: { canShare?: boolean }) {
  const { tr } = useI18n();
  const [items, setItems] = useState<Resource[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [removing, setRemoving] = useState<Resource>();
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const reload = () => refresh(n => n + 1);
    window.addEventListener("keyline-sharing-change", reload);
    return () => window.removeEventListener("keyline-sharing-change", reload);
  }, []);
  useEffect(() => {
    let ignore = false;
    setError("");
    rpc<{ items: Resource[]; unsupported?: boolean }>("personal_resources").then(result => {
      if (ignore) return;
      setUnsupported(!!result.unsupported);
      setItems(result.items);
    }).catch(e => { if (!ignore) setError(String(e)); });
    return () => { ignore = true; };
  }, [revision]);
  const perform = async (action: () => Promise<unknown>, changes = true) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
      if (changes) sharingChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setRemoving(undefined);
      setBusy(false);
    }
  };
  if (unsupported) return null;
  return (
    <section className="kl-team-body kl-personal-resources">
      <div className="kl-team-row">
        <div className="kl-team-copy">
          <strong>{tr("我的私有资源", "My private resources")}</strong>
          <small>{canShare
            ? tr("同一份资源可分享给多个团队，只占一个个人发布名额。", "A resource uses one personal slot, even across multiple teams.")
            : tr("仍可下载和删除原件、取消分享。再次分享需开通个人云服务。", "You can download or delete originals and revoke access. Activate personal cloud to share again.")}</small>
        </div>
        <Button size="small" variant="glass" disabled={busy} onClick={() => refresh(n => n + 1)}>{tr("刷新", "Refresh")}</Button>
      </div>
      {error && <p className="kl-space-error" role="alert">{error}</p>}
      {!items && !error && <p role="status">{tr("正在读取资源…", "Loading resources…")}</p>}
      {items?.length === 0 && <p>{tr("从桌面端分享的伙伴配置、技能和工具会保存在这里。", "Partner configurations, skills and tools you share from the desktop app will appear here.")}</p>}
      {items?.map(item => (
        <div className="kl-team-row" key={item.id}>
          <div className="kl-team-copy">
            <strong>{item.title}</strong>
            <small>v{item.version} · {formatNumber(item.packSizeBytes / 1024, { maximumFractionDigits: 2 })} KiB
              {!item.shares.length && tr(" · 仅自己可见", " · Only you")}</small>
          </div>
          <Button size="small" variant="glass" disabled={busy} onClick={() => void perform(() => saveArchive(item.id), false)}>{tr("下载", "Download")}</Button>
          <ResourceAccess canShare={canShare} grants={item.shares} disabled={busy} onSet={(spaceId, existing) =>
            void perform(() => existing ? rpc("personal_resource_unshare", { spaceId, id: item.id })
              : rpc("personal_resource_share", { id: item.id, spaceId }))} />
          <Button size="small" variant="text" disabled={busy} onClick={() => setRemoving(item)}>{tr("删除原件", "Delete original")}</Button>
        </div>
      ))}
      <ConfirmModal open={!!removing} destructive busy={busy} title={tr("删除个人资源并撤销全部分享？", "Delete this resource and revoke all access?")}
        description={tr("「{name}」的云端原件将被删除，已安装的副本不受影响。", "The original of “{name}” will be deleted. Installed copies remain.", { name: removing?.title ?? "" })}
        confirmLabel={tr("删除原件", "Delete original")} cancelLabel={tr("取消", "Cancel")} onCancel={() => setRemoving(undefined)}
        onConfirm={() => { if (removing) void perform(() => rpc("personal_resource_remove", { id: removing.id })); }} />
    </section>
  );
}
