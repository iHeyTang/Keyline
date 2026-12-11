import { useMemo, useRef, useState, type ChangeEvent } from "react";
import type { PetConfig } from "@mofli/core";
import type { BodyMaterial } from "@mofli/grove/rigs/bloub";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { PartnerAvatar } from "./PartnerAvatar";
import {
  MOFLI_ACCESSORY_GROUPS,
  MOFLI_COLOR_OPTIONS,
  MOFLI_EYE_OPTIONS,
  MOFLI_MATERIAL_OPTIONS,
  MOFLI_PRESET_OPTIONS,
  MOFLI_PREVIEW_ACTIONS,
  MOFLI_SHAPE_OPTIONS,
  MOFLI_SKIN_OPTIONS,
  MOFLI_TEMPERAMENT_OPTIONS,
  applyMofliColor,
  applyMofliEyes,
  applyMofliMaterial,
  applyMofliShape,
  applyMofliSkin,
  applyMofliTemperament,
  clearMofliAccessorySlot,
  exportMofliStudioJson,
  mofliConfigKey,
  parseMofliStudioJson,
  randomizePartnerMofli,
  toggleMofliAccessory,
  type PartnerCompanionScene,
} from "./mofli-partner";

export interface MofliAvatarEditorProps {
  value: PetConfig;
  partnerName?: string;
  actionsLabel?: string;
  hasCustomOverride: boolean;
  onChange: (next: PetConfig) => void;
  onResetDefault: () => void;
}

const ACCESSORY_LABEL_BY_ID = new Map<string, string>(
  MOFLI_ACCESSORY_GROUPS.flatMap((group) => group.items.map((item) => [item.id, item.label])),
);

