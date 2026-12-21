// Keep explicit routing, refusals and questions about terminology out of
// automatic suggestions. Manual search and manual tool use remain available.
const quiet = /^(?:\/|@)|\s@\S|(?:不要|不需要|不想|不用|无需|别|停止|关闭|取消)(?:再|给我|自动|主动|任何|显示|弹出|这些|相关|的|\s)*(?:推荐|建议|提示|提醒)|\b(?:stop suggesting|(?:don't|do not|no more) (?:suggest|recommend)\w*)\b/i;
const explanation = /什么是|什么叫|怎么理解|是(?:什么|啥)意思|含义(?:是|$)|怎么用|如何使用|是怎么做的|\b(?:what (?:is|does)|how (?:do i|to) use)\b/i;

export function silenceSuggestions(text: string) {
  return quiet.test(text) || explanation.test(text);
}

export function capabilityQuestion(input: string): string | undefined {
  if (silenceSuggestions(input) ||
      /(?:不要|别|不用|无需|不需要|禁止)(?:再|使用|用|调用|任何|打开|安装|自动|\s)*(?:工具|插件|套装|伙伴)|\b(?:without|no) (?:any )?(?:tools?|plugins?)\b/i.test(input)) return;
  // Remove the entire declined action, including its object when it comes
  // first ("这份报价先别处理"). Keep a separate affirmative instruction.
  const question = input.split(/[，。,!?;；！？\n]|(?:而是|改为|改成)/u)
    .filter(part => !/(?:不要|不用|无需|不需要|不是要|并非要|(?<![分别区类识])别(?:再)?(?:帮我|给我|用|做|处理|看|管|比较|比价|查|推荐|翻译|合并|分析|提取|总结|计算|核对|按)|不(?:做|再|想|要)?(?:比价|翻译|查重|处理|合并|计算|分析|核对)|\b(?:do not|don't|skip)\s+)/iu.test(part))
    .join(" ").trim();
  return input && !question ? undefined : question;
}
