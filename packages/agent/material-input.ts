/** Explicit opt-in for user-selected material. It conveys no filesystem permission. */
export interface MaterialInput {
  extensions: string[];
  minFiles?: number;
  maxFiles: number;
  acceptsText: boolean;
  extractTables?: boolean;
}

export const MAX_TOOL_FILES = 32;
export const MAX_TOOL_INPUT_BYTES = 12 * 1024 * 1024;

export function parseMaterialInput(raw: unknown): MaterialInput | undefined {
  if (typeof raw !== "object" || !raw || Array.isArray(raw)) return;
  const value = raw as Record<string, unknown>;
  const extensions = value.extensions ?? [];
  if (!Array.isArray(extensions) || extensions.length > 64 ||
      !extensions.every(ext => typeof ext === "string" && /^\.?[a-z0-9][a-z0-9_-]{0,23}$/i.test(ext))) return;
  const { maxFiles = 1, minFiles = 1, acceptsText = false } = value;
  if (typeof acceptsText !== "boolean" || (!acceptsText && !extensions.length) ||
      typeof maxFiles !== "number" || !Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_TOOL_FILES ||
      typeof minFiles !== "number" || !Number.isInteger(minFiles) || minFiles < 1 || minFiles > maxFiles) return;
  return {
    extensions: [...new Set(extensions.map(ext => ext.replace(/^\./, "").toLowerCase()))],
    ...(value.extractTables === true ? { extractTables: true } : {}),
    maxFiles, ...(minFiles > 1 ? { minFiles } : {}), acceptsText,
  };
}
