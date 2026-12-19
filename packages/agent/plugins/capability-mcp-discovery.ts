import { isDeepStrictEqual } from "node:util";
import { isRecord, requireCapability as check } from "./capability-manifest.ts";

type Dict = Record<string, unknown>;
export type McpDiscoveredTool = {
  name: string;
  description?: string;
  inputSchema: Dict;
  annotations?: Dict;
};
export type McpDiscovery = { instructions?: string; tools: McpDiscoveredTool[] };

// A descriptor is the identity used at approval time. Never mutate it in place,
// and preserve the reference only while the server's declaration stays the same.
function immutable<T>(value: T, depth = 0): T {
  if (value && typeof value === "object") {
    check(depth <= 64, "MCP 工具声明嵌套过深。");
    for (const child of Object.values(value)) immutable(child, depth + 1);
    Object.freeze(value);
  }
  return value;
}

export function reconcileTools(raw: Map<string, Dict>, prior: Map<string, McpDiscoveredTool>) {
  const next = new Map<string, McpDiscoveredTool>();
  for (const [name, item] of raw) {
    check(name.length <= 128 && /^[a-zA-Z0-9_.-]+$/.test(name) &&
      (item.description === undefined || typeof item.description === "string") &&
      isRecord(item.inputSchema) && (item.inputSchema.type === undefined || item.inputSchema.type === "object") &&
      (item.annotations === undefined || isRecord(item.annotations)), "远程 MCP 工具声明无效。");
    const current = immutable({ name, inputSchema: item.inputSchema,
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.annotations !== undefined ? { annotations: item.annotations } : {}),
    });
    const known = prior.get(name);
    next.set(name, known && isDeepStrictEqual(current, known) ? known : current);
  }
  return next;
}

function matches(value: unknown, type: unknown) {
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "object") return isRecord(value);
  if (type === "array") return Array.isArray(value);
  if (type === "null") return value === null;
  return typeof value === type;
}

// Check the structural subset of JSON Schema without compiling provider-supplied
// regexes, resolving remote $refs or narrowing unknown unions to a single branch.
export function validateDiscoveredInput(schema: Dict, value: unknown, depth = 0): void {
  check(depth <= 64, "MCP 参数嵌套过深。");
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  check(schema.type === undefined || types.some(t => matches(value,t)), "参数类型与远端 MCP 声明不符。");
  check(!Array.isArray(schema.enum) || schema.enum.some(x => isDeepStrictEqual(value,x)), "参数不在远端 MCP 可选值范围内。");
  check(!Object.hasOwn(schema,"const") || isDeepStrictEqual(value,schema.const), "参数与远端 MCP 固定值不符。");
  if (Array.isArray(value) && isRecord(schema.items)) {
    for (const item of value) validateDiscoveredInput(schema.items, item, depth + 1);
  }
  if (!isRecord(value)) return;
  if (schema.required !== undefined) {
    check(Array.isArray(schema.required) && schema.required.every(k => typeof k === "string" &&
      Object.hasOwn(value,k)), "缺少远程 MCP 必填参数。");
  }
  const props = isRecord(schema.properties) ? schema.properties : {};
  for (const [key,child] of Object.entries(value)) {
    const rule = Object.hasOwn(props,key) ? props[key] : schema.additionalProperties;
    check(rule !== false, "远程 MCP 不接受额外参数。");
    if (isRecord(rule)) validateDiscoveredInput(rule, child, depth + 1);
  }
}
