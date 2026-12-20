/** Local interactive drafts are pure and never contain conversation text or example values.
 * runLocal is shared by the live preview and the copy installed after testing. Keep it
 * self-contained so its JS source can also run as a standalone .ktool command. */
export type LocalToolKind = "profit" | "discount-price" | "dedupe-lines" | "pretty-json";

export function localToolKind(kind: string, slug?: string): LocalToolKind | undefined {
  if (kind === "calculator") return "profit";
  if (kind !== "tool") return;
  if (slug === "discount-price" || slug === "dedupe-lines" || slug === "pretty-json") return slug;
}

export function runLocal(kind: LocalToolKind, input: Record<string, unknown>, en: boolean) {
  if (kind === "pretty-json" || kind === "dedupe-lines") {
    const text = input.text;
    if (typeof text !== "string" || !text.trim() || text.length > 32_000) {
      throw Error(en ? "Enter up to 32,000 characters." : "请填写文本，最多 32,000 个字符。");
    }
    if (kind === "dedupe-lines") return [...new Set(text.split(/\r\n?|\n/))].join("\n");
    // Validate once, then only change whitespace. Re-serializing parsed JS
    // numbers can silently round long order IDs and precise decimal values.
    try { JSON.parse(text); }
    catch { throw Error(en ? "Check the JSON syntax." : "请检查 JSON 格式。"); }
    const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? [];
    let out = "", depth = 0, previous = "";
    for (const token of tokens) {
      const closing = token === "}" || token === "]";
      if (closing) depth--;
      if ((previous === "{" || previous === "[") ? !closing : closing || previous === ",") {
        out += "\n" + "  ".repeat(depth);
      }
      out += token === ":" ? ": " : token;
      if (token === "{" || token === "[") depth++;
      if (depth > 100 || out.length > 60_000) {
        throw Error(en ? "Use a shorter or less nested sample." : "请减少 JSON 层级或缩短样例。");
      }
      previous = token;
    }
    return out;
  }

  // Integer cents and hundredths of one percent. Round fees before subtraction.
  const amounts: Record<string, number> = {};
  const keys = kind === "profit" ? ["price", "cost", "rate", "shipping", "refund", "ads"] : ["price", "discount"];
  for (const key of keys) {
    const required = key === "price" || key === "cost" || key === "discount";
    const max = key === "rate" || key === "discount" ? 100 : 1e9;
    const raw = required ? input[key] : input[key] ?? 0;
    if ((typeof raw !== "number" && typeof raw !== "string") || !/^\d{1,10}(?:\.\d{1,2})?$/.test(String(raw).trim())
      || Number(raw) > max) {
      throw Error(max === 100
        ? (en ? "Use a percentage from 0 to 100 with up to two decimals." : "百分比应为 0 至 100，最多两位小数。")
        : (en ? "Use non-negative amounts up to 1 billion with at most two decimals." : "金额应为 0 至 10 亿，最多两位小数。"));
    }
    amounts[key] = Math.round(Number(raw) * 100);
  }
  const price = amounts.price;
  if (!price) throw Error(en ? "Price must be greater than zero." : "售价须大于 0。");
  if (kind === "discount-price") {
    const qty = Number(input.quantity ?? 1);
    if (!Number.isInteger(qty) || qty <= 0 || qty > 10_000) {
      throw Error(en ? "Quantity must be a whole number from 1 to 10,000." : "数量应为 1 至 10,000 的整数。");
    }
    const unit = Math.round(price * amounts.discount / 10_000);
    return { [en ? "Unit price" : "折后单价"]: (unit / 100).toFixed(2), [en ? "Total" : "合计"]: (unit * qty / 100).toFixed(2) };
  }
  const fee = Math.round(price * amounts.rate / 10_000);
  const profit = price - amounts.cost - amounts.shipping - amounts.refund - amounts.ads - fee;
  const margin = Math.round(Math.abs(profit) * 10_000 / price) * Math.sign(profit);
  return {
    [en ? "Estimated profit" : "预计利润"]: (profit / 100).toFixed(2),
    [en ? "Margin" : "利润率"]: (margin / 100).toFixed(2) + "%",
  };
}

export function localToolSpec(kind: LocalToolKind, en: boolean) {
  const price = { type: "number", title: en ? "Sale price" : "销售价格" };
  switch (kind) {
    case "profit": return {
      title: en ? "Product profit calculator" : "商品利润计算器",
      description: en
        ? "Per item, subtract cost, shipping, platform fee, refunds and advertising from price. Margin = profit ÷ price."
        : "每件利润 = 售价 − 采购成本 − 运费 − 售价 × 平台扣点 − 退款损耗 − 广告费。利润率 = 利润 ÷ 售价。",
      inputSchema: { type: "object", required: ["price", "cost"], properties: {
        price, cost: { type: "number", title: en ? "Unit cost" : "采购成本" },
        rate: { type: "number", title: en ? "Platform fee (%)" : "平台扣点 (%)", default: 0 },
        shipping: { type: "number", title: en ? "Shipping" : "物流费用", default: 0 },
        refund: { type: "number", title: en ? "Refund loss per item" : "每件退款损耗", default: 0 },
        ads: { type: "number", title: en ? "Ad cost per item" : "每件广告费", default: 0 },
      } },
    };
    case "discount-price": return {
      title: en ? "Discount calculator" : "折扣计算器",
      description: en ? "Percent paid is the percentage of the original price, e.g. 80 for 20% off." : "实付比例是折后价占原价的百分比，打八折填 80。按单件折后价计算合计。",
      inputSchema: { type: "object", required: ["price", "discount"], properties: {
        price: { ...price, title: en ? "Original price" : "原价" },
        discount: { type: "number", title: en ? "Percent paid (%)" : "实付比例 (%)" },
        quantity: { type: "integer", title: en ? "Quantity" : "数量", default: 1 },
      } },
    };
    case "dedupe-lines": return {
      title: en ? "Remove duplicate lines" : "逐行去重",
      description: en ? "Keep the first occurrence of each exact line, including whitespace." : "按行完全匹配，保留每行首次出现的位置和原始空格。",
      inputSchema: { type: "object", required: ["text"], properties: {
        text: { type: "string", title: en ? "Text, one item per line" : "每行一项", maxLength: 32_000 },
      } },
    };
    case "pretty-json": return {
      title: en ? "Format JSON" : "JSON 格式化",
      description: en ? "Parse JSON and indent by two spaces." : "解析 JSON，使用两个空格缩进。",
      inputSchema: { type: "object", required: ["text"], properties: {
        text: { type: "string", title: en ? "JSON text" : "JSON 文本", maxLength: 32_000 },
      } },
    };
  }
}

export function localToolCode(kind: LocalToolKind, en: boolean) {
  return "export default function run(input) { return { output: (" + runLocal.toString()
    + ")(" + JSON.stringify(kind) + ", input, " + JSON.stringify(en) + ") }; }";
}
