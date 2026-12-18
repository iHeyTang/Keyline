import type { ConnectorFieldSpec, ConnectorSecretFieldSpec } from "../connectors/types.ts";
import type {
  KeylinePluginManifest,
  PluginFieldLocaleOverlay,
  PluginLocale,
  PluginManifestLocaleOverlay,
} from "./types.ts";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanStr(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

export function normalizePluginLocale(raw: unknown): PluginLocale {
  if (typeof raw !== "string") return "zh-CN";
  const lower = raw.trim().toLowerCase();
  if (lower === "en" || lower.startsWith("en-") || lower.startsWith("en_")) {
    return "en-US";
  }
  return "zh-CN";
}

function sanitizeFieldOverlay(raw: unknown): PluginFieldLocaleOverlay | null {
  if (!isPlainObject(raw)) return null;
  const out: PluginFieldLocaleOverlay = {};
  const label = cleanStr(raw.label, 120);
  const placeholder = cleanStr(raw.placeholder, 240);
  const help = cleanStr(raw.help, 400);
  if (label) out.label = label;
  if (placeholder) out.placeholder = placeholder;
  if (help) out.help = help;
  if (isPlainObject(raw.options)) {
    const opts: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw.options)) {
      if (FORBIDDEN_KEYS.has(k) || count >= 32) continue;
      const text = cleanStr(v, 120);
      if (text) {
        opts[k.slice(0, 80)] = text;
        count += 1;
      }
    }
    if (count > 0) out.options = opts;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeFieldMap(raw: unknown, maxFields = 32): Record<string, PluginFieldLocaleOverlay> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, PluginFieldLocaleOverlay> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k) || count >= maxFields) continue;
    const item = sanitizeFieldOverlay(v);
    if (item) {
      out[k.slice(0, 80)] = item;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function sanitizePluginManifestI18n(
  raw: unknown,
): Record<string, PluginManifestLocaleOverlay> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const result: Record<string, PluginManifestLocaleOverlay> = {};
  let localeCount = 0;

  for (const [rawLang, rawOverlay] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(rawLang) || localeCount >= 8) continue;
    if (!/^[a-z]{2}(?:-[A-Za-z0-9]{2,8})?$/.test(rawLang.trim())) continue;
    if (!isPlainObject(rawOverlay)) continue;

    const overlay: PluginManifestLocaleOverlay = {};
    const name = cleanStr(rawOverlay.name, 80);
    const shortName = cleanStr(rawOverlay.shortName, 32);
    const category = cleanStr(rawOverlay.category, 40);
    const tagline = cleanStr(rawOverlay.tagline, 300);
    const riskNotice = cleanStr(rawOverlay.riskNotice, 600);
    const sidecarInstallDescription = cleanStr(rawOverlay.sidecarInstallDescription, 400);

    if (name) overlay.name = name;
    if (shortName) overlay.shortName = shortName;
    if (category) overlay.category = category;
    if (tagline) overlay.tagline = tagline;
    if (riskNotice) overlay.riskNotice = riskNotice;
    if (sidecarInstallDescription) overlay.sidecarInstallDescription = sidecarInstallDescription;

    if (isPlainObject(rawOverlay.workspacePanels)) {
      const panels: Record<string, { title?: string }> = {};
      for (const [id, entry] of Object.entries(rawOverlay.workspacePanels)) {
        if (FORBIDDEN_KEYS.has(id) || !isPlainObject(entry)) continue;
        const title = cleanStr(entry.title, 64);
        if (title) panels[id.slice(0, 64)] = { title };
      }
      if (Object.keys(panels).length > 0) overlay.workspacePanels = panels;
    }

    if (isPlainObject(rawOverlay.contextActions)) {
      const actions: Record<string, { label?: string }> = {};
      for (const [id, entry] of Object.entries(rawOverlay.contextActions)) {
        if (FORBIDDEN_KEYS.has(id) || !isPlainObject(entry)) continue;
        const label = cleanStr(entry.label, 64);
        if (label) actions[id.slice(0, 64)] = { label };
      }
      if (Object.keys(actions).length > 0) overlay.contextActions = actions;
    }

    if (isPlainObject(rawOverlay.workspaceHooks)) {
      const hooks: Record<string, { label?: string }> = {};
      for (const [id, entry] of Object.entries(rawOverlay.workspaceHooks)) {
        if (FORBIDDEN_KEYS.has(id) || !isPlainObject(entry)) continue;
        const label = cleanStr(entry.label, 120);
        if (label) hooks[id.slice(0, 64)] = { label };
      }
      if (Object.keys(hooks).length > 0) overlay.workspaceHooks = hooks;
    }

    if (isPlainObject(rawOverlay.workspaceDiff)) {
      const diffs: Record<string, { label?: string }> = {};
      for (const [id, entry] of Object.entries(rawOverlay.workspaceDiff)) {
        if (FORBIDDEN_KEYS.has(id) || !isPlainObject(entry)) continue;
        const label = cleanStr(entry.label, 80);
        if (label) diffs[id.slice(0, 64)] = { label };
      }
      if (Object.keys(diffs).length > 0) overlay.workspaceDiff = diffs;
    }

    if (isPlainObject(rawOverlay.statusBadges)) {
      const badges: Record<string, { label?: string }> = {};
      for (const [id, entry] of Object.entries(rawOverlay.statusBadges)) {
        if (FORBIDDEN_KEYS.has(id) || !isPlainObject(entry)) continue;
        const label = cleanStr(entry.label, 64);
        if (label) badges[id.slice(0, 64)] = { label };
      }
      if (Object.keys(badges).length > 0) overlay.statusBadges = badges;
    }

    if (isPlainObject(rawOverlay.projectSettings)) {
      const sections: NonNullable<PluginManifestLocaleOverlay["projectSettings"]> = {};
      for (const [secId, entry] of Object.entries(rawOverlay.projectSettings)) {
        if (FORBIDDEN_KEYS.has(secId) || !isPlainObject(entry)) continue;
        const secOut: NonNullable<PluginManifestLocaleOverlay["projectSettings"]>[string] = {};
        const title = cleanStr(entry.title, 80);
        const description = cleanStr(entry.description, 400);
        const fields = sanitizeFieldMap(entry.fields);
        const secretFields = sanitizeFieldMap(entry.secretFields);
        if (title) secOut.title = title;
        if (description) secOut.description = description;
        if (fields) secOut.fields = fields;
        if (secretFields) secOut.secretFields = secretFields;
        if (Object.keys(secOut).length > 0) sections[secId.slice(0, 64)] = secOut;
      }
      if (Object.keys(sections).length > 0) overlay.projectSettings = sections;
    }

    if (isPlainObject(rawOverlay.connectors)) {
      const connectors: NonNullable<PluginManifestLocaleOverlay["connectors"]> = {};
      for (const [key, entry] of Object.entries(rawOverlay.connectors)) {
        if (FORBIDDEN_KEYS.has(key) || !isPlainObject(entry)) continue;
        const cOut: NonNullable<PluginManifestLocaleOverlay["connectors"]>[string] = {};
        const configFields = sanitizeFieldMap(entry.configFields);
        const secretFields = sanitizeFieldMap(entry.secretFields);
        if (configFields) cOut.configFields = configFields;
        if (secretFields) cOut.secretFields = secretFields;
        if (Object.keys(cOut).length > 0) connectors[key.slice(0, 64)] = cOut;
      }
      if (Object.keys(connectors).length > 0) overlay.connectors = connectors;
    }

    if (isPlainObject(rawOverlay.executionBackends)) {
      const backends: Record<string, { label?: string; description?: string }> = {};
      for (const [id, entry] of Object.entries(rawOverlay.executionBackends)) {
        if (FORBIDDEN_KEYS.has(id) || !isPlainObject(entry)) continue;
        const label = cleanStr(entry.label, 80);
        const description = cleanStr(entry.description, 300);
        if (label || description) {
          backends[id.slice(0, 64)] = {
            ...(label ? { label } : {}),
            ...(description ? { description } : {}),
          };
        }
      }
      if (Object.keys(backends).length > 0) overlay.executionBackends = backends;
    }

    if (isPlainObject(rawOverlay.agentTools)) {
      const tools: Record<string, { description?: string }> = {};
      for (const [name, entry] of Object.entries(rawOverlay.agentTools)) {
        if (FORBIDDEN_KEYS.has(name) || !isPlainObject(entry)) continue;
        const description = cleanStr(entry.description, 400);
        if (description) {
          tools[name.slice(0, 64)] = { description };
        }
      }
      if (Object.keys(tools).length > 0) overlay.agentTools = tools;
    }

    if (isPlainObject(rawOverlay.microTools)) {
      const microTools: Record<string, { title?: string; description?: string }> = {};
      for (const [slug, entry] of Object.entries(rawOverlay.microTools)) {
        if (FORBIDDEN_KEYS.has(slug) || !isPlainObject(entry)) continue;
        const title = cleanStr(entry.title, 80);
        const description = cleanStr(entry.description, 300);
        if (title || description) {
          microTools[slug.slice(0, 64)] = {
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
          };
        }
      }
      if (Object.keys(microTools).length > 0) overlay.microTools = microTools;
    }

    if (isPlainObject(rawOverlay.islandWidgets)) {
      const islandWidgets: Record<string, { title?: string; description?: string }> = {};
      for (const [id, entry] of Object.entries(rawOverlay.islandWidgets)) {
        if (FORBIDDEN_KEYS.has(id) || !isPlainObject(entry)) continue;
        const title = cleanStr(entry.title, 64);
        const description = cleanStr(entry.description, 240);
        if (title || description) {
          islandWidgets[id.slice(0, 64)] = {
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
          };
        }
      }
      if (Object.keys(islandWidgets).length > 0) overlay.islandWidgets = islandWidgets;
    }

    if (Object.keys(overlay).length > 0) {
      result[rawLang.trim()] = overlay;
      localeCount += 1;
    }
  }

  return localeCount > 0 ? result : undefined;
}

