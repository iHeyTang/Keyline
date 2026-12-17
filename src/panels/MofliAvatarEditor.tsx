import { useMemo, useRef, useState, type ChangeEvent } from "react";
import type { PetConfig } from "@mofli/core";
import type { BodyMaterial } from "@mofli/grove/rigs/bloub";
import { Button, Tooltip } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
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

const MOFLI_PREVIEW_ACTION_EN: Record<PartnerCompanionScene, string> = {
  idle: "Idle",
  loading: "Preparing",
  typing: "Listening",
  thinking: "Thinking",
  tooling: "Working",
  responding: "Replying",
  waiting: "Waiting",
  completed: "Celebrate",
  failed: "Oops",
  interrupted: "Paused",
};

const MOFLI_PRESET_EN: Record<string, string> = {
  gentleman: "Gentleman",
  scholar: "Scholar",
  artist: "Artist",
  cool: "Cool",
  royal: "Royal",
  sprout: "Sprout",
  angel: "Halo",
  "dapper-cat": "Dapper Cat",
  bunny: "Bunny",
  puppy: "Puppy",
  wizard: "Wizard",
  dj: "DJ",
  imp: "Imp",
  cherub: "Cherub",
  pirate: "Pirate",
  chef: "Chef",
  baby: "Baby",
  kitsune: "Kitsune",
};

const MOFLI_SKIN_EN: Record<string, string> = {
  "mofli-dough": "Marshmallow",
  "mofli-bean": "Bean",
  "mofli-stone": "Pebble",
  "bloub-reference": "Classic",
};

const MOFLI_SHAPE_EN: Record<string, string> = {
  cercle: "Circle",
  galet: "Pebble",
  squircle: "Squircle",
  capsule: "Capsule",
  triangle: "Triangle",
  hexagone: "Hexagon",
  nuage: "Cloud",
  goutte: "Droplet",
  "mofli-dough": "Dough Base",
  "mofli-bean": "Bean Base",
  "mofli-stone": "Stone Base",
};

const MOFLI_COLOR_EN: Record<string, string> = {
  encre: "Ink Black",
  brun: "Chestnut",
  rouge: "Vermilion",
  orange: "Warm Orange",
  ambre: "Amber",
  vert: "Forest Green",
  turquoise: "Teal",
  bleu: "Cobalt Blue",
  violet: "Violet",
  rose: "Soft Pink",
  gris: "Mist Gray",
  creme: "Cream White",
};

const MOFLI_MATERIAL_EN: Record<BodyMaterial, string> = {
  matte: "Matte",
  fluffy: "Fluffy",
  felt: "Felt",
  velvet: "Velvet",
  clay: "Clay",
  vinyl: "Vinyl",
  ceramic: "Ceramic",
  paper: "Paper",
};

const MOFLI_EYE_EN: Record<string, string> = {
  solid: "Solid Eyes",
  socket: "Socket & Pupils",
};

const MOFLI_TEMPERAMENT_EN: Record<string, string> = {
  mellow: "Mellow",
  spry: "Spry",
  steady: "Steady",
  classic: "Classic",
};

const MOFLI_MOUNT_EN: Record<string, string> = {
  "head.crown": "Hats & Headwear",
  "head.sides": "Ears & Wings",
  "head.eyes": "Eyewear",
  "head.lower.front": "Scarves & Collars",
  "head.forehead": "Forehead",
  "head.cheeks": "Cheeks",
  "head.mouth": "Mouth",
  "character.orbit": "Orbit Effects",
};

const MOFLI_ACCESSORY_EN: Record<string, string> = {
  hat: "Top Hat",
  beret: "Beret",
  crown: "Crown",
  halo: "Halo",
  sprout: "Sprout",
  "witch-hat": "Witch Hat",
  beanie: "Beanie",
  cap: "Cap",
  "chef-hat": "Chef Hat",
  "straw-hat": "Straw Hat",
  "headband-bow": "Bow Headband",
  antenna: "Antenna",
  "cat-ears": "Cat Ears",
  "bunny-ears": "Bunny Ears",
  "bear-ears": "Bear Ears",
  "floppy-ears": "Floppy Ears",
  "fox-ears": "Fox Ears",
  "devil-horns": "Devil Horns",
  "angel-wings": "Angel Wings",
  headphones: "Headphones",
  "forehead-star": "Forehead Star",
  "sleep-mask": "Sleep Mask",
  headband: "Headband",
  "square-glasses": "Square Glasses",
  "round-glasses": "Round Glasses",
  sunglasses: "Sunglasses",
  monocle: "Monocle",
  "star-glasses": "Star Glasses",
  "heart-glasses": "Heart Glasses",
  "eye-patch": "Eye Patch",
  "cheek-blush": "Blush",
  "band-aid": "Band-Aid",
  whiskers: "Whiskers",
  mustache: "Mustache",
  pacifier: "Pacifier",
  "leaf-whistle": "Leaf Whistle",
  "face-mask": "Face Mask",
  bow: "Bow Tie",
  necktie: "Necktie",
  scarf: "Scarf",
  "bell-collar": "Bell Collar",
  "cape-collar": "Mini Cape",
  "pearl-necklace": "Pearl Necklace",
  "orbit-stars": "Orbiting Stars",
  "music-notes": "Floating Notes",
  "orbit-hearts": "Orbiting Hearts",
};

