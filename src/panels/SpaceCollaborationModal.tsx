import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type { CloudSpaceRole, Organization } from "../../packages/agent/protocol.ts";
import type {
  CloudSpaceDetail,
  CloudSpaceInvite,
  CloudSpaceInvitePreview,
  CloudSpaceMember,
} from "../../packages/agent/space-client.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { useI18n } from "../shared/i18n";
import "./space-collab.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function roleLabel(role: CloudSpaceRole, tr: ReturnType<typeof useI18n>["tr"]): string {
  if (role === "owner") return tr("所有者", "Owner");
  if (role === "admin") return tr("管理员", "Admin");
  return tr("成员", "Member");
}

function spaceMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "K";
  return Array.from(trimmed)[0]?.toUpperCase() || "K";
}

export function SpaceMembersSection({
  organization,
  cloudSignedIn,
  onOpenCloudSignIn,
  onSpaceChanged,
}: {
  organization: Organization;
  cloudSignedIn: boolean;
  onOpenCloudSignIn?: () => void;
  onSpaceChanged?: () => void;
}) {
  const { tr } = useI18n();
  const [detail, setDetail] = useState<CloudSpaceDetail | null>(null);
  const [invites, setInvites] = useState<CloudSpaceInvite[]>([]);
  const [latestInvite, setLatestInvite] = useState<CloudSpaceInvite | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const cloudSpaceId = organization.cloudSpaceId;
  const isDetached = Boolean(organization.cloudSpaceDetached);
  const isBound = Boolean(cloudSpaceId && !isDetached);

  const loadSpaceData = useCallback(async () => {
    if (!cloudSignedIn || !cloudSpaceId || isDetached) {
      setDetail(null);
      setInvites([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await workspaceRpc<{ space: CloudSpaceDetail }>("space_detail_get", { spaceId: cloudSpaceId });
      setDetail(res.space);
      if (res.space.myRole === "owner" || res.space.myRole === "admin") {
        const invRes = await workspaceRpc<{ invites: CloudSpaceInvite[] }>("space_invites_list", {
          spaceId: cloudSpaceId,
        });
        setInvites((invRes.invites ?? []).filter((i) => i.active));
      } else {
        setInvites([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [cloudSignedIn, cloudSpaceId, isDetached]);

  useEffect(() => {
    void loadSpaceData();
  }, [loadSpaceData]);

  const handleCopy = async (text: string, key: string) => {
    await copyTextToClipboard(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
  };

  const handleCreateInvite = async () => {
    if (!cloudSignedIn) {
      onOpenCloudSignIn?.();
      return;
    }
    setBusyAction("invite");
    setError(null);
    try {
      const res = await workspaceRpc<{
        invite: CloudSpaceInvite;
        spaceId: string;
        organization?: Organization;
      }>("space_invite_create", {
        ...(isBound && cloudSpaceId ? { spaceId: cloudSpaceId } : { orgId: organization.id }),
        role: "member",
      });
      setLatestInvite(res.invite);
      setInvites((prev) => [res.invite, ...prev.filter((i) => i.id !== res.invite.id)]);
      await handleCopy(res.invite.inviteUrl, `inv-${res.invite.id}`);
      onSpaceChanged?.();
      if (res.spaceId) {
        const refreshed = await workspaceRpc<{ space: CloudSpaceDetail }>("space_detail_get", {
          spaceId: res.spaceId,
        }).catch(() => null);
        if (refreshed?.space) setDetail(refreshed.space);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    if (!cloudSpaceId) return;
    setBusyAction(`revoke:${inviteId}`);
    setError(null);
    try {
      await workspaceRpc("space_invite_revoke", { spaceId: cloudSpaceId, inviteId });
      setInvites((prev) => prev.filter((i) => i.id !== inviteId));
      setLatestInvite((prev) => (prev?.id === inviteId ? null : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRoleChange = async (member: CloudSpaceMember, nextRole: CloudSpaceRole) => {
    if (!cloudSpaceId || member.role === nextRole) return;
    setBusyAction(`role:${member.userId}`);
    setError(null);
    try {
      const res = await workspaceRpc<{ members: CloudSpaceMember[] }>("space_member_update_role", {
        spaceId: cloudSpaceId,
        userId: member.userId,
        role: nextRole,
      });
      setDetail((prev) => (prev ? { ...prev, members: res.members } : prev));
      onSpaceChanged?.();
      void loadSpaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveMember = async (member: CloudSpaceMember) => {
    if (!cloudSpaceId) return;
    setBusyAction(`remove:${member.userId}`);
    setError(null);
    try {
      await workspaceRpc("space_member_remove", { spaceId: cloudSpaceId, userId: member.userId });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              memberCount: Math.max(1, prev.memberCount - 1),
              members: prev.members.filter((m) => m.userId !== member.userId),
            }
          : prev,
      );
      onSpaceChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleLeaveSpace = async () => {
    if (!cloudSpaceId) return;
    setBusyAction("leave");
    setError(null);
    try {
      await workspaceRpc("space_leave", { spaceId: cloudSpaceId });
      setDetail(null);
      setInvites([]);
      setLatestInvite(null);
      onSpaceChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const myRole = detail?.myRole ?? organization.cloudSpaceRole ?? "member";
  const canManageInvites = myRole === "owner" || myRole === "admin";
  const members = detail?.members ?? [];

  return (
    <div className="kl-space-section">
      <div className="kl-space-section-head">
        <div className="kl-space-section-title">
          <span>{tr("成员与空间协作", "Members & Space Collaboration")}</span>
          {isBound ? (
            <span className="kl-space-badge" data-tone="accent">
              {tr("{n} 位成员", "{n} members", { n: detail?.memberCount ?? organization.cloudMemberCount ?? 1 })}
            </span>
          ) : isDetached ? (
            <span className="kl-space-badge" data-tone="warn">
              {tr("已断开云端协作", "Disconnected")}
            </span>
          ) : (
            <span className="kl-space-badge">{tr("仅本机 / 个人", "Local / Personal")}</span>
          )}
        </div>

        {(!isBound || canManageInvites) && (
          <Button
            size="small"
            variant={isBound ? "glass" : "filled"}
            disabled={busyAction === "invite"}
            onClick={() => void handleCreateInvite()}
          >
            {busyAction === "invite"
              ? tr("生成中…", "Creating…")
              : isBound
                ? tr("+ 生成邀请链接", "+ Invite Link")
                : tr("邀请成员协作", "Invite Members")}
          </Button>
        )}
      </div>

      {!isBound ? (
        <p className="kl-space-note">
          {isDetached
            ? tr(
                "你已退出或失去了原云端空间的成员权限。本机空间与所有已安装资料仍完好保留，可随时重新开启新的协作邀请。",
                "You left or lost access to the previous cloud space. Your local space and installed assets remain intact.",
              )
            : tr(
                "当前为个人空间。点击「邀请成员协作」或向本空间发布资料时才会绑定云端空间；仅共享空间名片与你主动发布的脱敏资料，本地对话、事项与密钥绝不会上传。",
                "This space is currently personal. Clicking Invite Members or publishing to this space binds a cloud space lazily—only space info and explicitly published sanitized assets are shared.",
              )}
        </p>
      ) : !cloudSignedIn ? (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <p className="kl-space-note">
            {tr("登录后可查看空间成员、生成邀请链接或同步空间资料库更新。", "Sign in to view space members, create invite links, and check space hub updates.")}
          </p>
          {onOpenCloudSignIn && (
            <Button size="small" variant="filled" onClick={onOpenCloudSignIn}>
              {tr("登录", "Sign In")}
            </Button>
          )}
        </div>
      ) : (
        <>
          {latestInvite && (
            <div className="kl-space-invite-banner">
              <div style={{ fontSize: 12, fontWeight: 600 }}>
                {tr("邀请链接已生成（已自动复制，发给同事即可加入本空间）", "Invite link created & copied — share with teammates to join")}
              </div>
              <div className="kl-space-invite-link-row">
                <span className="kl-space-invite-code" title={latestInvite.inviteUrl}>
                  {latestInvite.inviteUrl}
                </span>
                <Button
                  size="small"
                  variant="glass"
                  onClick={() => void handleCopy(latestInvite.inviteUrl, `inv-${latestInvite.id}`)}
                >
                  {copiedKey === `inv-${latestInvite.id}` ? tr("已复制", "Copied") : tr("复制链接", "Copy Link")}
                </Button>
                <Button
                  size="small"
                  variant="text"
                  onClick={() => void handleCopy(latestInvite.code, `code-${latestInvite.id}`)}
                >
                  {copiedKey === `code-${latestInvite.id}` ? tr("已复制码", "Code Copied") : latestInvite.code}
                </Button>
              </div>
            </div>
          )}

          {loading && members.length === 0 ? (
            <p className="kl-space-note">{tr("正在加载空间成员…", "Loading space members…")}</p>
          ) : members.length > 0 ? (
            <div className="kl-space-member-list">
              {members.map((m) => (
                <div key={m.userId} className="kl-space-member-row">
                  <div className="kl-space-member-info">
                    <span className="kl-space-member-name">
                      <span>{m.displayName}</span>
                      {m.isMe && <span className="kl-space-badge">{tr("我", "You")}</span>}
                    </span>
                    <span className="kl-space-member-email">{m.email}</span>
                  </div>
                  <div className="kl-space-member-actions">
                    {myRole === "owner" && !m.isMe ? (
                      <select
                        className="kl-space-role-select"
                        value={m.role}
                        disabled={busyAction === `role:${m.userId}`}
                        onChange={(e) => void handleRoleChange(m, e.target.value as CloudSpaceRole)}
                      >
                        <option value="member">{tr("成员", "Member")}</option>
                        <option value="admin">{tr("管理员", "Admin")}</option>
                        <option value="owner">{tr("移交所有者", "Transfer Owner")}</option>
                      </select>
                    ) : (
                      <span className="kl-space-badge">{roleLabel(m.role, tr)}</span>
                    )}
                    {!m.isMe
                      && (myRole === "owner" || (myRole === "admin" && m.role === "member")) && (
                        <Button
                          size="small"
                          variant="text"
                          disabled={busyAction === `remove:${m.userId}`}
                          onClick={() => void handleRemoveMember(m)}
                        >
                          {tr("移除", "Remove")}
                        </Button>
                      )}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {canManageInvites && invites.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span className="kl-space-note" style={{ fontWeight: 500 }}>
                {tr("有效邀请码 ({n})", "Active Invites ({n})", { n: invites.length })}
              </span>
              {invites.slice(0, 3).map((inv) => (
                <div key={inv.id} className="kl-space-invite-link-row">
                  <span className="kl-space-invite-code">
                    {inv.code} · {tr("已用 {n} 次", "{n} uses", { n: inv.usedCount })}
                  </span>
                  <Button
                    size="small"
                    variant="text"
                    onClick={() => void handleCopy(inv.inviteUrl, `list-${inv.id}`)}
                  >
                    {copiedKey === `list-${inv.id}` ? tr("已复制", "Copied") : tr("复制", "Copy")}
                  </Button>
                  <Button
                    size="small"
                    variant="text"
                    disabled={busyAction === `revoke:${inv.id}`}
                    onClick={() => void handleRevokeInvite(inv.id)}
                  >
                    {tr("吊销", "Revoke")}
                  </Button>
                </div>
              ))}
            </div>
          )}

          <div className="kl-space-footer-actions">
            <span className="kl-space-note">
              {tr("退出空间不会删除本机已安装的伙伴、技能或工具。", "Leaving a space never deletes your locally installed assets.")}
            </span>
            <Button
              size="small"
              variant="text"
              disabled={busyAction === "leave"}
              onClick={() => void handleLeaveSpace()}
            >
              {busyAction === "leave"
                ? tr("处理中…", "Leaving…")
                : myRole === "owner" && members.length <= 1
                  ? tr("解除云端协作", "Disconnect Cloud Space")
                  : tr("退出此空间", "Leave Space")}
            </Button>
          </div>
        </>
      )}

      {error && <div className="kl-space-error" role="alert">{error}</div>}
    </div>
  );
}

export function JoinSpaceModal({
  open,
  initialCode = "",
  cloudSignedIn,
  onClose,
  onOpenCloudSignIn,
  onJoined,
}: {
  open: boolean;
  initialCode?: string;
  cloudSignedIn: boolean;
  onClose: () => void;
  onOpenCloudSignIn?: (onSuccess?: () => void) => void;
  onJoined: (result: { organization: Organization; alreadyMember: boolean }) => void;
}) {
  const { tr } = useI18n();
  const [codeInput, setCodeInput] = useState(initialCode);
  const [preview, setPreview] = useState<CloudSpaceInvitePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCodeInput(initialCode);
    setPreview(null);
    setError(null);
  }, [open, initialCode]);

  useEffect(() => {
    if (!open) return;
    const trimmed = codeInput.trim();
    if (trimmed.length < 4) {
      setPreview(null);
      setError(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPreviewLoading(true);
      setError(null);
      void workspaceRpc<{ invite: CloudSpaceInvitePreview }>("space_invite_preview", { code: trimmed })
        .then((res) => {
          if (!cancelled) setPreview(res.invite);
        })
        .catch((err) => {
          if (!cancelled) {
            setPreview(null);
            setError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, codeInput]);

  if (!open) return null;

  const doAccept = async () => {
    const trimmed = codeInput.trim();
    if (!trimmed || joining) return;
    setJoining(true);
    setError(null);
    try {
      const res = await workspaceRpc<{
        organization: Organization;
        alreadyMember: boolean;
      }>("space_invite_accept", { code: trimmed, activate: true });
      onJoined(res);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setJoining(false);
    }
  };

  const handleSubmit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!codeInput.trim()) return;
    if (!cloudSignedIn) {
      onOpenCloudSignIn?.(() => {
        void doAccept();
      });
      return;
    }
    void doAccept();
  };

  const invalidReason =
    preview && !preview.valid
      ? preview.reason === "revoked"
        ? tr("该邀请链接已被吊销。", "This invite link has been revoked.")
        : preview.reason === "expired"
          ? tr("该邀请链接已过期。", "This invite link has expired.")
          : preview.reason === "exhausted"
            ? tr("该邀请链接已达使用次数上限。", "This invite link has reached its usage limit.")
            : tr("未找到对应的空间邀请，请检查邀请码。", "Invite not found. Please check the code.")
      : null;

  return (
    <Modal
      open={open}
      className="pp-org-modal"
      title={tr("加入协作空间", "Join a Space")}
      description={tr(
        "粘贴同事发来的邀请链接或邀请码，加入后即可在侧边栏切换该空间并浏览空间内发布的伙伴、技能与工具。",
        "Paste an invite link or code from a teammate to add the space to your sidebar and browse its private hub.",
      )}
      onCancel={() => {
        if (!joining) onClose();
      }}
      actions={(
        <div className="pp-org-modal-footer">
          <button
            type="button"
            className="pp-org-ghost-btn"
            disabled={joining}
            onClick={onClose}
          >
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="pp-onboard-primary-btn pp-org-save-btn"
            disabled={!codeInput.trim() || joining || Boolean(preview && !preview.valid)}
            onClick={() => handleSubmit()}
          >
            {joining
              ? tr("正在加入…", "Joining…")
              : !cloudSignedIn
                ? tr("登录后加入空间", "Sign in & Join Space")
                : tr("确认加入空间", "Join Space")}
          </button>
        </div>
      )}
    >
      <form className="pp-org-modal-form" onSubmit={handleSubmit}>
        <div className="pp-onboard-field">
          <label className="pp-onboard-label" htmlFor="kl-join-space-code">
            {tr("邀请链接或邀请码", "Invite link or code")}
          </label>
          <input
            id="kl-join-space-code"
            type="text"
            className="pp-onboard-input"
            autoFocus
            value={codeInput}
            placeholder={tr("例如：https://…/join/abc123 或直接输入邀请码", "e.g. https://…/join/abc123 or invite code")}
            onChange={(e) => setCodeInput(e.target.value)}
          />
        </div>

        {previewLoading && (
          <p className="kl-space-note">{tr("正在校验邀请信息…", "Checking invite…")}</p>
        )}

        {preview?.valid && preview.space && (
          <div className="kl-join-preview-card">
            <span
              className="kl-join-preview-avatar"
              style={{ background: preview.space.color || "#18191c" }}
              aria-hidden="true"
            >
              {spaceMonogram(preview.space.name)}
            </span>
            <div className="kl-join-preview-copy">
              <div className="kl-join-preview-name">{preview.space.name}</div>
              {preview.space.mission && (
                <div className="kl-join-preview-mission">{preview.space.mission}</div>
              )}
              <div className="kl-join-preview-meta">
                {tr("{inviter} 邀请 · 当前 {count} 位成员", "Invited by {inviter} · {count} members", {
                  inviter: preview.inviterName || tr("空间成员", "A teammate"),
                  count: preview.space.memberCount,
                })}
              </div>
            </div>
          </div>
        )}

        {invalidReason && <div className="kl-space-error">{invalidReason}</div>}
        {error && <div className="kl-space-error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}
