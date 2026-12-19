import { useId, useState } from "react";
import type { CapabilityAction } from "../../packages/agent/plugins/capability-types.ts";
import { useI18n } from "../shared/i18n";
import { coerceFormValues } from "../shared/tool-schema-form";
import {
  actionFields, capabilityRiskLabel, choiceValues, singleFieldUpdate, type ResourceChoice, type Values,
} from "./capability-model";

interface Props {
  action: CapabilityAction;
  choice?: ResourceChoice;
  onRun: (input: Values) => void;
}

export function CapabilityForm({ action, choice, onRun }: Props) {
  const { tr } = useI18n();
  const prefix = useId();
  const fields = actionFields(action.inputSchema);
  const [values, setValues] = useState(() => choiceValues(fields, choice, action.resourceKey));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const options = choice?.values && Object.keys(choice.values);
  const [column, setColumn] = useState(options?.[0]);
  const [editor, setEditor] = useState(Boolean(column));
  const [newValue, setNewValue] = useState("");
  const change = (name: string, value: unknown) => {
    setValues((old) => ({ ...old, [name]: value }));
    setErrors((old) => ({ ...old, [name]: "" }));
  };
  return (
    <form className="kl-cap-block" onSubmit={(event) => {
      event.preventDefault();
      const result = coerceFormValues(fields, values);
      if (!result.ok) return setErrors(result.errors);
      onRun(result.value);
    }}>
      {action.description && <p>{action.description}</p>}
      {fields.map((field) => {
        const { name, kind, label, required, description } = field;
        const value = values[name];
        const fieldSchema = action.inputSchema.properties[name];
        const editFields = kind === "json" && fieldSchema.editor === "fields" && !!column && !!options?.length;
        const input = {
          id: prefix + name,
          value: String(value ?? ""),
          onChange: (e: { currentTarget: { value: string } }) => change(name, e.currentTarget.value),
          "aria-invalid": Boolean(errors[name]), "aria-required": required,
        };
        return (
          <div key={name} className={kind === "boolean" ? "kl-cap-check" : "kl-cap-field"}>
            {kind === "boolean" && (
              <input id={input.id} type="checkbox" checked={!!value} onChange={(e) => change(name, e.target.checked)} />
            )}
            <label htmlFor={input.id}>{label}{required && " *"}{kind === "json" && !(editFields && editor) && " · JSON"}</label>
            {description && <small>{description}</small>}
            {editFields ? (
              <>
                <button type="button" onClick={() => {
                  setEditor(!editor);
                  setNewValue("");
                  change(name, "");
                }}>{editor ? tr("改用 JSON 修改多列", "Edit multiple fields as JSON") : tr("选择单列修改", "Edit one field")}</button>
                {editor ? (
                  <>
                    <select id={input.id} aria-label={tr("选择字段", "Select field")} value={column}
                      onChange={(e) => { setColumn(e.target.value); setNewValue(""); change(name, ""); }}>
                      {options.map((key) => <option key={key} value={key}>{key}</option>)}
                    </select>
                    <small>{tr("当前值", "Current value")} · {JSON.stringify(choice?.values?.[column])}</small>
                    <textarea rows={2} value={newValue}
                      aria-label={tr("新值", "New value")}
                      placeholder={typeof choice?.values?.[column] === "string" ? tr("填写新文本", "New text") : tr("按原类型填写 JSON 值", "Enter a JSON value of the same type")}
                      onChange={(e) => {
                        const value = e.target.value;
                        setNewValue(value);
                        change(name, singleFieldUpdate(column, choice?.values?.[column], value));
                      }} />
                  </>
                ) : <textarea {...input} rows={5} maxLength={field.maxLength} />}
              </>
            ) : kind === "select" ? (
              <select {...input}>
                {!required && <option value="">{tr("不指定", "Not specified")}</option>}
                {field.enumValues?.map((value) => <option value={value} key={value}>{value}</option>)}
              </select>
            ) : kind === "json" || kind === "textarea" ? (
              <textarea {...input} rows={kind === "json" ? 5 : 3} placeholder={field.placeholder} maxLength={field.maxLength} />
            ) : kind === "number" || kind === "integer" ? (
              <input {...input} type="number" min={fieldSchema.minimum} max={fieldSchema.maximum} step={kind === "integer" ? 1 : "any"} />
            ) : kind !== "boolean" && (
              <input {...input} placeholder={field.placeholder} maxLength={field.maxLength} />
            )}
            {errors[name] && <small role="alert">{errors[name]}</small>}
          </div>
        );
      })}
      <div className="kl-cap-row">
        <span className="kl-cap-grow">{capabilityRiskLabel(action.risk)}</span>
        <button type="submit" className="kl-cap-primary">
          {action.risk === "read" ? action.title : tr("预览并确认", "Review action")}
        </button>
      </div>
    </form>
  );
}
