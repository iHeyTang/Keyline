// Both local revision paths require a durable request. Keep the text of names,
// quoted values and any additional instructions intact for their own parsers.
export const temporary = /这次|本次|这回|这一回|今天|明天|后天|下次|这周|下周|本周|这一次|仅限|仅此|一次性|暂时|先别|先不改|不要改|不调整|不用改|别改|不要保存|不保存|举例|比如|假设|如果|是否|能否|能不能|可不可以|(?:吗|呢|么|行不行|好不好|怎么样|会怎样|如何)$|[?？\r\n]|\b(?:just once|this time|today|tomorrow|temporarily|for now|example|if|don't change)\b/i;

export function revisionText(raw: string): string {
  return raw.normalize("NFKC").trim().replace(/[。!]+$/, "").trim()
    .replace(/^(?:请你?|麻烦你?|帮我|please\b)\s*/i, "")
    .replace(/^(?:后面|之后|从现在开始|从今往后)/, "以后");
}

// Use only on closed vocabularies. A literal (e.g. a file named “酒吧”)
// may itself end in a particle.
export const requestEnding = /\s*(?:(?:就行|就好|就可以|即可)(?:了)?(?:吧)?|吧)$/;

export const delegation = /^(?:交给|改由|由|让|换成|指派给|分配给)\s*@?\s*([^,，。@]{1,80})$/;

export function uniqueDelegate(request: string, agents: readonly {id:string;name:string}[]): string | undefined {
  // Match the complete name before interpreting any trailing words. If e.g.
  // “财务” and “财务处理” both match, leave the message alone.
  const matches = agents.filter(a => {
    const name = a.name.normalize("NFKC").trim();
    if (!name || !request.startsWith(name)) return false;
    const tail = request.slice(name.length).trim().replace(requestEnding, "");
    return /^(?:来)?(?:处理|执行|负责|分析|跟进)?$/.test(tail);
  });
  return matches.length === 1 ? matches[0].id : undefined;
}

// Accept precise quantities only. Abbreviations such as 一万五 are ambiguous.
export function quantity(input: string): number | undefined {
  const arabic = input.match(/^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?([万千百]?)$/);
  if (arabic) {
    const cents = Number(arabic[1].replaceAll(",", "") + (arabic[2] ?? "").padEnd(2,"0"));
    const value = cents * (arabic[3] === "万" ? 10000 : arabic[3] === "千" ? 1000 : arabic[3] === "百" ? 100 : 1);
    if (Number.isSafeInteger(value)) return value / 100;
    return;
  }
  const word = input.replaceAll("两", "二").replace(/^十/, "一十");
  const match = word.match(/^(?:([一二三四五六七八九])十)?([一二三四五六七八九])?([百千万]?)$/);
  if (!match || (!match[1] && !match[2])) return;
  const digit = (s?:string) => s ? "零一二三四五六七八九".indexOf(s) : 0;
  return (digit(match[1]) * 10 + digit(match[2])) * (match[3] === "万" ? 10000 : match[3] === "千" ? 1000 : match[3] === "百" ? 100 : 1);
}

export function durationMinutes(value: string): number | undefined {
  if (/^半个?小时$/.test(value)) return 30;
  const duration = value.match(/^([\d一二三四五六七八九十两]{1,4})\s*(分钟|个?小时)$/);
  if (!duration) return;
  const count = quantity(duration[1]);
  if (count) return count * (duration[2] === "分钟" ? 1 : 60);
}
