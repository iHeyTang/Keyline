import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { KTOOL_CHECKSUMS_FILE, type ZipReadEntry } from "../ktool-zip.ts";

const signatureFile = "keyline-publisher-signature.json";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Sign the path and content of every payload file, including manifest.json.
// ZIP compression, timestamps and the installer's permission normalization may vary.
function payload(entries: ZipReadEntry[]) {
  const files = entries.filter(e => e.name !== signatureFile && e.name !== KTOOL_CHECKSUMS_FILE)
    .map(e => [e.name, digest(e.data)])
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  return Buffer.from(JSON.stringify(["keyline.plugin.payload.v1", files]));
}

export function signPlugin(entries: ZipReadEntry[], key: KeyObject) {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") {
    throw new Error("插件签名需要 Ed25519 私钥。");
  }
  if (entries.some(e => e.name === signatureFile)) throw new Error("插件源目录已含签名文件。");
  const publicKey = createPublicKey(key).export({type:"spki",format:"der"}).toString("base64");
  const signature = sign(null, payload(entries), key).toString("base64");
  entries.push({
    name: signatureFile, mode: 0o644, executable: false,
    data: Buffer.from(JSON.stringify({version:1,publicKey,signature})),
  });
}

export function verifyPluginPublisher(entries: ZipReadEntry[], pinned?: string): string | undefined {
  const files = entries.filter(e => e.name === signatureFile);
  if (!files.length) {
    if (pinned) throw new Error("已签名插件不能被未签名版本覆盖。");
    return;
  }
  let fingerprint: string;
  try {
    if (files.length !== 1 || files[0].data.length > 2048) throw new Error();
    const {version,publicKey,signature} = JSON.parse(files[0].data.toString("utf8"));
    if (version !== 1 || typeof publicKey !== "string" || typeof signature !== "string") throw new Error();
    const key = createPublicKey({key:Buffer.from(publicKey,"base64"),type:"spki",format:"der"});
    const der = key.export({type:"spki",format:"der"});
    const bytes = Buffer.from(signature,"base64");
    if (key.asymmetricKeyType !== "ed25519" || publicKey !== der.toString("base64") ||
        signature !== bytes.toString("base64") || !verify(null,payload(entries),key,bytes)) throw new Error();
    fingerprint = digest(der);
  } catch {
    throw new Error("插件发布者签名校验失败。");
  }
  if (pinned && fingerprint !== pinned) throw new Error("插件发布者公钥指纹已改变，已阻止升级。");
  return fingerprint;
}
