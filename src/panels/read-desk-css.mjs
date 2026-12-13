import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Reads `paperclip-desk.css` and expands top-level `@import "./styles/...";`
 * directives so source-level CSS regression tests see the complete stylesheet.
 */
export function readDeskCss(entryPath) {
  const dir = dirname(entryPath);
  const raw = readFileSync(entryPath, "utf8");
  return raw.replace(/@import\s+["'](\.\/styles\/[^"']+)["'];/g, (_, relPath) => {
    return readFileSync(join(dir, relPath), "utf8");
  });
}
