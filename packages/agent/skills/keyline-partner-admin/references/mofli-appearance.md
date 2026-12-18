# Keyline Mofli 伙伴视觉形象设计手册

调用 `team_upsert_agent` 创建新伙伴，或应用户要求改造既有伙伴外观时，通过 `appearance` 对象指定 Mofli 形象。本手册列出全部真实可用参数，**禁止编造不存在的 ID**。

## 1. 设计原则

1. **拒绝千篇一律黑哑光**：新建伙伴时务必同时指定 `color` 与 `material`，优先选用有辨识度的彩色与触感材质（仅当角色本身明确偏极简冷峻时才选 `encre` / `gris` / `matte`）。
2. **先看团队配色再定色**：先调用 `team_list_agents` 查看当前组织已有伙伴的 `color` 与 `material`，新伙伴尽量挑选未使用的主色，避免侧边栏与群聊里撞色难辨。
3. **少而精的职业配饰**：`accessories` 选 **1–3 件**最能体现职业气质的饰品即可（上限 4 件），同一挂载部位互斥（传入同部位多个饰品时仅保留第一个）。
4. **新建 vs 编辑**：
   - **新建**：完整设计 `color`、`material`、`skin`、`eyes`、`temperament`、`accessories`。
   - **编辑既有伙伴**：仅改职责/技能时**不要传 `appearance`**（自动保留原貌）；若用户要求换颜色/换材质/换配饰，仅传 `id` 和需修改的 `appearance` 字段（如 `{ id, appearance: { color: "turquoise", material: "ceramic" } }`），其余字段与原有提示词、目录、技能都会自动保留。

---

## 2. 主色（`appearance.color`）

支持传英文 ID、中文名或任意 `#RRGGBB` 十六进制色值（浅色会自动切换深色眼线/描边保证对比度）：

| ID | 中文名 | 色值 | 气质联想 |
| --- | --- | --- | --- |
| `bleu` | 钴蓝 | `#3b93f0` | 研发、架构、理性可靠 |
| `turquoise` | 青黛 | `#2fbfa0` | 数据分析、代码审查、冷静通透 |
| `vert` | 森绿 | `#3ecf8e` | 运维 SRE、QA 测试、增长生机 |
| `violet` | 紫罗兰 | `#8b5cf6` | 幕僚长、策划写作、深度洞察 |
| `orange` | 暖橙 | `#f08a24` | 创意设计、动效导演、活力执行 |
| `ambre` | 琥珀 | `#f0b429` | 金融财务、调研编辑、温润敏锐 |
| `rouge` | 朱红 | `#e8483f` | 应急响应、音频潮流、鲜明张力 |
| `rose` | 柔粉 | `#e152b0` | 视觉设计、品牌社媒、轻盈亲和 |
| `brun` | 栗棕 | `#8b5e3c` | 事务管家、文案历史、沉稳踏实 |
| `gris` | 雾灰 | `#a3a3a3` | 安全审计、极简克制 |
| `creme` | 奶白 | `#f1efe9` | 轻柔生活、治愈陪伴 |
| `encre` | 墨黑 | `#0a0a0c` | 仅在用户指定暗黑/极简风格时使用 |

---

## 3. 表面材质（`appearance.material`）

| ID | 中文名 | 视觉质感 | 推荐匹配角色 |
| --- | --- | --- | --- |
| `ceramic` | 陶瓷 | 细腻微光、洁净利落 | 软件研发、数据分析、代码审查 |
| `clay` | 陶泥 | 温润手作、扎实可靠 | QA 质量保障、运维、项目统筹 |
| `vinyl` | 乙烯 | 潮玩光泽、现代先锋 | 动效导演、SRE 运维、音乐 DJ |
| `fluffy` | 毛绒 | 蓬松柔软、亲和有活力 | 创意设计、日常助手、生活陪伴 |
| `felt` | 毛毡 | 温暖织物、柔和沉静 | 事务管家、内容策划、调研员 |
| `velvet` | 丝绒 | 深邃高级、礼宾沉稳 | 幕僚长、高管助理、战略顾问 |
| `paper` | 纸感 | 书卷素雅、轻盈文艺 | 写作编辑、研报分析、翻译 |
| `matte` | 哑光 | 纯粹极简 | 仅按需选用，避免所有伙伴默认哑光 |

---

## 4. 基底、轮廓、眼神与气质

- **角色基底（`skin`）**：
  - `mofli-dough`（棉花糖 — 柔和圆润，适合幕僚/写作/生活/通用）
  - `mofli-bean`（豆豆 — 轻盈灵动，适合创意/动效/QA/音频）
  - `mofli-stone`（鹅卵石 — 沉稳温厚，适合研发/审查/数据/运维）
  - `bloub-reference`（经典团 — 利落均衡）
- **可选躯干轮廓（`shape`）**：`cercle`、`galet`、`squircle`、`capsule`、`triangle`、`hexagone`、`nuage`、`goutte`、`mofli-dough`、`mofli-bean`、`mofli-stone`（不传则使用 `skin` 默认轮廓）。
- **眼神（`eyes`）**：`solid`（实心眼，可爱亲和）｜ `socket`（眼眶瞳孔，专注理性）｜ `none`（隐藏原生眼，适合搭配自定义眼型）。
- **小手（`hands`）**：`none`（无小手）｜ `paws`（3D 团团手；佩戴 `character.prop` 互动道具时会自动开启）。
- **动作气质（`temperament`）**：`mellow`（柔和）｜ `spry`（灵动）｜ `steady`（沉稳）｜ `classic`（经典）。
- **可选起步预设（`preset`）**：`cloud-boba`、`onigiri`、`cozy-toast`、`little-ghost`、`cat-mochi`、`plush-star`、`gentleman`、`scholar`、`artist`、`cool`、`royal`、`sprout`、`angel`、`dapper-cat`、`bunny`、`puppy`、`wizard`、`dj`、`imp`、`cherub`、`pirate`、`chef`、`baby`、`kitsune`。注意：预设仅提供基础饰品与轮廓，**使用 `preset` 时仍须显式传入 `color` 与 `material`**。

