import type { MatterDocument, MatterDocumentFormat } from "../../packages/agent/protocol.ts";

export function docFormatExtension(format?: MatterDocumentFormat | string | null): ".md" | ".json" | ".txt" {
  const normalized = (format ?? "").trim().toLowerCase();
  if (normalized === "json") return ".json";
  if (normalized === "text") return ".txt";
  return ".md";
}

export function docExportMimeType(format?: MatterDocumentFormat | string | null): string {
  const normalized = (format ?? "").trim().toLowerCase();
  if (normalized === "json") return "application/json";
  if (normalized === "text") return "text/plain";
  return "text/markdown";
}

export function docExportFileName(
  doc: Pick<MatterDocument, "title" | "docKey" | "format">,
): string {
  const ext = docFormatExtension(doc.format);
  const rawBase = (doc.title?.trim() || doc.docKey?.trim() || "document")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  const base = rawBase || "document";
  const lower = base.toLowerCase();
  const hasMatchingExt = (ext === ".md" && (lower.endsWith(".md") || lower.endsWith(".markdown")))
    || (ext === ".json" && lower.endsWith(".json"))
    || (ext === ".txt" && lower.endsWith(".txt"));
  return hasMatchingExt ? base : `${base}${ext}`;
}
