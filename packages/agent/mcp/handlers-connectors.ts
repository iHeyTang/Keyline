import {
  allowedSecretKeysFor, declaredConfig, connectorConfig, connectorLinkPlatform, defaultConnectorScope, externalAppId, parseQrInput, qrCardFields, usesProviderApi,
} from "../connectors/plugins/bundled-onboarding.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { computeScheduleStartsAt, resolveValidTimeZone } from "../automation-draft.ts";
import {
  inferDecisionQuestionKind,
  isDecisionQuestionKind,
  isDecisionReversibility,
  normalizeStructuredDecisionOptions,
} from "../autonomy-protocol.ts";
import { CREDENTIAL_IN_MEMORY } from "../memory.ts";
import {
  compilePartnerAppearance,
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
  MOFLI_VALID_EYES,
  MOFLI_VALID_MATERIALS,
  MOFLI_VALID_SHAPE_IDS,
  MOFLI_VALID_SKIN_IDS,
  MOFLI_VALID_TEMPERAMENTS,
  normalizePartnerAppearanceSpec,
  type PartnerAppearanceSpec,
  type PartnerPaletteUsage,
} from "../mofli-appearance.ts";
import { normalizeOrgNameMentionsToVariable } from "../org-prompt.ts";
import { runBuiltinToolHeadless } from "../builtin-tools.ts";
import {
  buildProjectWikiTree,
  ensureProjectWikiScaffold,
  readProjectWikiFile,
  resolveProjectWikiRoot,
  searchProjectWikiDirect,
  writeProjectWikiFile,
} from "../project-wiki.ts";
import {
  clearToolDataDir,
  ensureToolSourcesRoot,
  exportMicroToolPackage,
  importMicroToolArchive,
  importMicroToolPackage,
  inspectMicroToolImport,
  MICRO_TOOL_DATA_DIR_NAME,
  MICRO_TOOL_PACKAGES_DIR_NAME,
  removeToolPackageDir,
  resolveToolDataDir,
  runMicroToolSandbox,
  testMicroToolDraft,
  testMicroToolPackageDir,
  validateToolSecretKeyName,
  type MicroToolSecretStore,
} from "../micro-tool-runner.ts";
import {
  isBuiltinAdminOnlySkill,
  renderSkillTemplateVars,
  resolveEffectiveAgentSkills,
} from "../skills.ts";
import { publishVibeMicroTool } from "../vibe-tool-builder.ts";
import {
  DEFAULT_SECRETARY_AGENT_ID, MAX_UPLOAD_BYTES, boundText, errorMessage,
  type AgentMcpPolicy, type AgentProfile, type AgentProfileInput, type ApprovalActionKind, type ApprovalDecisionResult,
  type BrowserTakeoverReason, type ChannelRole,
  type ConnectorReplyMode, type ConnectorTrustScope, type DecisionOption, type DecisionQuestionKind, type DecisionReversibility,
  type ExternalChannelLink, type HostToolResult,
  type KtoolImportPreview, type MatterDocumentFormat, type MatterDocumentKind, type MatterDocumentStatus,
  type McpServerTransport, type PartnerCapabilityKey, type QuickActionAcceptsInput, type QuickActionKind, type QuickActionRunMode,
  type QuickActionTransform, type RelayRuntimeContext, type ReviewVerdict, type ScheduleWorkflowMode,
  type SecretInputFieldSpec, type SecretInputTarget,
  type TaskScheduleCadence, type ToolDefinition, type ToolRegistryRecord, type ToolScopeMode,
} from "../protocol.ts";
import type { ControlledBrowserManager } from "../browser/browser-manager.ts";
import type { BrowserNavigateAction, BrowserScrollDirection } from "../browser/types.ts";
import type { SameGroupPeerInfo } from "../connectors/connector-manager.ts";
import {
  createAppleCalendarEvent,
  createAppleReminder,
  listAppleCalendarEvents,
  listAppleReminders,
  searchAppleMail,
} from "../connectors/apple-ecosystem.ts";
import type { SignalFlowRuleInput } from "../protocol.ts";
import { isStagedActionType } from "../staged-action-store.ts";
import { platformDisplayName } from "../connectors/outbound-renderer.ts";
import {
  isExternalConnectorPlatform,
  isValidConnectorPlatformId,
  type ConnectorPlatform,
  type ConnectorSecretPayload,
  type ConnectorVerifyResult,
  type PartnerConnectorRecord,
  type PartnerConnectorUpsertInput,
} from "../connectors/types.ts";
import { buildSkillMarkdown, discoverLocalFilesystemSkills } from "../skills.ts";
import type { AgentStore } from "../store.ts";
import { selectBestOwnerLocally } from "../task-router.ts";
import type { PartnerCapabilityProfile } from "../partner-capabilities.ts";
import {
  resolveForgettableMemoryScopes,
  resolveReadableMemoryScopes,
  resolveWritableMemoryScope,
} from "../unified-memory.ts";
import {
  ensureMatterSharedDir, inferMimeType, listSharedWorkspaceFiles, materializeArtifactToDir,
  resolveAgentRuntimeSkillsDir, syncAgentRuntimeSkills,
} from "../workspace-isolation.ts";
import {
  MAX_KTOOL_ARCHIVE_BYTES,
  UNHANDLED_MCP_TOOL,
  buildToolCardSnippet,
  formatToolImportApprovalReason,
  isPathInside,
  parseTimeOfDay,
  requiresToolImportApproval,
  resolveGrantPath,
  resolveToolPackageSource,
  type McpRunGrant,
  type McpToolContext,
} from "./types.ts";

