import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import type { LocalDiscoveredSkill } from "../../packages/agent/protocol";
import { Button, ConfirmModal, Modal } from "../../packages/ui/index.js";
import {
  formatSkillResourceBadges,
  SkillPackageModal,
  type SkillPackageInfo,
} from "../shared/SkillPackageModal";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "./controls";
import { errorMessage } from "./Preferences";
import "../../packages/ui/disclosure.css";
import "../../packages/ui/modal.css";
import "./agent-skills.css";

type Skill = SkillPackageInfo;
type ImportResult = Skill | { conflict: Pick<Skill, "id" | "name"> };
type ReloadResult = { skills: Skill[]; discoveredIds: string[]; updatedIds: string[] };
type Dialog =
  | { kind: "detail"; skill: Skill }
  | { kind: "remove"; skill: Skill }
  | { kind: "replace-markdown"; name: string; markdown: string }
  | { kind: "replace-dir"; name: string; dirPath: string }
  | { kind: "local" };

export default function AgentSkills() {
  const [skills, setSkills] = useState<Skill[]>();
  const [dialog, setDialog] = useState<Dialog>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState(0);

  const [localSkills, setLocalSkills] = useState<LocalDiscoveredSkill[]>([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [localQuery, setLocalQuery] = useState("");
  const [importingLocalId, setImportingLocalId] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setError("");
    void invoke<Skill[]>("agent_skills_list").then((rows) => {
      if (current) setSkills(rows);
    }).catch((failure) => {
      if (current) setError(errorMessage(failure));
    });
    return () => { current = false; };
  }, [attempt]);

  async function change(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (failure) {
      setError(errorMessage(failure));
      // A connection may drop after a write. Read back the persisted state.
      try { setSkills(await invoke<Skill[]>("agent_skills_list")); } catch { /* Keep the original action error. */ }
    } finally {
      setBusy(false);
    }
  }

  function update(skill: Skill) {
    setSkills((current = []) => current.some(({ id }) => id === skill.id)
      ? current.map((row) => row.id === skill.id ? skill : row) : [...current, skill]);
  }

  async function importSkillMarkdown(markdown: string, replace: boolean) {
    const result = await invoke<ImportResult>("agent_skill_import", { markdown, replace });
    if ("conflict" in result) {
      setDialog({ kind: "replace-markdown", name: result.conflict.name, markdown });
      return;
    }
    update(result);
    setDialog(undefined);
    setNotice(`已${replace ? "替换" : "导入"}「${result.name}」。`);
  }

  async function importSkillDirectory(dirPath: string, replace: boolean) {
    const result = await invoke<ImportResult>("agent_skill_import_dir", { dirPath, replace });
    if ("conflict" in result) {
      setDialog({ kind: "replace-dir", name: result.conflict.name, dirPath });
      return;
    }
    update(result);
    setDialog(undefined);
    const countText = result.fileCount && result.fileCount > 1 ? `（共 ${result.fileCount} 个文件）` : "";
    setNotice(`已${replace ? "替换" : "导入"}技能包「${result.name}」${countText}。`);
  }

  async function reloadFromDisk(keepDetailId?: string) {
    const res = await invoke<ReloadResult>("agent_skills_reload");
    setSkills(res.skills);
    if (keepDetailId) {
      const latest = res.skills.find((s) => s.id === keepDetailId);
      setDialog(latest ? { kind: "detail", skill: latest } : undefined);
    }
    const parts: string[] = [];
    if (res.discoveredIds.length > 0) parts.push(`新增 ${res.discoveredIds.length} 个`);
    if (res.updatedIds.length > 0) parts.push(`更新 ${res.updatedIds.length} 个`);
    setNotice(parts.length ? `已从目录同步：${parts.join("，")}。` : "已与本地技能目录同步。");
  }

  async function openLocalScan() {
    setError("");
    setNotice("");
    setLocalQuery("");
    setDialog({ kind: "local" });
    setLocalLoading(true);
    try {
      const found = await invoke<LocalDiscoveredSkill[]>("agent_skills_discover_local");
      setLocalSkills(Array.isArray(found) ? found : []);
    } catch (failure) {
      setLocalSkills([]);
      setError(errorMessage(failure));
    } finally {
      setLocalLoading(false);
    }
  }

  async function handleImportLocalItem(item: LocalDiscoveredSkill) {
    if (importingLocalId) return;
    setImportingLocalId(item.id);
    setError("");
    try {
      const result = await invoke<ImportResult>("agent_skill_import_dir", {
        dirPath: item.packageDir,
        replace: true,
      });
      if (!("conflict" in result)) {
        update(result);
        const countText = result.fileCount && result.fileCount > 1 ? `（${result.fileCount} 个文件）` : "";
        setNotice(`已导入本机技能包「${result.name}」${countText}。`);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setImportingLocalId(null);
    }
  }

  function close() {
    if (busy || importingLocalId) return;
    setError("");
    setDialog(undefined);
  }

  const installedIds = useMemo(() => new Set((skills ?? []).map((s) => s.id)), [skills]);

  const filteredLocalSkills = useMemo(() => {
    const q = localQuery.trim().toLowerCase();
    if (!q) return localSkills;
    return localSkills.filter((item) => (
      item.id.toLowerCase().includes(q)
      || item.name.toLowerCase().includes(q)
      || item.description.toLowerCase().includes(q)
      || item.packageDir.toLowerCase().includes(q)
    ));
  }, [localSkills, localQuery]);

  function row(skill: Skill) {
    const badges = formatSkillResourceBadges(skill.resourceSummary, skill.fileCount);
    return (
      <SettingsRow
        key={skill.id}
        className="agent-skill-row"
        label={(
          <div className="agent-skill-title-wrap">
            <button
              type="button"
              className="agent-skill-title"
              disabled={busy}
              aria-label={`查看${skill.name}的技能包`}
              onClick={() => { setError(""); setDialog({ kind: "detail", skill }); }}
            >
              {skill.name}
              <span className="keyline-disclosure-chevron" aria-hidden="true" />
            </button>
            {badges.length > 0 && (
              <span className="agent-skill-badges">
                {badges.map((badge) => (
                  <span key={badge} className="agent-skill-badge">{badge}</span>
                ))}
              </span>
            )}
          </div>
        )}
        description={<span id={`skill-description-${skill.id}`}>{skill.description}</span>}
      >
        <SettingsSwitch
          aria-label={`启用${skill.name}`}
          aria-describedby={`skill-description-${skill.id}`}
          checked={skill.enabled}
          disabled={busy}
          onChange={(event) => {
            const enabled = event.target.checked;
            void change(async () => update(await invoke<Skill>("agent_skill_set_enabled", { id: skill.id, enabled })));
          }}
        />
      </SettingsRow>
    );
  }

  const feedback = error && <p className="settings-error keyline-error-text" role="alert">{error}</p>;
  if (!skills) {
    return error
      ? <>{feedback}<Button variant="text" onClick={() => setAttempt(attempt + 1)}>重新读取</Button></>
      : <p className="settings-note" role="status">正在读取技能…</p>;
  }
  const imported = skills.filter(({ source }) => source === "custom");

  return <>
    <SettingsGroup title="内置技能">
      {skills.filter(({ source }) => source === "builtin").map(row)}
    </SettingsGroup>

    <SettingsGroup
      title="我的技能"
      actions={(
        <div className="agent-skills-actions">
          <Button
            variant="text"
            disabled={busy}
            onClick={() => void change(async () => { await reloadFromDisk(); })}
          >
            刷新
          </Button>
          <Button
            variant="text"
            disabled={busy}
            onClick={() => void change(async () => { await invoke("agent_skill_reveal", { id: null }); })}
          >
            打开目录
          </Button>
          <Button
            variant="text"
            disabled={busy}
            onClick={() => { void openLocalScan(); }}
          >
            从本机扫描
          </Button>
          <Button
            variant="text"
            disabled={busy}
            onClick={() => void change(async () => {
              const markdown = await invoke<string | null>("agent_skill_pick");
              if (markdown !== null) await importSkillMarkdown(markdown, false);
            })}
          >
            单文件
          </Button>
          <Button
            variant="capsule"
            disabled={busy}
            onClick={() => void change(async () => {
              const dirPath = await invoke<string | null>("agent_skill_pick_folder");
              if (dirPath !== null) await importSkillDirectory(dirPath, false);
            })}
          >
            导入技能文件夹
          </Button>
        </div>
      )}
    >
      {imported.length ? imported.map(row) : (
        <p className="settings-note agent-skills-empty">
          支持导入完整技能文件夹（含 SKILL.md、scripts、references、assets），也可从本机 Claude / Codex / Agents 目录一键导入。
        </p>
      )}
    </SettingsGroup>

    {notice && <p className="settings-saved agent-skills-notice" role="status">{notice}</p>}
    {!dialog && feedback}

    {dialog?.kind === "detail" && (
      <SkillPackageModal
        skill={dialog.skill}
        busy={busy}
        onClose={close}
        onReveal={(id) => void change(async () => { await invoke("agent_skill_reveal", { id }); })}
        onReload={() => void change(async () => { await reloadFromDisk(dialog.skill.id); })}
        onRemove={(skill) => setDialog({ kind: "remove", skill })}
      />
    )}

    {dialog?.kind === "local" && (
      <Modal
        open
        className="agent-skills-local-modal"
        title="从本机扫描技能文件夹"
        description="扫描 ~/.agents/skills、~/.claude/skills、~/.codex/skills 与 ~/.dsh/skills，完整复制目录及脚本资源。"
        onCancel={close}
        actions={<Button variant="capsule" onClick={close}>完成</Button>}
      >
        <div className="agent-skills-local-body">
          <input
            type="text"
            className="keyline-input agent-skills-local-search"
            value={localQuery}
            placeholder="按名称、标识或目录路径筛选…"
            onChange={(e) => setLocalQuery(e.target.value)}
          />
          {feedback}
          <div className="agent-skills-local-list">
            {localLoading ? (
              <p className="settings-note">正在扫描本机技能目录…</p>
            ) : filteredLocalSkills.length === 0 ? (
              <p className="settings-note">未在本机常见技能目录中发现包含 SKILL.md 的文件夹。</p>
            ) : (
              filteredLocalSkills.map((item) => {
                const installed = installedIds.has(item.id);
                const importing = importingLocalId === item.id;
                const badges = formatSkillResourceBadges(item.resourceSummary, item.fileCount);
                return (
                  <div key={item.id} className="agent-skills-local-item">
                    <div className="agent-skills-local-copy">
                      <div className="agent-skills-local-head">
                        <span className="agent-skills-local-name">{item.name}</span>
                        <span className="agent-skill-badge agent-skill-badge-id">{item.id}</span>
                        {badges.map((badge) => (
                          <span key={badge} className="agent-skill-badge">{badge}</span>
                        ))}
                      </div>
                      <span className="agent-skills-local-desc">{item.description}</span>
                      <span className="agent-skills-local-path" title={item.packageDir}>{item.packageDir}</span>
                    </div>
                    <Button
                      variant={installed ? "text" : "capsule"}
                      disabled={Boolean(importingLocalId)}
                      onClick={() => { void handleImportLocalItem(item); }}
                    >
                      {importing ? "导入中…" : installed ? "更新目录" : "导入文件夹"}
                    </Button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </Modal>
    )}

    {(dialog?.kind === "remove" || dialog?.kind === "replace-markdown" || dialog?.kind === "replace-dir") && (
      <ConfirmModal
        open
        title={
          dialog.kind === "remove"
            ? `移除「${dialog.skill.name}」？`
            : `替换「${dialog.name}」？`
        }
        description={
          dialog.kind === "remove"
            ? "将同时删除该技能在 Keyline 技能目录中的文件夹及附属脚本，以后可重新导入。"
            : dialog.kind === "replace-dir"
              ? "新技能文件夹将完整替换已有目录内容，保留当前启用状态。"
              : "新 SKILL.md 将更新指令说明，保留已有的 scripts / references / assets 附属文件与启用状态。"
        }
        confirmLabel={dialog.kind === "remove" ? "移除" : "替换"}
        cancelLabel="取消"
        busy={busy}
        onCancel={close}
        onConfirm={() => void change(async () => {
          if (dialog.kind === "replace-markdown") return importSkillMarkdown(dialog.markdown, true);
          if (dialog.kind === "replace-dir") return importSkillDirectory(dialog.dirPath, true);
          const { id, name } = dialog.skill;
          await invoke("agent_skill_remove", { id });
          setSkills((current) => current?.filter((skill) => skill.id !== id));
          setDialog(undefined);
          setNotice(`已移除「${name}」。`);
        })}
      >
        {feedback}
      </ConfirmModal>
    )}
  </>;
}
