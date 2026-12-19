import type { McpRunGrant, McpToolContext, McpToolDescriptor } from "./mcp/types.ts";
import { editDocument, editTool } from "./pi-office-edit.ts";
import { officeTools, createOffice } from "./pi-office.ts";
import { dataTools, runDataTool } from "./pi-data.ts";

export const workspaceTools: McpToolDescriptor[] = [
  ...officeTools, editTool, ...dataTools,
  {
    name: "view_image",
    description: "查看附件或本轮产物图片。需要辨认小字时用原图像素坐标裁剪 PNG/JPEG。",
    inputSchema: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: { type: "string" },
        crop: { type: "object", additionalProperties: false, required: ["x", "y", "width", "height"],
          properties: Object.fromEntries(["x", "y", "width", "height"].map(k => [k, { type: "integer", minimum: 0 }])) },
      },
    },
  },
];

export function workspaceAccess(grant: McpRunGrant, name: string) {
  return grant.piAttachmentIds !== undefined && (grant.externalTrustScope ?? "owner") === "owner"
    && grant.agent.mcpPolicy.artifacts && (grant.agent.executionSafetyMode !== "readonly"
      || name === "view_image" || name === "read_document" || name === "analyze_data");
}

const MB = 1024 * 1024;
export async function handlePiWorkspace(ctx: McpToolContext, grant: McpRunGrant, name: string, args: Record<string, unknown>) {
  const check = (write = false) => {
    ctx.assertActiveGrant(grant);
    if (!workspaceAccess(grant, name) || (write && grant.agent.executionSafetyMode === "readonly"))
      throw new Error("当前会话未授权此文件操作。");
  };
  check(name === "analyze_data" && args.export !== undefined);
  let remaining = 48 * MB;
  const read = async (id: string) => {
    check();
    if (!id || !(grant.piAttachmentIds!.includes(id) || ctx.store.runArtifacts(grant.runId).some(a => a.id === id)))
      throw new Error("仅可访问当前授权的附件与已生成的文件。请使用对应的文件 ID。");
    const { name, mimeType, size } = ctx.store.artifact(id);
    if (size < 1 || size > 16 * MB || size > remaining) throw new Error("单文件最多 16 MiB，单次读取总量最多 48 MiB。");
    remaining -= size;
    return { name, mimeType, bytes: ctx.store.readArtifactBytes(id, size) };
  };
  if (name === "view_image") {
    const { bytes } = await read(String(args.id ?? ""));
    const { preview } = await import("./pi-vision.ts");
    const result = preview(bytes, args.crop);
    check();
    return result;
  }
  if (name === "edit_document") {
    const copy = await editDocument(args, read);
    return publish(copy, { verification: copy.verification });
  }
  if (name === "create_document") {
    const generated = await createOffice(args, { readImage: async id => (await read(id)).bytes });
    return publish(generated, { verification: generated.verification });
  }
  const { result, artifact } = await runDataTool(name, args, read);
  check();
  return artifact ? publish(artifact, { result }) : result;

  function publish(file: {name: string; mimeType: string; bytes: Buffer}, details: object) {
    check(true);
    const { bytes, name: filename, mimeType } = file;
    if (!bytes.length || bytes.length > 32 * MB) throw new Error("生成结果为空或超过 32 MiB。");
    const artifact = ctx.store.findMatchingRunOutputArtifact(grant.runId, filename, bytes)
      ?? ctx.store.putArtifact(grant.runId, filename, mimeType, bytes);
    if (!ctx.store.readArtifactBytes(artifact.id, bytes.length).equals(bytes))
      throw new Error("保存后校验失败，文件内容与生成结果不符。");
    ctx.callbacks.onMatterChanged?.(grant.channelId);
    return { artifact, savedAndChecked: true, autoRenderedAsCard: true, ...details };
  }
}
