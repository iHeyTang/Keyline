import { sep } from "node:path";

const PX_VALUE_RE = /^(\d+(?:\.\d+)?|\.\d+)px$/i;
const FONT_SHORTHAND_SIZE_RE = /(^|[\s])(\d+(?:\.\d+)?|\.\d+)px(?:\s*\/\s*([^\s]+))?(?=\s)/i;
const FONT_SHORTHAND_VAR_PX_LH_RE = /(var\([^)]+\)\s*\/\s*)(\d+(?:\.\d+)?|\.\d+)px(?=\s)/i;

function isPositivePx(raw) {
  const match = PX_VALUE_RE.exec(raw);
  if (!match) return null;
  const num = Number.parseFloat(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  return match[1];
}

function stripImportant(raw) {
  const match = /\s*!important\s*$/i.exec(raw);
  if (!match) return { value: raw.trim(), important: "" };
  return {
    value: raw.slice(0, match.index).trim(),
    important: " !important",
  };
}

function stripCssComments(input) {
  let out = "";
  let i = 0;
  let hasIgnore = false;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "/" && input[i + 1] === "*") {
      const end = input.indexOf("*/", i + 2);
      const comment = end === -1 ? input.slice(i) : input.slice(i, end + 2);
      if (comment.includes("font-scale-ignore")) hasIgnore = true;
      i = end === -1 ? input.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < input.length) {
        const c = input[i];
        out += c;
        i += 1;
        if (c === "\\" && i < input.length) {
          out += input[i];
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return { cleaned: out, hasIgnore };
}

function computeFontScalePlan(propNameRaw, valueRaw, options = {}) {
  const propName = propNameRaw.trim().toLowerCase();
  if (propName !== "font-size" && propName !== "line-height" && propName !== "font") {
    return null;
  }

  const value = valueRaw.trim();
  if (!value) return null;

  if (propName === "font-size" || propName === "line-height") {
    if (/(?:var|calc|clamp|min|max)\s*\(/i.test(value)) return null;
    const px = isPositivePx(value);
    if (!px) return null;
    if (propName === "font-size" && options.preserveMobile16pxFloor && Number.parseFloat(px) === 16) {
      return {
        mode: "replace-value",
        value: "max(16px, calc(16px * var(--keyline-font-scale, 1)))",
      };
    }
    return {
      mode: "replace-value",
      value: `calc(${px}px * var(--keyline-font-scale, 1))`,
    };
  }

  // `font:` shorthand: preserve original declaration for style/weight/family/reset
  // and append explicit `font-size` / `line-height` overrides to avoid WebKit `calc()`
  // quirks inside `font:` shorthand syntax.
  const lower = value.toLowerCase();
  if (
    lower === "inherit"
    || lower === "initial"
    || lower === "unset"
    || lower === "revert"
    || lower === "revert-layer"
  ) {
    return null;
  }

  const extraDecls = [];
  const sizeMatch = FONT_SHORTHAND_SIZE_RE.exec(value);
  if (sizeMatch) {
    const sizeNum = Number.parseFloat(sizeMatch[2]);
    if (Number.isFinite(sizeNum) && sizeNum > 0) {
      const scaledSize =
        options.preserveMobile16pxFloor && sizeNum === 16
          ? "max(16px, calc(16px * var(--keyline-font-scale, 1)))"
          : `calc(${sizeMatch[2]}px * var(--keyline-font-scale, 1))`;
      extraDecls.push({ prop: "font-size", value: scaledSize });
    }
    if (sizeMatch[3]) {
      const lhPx = isPositivePx(sizeMatch[3]);
      if (lhPx) {
        extraDecls.push({
          prop: "line-height",
          value: `calc(${lhPx}px * var(--keyline-font-scale, 1))`,
        });
      }
    }
  } else {
    const varLhMatch = FONT_SHORTHAND_VAR_PX_LH_RE.exec(value);
    if (varLhMatch) {
      const lhNum = Number.parseFloat(varLhMatch[2]);
      if (Number.isFinite(lhNum) && lhNum > 0) {
        extraDecls.push({
          prop: "line-height",
          value: `calc(${varLhMatch[2]}px * var(--keyline-font-scale, 1))`,
        });
      }
    }
  }

  if (extraDecls.length === 0) return null;
  return { mode: "append", extraDecls };
}

function transformDeclaration(propNameRaw, rawValue, ignoreFromContext, options) {
  const propName = propNameRaw.trim().toLowerCase();
  if (propName !== "font-size" && propName !== "line-height" && propName !== "font") {
    return null;
  }

  const { cleaned, hasIgnore } = stripCssComments(rawValue);
  if (ignoreFromContext || hasIgnore) return null;

  const { value, important } = stripImportant(cleaned);
  const plan = computeFontScalePlan(propName, value, options);
  if (!plan) return null;

  if (plan.mode === "replace-value") {
    return {
      mode: "replace-value",
      replacement: ` ${plan.value}${important}`,
    };
  }
  return {
    mode: "append",
    extraDeclarations: plan.extraDecls.map((d) => `${d.prop}: ${d.value}${important}`).join("; "),
  };
}

/**
 * Rewrite explicit `px` typography declarations (`font-size`, `line-height`, `font` shorthand)
 * so they respond smoothly to `--keyline-font-scale` at runtime without touching source CSS files.
 *
 * Declarations preceded or annotated with `/* font-scale-ignore *\/` are preserved verbatim.
 */
export function transformCssForFontScale(css, options = {}) {
  if (!css || (!css.includes("font") && !css.includes("line-height"))) {
    return css;
  }

  let out = "";
  let i = 0;
  let blockDepth = 0;
  let parenDepth = 0;
  let stmtStart = 0;
  let colonPos = -1;
  let stmtIgnore = false;

  const flushStatement = (endIndex, terminator) => {
    const rawStmt = css.slice(stmtStart, endIndex);
    if (blockDepth > 0 && colonPos > stmtStart && colonPos < endIndex) {
      const rawProp = css.slice(stmtStart, colonPos);
      const propInfo = stripCssComments(rawProp);
      const propTrimmed = propInfo.cleaned.trim();
      if (/^[a-z-]+$/i.test(propTrimmed)) {
        const rawVal = css.slice(colonPos + 1, endIndex);
        const result = transformDeclaration(
          propTrimmed,
          rawVal,
          stmtIgnore || propInfo.hasIgnore,
          options,
        );
        if (result?.mode === "replace-value") {
          const trailingWs = /\s*$/.exec(rawVal)?.[0] ?? "";
          out += rawProp + ":" + result.replacement + trailingWs + terminator;
          return;
        }
        if (result?.mode === "append") {
          if (terminator === ";") {
            out += rawStmt + "; " + result.extraDeclarations + ";";
          } else {
            const trimmedEnd = rawStmt.replace(/\s+$/, "");
            const trailingWs = rawStmt.slice(trimmedEnd.length);
            out += trimmedEnd + "; " + result.extraDeclarations + trailingWs + terminator;
          }
          return;
        }
      }
    }
    out += rawStmt + terminator;
  };

  while (i < css.length) {
    const ch = css[i];

    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const commentEnd = end === -1 ? css.length : end + 2;
      const comment = css.slice(i, commentEnd);
      if (comment.includes("font-scale-ignore")) {
        stmtIgnore = true;
      }
      i = commentEnd;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < css.length) {
        if (css[i] === "\\") {
          i += 2;
          continue;
        }
        if (css[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      i += 1;
      continue;
    }

    if (parenDepth === 0) {
      if (ch === ":" && blockDepth > 0 && colonPos === -1) {
        colonPos = i;
        i += 1;
        continue;
      }

      if (ch === "{") {
        out += css.slice(stmtStart, i + 1);
        blockDepth += 1;
        i += 1;
        stmtStart = i;
        colonPos = -1;
        stmtIgnore = false;
        continue;
      }

      if (ch === ";") {
        flushStatement(i, ";");
        i += 1;
        stmtStart = i;
        colonPos = -1;
        stmtIgnore = false;
        continue;
      }

      if (ch === "}") {
        flushStatement(i, "}");
        if (blockDepth > 0) blockDepth -= 1;
        i += 1;
        stmtStart = i;
        colonPos = -1;
        stmtIgnore = false;
        continue;
      }
    }

    i += 1;
  }

  if (stmtStart < css.length) {
    out += css.slice(stmtStart);
  }
  return out;
}

export function shouldTransformCssFile(id) {
  if (typeof id !== "string" || !id) return false;
  const cleanId = id.split("?", 1)[0];
  if (!cleanId.endsWith(".css")) return false;
  const normalized = cleanId.split(sep).join("/");
  if (normalized.includes("/node_modules/")) return false;
  return normalized.includes("/src/") || normalized.includes("/packages/ui/");
}

function declHasIgnoreComment(decl) {
  const prev = decl.prev();
  if (prev?.type === "comment" && prev.text.includes("font-scale-ignore")) {
    // Only treat `prev` as leading ignore for `decl` if it is NOT a trailing inline comment
    // sitting on the same line as the preceding sibling declaration.
    const beforePrev = prev.prev();
    const isTrailingOnPriorSibling =
      beforePrev?.source?.end?.line !== undefined
      && prev.source?.start?.line !== undefined
      && beforePrev.source.end.line === prev.source.start.line;
    if (!isTrailingOnPriorSibling) {
      return true;
    }
  }
  if (typeof decl.raws?.value?.raw === "string" && decl.raws.value.raw.includes("font-scale-ignore")) {
    return true;
  }
  if (typeof decl.raws?.between === "string" && decl.raws.between.includes("font-scale-ignore")) {
    return true;
  }
  const next = decl.next();
  if (
    next?.type === "comment"
    && next.text.includes("font-scale-ignore")
    && next.source?.start?.line !== undefined
    && next.source.start.line === decl.source?.end?.line
  ) {
    return true;
  }
  return false;
}

/**
 * PostCSS plugin run by Vite AFTER `@import` inlining so every imported sub-stylesheet
 * (such as `paperclip-desk.css` -> `styles/desk-*.css` and `agent-workspace.css` -> `agent.css`)
 * is transformed consistently in both dev and production builds.
 */
export function createFontScalePostcssPlugin() {
  const processed = new WeakSet();
  return {
    postcssPlugin: "keyline-font-scale",
    Declaration(decl) {
      if (processed.has(decl)) return;
      const sourceFile = decl.source?.input?.file;
      if (sourceFile && !shouldTransformCssFile(sourceFile)) return;
      if (declHasIgnoreComment(decl)) return;

      const normalizedFile = typeof sourceFile === "string" ? sourceFile.split(sep).join("/") : "";
      const plan = computeFontScalePlan(decl.prop, decl.value, {
        preserveMobile16pxFloor: normalizedFile.includes("/src/web/"),
      });
      if (!plan) return;

      processed.add(decl);
      if (plan.mode === "replace-value") {
        decl.value = plan.value;
        return;
      }

      // Append explicit overrides right after the `font:` shorthand (insert in reverse so order matches).
      for (let idx = plan.extraDecls.length - 1; idx >= 0; idx -= 1) {
        const extra = plan.extraDecls[idx];
        const cloned = decl.cloneAfter({
          prop: extra.prop,
          value: extra.value,
          important: decl.important,
        });
        processed.add(cloned);
      }
    },
  };
}

/**
 * Vite plugin that registers the PostCSS font-scale pass so all Keyline UI CSS
 * (including `@import`-inlined partials) responds to `--keyline-font-scale`.
 */
export function keylineFontScalePlugin() {
  return {
    name: "keyline-font-scale",
    config() {
      return {
        css: {
          postcss: {
            plugins: [createFontScalePostcssPlugin()],
          },
        },
      };
    },
  };
}
