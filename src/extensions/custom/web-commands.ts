import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const FILE_LIMIT = 12 * 1024 * 1024;

interface WireImage {
  name: string;
  mimeType: string;
  base64: string;
}

interface CommandRequest {
  id: string;
  extensionId: string;
  entry: string;
  arguments: Record<string, unknown>;
  attachments: Record<string, WireImage>;
  background?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function base64(bytes: Uint8Array) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(text);
}

export async function commandArguments(args: Record<string, unknown>) {
  const values: Record<string, unknown> = Object.fromEntries(Object.entries(args));
  const attachments: Record<string, WireImage> = Object.create(null);
  let size = 0;
  for (const [name, value] of Object.entries(args)) {
    if (!(value instanceof Blob)) continue;
    if (!value.size || (size += value.size) > FILE_LIMIT) throw new Error("扩展附件总大小不能超过 12 MiB。");
    const id = crypto.randomUUID();
    values[name] = id;
    attachments[id] = {
      name: value instanceof File ? value.name : "image",
      mimeType: value.type,
      base64: base64(new Uint8Array(await value.arrayBuffer())),
    };
  }
  return { arguments: values, attachments };
}

async function encodeResult(value: unknown) {
  const result = asRecord(value);
  if (!result || !Object.hasOwn(result, "output")) throw new Error("扩展命令没有返回结果。");
  const output: unknown = JSON.parse(JSON.stringify(result.output));
  if (JSON.stringify(output).length > 512 * 1024) throw new Error("扩展命令结果过长。");
  if (result.artifacts === undefined) return { output };
  if (!Array.isArray(result.artifacts) || result.artifacts.length > 4) throw new Error("扩展命令返回产物无效。");
  let bytes = 0;
  const artifacts = [];
  for (const candidate of result.artifacts) {
    const artifact = asRecord(candidate);
    if (!artifact || typeof artifact.name !== "string" || typeof artifact.mimeType !== "string") {
      throw new Error("扩展命令返回产物无效。");
    }
    const { name, mimeType } = artifact;
    if (artifact.data instanceof Blob && artifact.data.type === mimeType) {
      if (!artifact.data.size || (bytes += artifact.data.size) > FILE_LIMIT) throw new Error("扩展产物超过 12 MiB。");
      artifacts.push({ name, mimeType, base64: base64(new Uint8Array(await artifact.data.arrayBuffer())) });
    } else if (typeof artifact.text === "string" && artifact.text.length <= 512 * 1024) {
      artifacts.push({ name, mimeType, text: artifact.text });
    } else {
      throw new Error("扩展命令返回产物无效。");
    }
  }
  return { output, artifacts };
}

export function startWebCommands(label: string) {
  const active = new Map<string, () => void>();
  void listen<string>("extension-web-command-end", ({ payload }) => active.get(payload)?.(), { target: label });
  void listen<CommandRequest>("extension-web-command", ({ payload }) => {
    const frame = document.createElement("iframe");
    const channel = new MessageChannel();
    const { id, extensionId, entry, arguments: args, attachments } = payload;
    const origin = navigator.platform.startsWith("Win") ? "http://keyline-view.localhost" : "keyline-view://localhost";
    let finished = false;
    let aiStarted = false;
    let recordsStarted = false;
    const dispose = () => {
      finished = true;
      active.delete(id);
      clearTimeout(loadTimeout);
      channel.port1.close();
      frame.remove();
    };
    const finish = (reply: { result: unknown } | { error: string }) => {
      if (finished) return;
      dispose();
      void invoke("extension_web_command_reply", { id, ...reply }).catch(() => {});
    };
    const fail = (error: unknown) => finish({
      error: (error instanceof Error ? error.message : typeof error === "string" ? error : "扩展命令运行失败。").slice(0, 240),
    });
    const loadTimeout = setTimeout(() => fail("扩展命令页面未加载。"), 8000);
    active.set(id, dispose);
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.src = `${origin}/${extensionId}/__command__.html`;
    frame.addEventListener("load", () => {
      clearTimeout(loadTimeout);
      void invoke<string>("ai_primary_language").catch(() => "zh-CN").then((primaryLanguage) => {
        if (finished) return;
        const files = Object.fromEntries(Object.entries(attachments).map(([ref, file]) => [
          ref, new File([Uint8Array.from(atob(file.base64), (character) => character.charCodeAt(0))], file.name, { type: file.mimeType }),
        ]));
        frame.contentWindow?.postMessage({ type: "run", entry, args, files, primaryLanguage, extensionId }, "*", [channel.port2]);
      }).catch(fail);
    }, { once: true });
    channel.port1.onmessage = ({ data }) => {
      if (finished) return;
      if (data?.type === "result") void encodeResult(data.value).then((result) => finish({ result }), fail);
      else if (data?.type === "error") fail(data.error);
      else if (data?.type === "records" && !recordsStarted) {
        recordsStarted = true;
        void invoke("extension_view_record_list", { extensionId }).then(
          value => { if (!finished) channel.port1.postMessage({ type: "records-result", ok: true, value }); },
          error => { if (!finished) channel.port1.postMessage({ type: "records-result", ok: false, error: String(error).slice(0, 240) }); },
        );
      } else if (data?.type === "ai" && !aiStarted) {
        if (payload.background) {
          fail("这项操作需要在主对话中处理。");
          return;
        }
        aiStarted = true;
        const request = asRecord(data.request);
        if (!request || typeof request.system !== "string" || request.system.length > 8000 ||
            typeof request.prompt !== "string" || request.prompt.length > 8000 ||
            (request.configurationKey !== undefined && (typeof request.configurationKey !== "string" ||
              !/^[a-f0-9]{64}$/.test(request.configurationKey)))) {
          fail("扩展命令的 AI 请求无效。");
          return;
        }
        void invoke<string>("extension_generate_text", {
          extensionId, system: request.system, prompt: request.prompt, configurationKey: request.configurationKey,
        }).then(
          (value) => { if (!finished) channel.port1.postMessage({ type: "ai-result", ok: true, value }); },
          (error: unknown) => { if (!finished) channel.port1.postMessage({ type: "ai-result", ok: false, error: String(error).slice(0, 240) }); },
        );
      }
    };
    document.body.append(frame);
  }, { target: label });
}
