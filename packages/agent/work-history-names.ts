// Shared by the desktop chooser and the local index. A name is evidence for a
// candidate, never evidence for replacing an earlier file without confirmation.
const version = /(?:v(?:ersion)?\s*\d+(?:\.\d+)*|rev(?:ision)?\s*\d+|revised|updated|(?:修订|修正|更新|更正|修改|调整|最终|最新|新版|新版本|改后|重报|初稿|终稿)(?:版|稿)?\d*|第[零一二三四五六七八九十\d]+版)/i;
const suffix = new RegExp(version.source + "[)]*$", "i");
const prefix = new RegExp("^" + version.source, "i");
const period = /(?:20\d{2}[-年_./]?(?:1[0-2]|0?[1-9])(?:月|[-_./])?(?:[0-3]?\d日?)?|\d{1,2}月(?:\d{1,2}日)?|第\d+周|\bQ[1-4]\b)/iu;
const compact = (value: string) => value.replace(/[-_.\s()]+/g, "");

export function fileParts(name: string) {
  const leaf = (name.split(/[\\/]/).at(-1) ?? name).normalize("NFKC").toLowerCase().trim();
  const stem = leaf.replace(/\.[a-z0-9]{1,10}$/, "");
  let core = stem;
  for (let i=0; i<3; i++) {
    const next = core.replace(prefix, "").replace(suffix, "");
    if (next === core) break;
    core = next.replace(/^[-_.\s()]+|[-_.\s()]+$/g, "");
  }
  // A short qualifier can sit between a name and its document type, e.g. 甲公司新报价.
  core = core.replace(/([\p{Script=Han}]{2})[新旧](?=[\p{Script=Han}]{2,4}$)/u, "$1");
  return {
    leaf, stem, base: compact(core), revised: stem !== core,
    period: core.match(period)?.[0], series: compact(core.replace(period, "")),
  };
}
