import type { TaskSchedule, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import type { PartnerConnectorRecord, PlatformEndpoint } from "../../packages/agent/connectors/types.ts";
import { scheduleVariables, scheduleVariableIssues } from "../../packages/agent/schedule-config.ts";
import { coerceFormValues, defaultFormValues, extractSchemaFields } from "./tool-schema-form.ts";
import { tr } from "./i18n.ts";

type ToolRef = Pick<ToolRegistryRecord, "id" | "inputSchema" | "enabled" | "title">;
export type ToolDraft = { raw: string; values: Record<string, unknown>; hasExtra?: boolean; inputField?: string };
export type ScheduleIssue = { target: string; message: string };

/** Reuse an identical configuration, then an unfinished pack rule. Never replace other data. */
export function toolScheduleOptions(schedules: readonly TaskSchedule[], orgId: string | null | undefined,
  toolId: string, input: Record<string, unknown>) {
  const local = schedules.filter(s => s.toolId === toolId && (s.orgId ?? null) === (orgId ?? null));
  const identical = local.filter(s => {
    if (!s.toolInputJson) return false;
    try {
      const values = JSON.parse(s.toolInputJson);
      return values && typeof values === "object" && !Array.isArray(values)
        && Object.keys(values).length === Object.keys(input).length
        && Object.keys(input).every(k => Object.hasOwn(values, k) && JSON.stringify(values[k]) === JSON.stringify(input[k]));
    } catch { return false; }
  });
  const active = identical.find(s => s.enabled);
  const pending = local.filter(s => !s.enabled && s.packRuleId && s.setupRequired?.includes("input") && !s.toolInputJson?.trim());
  return { active, choices: active ? [] : identical.length ? identical : pending };
}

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
  const userFields = fields.filter(f => f.name !== "date" && f.name !== "time");
  // Support the simple "one named input" schema without inferring exclusivity
  // for arbitrary tools that happen to take more than one string.
  const oneOf = tool?.inputSchema?.oneOf;
  const names = Array.isArray(oneOf) ? oneOf.map(option =>
    Array.isArray(option?.required) && option.required.length === 1 ? option.required[0] : null) : [];
  const choices = userFields.length > 1 && names.length === userFields.length &&
    userFields.every(f => names.includes(f.name) && !f.required && (f.kind === "string" || f.kind === "textarea"))
    ? names.map((name, i) => {
      const field = userFields.find(f => f.name === name)!;
      const label = Array.isArray(oneOf) && oneOf[i]?.title;
      return { ...field, choiceLabel: typeof label === "string" ? label : field.label };
    }) : [];
  const selected = choices.find(f => f.name === draft.inputField)
    ?? choices.find(f => String(draft.values[f.name] ?? "").trim()) ?? choices[0];
  const editableFields = selected ? [{ ...selected, required: true }] : userFields;
  const keys = scheduleVariables(text);
  const variableValues = Object.fromEntries(keys.map(k => [k, Object.hasOwn(variables, k) ? variables[k] : ""]));
  // Evaluate the requirement independently of the current choice so the label stays accurate after selection.
  const { missing, needsTool } = scheduleVariableIssues(text, variableValues, false);
  const requiresTool = Boolean(needsTool || imported?.includes("input") || imported?.includes("tool"));
  const issues: ScheduleIssue[] = [];
  const issue = (target: string, message: string) => issues.push({ target, message });
  if (toolId && !tool?.enabled) issue("sched-tool", tr("原小工具不可用，请重新选择", "Reselect the unavailable tool"));
  if (!toolId && requiresTool) {
    issue("sched-tool", tr("请选择提供数据的小工具", "Select a tool to supply the data"));
  }
  let input = "";
  if (toolId && tool) {
    let base: Record<string, unknown> = {};
    if (draft.raw.trim()) {
      try {
        const parsed = JSON.parse(draft.raw);
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error();
        base = parsed;
      } catch {
        issue("sched-tool-raw", tr("工具输入需要有效的 JSON 对象", "Enter a JSON object for the tool input"));
      }
    }
    const result = coerceFormValues(editableFields, draft.values);
    if (!result.ok) {
      editableFields.forEach((field, index) => {
        const error = result.errors[field.name];
        if (Object.hasOwn(result.errors, field.name) && error) {
          issue("sched-input-" + index, error.includes(field.label) ? error : field.label + " · " + error);
        }
      });
    } else {
      for (const field of fields) delete base[field.name];
      const merged = { ...base, ...result.value };
      if (Object.keys(merged).length) input = JSON.stringify(merged);
    }
    const firstInput = editableFields.length ? "sched-input-0" : "sched-tool-raw";
    if (!issues.length && imported?.includes("input") && !input) issue(firstInput, tr("请填写本机使用的小工具输入", "Set up the tool input for this computer"));
    if (new TextEncoder().encode(input).length > 32_000) issue(firstInput, tr("输入过长，请改用数据源或文件路径", "Use a data source or file path for long inputs"));
  }
  for (const key of missing) {
    issue("sched-value-" + keys.indexOf(key), tr("请填写变量「{key}」", "Enter {key}", { key }));
  }
  return { fields: editableFields, choices, keys, variableValues, input, issues, requiresTool };
}

export function scheduleEditText(schedule: TaskSchedule, shortcutText?: string) {
  const template = shortcutText?.trim();
  if (schedule.useSavedPrompt || !schedule.playbookId || !template || template === schedule.text.trim()) return schedule.text;
  // Older rules prepend the live shortcut. Freeze exactly that effective text when edited.
  return [template, schedule.text.trim()].filter(Boolean).join("\n\n");
}

/** A user may prefill a paused copy. Changed tools must be configured from scratch. */
export function priorScheduleBindings(schedule: TaskSchedule, schedules: readonly TaskSchedule[]) {
  if (!schedule.packRuleId || schedule.enabled) return [];
  return schedules.filter(s => s.packRuleId === schedule.packRuleId && s.orgId === schedule.orgId
    && s.id !== schedule.id && s.createdAt <= schedule.createdAt && !s.setupRequired?.length)
    .map(s => {
      const names = scheduleVariables(schedule.text);
      const variables = Object.fromEntries(Object.entries(s.variableValues ?? {}).filter(([k]) => names.includes(k)));
      const input = s.toolId && s.toolId === schedule.toolId ? s.toolInputJson : undefined;
      return { prior: s, variables, input, projectId: s.projectId };
    }).filter(item => item.projectId || item.input || Object.keys(item.variables).length || item.prior.enabled);
}
