// Keep persisted signal and staged-action identifiers usable across connector migration.
export {
  pollFeishuSource as pollBundledSource,
  dispatchFeishuAction as dispatchBundledAction,
  type FeishuSignalDeps as BundledSignalDeps,
  type FeishuStagedDeps as BundledStagedDeps,
} from "./feishu-workflow.ts";