---

## 5. 全量饰品与互动道具目录（`appearance.accessories`）

按 11 个互斥挂载部位分组（每个部位最多佩戴 1 件，总计最多 6 件）：

- **毛色花纹（`body.pattern`）**：`belly-patch`（肚皮贴片）、`calico-coat`（三花花纹）、`panda-face`（熊猫斑纹）、`tabby-stripes`（虎斑条纹）、`ombre-coat`（渐变披色）
- **头顶（`head.crown`）**：`hat`（礼帽）、`beret`（贝雷帽）、`crown`（王冠）、`halo`（光环）、`sprout`（发芽）、`witch-hat`（巫师帽）、`beanie`（毛线帽）、`cap`（鸭舌帽）、`chef-hat`（厨师帽）、`straw-hat`（草帽）、`headband-bow`（蝴蝶发带）、`antenna`（天线）、`star-halo`（星光环）、`flowing-ribbon`（飘逸丝带）、`signal-antenna`（信号天线）
- **耳侧（`head.sides`）**：`cat-ears`（猫耳）、`bunny-ears`（兔耳）、`bear-ears`（熊耳）、`floppy-ears`（垂耳）、`fox-ears`（狐耳）、`devil-horns`（小犄角）、`angel-wings`（天使翼）、`headphones`（头戴耳机）
- **额头（`head.forehead`）**：`forehead-star`（额间星）、`forehead-crescent`（额间月）、`sleep-mask`（睡眠眼罩）、`headband`（运动发带）
- **眼镜与眼罩（`head.eyes`）**：`square-glasses`（方框眼镜）、`round-glasses`（圆框眼镜）、`sunglasses`（墨镜）、`monocle`（单片眼镜）、`star-glasses`（星星眼镜）、`heart-glasses`（爱心眼镜）、`eye-patch`（单眼罩）
- **自定义眼型（`face.eyes`，自动替代原生眼）**：`eyes-sparkle`（星眸）、`eyes-cat`（猫眼）、`eyes-button`（纽扣眼）、`eyes-star`（星光眼）、`eyes-visor`（赛博目镜）、`eyes-kaomoji`（颜文字眼）
- **脸颊（`head.cheeks`）**：`cheek-blush`（腮红）、`soft-blush`（柔雾腮红）、`band-aid`（创可贴）、`whiskers`（胡须）
- **嘴部（`head.mouth`）**：`mustache`（八字胡）、`pacifier`（奶嘴）、`leaf-whistle`（叶笛）、`face-mask`（口罩）
- **颈部（`head.lower.front`）**：`bow`（领结）、`necktie`（领带）、`scarf`（围巾）、`bell-collar`（铃铛项圈）、`cape-collar`（小披风）、`pearl-necklace`（珍珠项链）
- **环绕与尾饰（`character.orbit`）**：`orbit-stars`（星光环绕）、`music-notes`（音符飘浮）、`orbit-hearts`（爱心环绕）、`kitsune-tail`（狐尾）
- **互动道具（`character.prop`，自动开启团团手并随任务状态联动）**：`desk-workstation`（机械键鼠）、`desk-laptop`（迷你笔记本）、`desk-tablet`（数位板）、`prop-guitar`（木吉他）、`prop-gamepad`（复古手柄）、`prop-synth`（迷你合成器）、`prop-book`（翻开的书）、`prop-mug`（热饮杯）、`prop-mic`（录音麦）、`prop-muyu`（电子木鱼）、`prop-camera`（复古相机）、`prop-boba`（珍珠奶茶）、`prop-magic-wand`（魔法棒）

---

## 6. 典型职业搭配参考

- **研发工程师**：`{ color: "bleu", material: "ceramic", skin: "mofli-stone", eyes: "socket", temperament: "steady", accessories: ["square-glasses", "necktie"] }`
- **运维 / SRE 工程师**：`{ color: "vert", material: "vinyl", skin: "mofli-stone", eyes: "socket", temperament: "steady", accessories: ["antenna", "square-glasses"] }`
- **代码审查 / 安全审计**：`{ color: "turquoise", material: "ceramic", skin: "mofli-stone", eyes: "socket", temperament: "steady", accessories: ["monocle", "necktie"] }`
- **创意 / 动效导演**：`{ color: "orange", material: "vinyl", skin: "mofli-bean", eyes: "solid", temperament: "spry", accessories: ["beret", "round-glasses", "scarf"] }`
- **内容策划 / 情报调研**：`{ color: "violet", material: "paper", skin: "mofli-dough", eyes: "solid", temperament: "mellow", accessories: ["witch-hat", "round-glasses", "orbit-stars"] }`
- **数据分析师**：`{ color: "ambre", material: "clay", skin: "mofli-stone", eyes: "socket", temperament: "steady", accessories: ["round-glasses", "forehead-star"] }`
- **日常陪伴 / 客服运营**：`{ color: "rose", material: "fluffy", skin: "mofli-dough", eyes: "solid", temperament: "spry", accessories: ["cat-ears", "cheek-blush", "bell-collar"] }`
