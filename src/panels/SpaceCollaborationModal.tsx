import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button, ConfirmModal, Modal } from "../../packages/ui/index.js";
import type { CloudSpaceRole, Organization } from "../../packages/agent/protocol.ts";
import type {
  CloudSpaceDetail,
  CloudSpaceSummary,
  CloudSpaceInvite,
  CloudSpaceInvitePreview,
  CloudSpaceMember,
} from "../../packages/agent/space-client.ts";
import { copyTextToClipboard } from "../shared/clipboard-text";
import { sharingChanged } from "./PersonalResources";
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
  personalSharing,
  onOpenCloudSignIn,
  onSpaceChanged,
  onLeft,
}: {
  organization: Pick<Organization, "id" | "cloudSpaceId" | "cloudSpaceDetached" | "cloudSpaceRole" | "cloudMemberCount">;
  onLeft?: () => void;
  personalSharing?: boolean;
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

  const [confirmLeave, setConfirmLeave] = useState(false);
  const [removing, setRemoving] = useState<CloudSpaceMember>();
  const [transferring, setTransferring] = useState<CloudSpaceMember>();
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
    if (!isBound || !cloudSpaceId) return;
    setBusyAction("invite");
    setError(null);
    try {
      const res = await workspaceRpc<{
        invite: CloudSpaceInvite;
        spaceId: string;
        organization?: Organization;
      }>("space_invite_create", {
        spaceId: cloudSpaceId,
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
    setTransferring(undefined);
    setError(null);
    try {
      const res = await workspaceRpc<{ members: CloudSpaceMember[] }>("space_member_update_role", {
        spaceId: cloudSpaceId,
        userId: member.userId,
        role: nextRole,
      });
      setDetail((prev) => (prev ? { ...prev, members: res.members } : prev));
      onSpaceChanged?.();
      sharingChanged();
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
    setRemoving(undefined);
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
      sharingChanged();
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
      setConfirmLeave(false);
      await workspaceRpc("space_leave", { spaceId: cloudSpaceId });
      setDetail(null);
      setInvites([]);
      setLatestInvite(null);
      onLeft?.();
      sharingChanged();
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
          <span>{tr("团队成员", "Team members")}</span>
          {isBound ? (
            <span className="kl-space-badge" data-tone="accent">
              {tr("{n} 位成员", "{n} members", { n: detail?.memberCount ?? organization.cloudMemberCount ?? 1 })}
            </span>
          ) : isDetached ? (
            <span className="kl-space-badge" data-tone="warn">
              {tr("已离开团队", "Left team")}
            </span>
          ) : (
            <span className="kl-space-badge">{tr("仅本机 / 个人", "Local / Personal")}</span>
          )}
        </div>

        {(isBound && canManageInvites) && (
          <Button
            size="small"
            variant="glass"
            disabled={busyAction === "invite"}
            onClick={() => void handleCreateInvite()}
          >
            {busyAction === "invite"
              ? tr("生成中…", "Creating…")
              : tr("+ 生成邀请链接", "+ Invite Link")}
          </Button>
        )}
      </div>

      {!isBound ? (
        <p className="kl-space-note">
          {tr("请在「团队管理」中选择团队。", "Select a team in Manage teams.")}
        </p>
      ) : !cloudSignedIn ? (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <p className="kl-space-note">
            {tr("登录后可查看团队成员、生成邀请链接。", "Sign in to view members and create invite links.")}
          </p>
          {onOpenCloudSignIn && (
            <Button size="small" variant="filled" onClick={onOpenCloudSignIn}>
              {tr("登录", "Sign In")}
            </Button>
          )}
        </div>
      ) : (
        <>
          {personalSharing && (
            <p className="kl-space-note">
              {tr("共享的伙伴、技能和小工具归分享者所有。管理员可管理成员、邀请和本团队的访问权限。", "Members own what they share. Admins manage members, invitations and this team’s access.")}
            </p>
          )}
          {latestInvite && (
            <div className="kl-space-invite-banner">
              <div style={{ fontSize: 12, fontWeight: 600 }}>
                {tr("邀请链接已生成，分享给想邀请的团队成员。", "Invite link created. Share it with your teammates.")}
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
            <p className="kl-space-note">{tr("正在加载团队成员…", "Loading team members…")}</p>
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
                        aria-label={tr("「{name}」的角色", "Role of {name}", { name: m.displayName })}
                        disabled={!!busyAction}
                        onChange={(e) => {
                          if (e.target.value === "owner") setTransferring(m);
                          else void handleRoleChange(m, e.target.value as CloudSpaceRole);
                        }}
                      >
                        <option value="member">{tr("成员", "Member")}</option>
                        <option value="admin">{tr("管理员", "Admin")}</option>
                        <option value="owner">{tr("移交团队所有权", "Transfer team ownership")}</option>
                      </select>
                    ) : (
                      <span className="kl-space-badge">{roleLabel(m.role, tr)}</span>
                    )}
                    {!m.isMe
                      && (myRole === "owner" || (myRole === "admin" && m.role === "member")) && (
                        <Button
                          size="small"
                          variant="text"
                          disabled={!!busyAction}
                          onClick={() => setRemoving(m)}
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
              {myRole === "owner" && members.length > 1
                ? tr("如需退出，请先移交所有者。", "Transfer ownership before leaving.")
                : tr("已安装的资源保留在本机。", "Installed resources stay on your device.")}
            </span>
            <Button size="small" variant="text" disabled={!detail || Boolean(busyAction) || (myRole === "owner" && members.length > 1)}
              onClick={() => setConfirmLeave(true)}>
              {myRole === "owner" && members.length === 1 ? tr("解散团队", "Dissolve team") : tr("退出团队", "Leave team")}
            </Button>
          </div>
          <ConfirmModal open={!!transferring} busy={!!busyAction}
            title={tr("将团队交给「{name}」管理？", "Transfer team ownership to {name}?", { name: transferring?.displayName ?? "" })}
            description={tr("对方将成为团队所有者，你将成为管理员。每位成员的个人资源和额度保持不变。", "They will become the owner and you will become an admin. Members keep their own resources and allowances.")}
            confirmLabel={tr("移交团队", "Transfer team")} cancelLabel={tr("取消", "Cancel")}
            onCancel={() => setTransferring(undefined)} onConfirm={() => { if (transferring) void handleRoleChange(transferring, "owner"); }} />
          <ConfirmModal open={!!removing} destructive busy={!!busyAction}
            title={tr("移除「{name}」？", "Remove {name}?", { name: removing?.displayName ?? "" })}
            description={personalSharing
              ? tr("对方将无法再访问团队分享，向本团队提供的分享也会撤销。个人资源仍归本人。", "They will lose access to team shares, and their shares with this team will be revoked. They keep their resources.")
              : tr("对方将无法再访问此团队。", "They will lose access to this team.")}
            confirmLabel={tr("移除", "Remove")} cancelLabel={tr("取消", "Cancel")}
            onCancel={() => setRemoving(undefined)} onConfirm={() => { if (removing) void handleRemoveMember(removing); }} />
          <ConfirmModal open={confirmLeave} destructive busy={busyAction === "leave"}
            title={myRole === "owner" ? tr("解散这个团队？", "Dissolve this team?") : tr("退出这个团队？", "Leave this team?")}
            description={!personalSharing
              ? tr("将无法再访问此团队。请先保存需要的文件。", "Team access will end. Save any files you need first.")
              : myRole === "owner"
                ? tr("本团队的分享权限将全部撤销。个人资源和文件保留，文件仍按原期限到期。", "All shares with this team will end. You keep your resources. Files retain their original expiry dates.")
                : tr("你将无法再访问团队分享，你向本团队的分享也会撤销。个人资源保留，文件到期或删除前仍占用个人容量。", "You will lose access to team shares. Your shares with this team will end. You keep your resources and files use your storage until deleted or expired.")}
            confirmLabel={myRole === "owner" ? tr("解散", "Dissolve") : tr("退出", "Leave")}
            cancelLabel={tr("取消", "Cancel")} onCancel={() => setConfirmLeave(false)} onConfirm={() => void handleLeaveSpace()} />
        </>
      )}

      {error && <div className="kl-space-error" role="alert">{error}</div>}
    </div>
  );
}

export type JoinedTeam = { space: CloudSpaceSummary; alreadyMember: boolean };

type InviteProps = {
  open: boolean;
  initialCode?: string;
  cloudSignedIn: boolean;
  onOpenCloudSignIn?: (onSuccess?: () => void) => void;
  onJoined: (result: JoinedTeam) => void;
};

export function JoinSpaceModal(props: InviteProps & { onClose: () => void }) {
  return <TeamInvite {...props} />;
}

export function InlineTeamInvite(props: Pick<InviteProps, "onJoined"> & { onBusyChange: (busy: boolean) => void }) {
  return <TeamInvite {...props} open cloudSignedIn />;
}

function TeamInvite({
  open,
  initialCode = "",
  cloudSignedIn,
  onClose,
  onOpenCloudSignIn,
  onJoined,
  onBusyChange,
}: InviteProps & { onClose?: () => void; onBusyChange?: (busy: boolean) => void }) {
  const inline = !onClose;
  const { tr } = useI18n();
  const codeRef = useRef<HTMLInputElement>(null);
  const [codeInput, setCodeInput] = useState(initialCode);
  const [preview, setPreview] = useState<CloudSpaceInvitePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      if (!inline || window.matchMedia("(pointer: fine)").matches) codeRef.current?.focus();
    });
    setCodeInput(initialCode);
    setPreview(null);
    setError(null);
    return () => cancelAnimationFrame(frame);
  }, [open, initialCode, inline]);

  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setPreviewLoading(false);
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
    onBusyChange?.(true);
    setError(null);
    try {
      const res = await workspaceRpc<JoinedTeam>("team_join", { code: trimmed });
      onJoined(res);
      if (!res.alreadyMember) sharingChanged();
      onClose?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setJoining(false);
      onBusyChange?.(false);
    }
  };

  const handleSubmit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!codeInput.trim() || !preview?.valid || joining) return;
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
            : tr("未找到对应的团队邀请，请检查邀请码。", "Invite not found. Please check the code.")
      : null;

  const disabled = !preview?.valid || joining || previewLoading;
  const submitLabel = joining ? tr("正在加入…", "Joining…")
    : !cloudSignedIn ? tr("登录后加入团队", "Sign in & join team")
    : inline && !preview?.valid ? tr("加入团队", "Join team")
    : tr("确认加入团队", "Confirm and join");
  const inputId = inline ? "kl-team-invite" : "kl-join-space-code";
  const form = (
    <form className={inline ? "kl-team-invite" : "pp-org-modal-form"} onSubmit={handleSubmit}>
      <div className={inline ? undefined : "pp-onboard-field"}>
        {!inline && (
          <label className="pp-onboard-label" htmlFor={inputId}>
            {tr("邀请链接或邀请码", "Invite link or code")}
          </label>
        )}
        <input
          id={inputId}
          type="text"
          className={inline ? undefined : "pp-onboard-input"}
          ref={codeRef}
          value={codeInput}
          aria-label={tr("邀请码或邀请链接", "Invite code or link")}
          aria-invalid={Boolean(invalidReason || error)}
          placeholder={tr("输入邀请码或粘贴邀请链接", "Enter an invite code or paste a link")}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          disabled={joining}
          onChange={(e) => {
            setPreview(null);
            setError(null);
            setCodeInput(e.target.value);
          }}
        />
      </div>
      {previewLoading && (
        <p className="kl-space-note" role="status">{tr("正在校验邀请信息…", "Checking invite…")}</p>
      )}

      {preview?.valid && preview.space && (
        <div className="kl-join-preview-card" role="status">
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
                inviter: preview.inviterName || tr("团队成员", "A teammate"),
                count: preview.space.memberCount,
              })}
            </div>
          </div>
        </div>
      )}

      {invalidReason && <div className="kl-space-error" role="alert">{invalidReason}</div>}
      {error && <div className="kl-space-error" role="alert">{error}</div>}
      {inline && (
        <button type="submit" className="kl-team-join" disabled={disabled}>{submitLabel}</button>
      )}
    </form>
  );
  if (inline) return form;

  return (
    <Modal
      open={open}
      className="pp-org-modal kl-join-team"
      title={tr("加入团队", "Join a team")}
      description={tr(
        "加入后可查看成员分享的伙伴配置、工具和文件。你仍使用自己的 AI，个人对话和任务保持私密。",
        "View the partner configurations, tools and files that members share. You use your own AI. Your chats and tasks stay private.",
      )}
      onCancel={() => {
        if (!joining) onClose();
      }}
      actions={(
        <>
          <Button variant="text" disabled={joining} onClick={onClose}>
            {tr("取消", "Cancel")}
          </Button>
          <Button variant="filled" disabled={disabled} onClick={() => handleSubmit()}>
            {submitLabel}
          </Button>
        </>
      )}
    >
      {form}
    </Modal>
  );
}
