// Recognize tightly scoped device reports only. All emitted values come from a
// finite vocabulary or bounded decimal fields, never an application name or free text.
const DEVICE = /^(iPhone (?:[1-9]\d?(?: Pro Max| Pro| Plus| mini|e|s)?|SE|X|XR|XS)|iPad(?: Air| Pro| mini)?|Pixel [1-9]\d?(?:a| Pro XL| Pro| Fold)?|Galaxy [SA][1-9]\d?(?: Ultra|\+)?)(?=[ （(，,])/;
const SYSTEM = /^(iOS|iPadOS|Android|HarmonyOS|macOS|Windows)(?: *([1-9]\d?(?:\.\d{1,2}){0,2}))?(?=$|[ ，,])/;
const BUILD = /(?:^|[,，] *| +)(?:构建号?|build|versionCode) *[#:：]? *([1-9]\d{0,5})$/i;
const CLIENT = /^([A-Za-z\p{Script=Han}]{1,16}) *[:：]? *v?((?:0|[1-9]\d?)(?:\.(?:0|[1-9]\d{0,2})){1,2})$/iu;
const sensitive = /密码|密钥|口令|令牌|验证码|账号|秘钥|授权码|凭据|动态码|序列号|password|secret|token|api[_ -]?key|cookie|authorization|bearer|credential|private key|\b(?:pin|otp|uuid|imei|udid)\b/i;

function versionRecord(text: string) {
  const device = DEVICE.exec(text)?.[1];
  let fields = text.slice(device?.length ?? 0).trim();
  if (device) {
    if ((fields.startsWith("（") && fields.endsWith("）")) || (fields.startsWith("(") && fields.endsWith(")"))) {
      fields = fields.slice(1, -1).trim();
    } else fields = fields.replace(/^[，,] */, "");
  }
  const system = SYSTEM.exec(fields);
  if (!system) return;
  const [, platform, os] = system;
  if (device) {
    const expected = device.startsWith("iPhone") ? "iOS" : device.startsWith("iPad") ? "iPadOS" : "Android";
    if (platform !== expected) return;
  }
  fields = fields.slice(system[0].length).trim().replace(/^[，,] */, "");
  const wrappedBuild = /(?:（([^（）]+)）|\(([^()]+)\))$/.exec(fields);
  if (wrappedBuild) {
    const inner = (wrappedBuild[1] ?? wrappedBuild[2]!).trim();
    if (BUILD.exec(inner)?.index !== 0) return;
    fields = fields.slice(0, wrappedBuild.index).trim() + " " + inner;
  }
  const build = BUILD.exec(fields);
  if (build) fields = fields.slice(0, build.index).trim();
  const client = CLIENT.exec(fields);
  if (fields) {
    if (!client) return;
    // An unnamed product's release tuple is credible only alongside a build
    // and a specific device/OS. The product label itself is never retained.
    const label = client[1]!;
    if (!/^(?:(?:客户端|应用|App)(?:版本号?)?|versionName)$/i.test(label)
      && (!device || !os || !build || !/^(?:[A-Za-z]{2,16}|\p{Script=Han}{1,8}应用)$/u.test(label)
        || /sdk|api|server|os$|kernel|firmware|key|uid|serial|debug|log|id$/i.test(label))) return;
  }
  if (!build && !client && !(device && os)) return;
  const facts = [device, os ? platform + " " + os : platform,
    client && "客户端 " + client[2], build && "构建 " + build[1]];
  return facts.filter(Boolean).join("，");
}

// Match only a directly attached observation. Never project a nearby sentence
// or a single device's status onto other devices.
const OUTCOME = /(?:[，,] *| *)(?:上?的)?(?:测试包|安装包)?(均|都)?((?:停在|卡在)登录(?:入口|页面?|界面)|登录受阻|未验证|尚未验证|受阻|阻塞|(?:登录|安装|测试|复现|构建)?失败)$/;

function observations(sentence: string) {
  const text = sentence.trim().replace(/ +/g, " ").replace(/^(?:[-*•] )?(?:\*\* ?)?(?:实测|复测|已在|已用|使用|测试设备)?[：:]? ?/, "");
  const status = OUTCOME.exec(text);
  const parts = text.slice(0, status?.index).trim().split(/ *(?:和|及|、) */);
  if (parts.length > 3) return [];
  const rows = parts.map(versionRecord).filter(row => row !== undefined);
  if (rows.length !== parts.length) return [];
  const outcome = status && (parts.length === 1 || status[1])
    ? status[2]!.replace(/^(?:停在|卡在)登录.*$/, "登录受阻").replace(/^尚未/, "未")
    : undefined;
  return rows.map(row => ({ key: row, value: outcome ? row + "，" + outcome : row }));
}

const LIMIT = 320;

/** Completed public replies from the same matter, oldest first. No cross-turn field merging. */
export function matterVersionEvidence(replies: readonly string[]): string | undefined {
  const records = new Map<string, string>();
  for (const reply of replies.slice(-16)) {
    if (!reply || reply.length > 128_000) continue;
    for (const line of reply.split(/\r?\n/, 40)) {
      // Stop before embedded cards, code or tool blocks, including unclosed ones.
      if (/\x60{3}|~{3}|<|^\s*(?:::|[{\[]|stdout|stderr)/i.test(line)) break;
      if (line.length > 1_024 || sensitive.test(line) || /^\s*>|[\x00-\x1f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(line)) continue;
      if (/^\s*(?:日志|输出|示例|例如|指令|假设|\d{4}-\d\d-|info\b|debug\b|warn\b|error\b)/i.test(line)) continue;
      for (const sentence of line.split(/。|[；;]|\.(?: +|$)/)) {
        if (/:\/\/|www\.|\x60|[<>{}\[\]]/i.test(sentence)) break;
        for (const { key, value } of observations(sentence)) {
          records.delete(key);
          records.set(key, value);
        }
      }
    }
  }
  const selected: string[] = [];
  for (const row of [...records.values()].slice(-3).reverse()) {
    if (Buffer.byteLength([row, ...selected].join(" / ") + "。") > LIMIT) break;
    selected.unshift(row);
  }
  return selected.length ? selected.join(" / ") + "。" : undefined;
}
