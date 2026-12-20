import { tr } from "./i18n.ts";

export type SchemaFieldKind =
  | "string"
  | "textarea"
  | "select"
  | "number"
  | "integer"
  | "boolean"
  | "json";

export interface SchemaField {
  name: string;
  label: string;
  description: string;
  kind: SchemaFieldKind;
  required: boolean;
  enumValues?: string[];
  defaultValue?: unknown;
  maxLength?: number;
  placeholder?: string;
}

const MULTILINE_HINT = /多行|正文|内容|文本|代码|脚本|markdown|json|yaml|html|csv|sql|diff|content|body|text|code|source|input/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function humanizeFieldName(name: string): string {
  return name
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function extractSchemaFields(schema?: Record<string, unknown> | null): SchemaField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const fields: SchemaField[] = [];
  for (const [name, rawProp] of Object.entries(schema.properties)) {
    if (!isRecord(rawProp)) continue;
    const type = typeof rawProp.type === "string" ? rawProp.type : "string";
    const description = typeof rawProp.description === "string" ? rawProp.description.trim() : "";
    const title = typeof rawProp.title === "string" && rawProp.title.trim()
      ? rawProp.title.trim()
      : humanizeFieldName(name);
    const enumValues = Array.isArray(rawProp.enum)
      ? rawProp.enum.filter((v): v is string => typeof v === "string")
      : undefined;
    const maxLength = typeof rawProp.maxLength === "number" && Number.isFinite(rawProp.maxLength)
      ? rawProp.maxLength
      : undefined;

    let kind: SchemaFieldKind = "string";
    if (enumValues && enumValues.length > 0) {
      kind = "select";
    } else if (type === "boolean") {
      kind = "boolean";
    } else if (type === "integer") {
      kind = "integer";
    } else if (type === "number") {
      kind = "number";
    } else if (type === "object" || type === "array") {
      kind = "json";
    } else if (
      type === "string"
      && ((maxLength !== undefined && maxLength >= 256) || (maxLength === undefined && MULTILINE_HINT.test(`${name} ${description}`)))
    ) {
      kind = "textarea";
    }

    fields.push({
      name,
      label: title,
      description,
      kind,
      required: requiredSet.has(name),
      ...(enumValues?.length ? { enumValues } : {}),
      ...(rawProp.default !== undefined ? { defaultValue: rawProp.default } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(typeof rawProp.placeholder === "string" ? { placeholder: rawProp.placeholder } : {}),
    });
  }
  return fields;
}

export function defaultFormValues(fields: SchemaField[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      values[field.name] = field.kind === "json"
        ? JSON.stringify(field.defaultValue, null, 2)
        : field.defaultValue;
    } else if (field.kind === "boolean") {
      values[field.name] = false;
    } else if (field.kind === "select") {
      values[field.name] = field.required ? (field.enumValues?.[0] ?? "") : "";
    } else if (field.kind === "json") {
      values[field.name] = "";
    } else {
      values[field.name] = "";
    }
  }
  return values;
}

export type CoerceResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; errors: Record<string, string> };

export function coerceFormValues(
  fields: SchemaField[],
  rawValues: Record<string, unknown>,
): CoerceResult {
  const result: Record<string, unknown> = {};
  const errors: Record<string, string> = {};

  for (const field of fields) {
    const raw = rawValues[field.name];
    if (field.kind === "boolean") {
      if (typeof raw === "boolean") {
        result[field.name] = raw;
      } else if (field.required) {
        result[field.name] = false;
      }
      continue;
    }

    const str = raw === undefined || raw === null ? "" : String(raw);
    const trimmed = str.trim();

    if (!trimmed) {
      if (field.required) {
        errors[field.name] = tr("请填写「{label}」", "Please enter {label}", { label: field.label });
      }
      continue;
    }

    if (field.kind === "string" || field.kind === "textarea" || field.kind === "select") {
      if (field.maxLength !== undefined && [...str].length > field.maxLength) {
        errors[field.name] = tr("长度不能超过 {max} 字符", "Must be at most {max} characters", { max: field.maxLength });
        continue;
      }
      if (field.enumValues && field.enumValues.length > 0 && !field.enumValues.includes(str)) {
        errors[field.name] = tr("请从可选项中选择（{options}）", "Please select a valid option ({options})", {
          options: field.enumValues.join(" / "),
        });
        continue;
      }
      result[field.name] = str;
    } else if (field.kind === "integer") {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
        errors[field.name] = tr("请输入整数", "Please enter an integer");
        continue;
      }
      result[field.name] = parsed;
    } else if (field.kind === "number") {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        errors[field.name] = tr("请输入有效数字", "Please enter a valid number");
        continue;
      }
      result[field.name] = parsed;
    } else if (field.kind === "json") {
      try {
        result[field.name] = JSON.parse(trimmed);
      } catch {
        errors[field.name] = tr("请输入有效的 JSON", "Please enter valid JSON");
      }
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: result };
}

export function formatToolOutput(output: unknown): { kind: "empty" | "text" | "json"; text: string } {
  if (output === undefined || output === null || output === "") {
    return { kind: "empty", text: "" };
  }
  if (typeof output === "string") {
    return { kind: "text", text: output };
  }
  try {
    return { kind: "json", text: JSON.stringify(output, null, 2) };
  } catch {
    return { kind: "text", text: String(output) };
  }
}
