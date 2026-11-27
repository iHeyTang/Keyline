import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Button, ConfirmModal, Modal } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "./controls";
import { errorMessage } from "./Preferences";
import "../../packages/ui/disclosure.css";
import "../../packages/ui/modal.css";
import "./agent-skills.css";

interface Skill {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  source: "builtin" | "custom";
  instructions: string;
}

type ImportResult = Skill | { conflict: Pick<Skill, "id" | "name"> };
type Dialog = { kind: "detail"; skill: Skill } | { kind: "remove"; skill: Skill }
  | { kind: "replace"; name: string; markdown: string };

export default function AgentSkills() {
  const [skills, setSkills] = useState<Skill[]>();
  const [dialog, setDialog] = useState<Dialog>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState(0);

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

  async function importSkill(markdown: string, replace: boolean) {
    const result = await invoke<ImportResult>("agent_skill_import", { markdown, replace });
    if ("conflict" in result) {
      setDialog({ kind: "replace", name: result.conflict.name, markdown });
      return;
    }
    update(result);
    setDialog(undefined);
    setNotice(`已${replace ? "替换" : "导入"}「${result.name}」。`);
  }

  function close() {
    if (busy) return;
    setError("");
    setDialog(undefined);
  }

  function row(skill: Skill) {
    return <SettingsRow key={skill.id} className="agent-skill-row"
      label={<button type="button" className="agent-skill-title" disabled={busy} aria-label={`查看${skill.name}的说明`}
        onClick={() => { setError(""); setDialog({ kind: "detail", skill }); }}>
        {skill.name}<span className="keyline-disclosure-chevron" aria-hidden="true" />
      </button>}
      description={<span id={`skill-description-${skill.id}`}>{skill.description}</span>}>
      <SettingsSwitch aria-label={`启用${skill.name}`} aria-describedby={`skill-description-${skill.id}`}
        checked={skill.enabled} disabled={busy}
        onChange={(event) => {
          const enabled = event.target.checked;
          void change(async () => update(await invoke<Skill>("agent_skill_set_enabled", { id: skill.id, enabled })));
        }} />
    </SettingsRow>;
  }

  const feedback = error && <p className="settings-error keyline-error-text" role="alert">{error}</p>;
  if (!skills) return error ? <>{feedback}<Button variant="text" onClick={() => setAttempt(attempt + 1)}>重新读取</Button></>
    : <p className="settings-note" role="status">正在读取技能…</p>;
  const imported = skills.filter(({ source }) => source === "custom");
  return <>
    <SettingsGroup title="内置技能">{skills.filter(({ source }) => source === "builtin").map(row)}</SettingsGroup>
    <SettingsGroup title="我的技能" actions={<Button variant="capsule" disabled={busy} onClick={() => void change(async () => {
      const markdown = await invoke<string | null>("agent_skill_pick");
      if (markdown !== null) await importSkill(markdown, false);
    })}>导入 SKILL.md</Button>}>
      {imported.length ? imported.map(row) : <p className="settings-note agent-skills-empty">
        选择技能目录里的 SKILL.md，导入其中的文字指令。
      </p>}
    </SettingsGroup>
    {notice && <p className="settings-saved agent-skills-notice" role="status">{notice}</p>}
    {!dialog && feedback}
    {dialog?.kind === "detail" && <Modal open title={dialog.skill.name} description={dialog.skill.description} onCancel={close}
      actions={<>{dialog.skill.source === "custom" && <Button variant="text"
        onClick={() => setDialog({ kind: "remove", skill: dialog.skill })}>移除技能</Button>}
        <Button variant="capsule" onClick={close}>完成</Button></>}>
      <div className="agent-skill-instructions" role="region" aria-label="技能指令">
        <ReactMarkdown skipHtml unwrapDisallowed allowedElements={[
          "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "code", "pre", "em", "strong", "blockquote", "br",
        ]}>{dialog.skill.instructions}</ReactMarkdown>
      </div>
    </Modal>}
    {(dialog?.kind === "remove" || dialog?.kind === "replace") && <ConfirmModal open
      title={dialog.kind === "remove" ? `移除「${dialog.skill.name}」？` : `替换「${dialog.name}」？`}
      description={dialog.kind === "remove" ? "以后可以从 SKILL.md 重新导入。" : "新文件将替换已有指令，保留当前启用状态。"}
      confirmLabel={dialog.kind === "remove" ? "移除" : "替换"} cancelLabel="取消" busy={busy} onCancel={close}
      onConfirm={() => void change(async () => {
        if (dialog.kind === "replace") return importSkill(dialog.markdown, true);
        const { id, name } = dialog.skill;
        await invoke("agent_skill_remove", { id });
        setSkills((current) => current?.filter((skill) => skill.id !== id));
        setDialog(undefined);
        setNotice(`已移除「${name}」。`);
      })}>{feedback}</ConfirmModal>}
  </>;
}