import { bundledLegacyProviders, legacyActionDisabled } from "../connectors/plugins/bundled-legacy.ts";

export async function handleConnectorsMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const ws = ctx.store.workspace;
  if (name.startsWith("connector_") && grant.externalTrustScope && grant.externalTrustScope !== "owner") {
    throw new Error("只有主人会话才能管理连接。");
  }
  const legacy = bundledLegacyProviders.find(provider => provider.acceptsTool(name));
  if (legacy) {
    if (legacyActionDisabled(ctx, grant, legacy)) {
      throw new Error("该伙伴已切换到插件操作授权，请使用本轮已授权的工具。");
    }
    return legacy.handle(ctx, grant, name, args);
  }
  switch (name) {
      case "connector_list": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能查看组织连接器目录。");
        }
        const agentFilter = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined;
        const platformFilter = typeof args.platform === "string" && args.platform.trim() ? args.platform.trim() : undefined;
        const list = ctx.store.connectors.listPartnerConnectors(agentFilter)
          .filter((item) => !platformFilter || item.endpoint.platform === platformFilter)
          .map((item) => ({
            bindingId: item.binding.id,
            agentId: item.binding.agentId,
            endpointId: item.endpoint.id,
            platform: item.endpoint.platform,
            label: item.endpoint.label,
            status: item.endpoint.status,
            lastError: item.endpoint.lastError,
            externalAppId: item.endpoint.externalAppId,
            externalActorName: item.endpoint.externalActorName,
            enabled: item.binding.enabled,
            modes: item.binding.modes,
            scope: item.binding.scope,
            outboundPolicy: item.binding.outboundPolicy,
            relayPolicy: item.binding.relayPolicy,
            triagePolicy: item.binding.triagePolicy,
            channelCount: item.channelCount,
            undigestedCount: item.undigestedCount,
            configLink: `keyline://agent/${item.binding.agentId}/config`,
          }));
        const platforms = ctx.callbacks.connectorCatalog?.().filter(p => !platformFilter || p.platform === platformFilter)
          .map(({platform,name,role,identities,supportsQrOnboarding,supportsGroups,configFields,secretFields,defaultPolicies,verifySendsMessage}) =>
            ({ platform,name,role,identities,supportsQrOnboarding,supportsGroups,configFields,
              secretFields:secretFields?.map(f => ({key:f.key, required:f.required})),defaultPolicies,verifySendsMessage }));
        return { connectors:list, ...(args.includePlatforms === true ? { platforms } : {}) };
      }

      case "connector_qr_begin": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能发起外部平台扫码接入。");
        }
        if (!ctx.callbacks.onConnectorQrBegin) {
          throw new Error("当前运行时未启用扫码接入回调。");
        }
        const qrInput = parseQrInput(args, ctx.callbacks.connectorCatalog?.());
        const { platform } = qrInput;
        const targetAgentId = typeof args.agentId === "string" && args.agentId.trim()
          ? args.agentId.trim()
          : grant.agentId;
        const targetAgent = ctx.store.workspace.resolveAgent(targetAgentId, grant.agent.orgId);
        const label = typeof args.label === "string" && args.label.trim() ? args.label.trim().slice(0, 80) : undefined;
        const {qrImageDataUrl, ...raw} = await ctx.callbacks.onConnectorQrBegin({...qrInput, agentId:targetAgent.id}) as {
          qrImageDataUrl?: string;
          sessionId: string;
          platform: typeof platform;
          verificationUri: string;
          userCode?: string;
          intervalSeconds?: number;
          expiresInSeconds?: number;
        };
        const expiresInSeconds = typeof raw?.expiresInSeconds === "number" && raw.expiresInSeconds > 0
          ? raw.expiresInSeconds
          : 300;
        const expiresAt = Date.now() + expiresInSeconds * 1000;
        const keylineCard: Record<string, unknown> = {
          type: "connector_qr",
          platform,
          sessionId: raw.sessionId,
          ...(qrImageDataUrl ? {sessionImage:true} : {verificationUri:raw.verificationUri}),
          agentId: targetAgent.id,
          agentName: targetAgent.name,
          ...qrCardFields(qrInput, targetAgent.name),
          expiresAt,
          ...(raw.userCode ? { userCode: raw.userCode } : {}),
          ...(label ? { label } : {}),
        };
        const cardSnippet = `\`\`\`keyline-card\n${JSON.stringify(keylineCard)}\n\`\`\``;
        return {
          ...raw,
          agentId: targetAgent.id,
          agentName: targetAgent.name,
          expiresAt,
          keylineCard,
          cardSnippet,
          instruction: "请直接将 cardSnippet 原样包含在给用户的回复中，Keyline 会在对话流中直接渲染高清二维码并自动轮询授权状态、完成后自动绑定并启动连接；切勿操作桌面界面或只输出纯文本链接。",
        };
      }

      case "connector_qr_poll": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能轮询扫码接入结果。");
        }
        if (!ctx.callbacks.onConnectorQrPoll) {
          throw new Error("当前运行时未启用扫码轮询回调。");
        }
        const sessionId = String(args.sessionId ?? "").trim();
        const agentId = String(args.agentId ?? "").trim();
        if (!sessionId || !agentId) throw new Error("请提供 sessionId 与 agentId。");
        const label = typeof args.label === "string" && args.label.trim() ? args.label.trim().slice(0, 80) : undefined;
        return ctx.callbacks.onConnectorQrPoll({ sessionId, agentId, ...(label ? { label } : {}) });
      }

      case "connector_upsert": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能创建或配置外部平台连接器。");
        }
        if (!ctx.callbacks.onConnectorUpsert) {
          throw new Error("当前运行时未启用连接器创建/更新回调。");
        }
        const bindingId = typeof args.bindingId === "string" ? args.bindingId.trim() : "";
        const existingBinding = bindingId ? ctx.store.connectors.getBinding(bindingId) : undefined;
        if (bindingId && !existingBinding) throw new Error("连接绑定已移除。");
        const agentId = String(args.agentId ?? existingBinding?.agentId ?? "").trim();
        if (!agentId || (existingBinding && existingBinding.agentId !== agentId)) throw new Error("请确认要配置的伙伴。");
        const targetAgent = ctx.store.workspace.resolveAgent(agentId, grant.agent.orgId);
        const existingEndpointId = String(args.endpointId ?? existingBinding?.endpointId ?? "").trim();
        const existingEndpoint = existingEndpointId ? ctx.store.connectors.getEndpoint(existingEndpointId) : undefined;
        if ((existingEndpointId && !existingEndpoint) || (existingBinding && existingBinding.endpointId !== existingEndpointId))
          throw new Error("账号不存在或与绑定不匹配。");
        const platform = String(args.platform ?? existingEndpoint?.platform ?? "").trim();
        if (!isValidConnectorPlatformId(platform) || (existingEndpoint && platform !== existingEndpoint.platform))
          throw new Error("请提供与账号匹配的平台注册标识。");
        const catalog = ctx.callbacks.connectorCatalog?.();
        const provider = catalog?.find(p => p.platform === platform);
        if (catalog && !provider) throw new Error("连接器未安装或已停用。");
        if (provider && usesProviderApi(provider) && provider.role === "account_bridge") throw new Error("请在连接设置中管理该账号。");
        const { modes, outboundPolicy, ...scopeDefaults } = provider?.defaultPolicies ?? {};
        const rawSecrets = args.secrets && typeof args.secrets === "object"
          ? (args.secrets as Record<string, unknown>)
          : undefined;
        const cleanSecrets: ConnectorSecretPayload = {};
        if (rawSecrets) {
          if (isExternalConnectorPlatform(platform)) {
            for (const [key, val] of Object.entries(rawSecrets)) {
              if (provider && !provider.secretFields?.some(f => f.key === key)) throw new Error("插件未声明此凭据字段。");
              if (/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(key) && typeof val === "string" && val.trim()) {
                cleanSecrets[key] = val.trim();
              }
            }
          } else {
            for (const key of allowedSecretKeysFor(platform, provider)) {
              const val = rawSecrets[key];
              if (typeof val === "string" && val.trim()) {
                cleanSecrets[key] = val.trim();
              }
            }
          }
        }
        const declared = declaredConfig(provider, args.config);
        const identity = provider?.identityField;
        const identityId = identity ? String(declared[identity] ?? cleanSecrets[identity] ?? "").trim() : "";
        if (identity && identityId) {
          if ((cleanSecrets[identity] && cleanSecrets[identity] !== identityId) ||
              (typeof args.externalAppId === "string" && args.externalAppId.trim() && args.externalAppId.trim() !== identityId)) {
            throw new Error("连接身份不一致，请核实账号。");
          }
          cleanSecrets[identity] = identityId;
          delete declared[identity];
        }
        const hasNewSecrets = Object.keys(cleanSecrets).length > 0;

        const derivedExternalAppId = (typeof args.externalAppId === "string" && args.externalAppId.trim())
          || identityId || externalAppId(platform, cleanSecrets)
          || existingEndpoint?.externalAppId
          || undefined;

        const extraConfig = args.config && typeof args.config === "object" && !Array.isArray(args.config)
          ? (args.config as Record<string, unknown>)
          : {};
        const nextConfig: NonNullable<PartnerConnectorUpsertInput["config"]> = {
          ...(existingEndpoint?.config ?? {}),
          ...(isExternalConnectorPlatform(platform) ? (provider ? declared : extraConfig)
            : { ...connectorConfig(args, cleanSecrets, platform), ...declared }),
        };

        const rawScope = args.scope && typeof args.scope === "object"
          ? (args.scope as Record<string, unknown>)
          : undefined;
        const mergedScope = {
          ...defaultConnectorScope(platform), ...scopeDefaults, ...existingBinding?.scope,
          ...(rawScope ?? {}),
        };

        const label = (typeof args.label === "string" && args.label.trim() ? args.label.trim().slice(0, 80) : undefined)
          || existingEndpoint?.label
          || `${targetAgent.name} · ${platformDisplayName(platform)}`;

        const saved = await ctx.callbacks.onConnectorUpsert({
          ...(existingEndpoint ? { endpointId: existingEndpoint.id } : {}),
          ...(existingBinding ? {bindingId:existingBinding.id} : {}),
          agentId: targetAgent.id,
          platform,
          identityKind: existingEndpoint?.identityKind ?? provider?.identities?.[0] ?? "bot",
          label,
          enabled: typeof args.enabled === "boolean" ? args.enabled : (existingBinding?.enabled ?? true),
          ...(derivedExternalAppId ? { externalAppId: derivedExternalAppId } : {}),
          config: nextConfig,
          ...(hasNewSecrets ? { secrets: cleanSecrets } : {}),
          modes: Array.isArray(args.modes)
            ? (args.modes.map(String) as PartnerConnectorUpsertInput["modes"])
            : (existingBinding?.modes ?? modes ?? ["interactive"]),
          scope: mergedScope,
          outboundPolicy: typeof args.outboundPolicy === "string"
            ? (args.outboundPolicy as PartnerConnectorUpsertInput["outboundPolicy"])
            : (existingBinding?.outboundPolicy ?? outboundPolicy ?? "require_approval"),
          ...(args.relayPolicy && typeof args.relayPolicy === "object"
            ? { relayPolicy: { ...(existingBinding?.relayPolicy ?? {}), ...(args.relayPolicy as Record<string, unknown>) } }
            : existingBinding?.relayPolicy ? { relayPolicy: existingBinding.relayPolicy } : {}),
          ...(args.triagePolicy && typeof args.triagePolicy === "object"
            ? { triagePolicy: { ...(existingBinding?.triagePolicy ?? {}), ...(args.triagePolicy as Record<string, unknown>) } }
            : existingBinding?.triagePolicy ? { triagePolicy: existingBinding.triagePolicy } : {}),
        });

        const configLink = `keyline://agent/${targetAgent.id}/config`;
        const cardSnippet = `\`\`\`keyline-card\n${JSON.stringify({
          type: "action",
          title: `查看「${targetAgent.name}」的${platformDisplayName(platform)}连接配置`,
          description: `连接状态：${saved.endpoint.status} · 可在伙伴设置中调整私聊/群聊权限与策略`,
          actionLabel: "打开配置",
          href: configLink,
        })}\n\`\`\``;
        return {
          bindingId: saved.binding.id,
          endpointId: saved.endpoint.id,
          agentId: saved.binding.agentId,
          agentName: targetAgent.name,
          platform: saved.endpoint.platform,
          label: saved.endpoint.label,
          status: saved.endpoint.status,
          hasSecret: Boolean(saved.endpoint.hasSecret),
          externalAppId: saved.endpoint.externalAppId,
          enabled: saved.binding.enabled,
          modes: saved.binding.modes,
          scope: saved.binding.scope,
          outboundPolicy: saved.binding.outboundPolicy,
          configLink,
          cardSnippet,
        };
      }

      case "connector_test": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能测试外部平台连接。");
        }
        if (!ctx.callbacks.onConnectorTest) {
          throw new Error("当前运行时未启用连接测试回调。");
        }
        const rawTestPlatform = typeof args.platform === "string" ? args.platform.trim() : "";
        const platform = rawTestPlatform && isValidConnectorPlatformId(rawTestPlatform)
          ? (rawTestPlatform as ConnectorPlatform)
          : undefined;
        const bindingId = typeof args.bindingId === "string" && args.bindingId.trim() ? args.bindingId.trim() : undefined;
        const endpointId = typeof args.endpointId === "string" && args.endpointId.trim() ? args.endpointId.trim() : undefined;
        if (!bindingId && !endpointId && !platform) {
          throw new Error("请提供 bindingId、endpointId 或 platform。");
        }
        const secrets = args.secrets && typeof args.secrets === "object"
          ? (args.secrets as ConnectorSecretPayload)
          : undefined;
        const rawConfig = args.config && typeof args.config === "object" && !Array.isArray(args.config)
          ? (args.config as Record<string, unknown>)
          : undefined;
        if (grant.agent.executionSafetyMode === "readonly") throw new Error("只读模式下不能发起连接测试。");
        const catalog = ctx.callbacks.connectorCatalog?.();
        const binding = bindingId && catalog ? ctx.store.connectors.getBinding(bindingId) : undefined;
        const id = binding?.endpointId ?? endpointId;
        const endpoint = id && catalog ? ctx.store.connectors.getEndpoint(id) : undefined;
        const provider = catalog?.find(p => p.platform === (endpoint?.platform ?? platform));
        if (catalog && (!provider || (bindingId && !binding) || (id && !endpoint) ||
          (endpointId && endpointId !== id) || (platform && provider.platform !== platform))) throw new Error("连接目标已失效，请重新选择。");
        if (provider && !usesProviderApi(provider)) {
          declaredConfig(provider,rawConfig);
          if (Object.keys(secrets ?? {}).some(k => !provider.secretFields?.some(f => f.key === k))) throw new Error("插件未声明此凭据字段。");
        }
        const flatConfig = connectorConfig(args, {}, provider?.platform ?? platform);
        const testInput = {
          ...(bindingId ? { bindingId } : {}),
          ...(endpointId ? { endpointId } : {}),
          ...(platform ? { platform } : {}),
          ...(rawConfig || Object.keys(flatConfig).length ? { config: { ...rawConfig, ...flatConfig } } : {}),
          ...(typeof args.externalAppId === "string" && args.externalAppId.trim() ? { externalAppId: args.externalAppId.trim() } : {}),
          ...(secrets ? { secrets } : {}),
        };
        if (!provider?.verifySendsMessage) return ctx.callbacks.onConnectorTest(testInput);
        if (endpoint && (!endpoint.enabled || (binding && !binding.enabled))) throw new Error("连接或绑定已停用，不能试发。");
        // Never label a temporary destination with the saved account's name.
        if (endpoint && (testInput.config || secrets || testInput.externalAppId)) {
          throw new Error("试发已保存的账号时不能临时替换目标，请先保存配置或单独测试新连接。");
        }
        const preview = await ctx.callbacks.previewConnectorTest?.(testInput);
        const recipient = preview?.target ?? endpoint?.label ?? provider.name;
        const decision = await ctx.callbacks.requestApproval({
          channelId:grant.channelId,taskId:grant.taskId,runId:grant.runId,agentId:grant.agentId,
          actionKind:"external_send", title:`确认向 ${recipient} 发送连接测试消息`,
          ...(preview ? {summary:preview.summary} : {}),
          detail:{toolName:name, platform:provider.platform, endpointId:id, target:recipient},
        });
        if (decision !== "approved") throw new Error("已取消试发。");
        if ((endpoint && ctx.store.connectors.getEndpoint(endpoint.id)?.updatedAt !== endpoint.updatedAt) ||
            (binding && ctx.store.connectors.getBinding(binding.id)?.updatedAt !== binding.updatedAt))
          throw new Error("连接已变更，请重新确认试发。");
        return ctx.callbacks.onConnectorTest({...testInput, verificationKey:preview?.verificationKey});
      }

      case "connector_delete": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能移除外部平台连接。");
        }
        if (!ctx.callbacks.onConnectorDelete) {
          throw new Error("当前运行时未启用连接删除回调。");
        }
        const bindingId = String(args.bindingId ?? "").trim();
        if (!bindingId) throw new Error("请提供 bindingId。");
        const result = await ctx.callbacks.onConnectorDelete(bindingId);
        return { ...result, bindingId };
      }

      case "connector_update_binding": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能更新外部平台连接配置。");
        }
        if (!ctx.callbacks.onConnectorUpdateBinding) {
          throw new Error("当前运行时未启用连接配置更新回调。");
        }
        const bindingId = String(args.bindingId ?? "").trim();
        if (!bindingId) throw new Error("请提供 bindingId。");
        return ctx.callbacks.onConnectorUpdateBinding({
          bindingId,
          ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
          ...(Array.isArray(args.modes) ? { modes: args.modes.map(String) } : {}),
          ...(args.scope && typeof args.scope === "object" ? { scope: args.scope as Record<string, unknown> } : {}),
          ...(typeof args.outboundPolicy === "string" ? { outboundPolicy: args.outboundPolicy } : {}),
          ...(args.relayPolicy && typeof args.relayPolicy === "object" ? { relayPolicy: args.relayPolicy as Record<string, unknown> } : {}),
          ...(args.triagePolicy && typeof args.triagePolicy === "object" ? { triagePolicy: args.triagePolicy as Record<string, unknown> } : {}),
        });
      }

      case "connector_list_chats": {
        if (!grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能诊断外部平台会话与事件。");
        }
        const agentId = String(args.agentId ?? "").trim();
        if (!agentId) throw new Error("请提供 agentId。");
        if (args.refresh !== false && ctx.callbacks.onConnectorSyncChats) {
          await ctx.callbacks.onConnectorSyncChats({ agentId }).catch(() => undefined);
        }
        const platform = connectorLinkPlatform(args.platform);
        if (args.platform && !platform) throw new Error("无效的连接平台。");
        const links = ctx.store.connectors.listChannelLinksForAgent(agentId, platform);
        const bindings = ctx.store.connectors.listBindingsForAgent(agentId)
          .filter(b => !platform || ctx.store.connectors.getEndpoint(b.endpointId)?.platform === platform);
        const limit = typeof args.limit === "number" ? Math.max(1, Math.min(30, Math.floor(args.limit))) : 15;
        const recentEvents = args.includeRecentEvents === false
          ? []
          : bindings.flatMap((b) =>
              ctx.store.connectors.listEvents({ endpointId: b.endpointId, limit }).map((ev) => ({
                id: ev.id,
                endpointId: ev.endpointId,
                sourceKind: ev.sourceKind,
                senderName: ev.senderName,
                textPreview: ev.text.slice(0, 180),
                triageLevel: ev.triageLevel,
                handledAt: ev.handledAt ?? null,
                createdAt: ev.createdAt,
              })),
            ).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
        return {
          chats: links.map((l) => ({
            channelId: l.channelId,
            endpointId: l.endpointId,
            platform: l.platform,
            externalChatId: l.externalChatId,
            externalThreadId: l.externalThreadId,
            sourceKind: l.sourceKind,
            trustScope: l.trustScope,
            externalTitle: l.externalTitle,
            lastMessageAt: l.lastMessageAt,
          })),
          recentEvents,
        };
      }

      case "action_stage": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可暂存待确认动作。");
        }
        if (bundledLegacyProviders.some(p =>
          p.stagedActions.includes(String(args.actionType)) && legacyActionDisabled(ctx, grant, p))) {
          throw new Error("此操作已由插件管理，请使用已授权的插件工具。");
        }
        if (!isStagedActionType(args.actionType)) {
          throw new Error(`不支持的动作类型：${String(args.actionType)}`);
        }
        const title = String(args.title ?? "").trim();
        const params = args.params && typeof args.params === "object" && !Array.isArray(args.params)
          ? (args.params as Record<string, unknown>)
          : {};
        if (!title) throw new Error("请提供暂存动作标题（title）。");
        const linked = grant.rootTaskId
          ? ctx.store.signalFlows.findEntityByLinkedTarget("matter", grant.rootTaskId)
          : undefined;
        const staged = ctx.store.stagedActions.create({
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          ...(grant.rootTaskId ? { matterId: grant.rootTaskId } : {}),
          ...(linked?.flowId ? { flowId: linked.flowId } : {}),
          ...(linked ? { signalSourceId: linked.sourceId, signalEntityKey: linked.entityKey } : {}),
          agentId: grant.agentId,
          actionType: args.actionType,
          title,
          ...(typeof args.summary === "string" && args.summary.trim() ? { summary: args.summary.trim() } : {}),
          params,
          ...(typeof args.originUrl === "string" && args.originUrl.trim()
            ? { originUrl: args.originUrl.trim() }
            : (linked?.sourceUrl ? { originUrl: linked.sourceUrl } : {})),
          ...(typeof args.selected === "boolean" ? { selected: args.selected } : {}),
        });
        ctx.callbacks.onStagedActionsChanged?.();
        return {
          staged: true,
          action: staged,
          message: `已将「${staged.title}」加入待确认动作清单（无需停下等待，可继续完成其余步骤并交付）。`,
        };
      }

      case "action_stage_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查看待确认动作清单。");
        }
        const includeCompleted = args.includeCompleted === true;
        return ctx.store.stagedActions.list({
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          ...(grant.rootTaskId ? { matterId: grant.rootTaskId } : {}),
          ...(includeCompleted ? {} : { status: ["staged", "failed"] }),
          limit: 50,
        });
      }

      case "action_stage_cancel": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可取消暂存动作。");
        }
        const actionId = String(args.actionId ?? "").trim();
        if (!actionId) throw new Error("请提供 actionId。");
        const cancelled = ctx.store.stagedActions.cancel(actionId);
        ctx.callbacks.onStagedActionsChanged?.();
        return { cancelled: Boolean(cancelled), action: cancelled ?? null };
      }

      case "signal_flow_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查看连线流规则。");
        }
        return ctx.store.signalFlows.listFlows({
          pluginOrgId: grant.agent.orgId ?? null,
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          ...(args.enabledOnly === true ? { enabledOnly: true } : {}),
        });
      }

      case "signal_flow_request_repository_maintenance":
      case "signal_flow_request_repository_rebaseline": {
        if ((grant.externalTrustScope ?? "owner") !== "owner" || grant.agent.executionSafetyMode === "readonly" ||
          grant.externalLink || grant.piHostMode === "automation" || grant.piHostMode === "external") {
          throw new Error("仅本机主人会话中的可写伙伴可发起仓库维护审批。");
        }
        ctx.assertActiveGrant(grant);
        const request = name === "signal_flow_request_repository_rebaseline"
          ? ctx.callbacks.requestRepositoryRebaselineApproval
          : ctx.callbacks.requestRepositoryMaintenanceApproval;
        if (!request) {
          throw new Error("当前运行时不支持本机仓库维护审批。");
        }
        return request(grant, args);
      }

      case "signal_flow_upsert": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可创建或更新连线流规则。");
        }
        const title = String(args.title ?? "").trim();
        const rawTriggers = Array.isArray(args.triggers)
          ? (args.triggers as SignalFlowRuleInput["triggers"])
          : undefined;
        const primarySource = (args.source && typeof args.source === "object"
          ? args.source
          : rawTriggers?.[0]?.source) as SignalFlowRuleInput["source"] | undefined;
        if (!title || !primarySource || typeof primarySource !== "object" || !args.target || typeof args.target !== "object") {
          throw new Error("创建连线流需要 title、source（或 triggers）和 target。");
        }
        const save = () => ctx.store.signalFlows.upsertFlow({
          ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
          ...(grant.agent.orgId ? { orgId: grant.agent.orgId } : {}),
          ...(typeof args.projectId === "string" && args.projectId.trim() ? { projectId: args.projectId.trim() } : {}),
          title,
          ...(typeof args.description === "string" ? { description: args.description } : {}),
          ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
          source: primarySource,
          ...(rawTriggers ? { triggers: rawTriggers } : {}),
          ...(args.filter && typeof args.filter === "object" ? { filter: args.filter as SignalFlowRuleInput["filter"] } : {}),
          ...(args.governor && typeof args.governor === "object" ? { governor: args.governor as SignalFlowRuleInput["governor"] } : {}),
          target: args.target as SignalFlowRuleInput["target"],
          ...(args.effectPolicy && typeof args.effectPolicy === "object" ? { effectPolicy: args.effectPolicy as SignalFlowRuleInput["effectPolicy"] } : {}),
        });
        const saved=ctx.callbacks.editTrigger?.("signal_flow",typeof args.id==="string"?args.id.trim():undefined,save) ?? save();
        ctx.callbacks.onSignalFlowsChanged?.();
        return saved;
      }

      case "signal_flow_manage": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可管理连线流规则。");
        }
        const id = String(args.id ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!id) throw new Error("缺少连线流 ID。");
        ctx.store.signalFlows.assertPluginFlowScope(id, grant.agent.orgId ?? null);
        if (action === "delete") {
          const out = ctx.store.signalFlows.deleteFlow(id);
          ctx.callbacks.onSignalFlowsChanged?.();
          return out;
        }
        if (action === "enable") {
          const out = ctx.store.signalFlows.setFlowEnabled(id, true);
          ctx.callbacks.onSignalFlowsChanged?.();
          return out;
        }
        if (action === "disable") {
          const out = ctx.store.signalFlows.setFlowEnabled(id, false);
          ctx.callbacks.onSignalFlowsChanged?.();
          return out;
        }
        if (action === "poll_now") {
          if (!ctx.callbacks.onSignalFlowPollNow) throw new Error("当前运行时不支持手动轮询连线流。");
          return ctx.callbacks.onSignalFlowPollNow(id);
        }
        throw new Error("不支持的动作（仅支持 enable / disable / delete / poll_now）。");
      }

      case "signal_flow_dry_run": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可试跑连线流。");
        }
        if (!ctx.callbacks.onSignalFlowDryRun) {
          throw new Error("当前运行时不支持连线流试跑预览。");
        }
        if (typeof args.flowId === "string") {
          ctx.store.signalFlows.assertPluginFlowScope(args.flowId.trim(), grant.agent.orgId ?? null);
        }
        return ctx.callbacks.onSignalFlowDryRun({
          ...(typeof args.flowId === "string" && args.flowId.trim() ? { flowId: args.flowId.trim() } : {}),
          ...(args.flow && typeof args.flow === "object" ? { flow: args.flow as Record<string, unknown> } : {}),
          ...(typeof args.limit === "number" ? { limit: Math.floor(args.limit) } : {}),
        });
      }

      case "signal_flow_entities": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可管理连线流实体账本。");
        }
        const action = String(args.action ?? "list").trim();
        if (action === "ignore") {
          const sourceId = String(args.sourceId ?? "").trim();
          const entityKey = String(args.entityKey ?? "").trim();
          if (!sourceId || !entityKey) throw new Error("需要提供 sourceId 和 entityKey。");
          ctx.store.signalFlows.assertPluginEntityScope(sourceId, entityKey, grant.agent.orgId ?? null);
          return { ok: true, entity: ctx.store.signalFlows.setEntityStatus(sourceId, entityKey, "ignored") ?? null };
        }
        if (action === "reset") {
          const sourceId = String(args.sourceId ?? "").trim();
          const entityKey = String(args.entityKey ?? "").trim();
          if (!sourceId || !entityKey) throw new Error("需要提供 sourceId 和 entityKey。");
          ctx.store.signalFlows.assertPluginEntityScope(sourceId, entityKey, grant.agent.orgId ?? null);
          return { reset: ctx.store.signalFlows.resetEntityState(sourceId, entityKey) };
        }
        return ctx.store.signalFlows.listEntityStates({
          pluginOrgId: grant.agent.orgId ?? null,
          ...(typeof args.flowId === "string" && args.flowId.trim() ? { flowId: args.flowId.trim() } : {}),
          ...(typeof args.sourceId === "string" && args.sourceId.trim() ? { sourceId: args.sourceId.trim() } : {}),
          ...(typeof args.limit === "number" ? { limit: Math.floor(args.limit) } : {}),
        });
      }

      case "web_watcher_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可查看网页监控规则。");
        }
        return ctx.store.webWatchers.list(grant.agent.orgId);
      }

      case "web_watcher_upsert": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可创建或修改网页监控规则。");
        }
        const title = String(args.title ?? "").trim();
        const url = String(args.url ?? "").trim();
        if (!title || !url) throw new Error("请提供监控标题 title 与网址 url。");
        return ctx.store.webWatchers.upsert({
          id: typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined,
          orgId: grant.agent.orgId,
          title,
          url,
          selector: typeof args.selector === "string" ? args.selector : undefined,
          extractMode: args.extractMode === "html" || args.extractMode === "links" || args.extractMode === "json"
            ? args.extractMode
            : "text",
          intervalMinutes: typeof args.intervalMinutes === "number" ? args.intervalMinutes : undefined,
          promptTemplate: typeof args.promptTemplate === "string" ? args.promptTemplate : undefined,
          targetAgentId: grant.agentId,
          channelId: grant.channelId,
        });
      }

      case "web_watcher_manage": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可管理网页监控规则。");
        }
        const id = String(args.id ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!id) throw new Error("缺少网页监控 ID。");
        if (action === "delete") return ctx.store.webWatchers.delete(id);
        if (action === "enable") return ctx.store.webWatchers.setEnabled(id, true);
        if (action === "disable") return ctx.store.webWatchers.setEnabled(id, false);
        throw new Error("不支持的动作（仅支持 enable / disable / delete）。");
      }

      case "apple_calendar_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可读取本机 Apple 日历。");
        }
        return listAppleCalendarEvents({
          daysAhead: typeof args.daysAhead === "number" ? args.daysAhead : 7,
          calendarName: typeof args.calendarName === "string" ? args.calendarName : undefined,
          limit: typeof args.limit === "number" ? args.limit : 30,
        });
      }

      case "apple_calendar_create": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可创建本机 Apple 日历事件。");
        }
        return createAppleCalendarEvent({
          calendarName: typeof args.calendarName === "string" ? args.calendarName : undefined,
          summary: String(args.summary ?? ""),
          startIso: String(args.startIso ?? ""),
          endIso: String(args.endIso ?? ""),
          location: typeof args.location === "string" ? args.location : undefined,
          notes: typeof args.notes === "string" ? args.notes : undefined,
        });
      }

      case "apple_reminders_list": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可读取本机 Apple 提醒事项。");
        }
        return listAppleReminders({
          listName: typeof args.listName === "string" ? args.listName : undefined,
          includeCompleted: args.includeCompleted === true,
          limit: typeof args.limit === "number" ? args.limit : 30,
        });
      }

      case "apple_reminders_create": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可创建本机 Apple 提醒事项。");
        }
        return createAppleReminder({
          listName: typeof args.listName === "string" ? args.listName : undefined,
          name: String(args.name ?? ""),
          body: typeof args.body === "string" ? args.body : undefined,
          dueIso: typeof args.dueIso === "string" ? args.dueIso : undefined,
        });
      }

      case "apple_mail_search": {
        if ((grant.externalTrustScope ?? "owner") !== "owner") {
          throw new Error("仅主人会话可检索本机 Apple 邮件。");
        }
        return searchAppleMail({
          query: typeof args.query === "string" ? args.query : undefined,
          unreadOnly: args.unreadOnly === true,
          limit: typeof args.limit === "number" ? args.limit : 20,
        });
      }

    default:
      return UNHANDLED_MCP_TOOL;
  }
}