function findLocaleOverlay(
  manifest: KeylinePluginManifest,
  locale: PluginLocale,
): PluginManifestLocaleOverlay | undefined {
  const map = manifest.i18n;
  if (!map) return undefined;
  if (map[locale]) return map[locale];
  const short = locale.split("-")[0]!.toLowerCase();
  if (map[short]) return map[short];
  for (const [key, value] of Object.entries(map)) {
    const lower = key.toLowerCase();
    if (lower === locale.toLowerCase() || lower === short || lower.startsWith(`${short}-`)) {
      return value;
    }
  }
  return undefined;
}

function applyFieldsOverlay(
  fields: readonly ConnectorFieldSpec[],
  overlays?: Record<string, PluginFieldLocaleOverlay>,
): ConnectorFieldSpec[] {
  if (!overlays) return [...fields];
  return fields.map((field) => {
    const ov = overlays[field.key];
    if (!ov) return field;
    return {
      ...field,
      ...(ov.label ? { label: ov.label } : {}),
      ...(ov.placeholder ? { placeholder: ov.placeholder } : {}),
      ...(ov.help ? { help: ov.help } : {}),
      ...(field.options && ov.options
        ? {
            options: field.options.map((opt) => ({
              ...opt,
              label: ov.options?.[opt.value] ?? opt.label,
            })),
          }
        : {}),
    };
  });
}