export function MofliAvatarEditor({
  value,
  partnerName,
  actionsLabel,
  hasCustomOverride,
  onChange,
  onResetDefault,
}: MofliAvatarEditorProps) {
  const { tr } = useI18n();
  const resolvedActionsLabel = actionsLabel ?? tr(
    "对话运行态动作试看（运行时自动联动）",
    "Preview live status animations (synced automatically at runtime)",
  );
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
            <span className="pp-mofli-stage-hint">{tr("支持点击、拖拽与眼神跟随", "Click, drag, or move cursor for eye tracking")}</span>
          </div>

          <div className="pp-mofli-stage-controls">
            <div className="pp-mofli-stage-actions">
              <Button
                type="button"
                variant="glass"
                size="small"
                onClick={() => onChange(randomizePartnerMofli(value))}
              >
                {tr("随机换装", "Randomize")}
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
                {showJsonPanel ? tr("收起 JSON", "Hide JSON") : "Studio JSON"}
              </Button>
              <Button
                type="button"
                variant="text"
                size="small"
                onClick={() => { void handleCopyJson(); }}
              >
                {copiedJson ? tr("已复制 JSON", "JSON Copied") : tr("复制配置", "Copy Config")}
              </Button>
              {hasCustomOverride && (
                <Button
                  type="button"
                  variant="text"
                  size="small"
                  onClick={onResetDefault}
                >
                  {tr("恢复默认", "Reset Default")}
                </Button>
              )}
            </div>

            <div className="pp-mofli-preview-actions">
              <span className="pp-mofli-sublabel">{resolvedActionsLabel}</span>
              <div className="pp-mofli-chip-row" role="group" aria-label={tr("试看运行动作", "Preview status animations")}>
                {MOFLI_PREVIEW_ACTIONS.map((act) => (
                  <button
                    key={act.scene}
                    type="button"
                    className="pp-mofli-chip"
                    data-active={previewScene === act.scene || undefined}
                    onClick={() => setPreviewScene(act.scene)}
                  >
                    {tr(act.label, MOFLI_PREVIEW_ACTION_EN[act.scene] ?? act.label)}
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
            <h3>{tr("Mofli Studio 配置导入 / 导出", "Mofli Studio Config Import / Export")}</h3>
          </div>
          <div className="pp-set-card pp-mofli-json-panel">
            <textarea
              className="pp-mofli-json-textarea"
              value={jsonInput}
              onChange={(e) => {
                setJsonInput(e.target.value);
                if (jsonError) setJsonError(null);
              }}
              placeholder={tr("粘贴从 Mofli Studio 导出的 pet.json 内容…", "Paste pet.json exported from Mofli Studio…")}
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
                  {tr("从本地 .json 文件导入…", "Import from local .json file…")}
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
                  {tr("填入当前配置", "Load Current Config")}
                </Button>
                <Button
                  type="button"
                  variant="filled"
                  size="small"
                  onClick={handleApplyJson}
                >
                  {tr("应用 JSON", "Apply JSON")}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Curated Monochrome Presets */}
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>{tr("精选形象预设", "Curated Presets")}</h3>
          <span className="pp-set-hint">{tr("点击即可套用，再按需微调细节", "Click to apply, then fine-tune details below")}</span>
        </div>
        <div className="pp-set-card pp-mofli-preset-grid" role="listbox" aria-label={tr("Mofli 形象预设", "Mofli avatar presets")}>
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
                <span>{tr(preset.label, MOFLI_PRESET_EN[preset.id] ?? preset.label)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Body, Color, Material, Eyes, Temperament */}
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>{tr("基础外观与材质", "Appearance & Material")}</h3>
        </div>
        <div className="pp-set-card">
          <div className="pp-set-row pp-set-row-stack">
            <span className="pp-set-label">{tr("角色基底", "Base Character")}</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_SKIN_OPTIONS.map((skin) => (
                <button
                  key={skin.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentSkinId === skin.id || undefined}
                  onClick={() => onChange(applyMofliSkin(value, skin.id))}
                >
                  {tr(skin.label, MOFLI_SKIN_EN[skin.id] ?? skin.label)}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-row pp-set-row-stack">
            <span className="pp-set-label">{tr("躯干轮廓", "Body Shape")}</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_SHAPE_OPTIONS.map((shape) => (
                <button
                  key={shape.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentShape === shape.index || undefined}
                  onClick={() => onChange(applyMofliShape(value, shape.index))}
                >
                  {tr(shape.label, MOFLI_SHAPE_EN[shape.id] ?? shape.label)}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-row pp-set-row-stack">
            <span className="pp-set-label">{tr("主色", "Primary Color")}</span>
            <div className="pp-mofli-swatches" role="radiogroup" aria-label={tr("主色选择", "Primary color selection")}>
              {MOFLI_COLOR_OPTIONS.map((color) => {
                const active = currentBodyColor === color.hex.toLowerCase();
                const colorLabel = tr(color.label, MOFLI_COLOR_EN[color.id] ?? color.label);
                return (
                  <Tooltip key={color.id} content={colorLabel} placement="up" delay="instant" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      aria-label={colorLabel}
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
            <span className="pp-set-label">{tr("表面材质", "Surface Material")}</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_MATERIAL_OPTIONS.map((mat) => (
                <button
                  key={mat.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentMaterial === mat.id || undefined}
                  onClick={() => onChange(applyMofliMaterial(value, mat.id))}
                >
                  {tr(mat.label, MOFLI_MATERIAL_EN[mat.id] ?? mat.label)}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-row">
            <span className="pp-set-label">{tr("眼睛样式", "Eye Style")}</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_EYE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentEyes === opt.id || undefined}
                  onClick={() => onChange(applyMofliEyes(value, opt.id))}
                >
                  {tr(opt.label, MOFLI_EYE_EN[opt.id] ?? opt.label)}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-row">
            <span className="pp-set-label">{tr("动效性格", "Motion Style")}</span>
            <div className="pp-mofli-chip-row">
              {MOFLI_TEMPERAMENT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="pp-mofli-chip"
                  data-active={currentTemperament === opt.id || undefined}
                  onClick={() => onChange(applyMofliTemperament(value, opt.id))}
                >
                  {tr(opt.label, MOFLI_TEMPERAMENT_EN[opt.id] ?? opt.label)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Accessories by Mount Slot */}
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>{tr("饰品搭配", "Accessories")}</h3>
          <span className="pp-set-hint">{tr("已佩戴 {count} 件 · 同部位自动替换不冲突", "{count} worn · Same slot auto-replaces without conflict", { count: value.attachments.length })}</span>
        </div>
        <div className="pp-set-card">
          <div className="pp-mofli-acc-tabs" role="tablist" aria-label={tr("饰品部位", "Accessory slots")}>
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
                  <span>{tr(group.label, MOFLI_MOUNT_EN[group.mount] ?? group.label)}</span>
                  {hasWorn && <span className="pp-mofli-acc-tab-dot" aria-hidden="true" />}
                </button>
              );
            })}
          </div>

          <div className="pp-mofli-acc-body">
            <div className="pp-mofli-acc-head">
              <span className="pp-mofli-sublabel">{tr(activeGroup.label, MOFLI_MOUNT_EN[activeGroup.mount] ?? activeGroup.label)}</span>
              {activeGroupHasWorn && (
                <Button
                  type="button"
                  variant="text"
                  size="small"
                  onClick={() => onChange(clearMofliAccessorySlot(value, activeGroup.mount))}
                >
                  {tr("摘下此部位", "Remove Slot")}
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
                    {tr(item.label, MOFLI_ACCESSORY_EN[item.id] ?? item.label)}
                  </button>
                );
              })}
            </div>
          </div>

          {value.attachments.length > 0 && (
            <div className="pp-mofli-worn-strip">
              <span>{tr("当前佩戴：", "Currently wearing:")}</span>
              {value.attachments.map((att) => {
                const zhLabel = ACCESSORY_LABEL_BY_ID.get(att.type) ?? att.type;
                return (
                  <button
                    key={att.id}
                    type="button"
                    className="pp-mofli-worn-tag"
                    title={tr("点击摘下", "Click to remove")}
                    onClick={() => onChange(toggleMofliAccessory(value, att.type))}
                  >
                    <span>{tr(zhLabel, MOFLI_ACCESSORY_EN[att.type] ?? zhLabel)}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
