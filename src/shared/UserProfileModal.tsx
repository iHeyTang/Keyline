import { invoke } from "@tauri-apps/api/core";
import { useEffect, useId, useRef, useState } from "react";
import { Button, Modal, TextField } from "../../packages/ui/index.js";
import {
  resolveCloudAvatarUrl,
  type CloudStatusSnapshotView,
  type CloudUserView,
} from "./cloud-presentation";
import { useI18n } from "./i18n";
import { UserMofliAvatar } from "./UserMofliAvatar";
import { prepareAvatarImageDataUrl } from "./user-avatar-image";
import "./user-profile-modal.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface UserProfileModalProps {
  open: boolean;
  user: CloudUserView;
  serverUrl?: string | null;
  onClose: () => void;
  onSaved: (nextStatus: CloudStatusSnapshotView) => void;
}

export function UserProfileModal({
  open,
  user,
  serverUrl,
  onClose,
  onSaved,
}: UserProfileModalProps) {
  const { tr } = useI18n();
  const formId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const initialName = (user.displayName || user.email || "").trim();
  const initialAvatarUrl = resolveCloudAvatarUrl(serverUrl, user.avatarUrl);

  const [displayNameDraft, setDisplayNameDraft] = useState(initialName);
  // undefined = keep existing, null = clear custom avatar, string = newly selected dataUrl
  const [stagedAvatar, setStagedAvatar] = useState<string | null | undefined>(undefined);
  const [imgFailed, setImgFailed] = useState(false);
  const [processingImage, setProcessingImage] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setDisplayNameDraft((user.displayName || user.email || "").trim());
    setStagedAvatar(undefined);
    setImgFailed(false);
    setProcessingImage(false);
    setSaving(false);
    setError("");
    const timer = setTimeout(() => {
      nameInputRef.current?.focus();
    }, 30);
    return () => clearTimeout(timer);
    // Only reset draft when opening the modal or switching accounts, not on background cloud-state-update ticks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, user.id]);

  if (!open) return null;

  const trimmedName = displayNameDraft.trim();
  const nameChanged = trimmedName !== initialName;
  const avatarChanged = stagedAvatar !== undefined;
  const hasChanges = nameChanged || avatarChanged;
  const canSubmit = hasChanges && trimmedName.length > 0 && trimmedName.length <= 64 && !saving && !processingImage;

  const previewAvatarUrl = stagedAvatar === null
    ? undefined
    : stagedAvatar !== undefined
      ? stagedAvatar
      : initialAvatarUrl;
  const showAvatarImage = Boolean(previewAvatarUrl) && !imgFailed;
  const hasCustomAvatar = Boolean(previewAvatarUrl);

  const handlePickFile = async (file: File | null | undefined) => {
    if (!file || saving) return;
    setProcessingImage(true);
    setError("");
    try {
      const dataUrl = await prepareAvatarImageDataUrl(file);
      setStagedAvatar(dataUrl);
      setImgFailed(false);
    } catch (failure) {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : tr("处理图片失败，请换一张图片重试。", "Could not process the selected image."),
      );
    } finally {
      setProcessingImage(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleSave = async () => {
    if (!canSubmit) return;
    setSaving(true);
    setError("");
    try {
      const args: Record<string, unknown> = {};
      if (nameChanged) args.displayName = trimmedName;
      if (stagedAvatar === null) {
        args.avatar = null;
      } else if (typeof stagedAvatar === "string") {
        args.avatar = { dataBase64: stagedAvatar };
      }
      const res = await workspaceRpc<{ status?: CloudStatusSnapshotView }>("cloud_profile_update", args);
      if (res?.status) {
        onSaved(res.status);
      }
      onClose();
    } catch (failure) {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : typeof failure === "string" && failure.trim()
            ? failure
            : tr("保存个人资料失败，请重试。", "Failed to save profile. Please try again."),
      );
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      size="compact"
      title={tr("自定义昵称与头像", "Customize Profile")}
      description={tr("修改后将自动同步至所有已登录设备、团队成员及分享页。", "Changes sync across all your signed-in devices, teams, and shared pages.")}
      onCancel={() => {
        if (!saving) onClose();
      }}
      actions={
        <>
          <Button variant="text" disabled={saving} onClick={onClose}>
            {tr("取消", "Cancel")}
          </Button>
          <Button type="submit" form={formId} variant="filled" disabled={!canSubmit}>
            {saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="user-profile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSave();
        }}
      >
        <div className="user-profile-avatar-section">
          <button
            type="button"
            className={`user-profile-avatar-picker${showAvatarImage ? "" : " is-mofli"}`}
            disabled={saving || processingImage}
            onClick={() => fileInputRef.current?.click()}
            aria-label={tr("更换头像", "Change avatar")}
            title={tr("点击选择本地图片作为头像", "Click to choose a photo")}
          >
            {showAvatarImage ? (
              <img
                className="user-profile-avatar-img"
                src={previewAvatarUrl}
                alt={trimmedName || user.email}
                onError={() => setImgFailed(true)}
              />
            ) : (
              <UserMofliAvatar
                userId={user.id}
                displayName={trimmedName || user.displayName}
                email={user.email}
                size="lg"
                className="user-profile-avatar-mofli"
              />
            )}
            <span className="user-profile-avatar-overlay" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                <circle cx="12" cy="13" r="4" />
              </svg>
            </span>
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="user-profile-file-input"
            onChange={(event) => void handlePickFile(event.target.files?.[0])}
          />

          <div className="user-profile-avatar-actions">
            <Button
              type="button"
              variant="capsule"
              size="small"
              disabled={saving || processingImage}
              onClick={() => fileInputRef.current?.click()}
            >
              {processingImage
                ? tr("处理中…", "Processing…")
                : hasCustomAvatar
                  ? tr("更换头像", "Change Photo")
                  : tr("上传头像", "Upload Photo")}
            </Button>
            {hasCustomAvatar && (
              <Button
                type="button"
                variant="text"
                size="small"
                disabled={saving || processingImage}
                onClick={() => {
                  setStagedAvatar(initialAvatarUrl ? null : undefined);
                  setImgFailed(false);
                  setError("");
                }}
              >
                {tr("恢复默认", "Reset")}
              </Button>
            )}
          </div>
          <div className="user-profile-avatar-hint">
            {tr("支持 PNG、JPG、WebP，自动裁为正方形并压缩", "PNG, JPG, or WebP · auto-cropped to a square")}
          </div>
        </div>

        <div className="user-profile-field">
          <label className="user-profile-label" htmlFor={`${formId}-name`}>
            <span>{tr("昵称", "Display Name")}</span>
            <span className="user-profile-count">{trimmedName.length}/64</span>
          </label>
          <TextField
            ref={nameInputRef}
            id={`${formId}-name`}
            className="settings-control"
            placeholder={user.email.split("@")[0] || tr("输入昵称", "Enter display name")}
            autoComplete="off"
            maxLength={64}
            value={displayNameDraft}
            onChange={(event) => {
              setDisplayNameDraft(event.target.value);
              setError("");
            }}
            disabled={saving}
          />
          {user.email && (
            <div className="user-profile-email-hint">
              {tr("登录邮箱：{email}", "Account email: {email}", { email: user.email })}
            </div>
          )}
        </div>

        {error && (
          <p className="user-profile-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