function applySecretFieldsOverlay(
  fields: readonly ConnectorSecretFieldSpec[],
  overlays?: Record<string, PluginFieldLocaleOverlay>,
): ConnectorSecretFieldSpec[] {
  if (!overlays) return [...fields];
  return fields.map((field) => {
    const ov = overlays[field.key];
    if (!ov) return field;
    return {
      ...field,
      ...(ov.label ? { label: ov.label } : {}),
      ...(ov.placeholder ? { placeholder: ov.placeholder } : {}),
      ...(ov.help ? { help: ov.help } : {}),
    };
  });
}

export function localizePluginManifest(
  manifest: KeylinePluginManifest,
  locale: PluginLocale,
): KeylinePluginManifest {
  const overlay = findLocaleOverlay(manifest, locale);
  if (!overlay) return manifest;

  const contributes = { ...manifest.contributes };

  if (contributes.workspacePanels && overlay.workspacePanels) {
    contributes.workspacePanels = contributes.workspacePanels.map((panel) => {
      const ov = overlay.workspacePanels?.[panel.id];
      return ov?.title ? { ...panel, title: ov.title } : panel;
    });
  }

  if (contributes.contextActions && overlay.contextActions) {
    contributes.contextActions = contributes.contextActions.map((act) => {
      const ov = overlay.contextActions?.[act.id];
      return ov?.label ? { ...act, label: ov.label } : act;
    });
  }

  if (contributes.workspaceHooks && overlay.workspaceHooks) {
    contributes.workspaceHooks = contributes.workspaceHooks.map((hook, index) => {
      const ov = overlay.workspaceHooks?.[String(index)] ?? (hook.label ? overlay.workspaceHooks?.[hook.label] : undefined);
      return ov?.label ? { ...hook, label: ov.label } : hook;
    });
  }

  if (contributes.workspaceDiff && overlay.workspaceDiff) {
    contributes.workspaceDiff = contributes.workspaceDiff.map((diff) => {
      const ov = overlay.workspaceDiff?.[diff.id];
      return ov?.label ? { ...diff, label: ov.label } : diff;
    });
  }

  if (contributes.statusBadges && overlay.statusBadges) {
    contributes.statusBadges = contributes.statusBadges.map((badge) => {
      const ov = overlay.statusBadges?.[badge.id];
      return ov?.label ? { ...badge, label: ov.label } : badge;
    });
  }

  if (contributes.projectSettings && overlay.projectSettings) {
    contributes.projectSettings = contributes.projectSettings.map((sec) => {
      const ov = overlay.projectSettings?.[sec.id];
      if (!ov) return sec;
      return {
        ...sec,
        ...(ov.title ? { title: ov.title } : {}),
        ...(ov.description ? { description: ov.description } : {}),
        fields: applyFieldsOverlay(sec.fields, ov.fields),
        ...(sec.secretFields ? { secretFields: applySecretFieldsOverlay(sec.secretFields, ov.secretFields) } : {}),
      };
    });
  }

  if (contributes.connectors && overlay.connectors) {
    contributes.connectors = contributes.connectors.map((conn, index) => {
      const ov = overlay.connectors?.[String(index)] ?? overlay.connectors?.[conn.role];
      if (!ov) return conn;
      return {
        ...conn,
        ...(conn.configFields ? { configFields: applyFieldsOverlay(conn.configFields, ov.configFields) } : {}),
        ...(conn.secretFields ? { secretFields: applySecretFieldsOverlay(conn.secretFields, ov.secretFields) } : {}),
      };
    });
  }

  if (contributes.executionBackends && overlay.executionBackends) {
    contributes.executionBackends = contributes.executionBackends.map((backend) => {
      const ov = overlay.executionBackends?.[backend.id];
      if (!ov) return backend;
      return {
        ...backend,
        ...(ov.label ? { label: ov.label } : {}),
        ...(ov.description ? { description: ov.description } : {}),
      };
    });
  }

  if (contributes.agentTools && overlay.agentTools) {
    contributes.agentTools = contributes.agentTools.map((tool) => {
      const ov = overlay.agentTools?.[tool.name];
      return ov?.description ? { ...tool, description: ov.description } : tool;
    });
  }

  if (contributes.microTools && overlay.microTools) {
    contributes.microTools = contributes.microTools.map((tool) => {
      const ov = overlay.microTools?.[tool.slug];
      if (!ov) return tool;
      return {
        ...tool,
        ...(ov.title ? { title: ov.title } : {}),
        ...(ov.description ? { description: ov.description } : {}),
      };
    });
  }

  if (contributes.islandWidgets && overlay.islandWidgets) {
    contributes.islandWidgets = contributes.islandWidgets.map((widget) => {
      const ov = overlay.islandWidgets?.[widget.id];
      if (!ov) return widget;
      return {
        ...widget,
        ...(ov.title ? { title: ov.title } : {}),
        ...(ov.description ? { description: ov.description } : {}),
      };
    });
  }

  const runtime = overlay.sidecarInstallDescription && manifest.runtime.sidecar?.install
    ? {
        ...manifest.runtime,
        sidecar: {
          ...manifest.runtime.sidecar,
          install: {
            ...manifest.runtime.sidecar.install,
            description: overlay.sidecarInstallDescription,
          },
        },
      }
    : manifest.runtime;

  return {
    ...manifest,
    ...(overlay.name ? { name: overlay.name } : {}),
    ...(overlay.shortName ? { shortName: overlay.shortName } : {}),
    ...(overlay.category ? { category: overlay.category } : {}),
    ...(overlay.tagline ? { tagline: overlay.tagline } : {}),
    ...(overlay.riskNotice ? { riskNotice: overlay.riskNotice } : {}),
    runtime,
    contributes,
  };
}
