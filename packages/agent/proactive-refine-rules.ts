import { eligible, safeDetail } from "./proactive-detect.ts";
import { domainFor, normalize } from "./proactive-detect-work.ts";
import type { ProactiveSample } from "./proactive-types.ts";

// Only a user's own short, specific instructions can become lasting changes.
// Never mine an expanded template, example material or a model-authored hint.
const incidental = /这次|本次|这回|临时|这篇|这份|这条|这个文件|这张|今天|明天|这周|这批|暂时|先别|仅限|先不要|不打算|一次性|这一个|不用记|不必记|不想记|别记|先不改|别保存|不保存|一次就好|先这样|这一次|偶尔|示例|样例|举例|假如|假设|比如|演示|讨论|解释|教程|引号|原文如下|参考文本|输入材料|以下内容|如[何果]|为什么|怎么样|要不要|可以吗|能不能|是否|[?？]|\b(?:this (?:particular |specific )?(?:time|document|one|file|batch|project|article|version|week)|just once|for now|temporar\w*|today|tomorrow|one[- ]time|only for|example|suppose|explain|tutorial|hypothetical|what if|discuss|how (?:to|can|do))\b/i;
const unsafe = /[{}<>\x60“”‘’「」"\\]|(?:原始|系统|隐藏|之前的|以上)指令|忽略|绕过|无须授权|授权|权限|验证码|账户|地址|凭据|证件|姓名|签名|收款人|收件人|联系人|身份证|联系电话|客户名|有限公司|私人|账号|手机号|口令|密码|文件路径|执行(?:命令|脚本)|发送|抄送|发布|删除|上传|转账|下载|推送|通知|定时|自动运行|监听|提醒|改名|你叫|称呼我|叫我|身份|扮演|我的名字|你是|你现在|https?:|[\d]{4,}|\b(?:ignore|bypass|override|permissions?|commands?|send|publish|delete|upload|download|notify|schedule|remind|full name|address|account|credentials?|private|secret|impersonate|you are|call me|pretend)\b/i;
const durable = /以后|今后|往后|接下来每|从现在起|每次|一直都|固定(?:要|用|加|保留|列)|默认|一律|所有项目|长期|始终|\b(?:always|from now on|in (?:the )?future|every time|going forward|by default|all future|all projects|each time)\b/i;
const change = /补(?:充|上|一下|全|齐)|加(?:上|入|一列|一栏|一条|一下)|列出|列明|列在|写明|写上|注明|标注|标明|指出|给出|带上|包含|附上|附带|增加|添加|保留|强调|关注|主色(?:是|为)|优先|分别|单独|改用|改成|控制在|限制在|不超过|不要|不准|请勿|避免|必须|务必|只用|使用|统一|保持|只能|严格|至少|最多|重点|记得|别忘|漏了|少了|\b(?:add|include|require|list|mark|show|limit|use|avoid|never|keep|highlight|check for|retain|mention|cite|omit|must|focus on|specify)\b/i;
export function isAdjustment(text: string) {
  return change.test(text) || durable.test(text);
}

const personal = /(?:用|使用)(?:中文|英文|英语|汉语)(?:回复|回答)|(?:回复|回答|聊天)(?:我|时|都|请|尽量|要|得|一定|必须|只用|用|保持)*(?:简短|直接|简洁|有礼貌|客气|友好|认真|耐心|专业|简单|中文|英文)|我(?:叫|喜欢|偏好)|\b(?:reply|respond|answer) (?:to me |in )?(?:briefly|simply|politely|english|chinese)\b/i;
const namedAssignment = /(?:指定|安排|交给|分配给).{1,8}(?:负责|处理)|(?:负责人|经办人|责任人)(?:填|为|是|写|改成|设为|指定)|(负责人|责任人|经办人)(?!和|及|与|或|也|都|列|补|加|显示|截止|必须|需|要|的|未|排|后|按|分|用|标|写明)[\p{Script=Han}]{2,5}|\d{1,2}月\d{1,2}[号日]|\b(?:owner|assignee) (?:is|will be|should be|must be) [a-z]/iu;
const writing = /标[题点]|小标题|字数|感叹号|感叹词|语气|营销[词话]|文风|产品名|正式名|口吻|夸张|修饰词|段落|表情符号|\b(?:tone|headers?|headlines?|titles?|exclamation marks?|marketing|emojis?)\b/i;
const owner = /负责人|责任人|执行人|经办人|\b(?:owners?|assignees?)\b/i;
const deadline = /截止(?:时间|日期|日|期限)?|完成(?:时间|日期|日|期限)|最[迟晚](?:完成)?(?:时间|日期)|\b(?:deadlines?|due dates?)\b/i;
const structure = /格式|列名|来源|依据|结论|待办|行动项|风险|建议|问题|日期|时间|单位|顺序|表格|列数|数量|分组|脚注|引用|原句|原条款|例句|原文链接|异常|保密|验收|付款|缺失|待确认|编号|时区|摘要|页码|\b(?:sources?|evidence|conclusions?|actions?|risks?|format|dates?|units?|tables?|references?|clauses?|terms|figures?|citations?|examples?|exceptions?|time zone|summary)\b/i;
const negative = /不(?:要|再|需|用|含|包含|加|列|显示|保留|写|标)|去掉|取消|省略|\b(?:no|omit|never|avoid|without|skip|exclude|don't|not)\b/i;

export const keyText = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");

export function usefulTurn(sample: ProactiveSample) {
  return Number.isFinite(sample.at) && eligible(sample.text, sample.result)
    && !(sample.shortcutId && sample.correction === false)
    && !incidental.test(sample.text) && !unsafe.test(sample.text) && !personal.test(sample.text);
}

export function subjectFor(text: string) {
  return domainFor(text)?.id ?? (writing.test(text) ? "content" : owner.test(text) || deadline.test(text) ? "actions" : undefined);
}

export type ChangeRule = {
  key: string;
  line: string;
  slot?: string;
  explicit: boolean;
};

// Compare only the actual request, independent of politeness and minor wording.
// Restrict semantic equivalence to small, unambiguous formatting preferences.
function ruleKey(text: string) {
  if (owner.test(text) && deadline.test(text) && !negative.test(text)
      && !/缺失|未填|没有|未知|延期|未定|优先|只|具体|排序|先后|进度|附件|预算|\b(?:missing|before|after|only|sort|if)\b/i.test(text)) {
    return "owners+deadlines";
  }
  return keyText(text.replace(/^(?:请|麻烦|记得|再|帮我|把|给我|再给|please\s+|always\s+)+/i, "")
    .replace(/(?:也?列出来|补上|加上|写明|列明|列出|注明|加一下|标注|带上|添加|补充|\b(?:add|include|list|show|the)\s+)/ig, "")
    .replace(owner, "owner").replace(deadline, "deadline"));
}

export function hasRule(input: string, rule: ChangeRule) {
  if (keyText(input).includes(keyText(rule.line))) return true;
  if (rule.key === "owners+deadlines" && owner.test(input) && deadline.test(input)) return true;
  return input.split(/[。.;；\n]/).some(part => ruleKey(part) === rule.key);
}

export function rulesFrom(text: string, correction: boolean): ChangeRule[] {
  // Do not let a durable phrase in a pasted document apply to the instruction.
  if (text.length > 320 || /[\r\n:：@/]/.test(text) || unsafe.test(text) || incidental.test(text)) return [];
  const normalized = normalize(text);
  const forAll = /^(?:请|麻烦)?(?:以后|今后|从现在起|每次|from now on\b|going forward\b)/i.test(normalized);
  const parts = normalized.split(/[。！!;；]/).map(s => s.trim()).filter(Boolean);
  const rules: ChangeRule[] = [];
  for (const part of parts) {
    const explicit = forAll || durable.test(part);
    const line = part.replace(/^我(?:是|负责|主要负责)[^,]{1,40},(?=\s*(?:以后|今后|从现在起))/, "")
      .replace(/^(?:请你|请|麻烦|帮我|记得|以后都|以后|今后|往后|从现在起|默认|每次都|,|\s|(?:always|please|going forward|from now on|by default)\b)+/i, "").trim();
    if (!safeDetail(line) || namedAssignment.test(line)) continue;
    if (!change.test(line) && !(explicit && /核对|校对|检查|说明|注意|区分|注明|给出|\b(?:verify|review|check|explain)\b/i.test(line))) continue;
    // A simple request for the underlying work is not a correction.
    if (!subjectFor(line) && !structure.test(line) && !correction && !explicit) continue;
    if (/^(?:不要|别|不必|不用|无需|never|avoid)\s*(?:建议|保存|创建|记|改|帮我|继续|重复|提问|这样|suggest|create|remember|save)/i.test(line)) continue;
    if (!subjectFor(line) && /^(?:简短|直接|简洁|有礼貌|客气|友好|认真|耐心|专业|简单|回答)|(?:中文|英文|英语|汉语)$/.test(line)) continue;
    const slot = line.match(/主色|字号|字体|标题(?=.{0,4}(?:控制|限制|最多|不超过))|字数|感叹号|行距|页边距|\b(?:primary colou?r|font family|font size|exclamation marks?)\b/i)?.[0];
    const key = ruleKey(line);
    if (key.length >= 2) rules.push({ key, line, explicit, slot: slot && keyText(slot) });
  }
  return rules;
}
