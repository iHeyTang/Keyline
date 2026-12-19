import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";
import { ensure } from "./capability-mcp-plan.ts";

const privateAddresses = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0",8], ["10.0.0.0",8], ["100.64.0.0",10], ["127.0.0.0",8],
  ["169.254.0.0",16], ["172.16.0.0",12], ["192.0.0.0",24], ["192.168.0.0",16],
  ["198.18.0.0",15], ["224.0.0.0",3],
] as const) privateAddresses.addSubnet(address,bits);

/** Read just enough to reject login pages, stale links and mislabeled files.
 * No bearer, cookies, auth redirects, reused sockets or private destinations. */
export async function readMediaSample(url: URL, parent: AbortSignal) {
  const error = () => new Error("无法读取媒体样本，请重新获取成果链接。");
  if (url.protocol !== "https:" || url.username || url.password || isIP(url.hostname) ||
    url.hostname.startsWith("[") || !url.hostname.includes(".") || /\.(local|localhost|internal)\.?$/i.test(url.hostname)) throw error();
  const signal = AbortSignal.any([parent, AbortSignal.timeout(12_000)]);
  // Pin the resolved public address for this one TLS request, preserving the host and SNI.
  const { address } = await lookup(url.hostname, { family:4 }).catch(() => { throw error(); });
  if (privateAddresses.check(address)) throw error();
  signal.throwIfAborted();
  return new Promise<MediaSample>((resolve, reject) => {
    const req = get(url, {
      signal, agent:false, family:4, lookup:(_host,_options,done) => done(null,address,4),
      headers: { Range:"bytes=0-4095", "Accept-Encoding":"identity" },
    }, async res => {
      try {
        if (res.statusCode !== 200 && res.statusCode !== 206) throw error();
        const type = res.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of res) {
          const part = Buffer.from(chunk).subarray(0,4096-size);
          chunks.push(part);
          size += part.length;
          if (size === 4096) break;
        }
        resolve({ type, bytes:Buffer.concat(chunks) });
      } catch { reject(error()); }
      finally { res.destroy(); }
    });
    req.on("error", () => reject(error()));
  });
}

type MediaSample = { type:string; bytes:Buffer };
export function verifyMediaSample(expected: string, { type,bytes }: MediaSample) {
  ensure(type === expected || type === "application/octet-stream", "媒体类型与成果声明不一致。");
  const has = (start:number, value:string) => bytes.subarray(start,start+value.length).toString("latin1") === value;
  const valid = () => {
    switch (expected) {
      case "video/mp4": case "video/quicktime": case "audio/mp4": return has(4,"ftyp");
      case "audio/webm": case "video/webm": return has(0,"\x1a\x45\xdf\xa3");
      case "image/jpeg": return has(0,"\xff\xd8\xff");
      case "image/png": return has(0,"\x89PNG\r\n\x1a\n");
      case "image/gif": return has(0,"GIF87a") || has(0,"GIF89a");
      case "image/webp": return has(0,"RIFF") && has(8,"WEBP");
      case "audio/wav": case "audio/x-wav": return has(0,"RIFF") && has(8,"WAVE");
      case "audio/flac": return has(0,"fLaC");
      case "audio/ogg": case "video/ogg": return has(0,"OggS");
      case "audio/mpeg": return has(0,"ID3") || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
      default: return false;
    }
  };
  ensure(bytes.length >= 16 && valid(), "媒体内容无法核验，请回到原站查看成果。");
}