export function MofliAvatarEditor({
  value,
  partnerName,
  actionsLabel = "对话运行态动作试看（运行时自动联动）",
  hasCustomOverride,
  onChange,
  onResetDefault,
}: MofliAvatarEditorProps) {
  const [previewScene, setPreviewScene] = useState<PartnerCompanionScene>("idle");
  const [activeMount, setActiveMount] = useState<string>(MOFLI_ACCESSORY_GROUPS[0]?.mount ?? "head.crown");
  const [showJsonPanel, setShowJsonPanel] = useState(false);
  const [jsonInput, setJsonInput] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const currentSig = useMemo(() => mofliConfigKey(value), [value]);
  const wornSet = useMemo(
    () => new Set(value.attachments.map((item) => item.type)),
    [value.attachments],
  );
  const activeGroup = useMemo(
    () => MOFLI_ACCESSORY_GROUPS.find((g) => g.mount === activeMount) ?? MOFLI_ACCESSORY_GROUPS[0]!,
    [activeMount],
  );

  const currentSkinId = value.skin.id;
  const currentShape = typeof value.rigConfig.shape === "number" ? value.rigConfig.shape : -1;
  const currentBodyColor = (value.skin.colors.body ?? "#0a0a0c").toLowerCase();
  const currentMaterial = (value.skin.variants?.material as BodyMaterial | undefined) ?? "matte";
  const currentEyes = (value.skin.variants?.eyes === "socket" ? "socket" : "solid") as "solid" | "socket";
  const currentTemperament = (
    value.skin.variants?.temperament === "spry"
    || value.skin.variants?.temperament === "steady"
    || value.skin.variants?.temperament === "classic"
      ? value.skin.variants.temperament
      : "mellow"
  ) as "mellow" | "spry" | "steady" | "classic";

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(exportMofliStudioJson(value));
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1600);
    } catch {
      setShowJsonPanel(true);
      setJsonInput(exportMofliStudioJson(value));
    }
  };

  const handleApplyJson = () => {
    const result = parseMofliStudioJson(jsonInput);
    if (!result.ok) {
      setJsonError(result.error);
      return;
    }
    setJsonError(null);
    onChange(result.config);
    setShowJsonPanel(false);
  };

  const handleFileImport = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void file.text().then((text) => {
      const result = parseMofliStudioJson(text);
      if (!result.ok) {
        setShowJsonPanel(true);
        setJsonInput(text);
        setJsonError(result.error);
        return;
      }
      setJsonError(null);
      setShowJsonPanel(false);
      onChange(result.config);
    });
  };

  const activeGroupHasWorn = activeGroup.items.some((item) => wornSet.has(item.id));

  return (
    <div className="pp-mofli-editor">
      {/* Live Interactive Stage & Action Preview */}
      <div className="pp-set-section">
        <div className="pp-set-card pp-mofli-stage-card">
          <div className="pp-mofli-stage-col">
            <PartnerAvatar
              agent={partnerName ? { name: partnerName } : undefined}
              mofliConfig={value}
              size="stage"
              interactive
              scene={previewScene}
              showSceneBadge
            />
            <span className="pp-mofli-stage-hint">支持点击、拖拽与眼神跟随</span>
          </div>

          <div className="pp-mofli-stage-controls">
            <div className="pp-mofli-stage-actions">
              <Button
                type="button"
                variant="glass"
                size="small"
                onClick={() => onChange(randomizePartnerMofli(value))}
              >
                随机换装
              </Button>
              <Button
                type="button"
                variant="text"
                size="small"
                onClick={() => {
                  setJsonError(null);
                  setShowJsonPanel((open) => {
                    const next = !open;
                    if (next) setJsonInput(exportMofliStudioJson(value));
                    return next;
                  });
                }}
              >
                {showJsonPanel ? "收起 JSON" : "Studio JSON"}
              </Button>
              <Button
                type="button"
                variant="text"
                size="small"
                onClick={() => { void handleCopyJson(); }}
              >
                {copiedJson ? "已复制 JSON" : "复制配置"}
              </Button>
              {hasCustomOverride && (
                <Button
                  type="button"
                  variant="text"
                  size="small"
                  onClick={onResetDefault}
                >
                  恢复默认
                </Button>
              )}
            </div>

            <div className="pp-mofli-preview-actions">
              <span className="pp-mofli-sublabel">{actionsLabel}</span>
              <div className="pp-mofli-chip-row" role="group" aria-label="试看运行动作">
                {MOFLI_PREVIEW_ACTIONS.map((act) => (
                  <button
                    key={act.scene}
                    type="button"
                    className="pp-mofli-chip"
                    data-active={previewScene === act.scene || undefined}
                    onClick={() => setPreviewScene(act.scene)}
                  >
                    {act.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Optional Studio JSON Import / Export Box */}
      {showJsonPanel && (
        <div className="pp-set-section">
          <div className="pp-set-section-head">
            <h3>Mofli Studio 配置导入 / 导出</h3>
          </div>
          <div className="pp-set-card pp-mofli-json-panel">
            <textarea
              className="pp-mofli-json-textarea"
              value={jsonInput}
              onChange={(e) => {
                setJsonInput(e.target.value);
                if (jsonError) setJsonError(null);
              }}
              placeholder="粘贴从 Mofli Studio 导出的 pet.json 内容…"
              spellCheck={false}
            />
            {jsonError && <div className="pp-field-error" role="alert">{jsonError}</div>}
            <div className="pp-mofli-json-foot">
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  hidden
                  onChange={handleFileImport}
                />
                <Button
                  type="button"
                  variant="text"
                  size="small"
                  onClick={() => fileInputRef.current?.click()}
                >
                  从本地 .json 文件导入…
                </Button>
              </div>
              <div className="pp-mofli-stage-actions">
                <Button
                  type="button"
                  variant="text"
                  size="small"
                  onClick={() => {
                    setJsonInput(exportMofliStudioJson(value));
                    setJsonError(null);
                  }}
                >
                  填入当前配置
                </Button>
                <Button
                  type="button"
                  variant="filled"
                  size="small"
                  onClick={handleApplyJson}
                >
                  应用 JSON
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Curated Monochrome Presets */}
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>精选形象预设</h3>
          <span className="pp-set-hint">点击即可套用，再按需微调细节</span>
        </div>
        <div className="pp-set-card pp-mofli-preset-grid" role="listbox" aria-label="Mofli 形象预设">
          {MOFLI_PRESET_OPTIONS.map((preset) => {
            const presetSig = mofliConfigKey(preset.config);
            const active = presetSig === currentSig;
            return (
              <button
                key={preset.id}
                type="button"
                role="option"
                aria-selected={active}
                className="pp-mofli-preset-tile"
                data-active={active || undefined}
                onClick={() => onChange(structuredClone(preset.config))}
              >
                <PartnerAvatar mofliConfig={preset.config} size="md" />
                <span>{preset.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Body, Color, Material, Eyes, Temperament */}
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>基础外观与材质</h3>
        </div>
        <div className="pp-set-card">
          <div className="pp-set-row pp-set-row-stack">
            <span className="pp-set-label">角色基底</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_SKIN_OPTIONS.map((skin) => (
                <button
                  key={skin.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentSkinId === skin.id || undefined}
                  onClick={() => onChange(applyMofliSkin(value, skin.id))}
                >
                  {skin.label}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-row pp-set-row-stack">
            <span className="pp-set-label">躯干轮廓</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_SHAPE_OPTIONS.map((shape) => (
                <button
                  key={shape.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentShape === shape.index || undefined}
                  onClick={() => onChange(applyMofliShape(value, shape.index))}
                >
                  {shape.label}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-row pp-set-row-stack">
            <span className="pp-set-label">主色</span>
            <div className="pp-mofli-swatches" role="radiogroup" aria-label="主色选择">
              {MOFLI_COLOR_OPTIONS.map((color) => {
                const active = currentBodyColor === color.hex.toLowerCase();
                return (
                  <Tooltip key={color.id} content={color.label} placement="up" delay="instant" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      aria-label={color.label}
                      className="pp-mofli-swatch"
                      data-active={active || undefined}
                      onClick={() => onChange(applyMofliColor(value, color.hex))}
                    >
                      <span className="pp-mofli-swatch-dot" style={{ background: color.hex }} />
                    </button>
                  )} />
                );
              })}
            </div>
          </div>

          <div className="pp-set-row pp-set-row-stack">
            <span className="pp-set-label">表面材质</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_MATERIAL_OPTIONS.map((mat) => (
                <button
                  key={mat.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentMaterial === mat.id || undefined}
                  onClick={() => onChange(applyMofliMaterial(value, mat.id))}
                >
                  {mat.label}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-row">
            <span className="pp-set-label">眼睛样式</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_EYE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentEyes === opt.id || undefined}
                  onClick={() => onChange(applyMofliEyes(value, opt.id))}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-row">
            <span className="pp-set-label">动效性格</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_TEMPERAMENT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentTemperament === opt.id || undefined}
                  onClick={() => onChange(applyMofliTemperament(value, opt.id))}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Accessories by Mount Slot */}
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>饰品搭配</h3>
          <span className="pp-set-hint">已佩戴 {value.attachments.length} 件 · 同部位自动替换不冲突</span>
        </div>
        <div className="pp-set-card">
          <div className="pp-mofli-acc-tabs" role="tablist" aria-label="饰品部位">
            {MOFLI_ACCESSORY_GROUPS.map((group) => {
              const hasWorn = group.items.some((item) => wornSet.has(item.id));
              return (
                <button
                  key={group.mount}
                  type="button"
                  role="tab"
                  aria-selected={activeGroup.mount === group.mount}
                  className="pp-mofli-acc-tab"
                  data-active={activeGroup.mount === group.mount || undefined}
                  onClick={() => setActiveMount(group.mount)}
                >
                  <span>{group.label}</span>
                  {hasWorn && <span className="pp-mofli-acc-tab-dot" aria-hidden="true" />}
                </button>
              );
            })}
          </div>

          <div className="pp-mofli-acc-body">
            <div className="pp-mofli-acc-head">
              <span className="pp-mofli-sublabel">{activeGroup.label}</span>
              {activeGroupHasWorn && (
                <Button
                  type="button"
                  variant="text"
                  size="small"
                  onClick={() => onChange(clearMofliAccessorySlot(value, activeGroup.mount))}
                >
                  摘下此部位
                </Button>
              )}
            </div>
            <div className="pp-mofli-acc-list">
              {activeGroup.items.map((item) => {
                const worn = wornSet.has(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="pp-mofli-chip"
                    data-active={worn || undefined}
                    onClick={() => onChange(toggleMofliAccessory(value, item.id))}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {value.attachments.length > 0 && (
            <div className="pp-mofli-worn-strip">
              <span>当前佩戴：</span>
              {value.attachments.map((att) => (
                <button
                  key={att.id}
                  type="button"
                  className="pp-mofli-worn-tag"
                  title="点击摘下"
                  onClick={() => onChange(toggleMofliAccessory(value, att.type))}
                >
                  <span>{ACCESSORY_LABEL_BY_ID.get(att.type) ?? att.type}</span>
                  <span aria-hidden="true">×</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
