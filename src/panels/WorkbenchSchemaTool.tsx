import { invoke } from "@tauri-apps/api/core";
import { useLayoutEffect, useRef, useState } from "react";
import type { ToolRunResult } from "../../packages/agent/protocol.ts";
import type { WorkbenchPanelProps } from "../a2ui/workbench-transfer";
import { useI18n } from "../shared/i18n";
import { ToolSchemaForm } from "./ToolSchemaForm";

export interface SchemaRunStatus {
  running: boolean;
  input?: Record<string, unknown>;
  result?: ToolRunResult;
}

export interface WorkbenchForm {
  schema?: Record<string, unknown>;
  onStatus?: (status: SchemaRunStatus | null) => void;
  onSchedule?: (input: Record<string, unknown>) => void;
}

/** Form fields, in-flight execution and its result move together with the panel. */
export function WorkbenchSchemaTool({
  toolId, form, captureContextRef, onUsageChanged, onOpenLink,
}: WorkbenchPanelProps & { form: WorkbenchForm }) {
  const { tr } = useI18n();
  const [status, setStatus] = useState<SchemaRunStatus>({ running: false });
  const [result, setResult] = useState<ToolRunResult>();
  const [error, setError] = useState<string>();
  const usage = useRef(onUsageChanged);
  useLayoutEffect(() => {
    usage.current = onUsageChanged;
    return () => { usage.current = undefined; };
  }, [onUsageChanged]);
  useLayoutEffect(() => {
    form.onStatus?.(status);
    return () => form.onStatus?.(null);
  }, [form.onStatus, status]);

  const run = async (input: Record<string, unknown>) => {
    if (status.running) return;
    setStatus({ running: true });
    setError(undefined);
    try {
      const response = await invoke<ToolRunResult>("agent_workspace_rpc", {
        method: "tool_run", args: { toolId, input, actor: "human" },
      });
      setResult(response);
      setStatus({ running: false, input, result: response });
      usage.current?.();
    } catch (failure) {
      setStatus({ running: false });
      setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message
        : tr("运行工具失败。", "Failed to run tool."));
    }
  };

  const input = status.input;
  return (
    <ToolSchemaForm
      schema={form.schema}
      submitLabel={tr("运行", "Run")}
      running={status.running}
      result={result}
      error={error}
      onRun={run}
      onScheduleResult={input && form.onSchedule ? () => form.onSchedule?.(input) : undefined}
      onOpenLink={onOpenLink}
      captureContextRef={captureContextRef}
    />
  );
}
