// This shortcut is only for a self-contained instruction establishing a default.
// Uncertain or compound requests stay in the normal conversation and memory flow.
export function isStandalonePreference(text: string): boolean {
  const input = text.normalize("NFKC").trim().replace(/[。.!！]+$/u, "").trim();
  if (!input || input.length > 160 || /[?？;；。.!！:\n"'“”‘’「」『』`]/u.test(input)) return false;

  // A single sentence can still refer to an old choice or contain work to do now.
  const contextual = /这次|本次|今天|一次性|暂时|[这那][个样套种]|刚才|刚刚|之前|上次|上面|前面那|第一套|上一|称呼|昵称|名字|署名/u;
  const additionalWork = /继续|顺便|顺手|同时|然后|另外|并且|并帮|再帮|帮我|给我|帮忙|把|来做|加起来|给出|计算|换算|查一下|算一下|算出|画(?:一?[张个幅]|图)|生成|导出|做成|翻译一下/u;
  if (contextual.test(input) || additionalWork.test(input) ||
    /不|没|是否|怎么|如何|为什么|多少|[吗么呢]$|我以为|他说|她说/u.test(input)) return false;
  if (/\b(?:and|then|also|instead of|now calculate|this time|just for|for now|that|those|this (?:one|format|style)|as before|same as|last time|continue|didn't|don't|not|call me|rename)\b/iu.test(input)) return false;

  // Allow one topic before the directive, for example “whenever discussing X, use Y”.
  const future = /^(?:请|我希望你?|请记住,?\s*)?(?:以后|今后|往后|从(?:今(?:天)?|现在)(?:开始|起|往后))\s*,?\s*/u;
  if (future.test(input)) {
    const rest = input.replace(future, "");
    const parts = rest.split(/\s*,\s*/u);
    if (parts.length > 2) return false;
    if (parts.length === 2 && !/^(?:提到|提及|涉及|谈到|说到|遇到|回复|回答|写|表达|输出|讨论|列出)[\p{L}\d ]{0,28}$/u.test(parts[0])) return false;
    const command = parts.at(-1)!;
    const directive = /^(?:你)?(?:请)?(?:都|一律|默认|统一)?(?:要)?(?:用|使用|采用|写成|保持|以)[\p{L}\d %/.-]{1,34}$/u;
    if (directive.test(command)) return true;
    // Without a comma, the subject can end with a modifier ("长度一律用…")
    // or be a short bare noun ("长度用…"). Leave descriptions about people alone.
    const subject = command.match(/^(?:[\p{L}\d ]{1,22}?(?:时|都|默认|一律)|[\p{Script=Han}]{1,8}?)(?=(?:请|要|用|使用|采用|写成|保持|以))/u);
    return !!subject && !/[你我他她]|以为|听说|觉得/u.test(subject[0]) && directive.test(command.slice(subject[0].length));
  }

  const english = input.toLowerCase();
  const lasting = /^(?:please )?(?:from now on|going forward|in future|in the future|always)\s*,?\s+|\bby default$/u;
  if (!lasting.test(english)) return false;
  const directive = english.replace(lasting, "").trim();
  return /^(?:please )?(?:always )?(?:use|prefer|keep|write in|respond in|reply in|format (?:responses|answers|amounts) (?:as|in)) [\p{L}\d %/-]{1,65}$/u.test(directive) &&
    !/\b(?:to|now|for (?:this|my current)|calculate|look up|send me)\b/u.test(directive);
}
