import type { TaskSchedule, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import type { PartnerConnectorRecord, PlatformEndpoint } from "../../packages/agent/connectors/types.ts";
import { scheduleVariables, scheduleVariableIssues } from "../../packages/agent/schedule-config.ts";
import { coerceFormValues, defaultFormValues, extractSchemaFields } from "./tool-schema-form.ts";
import { tr } from "./i18n.ts";

type ToolRef = Pick<ToolRegistryRecord, "id" | "inputSchema" | "enabled" | "title">;
export type ToolDraft = { raw: string; values: Record<string, unknown>; hasExtra?: boolean };

/** Legacy rules may point to an endpoint. Only a unique binding can stand in for it. */
export function scheduleDestinations(endpoints: PlatformEndpoint[], records: PartnerConnectorRecord[]) {
  return endpoints.flatMap(endpoint => {
    const matches = records.filter(r => r.binding.endpointId === endpoint.id);
    if (!matches.length) return [{ id: endpoint.id, endpoint, agentId: "", legacyId: "" }];
    return matches.filter(r => r.binding.enabled && r.binding.outboundPolicy !== "read_only")
      .map(({ binding }) => ({
        id: binding.id, endpoint, agentId: binding.agentId, legacyId: matches.length === 1 ? endpoint.id : "",
      }));
  });
}

export function initialToolDraft(tool?: ToolRef, input = ""): ToolDraft {
  const fields = extractSchemaFields(tool?.inputSchema);
  const values = defaultFormValues(fields);
  let raw = input;
  if (input) {
    let parsed;
    try { parsed = JSON.parse(input); } catch { parsed = { text: input }; }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [name, value] of Object.entries(parsed)) {
        const field = fields.find(f => f.name === name);
        if (field) {
          values[name] = field.kind === "json" ? JSON.stringify(value, null, 2) : value;
          delete parsed[name];
        }
      }
      raw = Object.keys(parsed).length ? JSON.stringify(parsed, null, 2) : "";
    }
  }
  return { raw, values, hasExtra: Boolean(fields.length && raw) };
}

export function scheduleEditorState(args: {
  text: string;
  toolId: string;
  tool?: ToolRef;
  draft: ToolDraft;
  variables: Record<string, string>;
  imported?: TaskSchedule["setupRequired"];
}) {
  const { text, toolId, tool, draft, variables, imported } = args;
  const fields = extractSchemaFields(tool?.inputSchema);
  // The runtime supplies these two tool inputs on each invocation.
  const editableFields = fields.filter(f => f.name !== "date" && f.name !== "time");
  const keys = scheduleVariables(text);
  const variableValues = Object.fromEntries(keys.map(k => [k, Object.hasOwn(variables, k) ? variables[k] : ""]));
  const { missing, needsTool } = scheduleVariableIssues(text, variableValues, !!tool);
  const issues: string[] = [];
  if (toolId && !tool?.enabled) issues.push(tr("原小工具不可用，请重新选择。", "The tool is unavailable. Select a different one."));
  if (!toolId && (needsTool || imported?.includes("input") || imported?.includes("tool"))) {
    issues.push(tr("请先选择提供数据的小工具。", "Select a tool to supply the data."));
  }
  if (missing.length) issues.push(tr("请填写变量「{names}」", "Fill in {names}", { names: missing.join("、") }));
  let input = "";
  if (toolId && tool) {
    let base: Record<string, unknown> = {};
    if (draft.raw.trim()) {
      try {
        const parsed = JSON.parse(draft.raw);
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error();
        base = parsed;
      } catch {
        issues.push(tr("小工具输入需要有效的 JSON 对象。", "Enter a valid JSON object for the tool input."));
      }
    }
    const result = coerceFormValues(editableFields, draft.values);
    if (!result.ok) issues.push(...Object.values(result.errors));
    else {
      for (const field of fields) delete base[field.name];
      const merged = { ...base, ...result.value };
      if (Object.keys(merged).length) input = JSON.stringify(merged);
    }
    if (imported?.includes("input") && !input) issues.push(tr("请填写本机使用的小工具输入。", "Set up the tool input for this computer."));
    if (new TextEncoder().encode(input).length > 32_000) issues.push(tr("输入过长，请改用数据源或文件路径。", "Use a data source or file path for long inputs."));
  }
  return { fields: editableFields, keys, variableValues, input, issues };
}

export function scheduleEditText(schedule: TaskSchedule, shortcutText?: string) {
  const template = shortcutText?.trim();
  if (schedule.useSavedPrompt || !schedule.playbookId || !template || template === schedule.text.trim()) return schedule.text;
  // Older rules prepend the live shortcut. Freeze exactly that effective text when edited.
  return [template, schedule.text.trim()].filter(Boolean).join("\n\n");
}
