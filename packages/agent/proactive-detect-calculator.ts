import type { ProactiveSample } from "./proactive-types.ts";

// Read only named amounts in the user's arithmetic, never digits in an answer,
// a timestamp, a SKU or a filename. Relative adjustments require interpretation.
const names = {
  price: /销售价(?:格)?|商品售价|售价|原价|零售价|卖价|\b(?:selling price|sale price|selling for|price)\b/i,
  cost: /采购成本|进货价|进价|采购价|成本价?|\b(?:purchase cost|unit cost|cost)\b/i,
  shipping: /运费|物流费(?:用)?|配送费|邮费|\b(?:shipping(?: cost)?|freight)\b/i,
  rate: /平台(?:扣点|抽成|佣金|费率|手续费)|扣点|抽成|佣金|\b(?:platform fee|commission|fee rate)\b/i,
  refund: /退款损耗|退款成本|\brefund(?: cost)?\b/i,
  ads: /推广费|广告费|\bad(?:vertising)? (?:cost|spend)\b/i,
  discount: /折扣|打|\bdiscount\b/i,
  quantity: /件数|数量|\bquantity\b/i,
};
type Field = keyof typeof names;
type Amounts = Partial<Record<Field, number>>;
const pair = new RegExp(
  "(" + Object.values(names).map(re => re.source).join("|") + ")" +
  "\\s*(?:(?:能?降到|能?升到|为|是|变成|变为|改为|改成|调成|降到|改到|升到|调整为|调整到|变到|[:=]|to|is|at|of|becomes?)\\s*)?" +
  "[¥$]?\\s*(\\d{1,9}(?:\\.\\d{1,4})?)(?!\\d|\\.\\d|,\\d{3})\\s*(%|折|percent\\b)?", "gi",
);
const unsupported = /(?:税率|含税|未税|汇率|满减|阶梯|包装费|固定费|服务费|优惠券|退款率|退货率|毛利率目标|加价|上涨|上调|下调|减少|增加|减去|降低|不同商品|另一(?:款|个)|第二(?:款|个)|\b(?:tax(?:es)?|vat|currency|increase by|decrease by|another product)\b)|\d\s*(?:万|千|百|k\b)/i;

function amounts(text: string): Amounts | undefined {
  const values: Amounts = {};
  if (unsupported.test(text)) return;
  // A unit can itself identify a discount, e.g. a follow-up "7.5折呢？".
  // Bare numbers remain ambiguous and must never be treated as a new price.
  if (!names.discount.test(text)) {
    text = text.replace(/(?<![\d.])(\d{1,2}(?:\.\d{1,2})?)\s*折/g,"打$1折")
      .replace(/(?<![\d.])(\d{1,2}(?:\.\d{1,2})?)\s*%\s*off\b/gi,"discount $1%");
  }
  for (const match of text.matchAll(pair)) {
    const field = (Object.keys(names) as Field[]).find(k => names[k].test(match[1]));
    if (!field || values[field] != null) return;
    let n = Number(match[2]);
    const unit = match[3];
    if (field === "discount") {
      if (unit === "折" && n > 0 && n <= 10) n *= 10;
      else if (unit && unit !== "折" && n <= 100) n = 100 - n;
      else return;
    } else if (field === "rate") {
      if (!unit || unit === "折" || n > 100) return;
    } else if (unit) return;
    if (field === "quantity" && (!Number.isInteger(n) || n < 1 || n > 10_000)) return;
    if ((match[2].split(".")[1]?.length ?? 0) > 2) return;
    if (field === "discount") n = Math.round(n * 100) / 100;
    values[field] = n;
  }
  // If the user names a field we cannot parse, do not silently reuse its old value.
  for (const field of Object.keys(names) as Field[]) {
    if (field !== "discount" && names[field].test(text) && values[field] == null) {
      // "shipping cost" is one field, not both a purchase and a shipping cost.
      if (field === "cost" && /(?:shipping|ad|refund) cost/i.test(text)) continue;
      return;
    }
  }
  return Object.keys(values).length ? values : undefined;
}

export function calculatorInputs(turns: ProactiveSample[]) {
  const values: Amounts = {};
  const evidence: string[] = [];
  let profit = false;
  let adjusted = false;
  const added = new Set<Field>();
  // Newest first. Stop on a topic switch instead of pulling stale prices
  // from a different interaction or mixing multiple independent examples.
  for (const turn of turns.slice(0, 6)) {
    const next = amounts(turn.text);
    if (!next) break;
    if (!evidence.length && /加上|算上|再加|\b(?:add|include|including)\b/i.test(turn.text)) {
      for (const k of ["shipping","refund","ads","rate"] as const) if ((next[k] ?? 0) > 0) added.add(k);
    }
    profit ||= /利润|赚|毛利|盈利|\bprofit|\bmargin/i.test(turn.text);
    for (const key of Object.keys(next) as Field[]) {
      if (values[key] == null) values[key] = next[key];
      else if (values[key] !== next[key]) adjusted = true;
      else added.delete(key);
    }
    evidence.push(turn.id);
    if (evidence.length >= 2 && next.price != null && (next.cost != null || next.discount != null)) break;
  }
  if (!values.price || evidence.length < 2 || (!adjusted && !added.size)) return;
  const { price, cost, shipping = 0, rate = 0, refund = 0, ads = 0, discount, quantity } = values;
  if (discount != null && cost == null && !profit && !shipping && !rate && !refund && !ads) {
    return { discount: true, evidence, variables: { price, discount, quantity: quantity ?? 1 } as Record<string, number> };
  }
  if (cost == null || discount != null || quantity != null || !profit) return;
  return { discount: false, evidence, variables: { price, cost, shipping, rate, refund, ads } as Record<string, number> };
}
