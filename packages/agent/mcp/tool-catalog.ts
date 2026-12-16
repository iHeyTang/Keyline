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
  MICRO_TOOL_ALLOWED_PERMISSIONS,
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
  type KltoolImportPreview, type MatterDocumentFormat, type MatterDocumentKind, type MatterDocumentStatus,
  type McpServerTransport, type PartnerCapabilityKey, type QuickActionAcceptsInput, type QuickActionKind, type QuickActionRunMode,
  type QuickActionTransform, type RelayRuntimeContext, type ReviewVerdict, type ScheduleWorkflowMode,
  type SecretInputFieldSpec, type SecretInputTarget,
  type TaskScheduleCadence, type ToolDefinition, type ToolRegistryRecord, type ToolScopeMode,
} from "../protocol.ts";
import type { ControlledBrowserManager } from "../browser/browser-manager.ts";
import type { BrowserNavigateAction, BrowserScrollDirection } from "../browser/types.ts";
import type { SameGroupPeerInfo } from "../connectors/connector-manager.ts";
import { platformDisplayName } from "../connectors/outbound-renderer.ts";
import type {
  ConnectorPlatform,
  ConnectorSecretPayload,
  ConnectorVerifyResult,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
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
  annotateKeylineMcpTool,
  type McpRunGrant,
  type McpToolContext,
  type McpToolDescriptor,
} from "./types.ts";

export function buildMcpToolsForGrant(grant: McpRunGrant, ctx: McpToolContext): McpToolDescriptor[] {
    const policy = grant.agent.mcpPolicy;
    const tools: McpToolDescriptor[] = [];

    if (policy.team) {
      tools.push(
        {
          name: "team_list_agents",
          description: "List agents in the current channel/team with their roleTitle, specialties, bound skills, external MCP servers, IM connectors, runtimeProviderId, model override, fallbackRuntimeProviderIds, runtime health/rate-limit status, and active load.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          name: "team_create_task",
          description: "Create a collaborative task in this channel, assign an agent and optional reviewer, and declare upstream dependencies.",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string" },
              text: { type: "string" },
              assigneeAgentId: { type: "string" },
              reviewerAgentId: { type: "string" },
              dependsOnTaskIds: { type: "array", items: { type: "string" } },
              workspaceMode: { type: "string", enum: ["shared", "isolated_dir", "git_worktree"] },
              priority: { type: "integer" },
            },
            required: ["title", "text"],
            additionalProperties: false,
          },
        },
        {
          name: "team_get_task",
          description: "Get task status, dependencies, review history, and result artifacts.",
          inputSchema: {
            type: "object",
            properties: { taskId: { type: "string" } },
            required: ["taskId"],
            additionalProperties: false,
          },
        },
        {
          name: "team_send_mail",
          description: "Send an asynchronous message (question, answer, handoff, delegate, status) to another agent or broadcast in the channel.",
          inputSchema: {
            type: "object",
            properties: {
              toAgentId: { type: "string" },
              taskId: { type: "string" },
              kind: { type: "string", enum: ["delegate", "question", "answer", "handoff", "review_request", "status"] },
              subject: { type: "string" },
              body: { type: "string" },
              artifactIds: { type: "array", items: { type: "string" } },
              hopCount: { type: "integer" },
              autoWake: { type: "boolean" },
            },
            required: ["kind", "subject", "body"],
            additionalProperties: false,
          },
        },
        {
          name: "team_read_mail",
          description: "Read mailbox messages addressed to this agent in the current channel.",
          inputSchema: {
            type: "object",
            properties: {
              unreadOnly: { type: "boolean" },
              markRead: { type: "boolean" },
              limit: { type: "integer" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "team_handoff",
          description: [
            "Pass the turn in the current Matter group chat to a teammate (default autoWake: true inside a Matter) so they immediately join and handle their part under their own identity. Handover chains (A → B → C) are passed automatically so any receiving teammate can autonomously decide to finish and reply directly to the user, hand onward to another teammate, or hand back to an earlier teammate.",
            "Harness context policy (`contextMode`): cross-member handoffs default to `'clean'` (clean scoped context containing only the task objective, shared docs/workspace, public group summary, and your handoff brief — never leaking another agent's noisy reasoning); returning to a teammate who already has an active session in this task defaults to `'continue'` (resuming only their own session). Set `contextMode: 'clean'` explicitly whenever you want a fresh, unbiased take on any problem (code check, second opinion, alternative diagnosis, etc.).",
            "By default leave `returnToAgentId` UNSET so the receiving teammate is free to deliver directly to the user or hand onward to another teammate; only pass `returnToAgentId` when you have unfinished local follow-up work that must return to you immediately after an atomic sub-step. Bounded by internal wave guardrails; after calling with autoWake=true, briefly note who is taking over and finish your turn immediately.",
          ].join(" "),
          inputSchema: {
            type: "object",
            properties: {
              toAgentId: { type: "string", description: "Target teammate agentId from the available roster." },
              taskId: { type: "string" },
              rootTaskId: { type: "string" },
              subject: { type: "string", description: "Concise subject describing this handoff." },
              summary: { type: "string", description: "Concrete context, artifacts/paths/IDs, findings, or issue list the target teammate needs." },
              nextAction: { type: "string", description: "Explicit expected action or acceptance criteria for the target teammate." },
              contextMode: {
                type: "string",
                enum: ["clean", "continue"],
                description: "Harness context mode: 'clean' starts a fresh isolated context (default for new cross-member handoffs and fresh-eyes checks); 'continue' resumes only the target teammate's own prior session in this task.",
              },
              intent: {
                type: "string",
                enum: ["collaborate", "review", "revision", "report_back"],
                description: "Optional semantic hint (collaborate, review, revision, or report_back).",
              },
              freshContext: {
                type: "boolean",
                description: "Legacy alias for contextMode ('true' -> 'clean', 'false' -> 'continue').",
              },
              returnToAgentId: {
                type: "string",
                description: "Rarely needed: leave unset by default so the receiving teammate can freely deliver to the user or pass to another teammate. Only set when you have unfinished local follow-up work that requires automatic return after an atomic sub-step.",
              },
              artifactIds: { type: "array", items: { type: "string" } },
              autoWake: {
                type: "boolean",
                description: "Immediately wake the target teammate in the Matter thread (defaults to true inside a Matter).",
              },
            },
            required: ["toAgentId", "subject", "summary"],
            additionalProperties: false,
          },
        },
        {
          name: "team_plan_subtasks",
          description: "Split the current Matter into ordered/parallel subtasks with explicit DAG dependencies (dependsOnKeys) and collaborator assignments.",
          inputSchema: {
            type: "object",
            properties: {
              rootTaskId: { type: "string" },
              bossSummary: { type: "string" },
              steps: {
                type: "array",
                minItems: 1,
                maxItems: 16,
                items: {
                  type: "object",
                  properties: {
                    key: { type: "string" },
                    title: { type: "string" },
                    text: { type: "string" },
                    assigneeAgentId: { type: "string" },
                    reviewerAgentId: { type: "string" },
                    dependsOnKeys: { type: "array", items: { type: "string" } },
                    priority: { type: "integer" },
                  },
                  required: ["key", "title", "text"],
                  additionalProperties: false,
                },
              },
            },
            required: ["steps"],
            additionalProperties: false,
          },
        },
        {
          name: "team_retry_subtask",
          description: "Owner recovery tool: retry a blocked or failed subtask with improved instructions, or reassign it to another specialist.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              feedback: { type: "string" },
              reassignToAgentId: { type: "string" },
              bossSummary: { type: "string" },
            },
            required: ["taskId", "feedback"],
            additionalProperties: false,
          },
        },
        {
          name: "team_skip_subtask",
          description: "Owner recovery/cleanup tool: mark a non-running failed, interrupted, stopped, or obsolete subtask as skipped/closed (e.g. when superseded by a newer subtask or handled directly by the Lead Owner), unblocking any downstream DAG dependencies.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              reason: { type: "string" },
            },
            required: ["taskId", "reason"],
            additionalProperties: false,
          },
        },
      );
      if (grant.role === "reviewer" || grant.role === "leader") {
        tools.push({
          name: "team_submit_review",
          description: "Submit a formal review verdict (approved, changes_requested, or escalated) for a task under review.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              verdict: { type: "string", enum: ["approved", "changes_requested", "escalated"] },
              summary: { type: "string" },
              issues: { type: "array", items: { type: "string" } },
            },
            required: ["taskId", "verdict", "summary"],
            additionalProperties: false,
          },
        });
      }
    }

    if (policy.team || grant.rootTaskId) {
      tools.push({
        name: "team_escalate_to_boss",
        description: "Escalate a blocked Matter or major irreversible trade-off to the Boss with 1 clean structured Decision Card. Follow the upward-management hierarchy: prefer `questionKind='judgment'` (Yes/No on 1 clear recommendation), then `questionKind='choice'` (2-3 crisp options with 1 `recommended: true`), and rarely `'input'`. Include `preferenceKey` & option `preferenceRule` when reusable so the Boss can tick '记住此偏好' once. IMPORTANT: After calling this tool, briefly summarize what needs confirmation and FINISH your turn immediately — Keyline will automatically wake you once the Boss clicks.",
        inputSchema: {
          type: "object",
          properties: {
            rootTaskId: { type: "string" },
            taskId: { type: "string" },
            title: { type: "string", description: "Concise decision headline (<= 60 chars)." },
            summary: { type: "string", description: "Brief context and why human sign-off is needed." },
            questionKind: {
              type: "string",
              enum: ["judgment", "choice", "input"],
              description: "Prefer 'judgment' (Yes/No on your recommended plan), then 'choice' (2-3 options with 1 recommended), rarely 'input'.",
            },
            recommendation: {
              type: "string",
              description: "1 crisp sentence stating your recommended option and why.",
            },
            reversibility: {
              type: "string",
              enum: ["two_way", "one_way"],
              description: "Whether the action is reversible ('two_way') or irreversible/high-impact ('one_way').",
            },
            preferenceKey: {
              type: "string",
              description: "Optional stable snake_case memory key (e.g. 'pref_pr_split_style') if this choice can be remembered for future tasks.",
            },
            attempted: { type: "array", items: { type: "string" } },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string", description: "Concise button text (<= 14 chars; put longer explanation in description)." },
                  description: { type: "string", description: "1-line trade-off or impact note shown visibly on the card." },
                  tone: { type: "string", enum: ["primary", "default", "destructive"] },
                  recommended: { type: "boolean", description: "Set true on the single option you recommend." },
                  preferenceRule: { type: "string", description: "Optional durable rule sentence saved to memory if the Boss selects '记住此偏好'." },
                },
                required: ["id", "label"],
                additionalProperties: false,
              },
            },
          },
          required: ["title", "summary"],
          additionalProperties: false,
        },
      });
    }

    if (!grant.rootTaskId && (grant.externalTrustScope ?? "owner") === "owner") {
      tools.push({
        name: "boss_ask_decision",
        description: "Pop 1 lightweight structured Decision Card (prefer Judgment Yes/No, then Choice with 1 recommended option) directly above the user's chat composer when you truly encounter an irreversible action or real trade-off that cannot be resolved from files/memory. Blocks until the user clicks an option and returns their choice immediately in this turn—await it directly without a short yield_time_ms or 1s polling loop. Do NOT use for trivial Q&A or reversible small defaults (just proceed with sensible defaults and state your assumption in 1 sentence).",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Concise decision headline (<= 60 chars)." },
            summary: { type: "string", description: "Short context explaining the decision point." },
            questionKind: {
              type: "string",
              enum: ["judgment", "choice", "input"],
              description: "Prefer 'judgment' (Yes/No), then 'choice' (2-3 options with 1 recommended).",
            },
            recommendation: {
              type: "string",
              description: "1 crisp sentence explaining which option you recommend and why.",
            },
            reversibility: {
              type: "string",
              enum: ["two_way", "one_way"],
            },
            preferenceKey: {
              type: "string",
              description: "Optional snake_case key if the user's choice is a reusable preference.",
            },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string", description: "Concise button text (<= 14 chars; put longer explanation in description)." },
                  description: { type: "string" },
                  tone: { type: "string", enum: ["primary", "default", "destructive"] },
                  recommended: { type: "boolean" },
                  preferenceRule: { type: "string" },
                },
                required: ["id", "label"],
                additionalProperties: false,
              },
            },
          },
          required: ["title", "summary"],
          additionalProperties: false,
        },
      });
    }

    if ((grant.externalTrustScope ?? "owner") === "owner") {
      tools.push({
        name: "independent_verify",
        description: [
          "Invite an independent reviewer into a fresh, unpolluted context (WITHOUT inheriting the author's prior conversation history) to objectively review/audit any deliverable (proposal, document, report, research, email, data, code, or MR).",
          "Inside a Matter (task), this is NON-BLOCKING by default: it immediately dispatches a visible group-chat review turn so the reviewer partner joins the task stream under their own avatar & name, executes with their own tools/capabilities, and posts their full findings directly to the user and team (no 3-minute timeout, no black-box middleman). After calling it inside a Matter, briefly inform the user who was invited and finish your turn immediately.",
          "Prefer choosing an appropriate peer partner via `reviewerAgentId` whenever another partner in the workspace can provide an independent perspective; if omitted inside a Matter, Keyline automatically selects the best available peer partner (or falls back to a clean-context pass of the current partner when solo).",
          "Outside a Matter (direct foreground chat) or when `synchronous: true`, it runs synchronously in a blank session and returns the objective report directly.",
        ].join(" "),
        inputSchema: {
          type: "object",
          properties: {
            objective: {
              type: "string",
              description: "Factual statement of the original user goal, requirements, or acceptance criteria to check against (omit prior conversation excuses or self-justifications).",
            },
            deliverable: {
              type: "string",
              description: "The concrete output/draft/summary to verify (optional when verifying via `documentIds` or `targetPaths`).",
            },
            focusPoints: {
              type: "string",
              description: "Optional specific checks requested by the user (e.g. logical gaps, factual consistency, missing requirements, tone/clarity, risks).",
            },
            targetPaths: {
              type: "array",
              items: { type: "string" },
              description: "Optional workspace file or directory paths for the reviewer to inspect directly.",
            },
            documentIds: {
              type: "array",
              items: { type: "string" },
              description: "Optional Matter document IDs (from `matter_doc_list`) to load and verify.",
            },
            reviewerAgentId: {
              type: "string",
              description: "Optional partner ID to invite as the independent reviewer (strongly recommended to pick a peer specialist when available; inside a Matter, Keyline auto-selects a suitable peer if omitted).",
            },
            reviewerProviderId: {
              type: "string",
              description: "Optional runtime provider ID (from `runtime_list_providers`) to execute the verification (defaults to the chosen partner's engine).",
            },
            returnToAgentId: {
              type: "string",
              description: "Optional agentId that should automatically receive control back once the reviewer finishes without handing off further (e.g. pass your own agentId if you want to produce the final delivery after approval).",
            },
            readOnly: {
              type: "boolean",
              description: "Optional strict read-only sandbox flag. Leave unset/false in Matters so the reviewer retains normal inspection commands & MCP tools while following non-destructive review discipline; set true only if you explicitly want a hard read-only sandbox.",
            },
            synchronous: {
              type: "boolean",
              description: "Optional: set true only if you explicitly need to block and await the report inline instead of inviting the reviewer to speak directly in the task thread.",
            },
          },
          required: ["objective"],
          additionalProperties: false,
        },
      });
      tools.push({
        name: "boss_request_secret",
        description: [
          "Pop Keyline's native password-masked Blind Secret Input card directly above the user's composer so the user can enter a confidential token, API key, password, or credential WITHOUT exposing it in chat history or LLM context.",
          "Keyline automatically posts your `summary` (and optional `actionUrl`) as a readable Markdown guidance message in the conversation/task thread with clickable links and copyable text, while keeping the bottom blind-input card focused cleanly on the password fields.",
          "Keyline's Rust desktop host writes persistent targets directly to the OS credential store (macOS Keychain / Windows Credential Manager) or writes one-time secrets (`ephemeral_secret`) to per-user 0600 temporary files that auto-wipe and delete on expiry/completion/exit. Zero plaintext bytes ever enter the model context, SQLite, or logs.",
          "ALWAYS call this tool whenever the user needs to enter a secret. NEVER open Terminal.app, NEVER create .command/shell/osascript/swift prompt scripts, NEVER run interactive `security add-generic-password`, NEVER tell the user to manually open Keychain Access, and NEVER ask them to paste secrets in chat.",
          "Supports 5 targets: `ephemeral_secret` (PREFERRED for one-time or temporary secrets such as unlocking an existing signing keychain, one-time release/certificate passwords, or temporary OTPs — NEVER abuse `keychain_generic` with synthetic temporary service names for one-time passwords; read the returned `secretFiles[fieldId]` inline inside your command e.g. `$(cat ...)` and NEVER print its contents to stdout/stderr), `tool_secret` (preferred for persistent Keyline micro-tool secrets with `secrets` permission reading `ctx.secrets`), `keychain_generic` (ONLY for persistent credentials intentionally saved to a named OS Keychain / Credential Manager service + account for legacy tools/CLIs), `mcp_secret` (external MCP server env/header secrets), and `connector_secret` (connector credentials).",
          "This call blocks until the user finishes typing and submits the card—await it directly without a short yield_time_ms or 1s polling loop.",
        ].join(" "),
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Concise headline (<= 60 chars), e.g. '配置 Mofli 官网下载统计令牌' or '解锁旧 Bowong 签名钥匙串'." },
            summary: { type: "string", description: "Clear operational guide (posted into the conversation/task thread as Markdown) explaining what this secret is for, which permissions/scopes to select, and where to create or copy it (use full https:// URLs when referencing web pages)." },
            actionUrl: { type: "string", description: "Optional HTTPS URL where the user creates or copies the token/secret (e.g. 'https://github.com/settings/personal-access-tokens/new'). Surfaced as a clickable link in the guidance message and a quick-open action on the card." },
            actionLabel: { type: "string", description: "Optional concise label for actionUrl (<= 28 chars, e.g. '打开 GitHub 令牌页面')." },
            targetKind: {
              type: "string",
              enum: ["ephemeral_secret", "tool_secret", "keychain_generic", "mcp_secret", "connector_secret"],
              description: "Destination mode: `ephemeral_secret` for one-time/temporary secrets written to auto-wiping 0600 temp files (not saved to OS Keychain), or persistent targets (`tool_secret`, `keychain_generic`, `mcp_secret`, `connector_secret`) written directly into the OS credential store.",
            },
            purpose: { type: "string", description: "Optional short purpose shown on the card when targetKind='ephemeral_secret' (<= 80 chars, e.g. '解锁签名钥匙串')." },
            ttlSeconds: { type: "integer", description: "Optional auto-destruction lifetime in seconds when targetKind='ephemeral_secret' (60~1800, default 600)." },
            toolId: { type: "string", description: "Required when targetKind='tool_secret': installed micro-tool ID or slug." },
            projectId: { type: "string", description: "Optional TaskProject ID for `project_bound` micro-tools." },
            service: { type: "string", description: "Required when targetKind='keychain_generic': OS Keychain / Credential Manager item/service name." },
            account: { type: "string", description: "Required when targetKind='keychain_generic': OS Keychain / Credential Manager account name." },
            mcpServerId: { type: "string", description: "Required when targetKind='mcp_secret': registered MCP server ID or name." },
            endpointId: { type: "string", description: "Required when targetKind='connector_secret': connector endpoint ID or binding ID." },
            fields: {
              type: "array",
              description: "1 to 8 password-masked input fields shown in the approval dock (use 1 field for `keychain_generic`).",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "Stable field key (e.g. 'stats_token', 'OPENAI_API_KEY', 'appSecret')." },
                  label: { type: "string", description: "Human-readable field label shown above the password box." },
                  placeholder: { type: "string", description: "Optional placeholder hint (never include real secret values)." },
                  hint: { type: "string", description: "Optional 1-line helper text." },
                  required: { type: "boolean", description: "Default true." },
                  targetKey: { type: "string", description: "Optional storage key name (defaults to `id`)." },
                  mcpFieldKind: { type: "string", enum: ["env", "header"], description: "Only for targetKind='mcp_secret' (default 'env')." },
                },
                required: ["id", "label"],
                additionalProperties: false,
              },
            },
          },
          required: ["title", "summary", "targetKind", "fields"],
          additionalProperties: false,
        },
      });
      tools.push({
        name: "boss_request_capability",
        description: [
          "Request the owner's one-click approval to enable a missing Keyline host capability on this partner (`extensions`, `partner_admin`, `team`, or `memory_write`) whenever the owner's request requires tools not currently enabled for this partner.",
          "Pops a native Keyline approval card (approvable in BOTH Keyline Desktop and Feishu/IM owner chats). Once approved, Keyline persists the permission immediately and automatically refreshes the session with the newly unlocked tools to finish the owner's request.",
          "ALWAYS call this FIRST when you lack `extensions` (Keyline micro-tool dev/install/run) or other required host capabilities. NEVER silently downgrade a requested Keyline micro-tool into a standalone HTML page, external script, or ZIP archive, and NEVER blame Feishu/channel type for a disabled partner permission. This call blocks until the owner clicks approve or decline—await it directly without a short yield_time_ms or 1s polling loop.",
        ].join(" "),
        inputSchema: {
          type: "object",
          properties: {
            capability: {
              type: "string",
              enum: ["extensions", "partner_admin", "team", "memory_write"],
              description: "The missing Keyline host capability to request: 'extensions' (micro-tools & extensions), 'partner_admin' (partners, connectors, skills, external MCP), 'team' (cross-partner collaboration), or 'memory_write' (long-term memory writes).",
            },
            reason: {
              type: "string",
              description: "1-2 clear, plain-language sentences explaining what the owner asked for and why enabling this capability is required.",
            },
            nextStep: {
              type: "string",
              description: "Optional concise description of what you will immediately do once the owner clicks approve (e.g. '为你开发并原生安装「我的待办台账」Keyline 小工具').",
            },
            toolId: {
              type: "string",
              description: "Optional micro-tool ID or slug when `capability='extensions'` is already enabled on the partner but a specific tool is blocked by the partner's extensionIds whitelist.",
            },
          },
          required: ["capability", "reason"],
          additionalProperties: false,
        },
      });
    }

    if (!grant.taskId) {
      tools.push({
        name: "matter_create",
        description: "Start 1 tracked background Task/Matter when the user asks for substantive, multi-step, long-running, or deliverable-producing work (e.g. generating/editing video or audio, writing/refactoring code, deep research, batch processing, or multi-partner collaboration). Defaults ownerAgentId to yourself unless another partner is clearly better suited. Do NOT call for quick Q&A.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Concise task title shown on the Task card." },
            brief: { type: "string", description: "Complete, self-contained instructions, context, and expected deliverables." },
            ownerAgentId: { type: "string", description: "Optional lead owner agent ID; omit to assign yourself (or auto-route when acting as coordinator)." },
            projectId: { type: "string", description: "Optional TaskProject ID from the active projects list if this task belongs to a specific project/space." },
            collaboratorAgentIds: { type: "array", items: { type: "string" } },
            bossSummary: { type: "string", description: "1-line calm status summary shown on the inline task card." },
          },
          required: ["title", "brief"],
          additionalProperties: false,
        },
      });
    }

    if (policy.artifacts) {
      tools.push(
        {
          name: "artifact_list",
          description: "List artifacts produced in the current channel, across the entire current Matter (including sibling subtasks), or by a specific task.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: { type: "string" },
              rootTaskId: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "artifact_read",
          description: "Read UTF-8 text contents from an artifact by ID.",
          inputSchema: {
            type: "object",
            properties: {
              artifactId: { type: "string" },
              offset: { type: "integer" },
              length: { type: "integer" },
            },
            required: ["artifactId"],
            additionalProperties: false,
          },
        },
        {
          name: "artifact_materialize",
          description: "Save any authorized artifact (including binary ZIP, PDF, images, or sibling-task deliverables) directly into your local workspace (cwd, inputs, or shared Matter folder) so you can inspect, unzip, or verify it without asking the user to manually download files.",
          inputSchema: {
            type: "object",
            properties: {
              artifactId: { type: "string" },
              destPath: { type: "string", description: "Optional relative destination path inside the chosen scope (defaults to artifact filename)." },
              scope: { type: "string", enum: ["cwd", "inputs", "shared"], description: "Target directory: 'cwd' (default), 'inputs', or 'shared' (shared across all subtasks in the Matter)." },
            },
            required: ["artifactId"],
            additionalProperties: false,
          },
        },
        {
          name: "shared_workspace_list",
          description: "List files currently stored in the Matter's shared exchange workspace directory across all collaborating agents.",
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: "artifact_publish",
          description: "Publish a file created inside the task workspace, outputs directory, or shared Matter directory as a native Keyline artifact (disk-backed streaming, no 16/64 MB size cap). Published files automatically render as clickable/playable cards below your reply (video/image/audio stream inline and open in the Files sidebar). Do NOT duplicate the same file via both outputs/ and artifact_publish, do NOT re-list all published files as standalone keyline://artifact/ bullet links (only link inline when referencing a specific file in prose), and never write local filesystem paths or file:// URLs as Markdown links (Keyline strips them to plain text; use inline code for local directories). Note: artifacts belong to a task delivery; if a file is a durable project asset that future tasks or the owner will reuse (e.g. public certificates .cer/.certSigningRequest, formal specs/contracts PDF, brand logos/design assets, reusable templates), ALSO archive it directly into the Project Library via `project_wiki_save_file` rather than leaving it only as a task artifact.",
          inputSchema: {
            type: "object",
            properties: {
              path: { type: "string" },
              name: { type: "string" },
              mimeType: { type: "string" },
            },
            required: ["path"],
            additionalProperties: false,
          },
        },
        {
          name: "matter_doc_list",
          description: "List versioned Markdown documents (Plan, review.md, spec.md, etc.) attached to the current channel or Matter.",
          inputSchema: {
            type: "object",
            properties: {
              rootTaskId: { type: "string" },
              kind: { type: "string", enum: ["plan", "review", "spec", "doc"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "matter_doc_read",
          description: "Read the full content and revision metadata of a Plan or Matter document by documentId or docKey.",
          inputSchema: {
            type: "object",
            properties: {
              documentId: { type: "string" },
              docKey: { type: "string" },
              rootTaskId: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "matter_doc_write",
          description: "Create or update a versioned Markdown document (e.g. docKey='plan' with kind='plan' for the sidebar Plan, or docKey='review.md' with kind='review') that immediately surfaces in the Boss's chat stream and right-hand Document Sidebar.",
          inputSchema: {
            type: "object",
            properties: {
              docKey: { type: "string", description: "Stable document key such as 'plan', 'review.md', or 'spec.md'." },
              title: { type: "string" },
              kind: { type: "string", enum: ["plan", "review", "spec", "doc"] },
              format: { type: "string", enum: ["markdown", "text", "json"] },
              content: { type: "string" },
              status: {
                type: "string",
                enum: ["draft", "proposed", "approved", "changes_requested", "archived"],
                description: "Approval statuses ('proposed', 'approved', 'changes_requested') apply only to kind='plan'; omit status for review/spec/doc documents.",
              },
              summary: { type: "string", description: "Short revision change note." },
              baseRevision: { type: "integer", description: "Optional optimistic concurrency revision check." },
              rootTaskId: { type: "string" },
            },
            required: ["docKey", "title", "content"],
            additionalProperties: false,
          },
        },
      );
    }

    if (grant.rootTaskId) {
      const ledgerPatchProperties = {
        activeFocusItemId: {
          type: ["string", "null"],
          description: "ID or title of the work item currently being focused on in this turn (null to clear).",
        },
        goalSummary: {
          type: ["string", "null"],
          description: "Optional crisp 1-line overall scope/goal summary (<= 160 chars).",
        },
        upsertItems: {
          type: "array",
          description: "Incremental upserts of work items/checklist tracks (e.g. A, B, C) in this Matter. Matches existing items by id or normalized title.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Optional stable id (e.g. 'item-1', 'ai-privacy')." },
              title: { type: "string", description: "Concise item title (<= 90 chars)." },
              status: {
                type: "string",
                enum: ["todo", "in_progress", "partial", "done", "deferred", "blocked"],
              },
              summary: { type: "string", description: "1-2 crisp sentences stating what changed and what remains." },
              scopes: { type: "array", items: { type: "string" }, description: "Optional repos/modules touched (e.g. ['Glow', 'iOS'])." },
              deliverableIds: { type: "array", items: { type: "string" }, description: "Optional deliverable IDs linked to this item." },
            },
            required: ["title"],
            additionalProperties: false,
          },
        },
        removeItemIds: { type: "array", items: { type: "string" } },
        upsertDeliverables: {
          type: "array",
          description: "Incremental upserts of external deliverables/side-effects (MRs, PRs, branches, docs, URLs) accumulated across turns.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              kind: { type: "string", enum: ["mr", "pr", "branch", "commit", "doc", "artifact", "link"] },
              label: { type: "string", description: "Short display label (e.g. 'Glow !2613', 'iOS 草稿 !30')." },
              scope: { type: "string", description: "Optional repo or module name (e.g. 'Glow', 'superun-ios')." },
              status: { type: "string", enum: ["draft", "open", "merged", "closed", "ready", "unknown"] },
              href: { type: "string", description: "Optional clickable https:// or keyline:// link." },
              note: { type: "string", description: "Optional short status note (e.g. '尚未合入目标分支')." },
              itemIds: { type: "array", items: { type: "string" }, description: "Optional work item IDs this deliverable belongs to." },
              verified: { type: "boolean", description: "True if you just verified the live remote status (e.g. via git/MR API)." },
            },
            required: ["label"],
            additionalProperties: false,
          },
        },
        removeDeliverableIds: { type: "array", items: { type: "string" } },
        addDecisions: {
          type: "array",
          description: "Record durable in-task user decisions, deferrals ('先暂缓第 4/5 项'), or constraints so neither the user nor future turns forget them.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              detail: { type: "string" },
              kind: { type: "string", enum: ["decided", "deferred", "constraint"] },
              itemId: { type: "string" },
            },
            required: ["title"],
            additionalProperties: false,
          },
        },
        removeDecisionIds: { type: "array", items: { type: "string" } },
        deltaSummary: {
          type: "string",
          description: "Optional 1-line summary of what this turn changed in the global ledger (e.g. '更新「2. AI 隐私」· 新增 iOS 草稿 !30').",
        },
      };

      tools.push(
        {
          name: "matter_overview_curate",
          description: "Delegate full-history, deduplicated curation of this Matter's Overview (items & deliverables) to Keyline's software-level Overview Curator. Call this whenever the user explicitly asks in chat to organize, clean up, merge, reset, or rebuild the Matter Overview. If external verification is also needed (e.g. checking git/MR/PR remote status), verify those facts first and pass them in `instruction` so the Overview Curator converges everything cleanly without leaving stale duplicates. This call may take 10-45s—await it directly without a short yield_time_ms or 1s polling loop.",
          inputSchema: {
            type: "object",
            properties: {
              rootTaskId: { type: "string", description: "Optional top-level Matter ID (defaults to current Matter)." },
              instruction: {
                type: "string",
                description: "User's specific curation/reorganization requirements and/or freshly verified external facts (e.g. '合并第4/5项；已核实 Glow !2613 已合入').",
              },
              fullHistory: {
                type: "boolean",
                description: "Review the full Matter conversation history for complete convergence (defaults to true).",
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: "matter_ledger_update",
          description: "Explicitly apply an incremental patch to the Matter Overview (single item or remote deliverable status update). For full overview cleanup, deduplication, or reorganization requested by the user, prefer `matter_overview_curate` instead.",
          inputSchema: {
            type: "object",
            properties: {
              rootTaskId: { type: "string", description: "Optional top-level Matter ID (defaults to current Matter)." },
              ...ledgerPatchProperties,
            },
            additionalProperties: false,
          },
        },
      );
    }

    if (policy.memoryRead) {
      tools.push(
        {
          name: "memory_search",
          description: "Search Keyline long-term memory across global, agent-private, and channel scopes.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            additionalProperties: false,
          },
        },
        {
          name: "memory_audit_conflicts",
          description: "Audit Keyline unified long-term memory across readable scopes to surface cross-scope conflicts, near-duplicate keys, and expired/stale situational notes for agent-driven curation.",
          inputSchema: {
            type: "object",
            properties: {
              staleDays: { type: "integer", description: "Days before a temporary situation entry is flagged stale (default 30)." },
            },
            additionalProperties: false,
          },
        },
      );
    }

    const trustScope = grant.externalTrustScope ?? "owner";
    if (policy.memoryWrite && trustScope === "owner") {
      tools.push(
        {
          name: "memory_propose",
          description: "Save or update a reusable user preference, project path, workflow habit, or durable fact in Keyline's unified cross-engine / cross-channel memory (global, agent-private, or channel scope). Reusing an existing key updates it in place.",
          inputSchema: {
            type: "object",
            properties: {
              scope: { type: "string", enum: ["agent", "channel", "global"] },
              key: { type: "string" },
              value: { type: "string" },
            },
            required: ["key", "value"],
            additionalProperties: false,
          },
        },
        {
          name: "memory_forget",
          description: "Delete/forget an outdated or user-retracted entry from Keyline's unified long-term memory.",
          inputSchema: {
            type: "object",
            properties: {
              scope: { type: "string", enum: ["agent", "channel", "global"] },
              key: { type: "string" },
            },
            required: ["key"],
            additionalProperties: false,
          },
        },
        {
          name: "memory_consolidate",
          description: "Execute an audited agent-driven memory consolidation operation: merge redundant entries into one canonical key, supersede an outdated memory, or archive stale entries.",
          inputSchema: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["merge", "supersede", "archive_stale"] },
              targetScope: { type: "string", description: "Canonical scope (e.g. 'global', 'agent:<id>', 'channel:<id>')." },
              targetKey: { type: "string" },
              mergedValue: { type: "string" },
              removeEntries: {
                type: "array",
                items: {
                  type: "object",
                  properties: { scope: { type: "string" }, key: { type: "string" } },
                  required: ["scope", "key"],
                },
              },
              scope: { type: "string" },
              key: { type: "string" },
              newValue: { type: "string" },
              entries: {
                type: "array",
                items: {
                  type: "object",
                  properties: { scope: { type: "string" }, key: { type: "string" } },
                  required: ["scope", "key"],
                },
              },
              reason: { type: "string" },
            },
            required: ["action"],
            additionalProperties: false,
          },
        },
      );
    }

    const hasExternalScope = Boolean(grant.externalLink)
      || ctx.store.connectors.listBindingsForAgent(grant.agentId).length > 0
      || ctx.store.connectors.listChannelLinksForAgent(grant.agentId).length > 0;
    if (hasExternalScope) {
      tools.push(
        {
          name: "partner_list_channel_threads",
          description: "List this partner's independent conversations across Keyline desktop and connected external platforms (Feishu, DingTalk, WeChat, WeCom, Reddit, Webhook).",
          inputSchema: {
            type: "object",
            properties: {
              platform: { type: "string", enum: ["desktop", "feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "partner_search_channel_history",
          description: "Search this partner's chat history across its independent platform conversations when needed (returns matched turns with senderName/senderId/externalMessageId/externalThreadId/rootMessageId and attachment artifactIds, plus silent observedMessages with sender/thread metadata when available). When a matched message contains '[图片]'/'[文件]' or attachments[].artifactId, call artifact_materialize(artifactId) to inspect the actual image/file instead of stopping at placeholder text. Cross-channel lookups from external group chats require owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Keyword or phrase to search for; leave empty for most recent turns." },
              platform: { type: "string", enum: ["desktop", "feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
              channelId: { type: "string", description: "Optional specific channelId from partner_list_channel_threads." },
              includeOtherChannels: { type: "boolean", description: "Set true to search channels other than the current conversation." },
              limit: { type: "integer" },
            },
            additionalProperties: false,
          },
        },
      );
    }

    if (grant.externalLink?.sourceKind === "group" && grant.externalInboundMessageId && ctx.callbacks.onSetExternalReplyMode) {
      tools.push({
        name: "external_group_set_reply_mode",
        description: grant.externalSupportsThreads
          ? "Choose how this turn's final reply should be posted in the external group chat: 'reply_message' directly quote-replies to the triggering message on the main group timeline; 'reply_in_thread' opens or continues a topic/thread attached to the triggering message (best for long/detailed answers or deep discussions so the main group stays clean); 'new_topic' posts a brand-new standalone top-level message/topic directly to the group without quoting the triggering message."
          : "Choose how this turn's final reply should be posted in the external group chat: 'reply_message' replies directly to the triggering message; 'new_topic' posts a standalone new message/topic directly to the group without binding to the triggering message.",
        inputSchema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: grant.externalSupportsThreads
                ? ["reply_message", "reply_in_thread", "new_topic"]
                : ["reply_message", "new_topic"],
              description: "How this turn's final reply should be delivered in the group chat.",
            },
            reason: {
              type: "string",
              description: "Optional brief reason for choosing this reply delivery style.",
            },
          },
          required: ["mode"],
          additionalProperties: false,
        },
      });
    }

    const relayPeers = (grant.sameGroupPeers ?? []).filter((p) => p.canRelayInGroup);
    const hasRelayBudget = grant.relayContext ? grant.relayContext.remainingHops > 0 : true;
    if (grant.externalLink?.sourceKind === "group" && relayPeers.length > 0 && hasRelayBudget && ctx.callbacks.onExecuteGroupRelay) {
      tools.push({
        name: "external_group_relay",
        description: "Explicitly hand off to another Keyline partner who is in the SAME external group chat by posting an @mention relay message. Bounded by gateway hop limit to prevent loops; prefer team_create_task / team_handoff for silent internal collaboration.",
        inputSchema: {
          type: "object",
          properties: {
            toAgentId: { type: "string", description: "Target peer partner agentId from the same-group peer list." },
            message: { type: "string", description: "Visible message to post in the external group chat when @mentioning the peer partner." },
            handoffSummary: { type: "string", description: "Optional concise context summary passed internally to the peer partner." },
          },
          required: ["toAgentId", "message"],
          additionalProperties: false,
        },
      });
    }

    // Always expose `keyline_render_tool` so any partner can render Keyline A2UI tool mini-windows
    // (builtin JSON/Diff/QR/Color/Calc widgets, plus authorized custom A2UI micro-tools) inline in chat replies.
    tools.push({
      name: "keyline_render_tool",
      description: [
        "Render a Keyline A2UI tool as an interactive inline mini-window directly inside your conversation reply (0-Token interactive UI, natively compatible with A2UI).",
        "Prefer calling this whenever presenting structured JSON (`keyline.json-viewer`), side-by-side text/code diffs (`keyline.diff`), scannable QR codes (`keyline.qr-code`), colors/palettes (`keyline.color-picker`), calculations/unit conversions (`keyline.calc-converter`), or any installed A2UI micro-tool panel — instead of dumping a raw JSON/diff code fence.",
        "Accepts structured `input` (or `inputFilePath` to load directly from a local file without echoing large payloads). Returns a tiny 1-line `embedSnippet` (```a2ui block) — place `embedSnippet` verbatim at the exact spot in your reply where the interactive tool mini-window should appear.",
      ].join(" "),
      inputSchema: {
        type: "object",
        properties: {
          toolId: {
            type: "string",
            description: "Target A2UI tool ID or slug (e.g. 'keyline.json-viewer' / 'json-viewer', 'keyline.diff' / 'diff', 'keyline.qr-code' / 'qr-code', 'keyline.color-picker', 'keyline.calc-converter', or any installed A2UI micro-tool ID/slug).",
          },
          input: {
            type: "object",
            description: "Initial input passed to the tool's A2UI init(input). Examples: json-viewer -> { text: '...' } or { data: {...}, mode?: 'format'|'tree'|'minify' }; diff -> { before: '...', after: '...', viewMode?: 'side-by-side'|'unified' }; qr-code -> { text: 'https://...' }; color-picker -> { color: '#2563EB' }; calc-converter -> { expression: '...' } or { value: 10, unit: 'km' }.",
          },
          inputFilePath: {
            type: "string",
            description: "Optional local file path to load text/JSON content from (avoids echoing large payloads into tool arguments).",
          },
          title: {
            type: "string",
            description: "Optional concise title shown in the mini-window header (e.g. 'android_manifest_official' or 'Nginx 配置对比').",
          },
          projectId: {
            type: "string",
            description: "Optional TaskProject ID for project_bound tools; defaults to the current task's project.",
          },
          height: {
            type: "integer",
            description: "Optional preferred content height in pixels (180..640).",
          },
        },
        required: ["toolId"],
        additionalProperties: false,
      },
    });

    if (policy.extensions) {
      tools.push(
        {
          name: "keyline_list_tools",
          description: "List Keyline Dual-Use Micro-Tools (builtin extensions, community packages, and agent-authored tools) allowed for this agent, including their JSON Schema inputs. By default returns global tools plus tools belonging to the current task's project (excluding other/archived projects); pass includeAllProjects=true or projectId to override.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
              sourceKind: { type: "string", enum: ["builtin", "agent_authored", "community_package", "community_mcp"] },
              projectId: { type: "string", description: "Optional project ID to inspect tools scoped to a specific project; pass 'global' for global-only tools." },
              includeAllProjects: { type: "boolean", description: "When true, include tools from all projects (default false)." },
              includeDisabled: { type: "boolean", description: "When true, also include disabled tools (default false)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "keyline_run_tool",
          description: "Execute a registered Keyline 0-Token Micro-Tool (builtin JSON/Diff/QR or sandboxed user/agent micro-tool) by toolId or slug with structured JSON input. Await directly without a short yield_time_ms or 1s polling loop.",
          inputSchema: {
            type: "object",
            properties: {
              toolId: { type: "string" },
              input: { type: "object" },
              projectId: { type: "string", description: "Optional TaskProject ID for project_bound tools; defaults to the current task's project." },
            },
            required: ["toolId"],
            additionalProperties: false,
          },
        },
        {
          name: "keyline_inspect_tool_package",
          description: "Inspect and validate a multi-file Keyline micro-tool directory or `.kltool` ZIP/JSON package before installing it. Returns manifest metadata, declared permissions, exec script/command whitelists, SHA-256 verification status, upgrade detection, and riskLevel. Never drive the desktop UI or Finder dialogs to inspect or import tools.",
          inputSchema: {
            type: "object",
            properties: {
              sourceDir: { type: "string", description: "Local directory path containing manifest.json and tool files (absolute, ~/..., or relative to current workspace)." },
              archivePath: { type: "string", description: "Local file path to a .kltool (ZIP v2) or .kltool.json (v1) package." },
              archiveBase64: { type: "string", description: "Optional base64-encoded .kltool archive bytes (prefer sourceDir or archivePath for larger packages)." },
            },
            additionalProperties: false,
          },
        },
      );
      if (trustScope === "owner") {
        tools.push(
          {
            name: "keyline_test_micro_tool",
            description: "Test a Keyline 0-Token Micro-Tool inside Node --permission sandbox with an isolated temporary data directory before saving/installing. Enforces that A2UI `init`/`render` is strictly synchronous (never async / never returns a Promise). Supports BOTH: (1) multi-file package directories via `sourceDir` (including `process:exec` whitelisted scripts/commands, `a2ui` and `schema` modes), and (2) single-file inline drafts via `slug` + `title` + `code`. Read-only `ctx.keyline.*` host SDK APIs (e.g. `ctx.keyline.tasks.list`, `ctx.keyline.projects.list`, `ctx.keyline.wiki.read`, `ctx.keyline.feishu.*`, `ctx.keyline.github.*`) work live during sandbox testing; write host APIs are safely blocked until installed. Await directly without a short yield_time_ms or 1s polling loop.",
            inputSchema: {
              type: "object",
              properties: {
                sourceDir: { type: "string", description: "Local directory path of a multi-file micro-tool package containing manifest.json (prefer Keyline's global `sourcesRootDir/<slug>`). When provided, `slug`/`title`/`code` are read from the directory." },
                mode: { type: "string", enum: ["auto", "schema", "a2ui"], description: "Optional test mode for `sourceDir` packages: 'auto' (follows manifest.ui), 'a2ui' (tests init/render + optional testAction), or 'schema' (tests headless run(input, ctx))." },
                slug: { type: "string", description: "Lowercase identifier for inline single-file draft testing, e.g. 'csv-to-markdown'" },
                title: { type: "string", description: "Title for inline single-file draft testing" },
                description: { type: "string" },
                ui: { type: "string", enum: ["schema", "a2ui"] },
                inputSchema: { type: "object" },
                permissions: {
                  type: "array",
                  items: { type: "string", enum: [...MICRO_TOOL_ALLOWED_PERMISSIONS].filter((p) => p !== "process:exec") },
                },
                code: { type: "string", description: "ESM JavaScript source for inline single-file command.mjs testing" },
                input: { type: "object", description: "Sample JSON input passed to run(input, ctx) or init(input, ctx)" },
                testAction: {
                  type: "object",
                  description: "Optional A2UI userAction to verify onAction(action, state, ctx) when testing an A2UI panel",
                  properties: {
                    actionName: { type: "string" },
                    sourceComponentId: { type: "string" },
                    dataModel: { type: "object" },
                    context: { type: "object" },
                  },
                  required: ["actionName"],
                },
                timeoutMs: { type: "integer", description: "Optional execution timeout in milliseconds (1000..60000)." },
                waitForUpdateMs: { type: "integer", description: "Optional milliseconds (0..10000) to wait after A2UI init/testAction to collect asynchronous `ctx.update(...)` pushed updates." },
                projectId: { type: "string", description: "Optional project ID whose project context (ctx.project / KEYLINE_PROJECT_CWD) should be injected during sandbox testing; defaults to the current task's project when applicable." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "keyline_save_micro_tool",
            description: [
              "Save or update a verified single-file Keyline 0-Token Micro-Tool (also persists its source files to Keyline's global unified `micro-tool-sources/<slug>/`) so it appears immediately in Keyline's Tools workspace or the target Project's Toolbox.",
              "Read built-in skill `keyline-micro-tools` (its `SKILL.md` or `skill_read(id=\"keyline-micro-tools\")`) first for the full spec, and always run `keyline_test_micro_tool` to verify zero errors. For multi-file packages or tools requiring `process:exec` / `exec.scripts` / `exec.commands`, author the package inside `sourcesRootDir/<slug>/` and install it via `keyline_inspect_tool_package` + `keyline_import_tool_package` instead.",
              "Prefer `ui: \"a2ui\"` for interactive tools (keep layouts minimal and clean: 1-2 primary buttons, zero clutter). Export a strictly synchronous `export function init(input, ctx)` (never `async`, never returning a Promise — render local cache via synchronous `ctx.storage.get(...)` or a clear loading skeleton immediately, then fetch async data in the background and push updates via `ctx.update(...)`) and `onAction(action, state, ctx)` returning `{ rootId, components, dataModel, effects? }` or `{ messages, effects? }`.",
              "For simple one-shot calculators/converters, `ui: \"schema\"` with `export default async function run(input, ctx) { return { output }; }` is also supported.",
            ].join(" "),
            inputSchema: {
              type: "object",
              properties: {
                slug: { type: "string", description: "Stable lowercase slug (re-saving with the same slug updates the tool in place)" },
                title: { type: "string", description: "Short clear tool title" },
                description: { type: "string", description: "One-line purpose summary" },
                ui: { type: "string", enum: ["schema", "a2ui"] },
                inputSchema: { type: "object" },
                permissions: {
                  type: "array",
                  items: { type: "string", enum: [...MICRO_TOOL_ALLOWED_PERMISSIONS].filter((p) => p !== "process:exec") },
                },
                code: { type: "string", description: "Self-contained ESM JavaScript source for command.mjs (Node 22 built-ins only, zero external npm packages)" },
                scopeMode: { type: "string", enum: ["global", "project", "project_bound"], description: "Scope mode: 'global' (everyday utility), 'project' (dedicated to projectId), or 'project_bound' (reusable across all projects with per-project isolated dataDir & ctx.project)." },
                projectId: { type: "string", description: "Optional TaskProject ID to scope this micro-tool exclusively to that project's Toolbox; omit or pass empty string for global/project_bound." },
                showInLauncher: { type: "boolean", default: true },
              },
              required: ["slug", "title", "code"],
              additionalProperties: false,
            },
          },
          {
            name: "keyline_import_tool_package",
            description: "Install or upgrade a multi-file Keyline micro-tool directory (authored in Keyline's global `sourcesRootDir/<slug>/` or an explicitly specified directory) or `.kltool` ZIP/JSON plugin package directly into Keyline's Tools workspace or a specific Project's Toolbox. Supports `process:exec` with `exec.scripts` / `exec.commands` whitelists, Keyline Host SDK permissions (`keyline:tasks:read/write`, `keyline:projects:read/write`, `keyline:workspace:read`, `keyline:memory:write`, `keyline:automations:read/write`, `keyline:connectors:read/write`, `keyline:tools:call`), custom icons, and multi-file assets. Automatically triggers Keyline's native owner approval card when elevated permissions (write/exec/cross-tool) or third-party upgrades are detected. Returns `toolUrl` (`keyline://tool/<id>`) and a ready-to-render `cardSnippet`. ALWAYS use this instead of driving Keyline UI or Finder dialogs. This call may block for package validation or owner approval—await it directly without a short yield_time_ms or 1s polling loop.",
            inputSchema: {
              type: "object",
              properties: {
                sourceDir: { type: "string", description: "Local directory path containing manifest.json and tool files (absolute, ~/..., or relative to current workspace)." },
                archivePath: { type: "string", description: "Local file path to a .kltool (ZIP v2) or .kltool.json (v1) package." },
                archiveBase64: { type: "string", description: "Optional base64-encoded .kltool archive bytes (prefer sourceDir or archivePath)." },
                sourceKind: { type: "string", enum: ["agent_authored", "community_package"], description: "Optional source classification; defaults to 'agent_authored' for local directories and 'community_package' for archives." },
                scopeMode: { type: "string", enum: ["global", "project", "project_bound"], description: "Optional scope mode: 'global', 'project' (requires projectId), or 'project_bound' (all projects with per-project isolated data)." },
                projectId: { type: "string", description: "Optional TaskProject ID to bind this tool to that project's Toolbox; pass empty string to move to global." },
                showInLauncher: { type: "boolean", description: "Optional override for Launcher visibility." },
                enableForSelf: { type: "boolean", description: "When true (default), ensure this partner's tool whitelist includes the newly installed tool if not already '*'." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "keyline_export_tool_package",
            description: "Export an installed non-builtin Keyline micro-tool into a verifiable `.kltool` ZIP v2 archive with SHA-256 checksums. Writes to `outputPath` if provided, otherwise saves as a run artifact and returns `artifactId` + `previewLink`.",
            inputSchema: {
              type: "object",
              properties: {
                toolId: { type: "string", description: "Installed tool ID or slug." },
                outputPath: { type: "string", description: "Optional destination path (file or directory) to write the .kltool archive." },
              },
              required: ["toolId"],
              additionalProperties: false,
            },
          },
          {
            name: "keyline_manage_tool",
            description: "Enable, disable, toggle Launcher visibility, reassign scope (global / single project / project_bound across all projects), or delete an installed Keyline micro-tool. Deleting a tool requires owner approval.",
            inputSchema: {
              type: "object",
              properties: {
                toolId: { type: "string", description: "Tool ID or slug." },
                action: { type: "string", enum: ["enable", "disable", "set_launcher", "set_project", "set_scope", "delete"] },
                showInLauncher: { type: "boolean", description: "Required when action='set_launcher'." },
                scopeMode: { type: "string", enum: ["global", "project", "project_bound"], description: "Required when action='set_scope'." },
                projectId: { type: "string", description: "When action='set_project' or action='set_scope' with scopeMode='project', target project ID or empty string to move to global." },
                purgeData: { type: "boolean", description: "When action='delete', also purge the tool's managed data directory (default false)." },
              },
              required: ["toolId", "action"],
              additionalProperties: false,
            },
          },
        );
      }
    }

    if (policy.team || policy.extensions || policy.partnerAdmin) {
      tools.push(
        {
          name: "mcp_server_list",
          description: "List reusable external MCP servers registered in Keyline's shared MCP catalog.",
          inputSchema: {
            type: "object",
            properties: {
              enabledOnly: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "mcp_server_test",
          description: "Test connectivity and discover available tools for a registered external MCP server (by id) or an ad-hoc stdio/http configuration.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Existing registered MCP server ID to test." },
              transport: { type: "string", enum: ["stdio", "streamable_http", "sse"] },
              command: { type: "string" },
              args: { type: "array", items: { type: "string" } },
              url: { type: "string" },
              env: { type: "object", additionalProperties: { type: "string" } },
              headers: { type: "object", additionalProperties: { type: "string" } },
            },
            additionalProperties: false,
          },
        },
      );
    }

    // Skill discovery & self-service installation tools available to every partner
    tools.push(
      {
        name: "skill_list",
        description: "List shared skills in Keyline's skill catalog (including GitHub/SkillHub upstream status and update availability), and optionally discover local filesystem skills.",
        inputSchema: {
          type: "object",
          properties: {
            includeLocal: { type: "boolean", description: "When true, also scan local user skill directories." },
          },
          additionalProperties: false,
        },
      },
      {
        name: "skill_read",
        description: "Read the full SKILL.md instructions or a bundled reference/script file (e.g. `references/manifest-and-runtime.md`) of any enabled Keyline built-in or shared skill.",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "Skill identifier (e.g. 'keyline-micro-tools', 'keyline-partner-admin', 'keyline-connectors', 'keyline-browser', 'keyline-ui-cards')." },
            filePath: { type: "string", description: "Optional relative file path inside the skill package (defaults to 'SKILL.md')." },
            offset: { type: "integer", description: "Optional character offset for paginated reads (default 0)." },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
      {
        name: "skill_search_remote",
        description: "Search SkillHub (skillhub.cn) skills by keyword, or browse skills inside a GitHub/Git repository URL.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search keyword for SkillHub, SkillHub URL/@namespace/slug, or GitHub/Git repo URL (e.g. '代码审查', '@ake/dev-god', 'anthropics/skills')." },
            limit: { type: "integer", description: "Max results for keyword search (default 10, max 25)." },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
    );

    if (trustScope === "owner") {
      tools.push(
        {
          name: "skill_install",
          description: "Install a full Agent Skill directory package into Keyline from SkillHub (slug, @namespace/slug, or skillhub.cn URL), GitHub/Git URL, or local directory. Automatically records upstream provenance for future update tracking, binds to this partner by default, and refreshes the partner's managed read-only runtime skills directory immediately. Prefer this tool whenever the user asks to install a skill (including SkillHub install prompts) instead of running external shell install scripts.",
          inputSchema: {
            type: "object",
            properties: {
              target: { type: "string", description: "SkillHub slug ('dev-god'), '@namespace/slug' ('@ake/dev-god'), skillhub.cn URL, GitHub/Git URL ('https://github.com/owner/repo/tree/main/skills/foo'), or local directory path." },
              source: { type: "string", enum: ["auto", "skillhub", "git", "local"], description: "Source hint; defaults to 'auto'." },
              subpath: { type: "string", description: "Optional subdirectory inside a Git repo." },
              ref: { type: "string", description: "Optional Git branch or tag." },
              bindToSelf: { type: "boolean", description: "Automatically bind the installed skill to the current partner (default true)." },
              agentId: { type: "string", description: "Optional target partner ID to bind (requires partnerAdmin when targeting another partner)." },
              replace: { type: "boolean", description: "Overwrite if already installed (default true)." },
            },
            required: ["target"],
            additionalProperties: false,
          },
        },
        {
          name: "skill_bind",
          description: "Enable or disable an installed Keyline skill for this partner (or another partner if partnerAdmin) and immediately refresh the partner's managed read-only runtime skills directory.",
          inputSchema: {
            type: "object",
            properties: {
              skillId: { type: "string", description: "Installed Keyline skill ID." },
              enabled: { type: "boolean", description: "True to bind/enable (default true), false to unbind." },
              agentId: { type: "string", description: "Optional target partner ID (requires partnerAdmin when targeting another partner)." },
            },
            required: ["skillId"],
            additionalProperties: false,
          },
        },
        {
          name: "skill_check_updates",
          description: "Check upstream GitHub and SkillHub sources for all tracked Keyline skills and report which skills have newer versions available.",
          inputSchema: {
            type: "object",
            properties: {
              ids: { type: "array", items: { type: "string" }, description: "Optional list of specific skill IDs to check." },
              force: { type: "boolean", description: "Bypass cooldown and check immediately (default true)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "skill_sync",
          description: "Sync one skill (by id) or all outdated skills (syncAll=true) to their latest GitHub/SkillHub upstream versions and refresh bound partner workspaces.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Specific skill ID to update." },
              syncAll: { type: "boolean", description: "Update all outdated skills that have no conflicting local edits." },
              forceOverwriteLocal: { type: "boolean", description: "Overwrite local modifications when updating a single skill (default false)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "schedule_list",
          description: "List Keyline scheduled automations (both AI partner schedules and 0-Token micro-tool schedules) in the current organization.",
          inputSchema: {
            type: "object",
            properties: {
              enabledOnly: { type: "boolean" },
              toolId: { type: "string", description: "Optional filter by bound micro-tool ID or slug." },
              projectId: { type: "string", description: "Optional filter by project ID." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "schedule_upsert",
          description: "Create or update a Keyline scheduled automation natively (supports AI prompts, playbooks, and 0-Token micro-tool runs with optional external chat notifications). Provide either `startsAt` (epoch ms) or `timeOfDay` ('HH:mm') + `cadence`.",
          inputSchema: {
            type: "object",
            properties: {
              scheduleId: { type: "string", description: "Existing schedule ID to update; omit to create a new schedule." },
              title: { type: "string", description: "Short clear schedule name." },
              text: { type: "string", description: "Prompt or summary executed on each trigger (optional when toolId or playbookId is provided)." },
              cadence: { type: "string", enum: ["once", "hourly", "daily", "weekdays", "weekly"] },
              timeOfDay: { type: "string", description: "Local trigger time in 'HH:mm' format (e.g. '09:00'). Used to compute startsAt when startsAt is omitted." },
              weekdays: { type: "array", items: { type: "integer" }, description: "Optional weekday list (0=Sun..6=Sat) when cadence='weekly'." },
              startsAt: { type: "integer", description: "Optional explicit first trigger timestamp in epoch milliseconds." },
              timeZone: { type: "string", description: "IANA time zone (defaults to local machine time zone)." },
              targetAgentId: { type: "string", description: "Optional partner ID to execute AI runs; defaults to current partner." },
              projectId: { type: "string", description: "Optional project ID." },
              playbookId: { type: "string", description: "Optional quick-action playbook ID." },
              toolId: { type: "string", description: "Optional Keyline micro-tool ID or slug for 0-Token scheduled execution." },
              toolInput: { type: "object", description: "Optional structured JSON input passed to the micro-tool on each run." },
              workflowMode: { type: "string", enum: ["single", "team_pipeline"] },
              requireApprovalOnWrite: { type: "boolean", description: "Require owner approval before write operations in background runs (default true)." },
              onlyNotifyOnChange: { type: "boolean", description: "Only push notification when output changes compared to the previous run." },
              notifyConnectorBindingId: { type: "string", description: "Optional connector binding ID to deliver run results to an external chat." },
              notifyExternalChatId: { type: "string", description: "Optional target external chat/group ID for delivery." },
            },
            required: ["title", "cadence"],
            additionalProperties: false,
          },
        },
        {
          name: "schedule_manage",
          description: "Enable, disable, trigger immediately (`run_now`), inspect run history (`history`), or delete a Keyline scheduled automation. Deleting a schedule requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              scheduleId: { type: "string" },
              action: { type: "string", enum: ["enable", "disable", "run_now", "delete", "history"] },
              limit: { type: "integer", description: "Max history records when action='history' (default 16)." },
            },
            required: ["scheduleId", "action"],
            additionalProperties: false,
          },
        },
        {
          name: "watcher_list",
          description: "List Keyline folder watcher automations in the current organization.",
          inputSchema: {
            type: "object",
            properties: {
              enabledOnly: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "watcher_upsert",
          description: "Create or update a Keyline folder watcher that monitors a local directory for new/changed files and triggers a micro-tool or partner prompt automatically.",
          inputSchema: {
            type: "object",
            properties: {
              watcherId: { type: "string", description: "Existing watcher ID to update; omit to create." },
              title: { type: "string" },
              folderPath: { type: "string", description: "Local directory path to watch (absolute, ~/..., or relative to current workspace)." },
              extensions: { type: "array", items: { type: "string" }, description: "Optional file extensions filter (e.g. ['.pdf', '.md'])." },
              recursive: { type: "boolean" },
              globPattern: { type: "string" },
              promptTemplate: { type: "string", description: "Prompt template executed on matching files (optional when toolId or playbookId is provided)." },
              toolId: { type: "string", description: "Optional Keyline micro-tool ID or slug to run on matched files." },
              playbookId: { type: "string" },
              targetAgentId: { type: "string" },
              projectId: { type: "string" },
              notifyConnectorBindingId: { type: "string" },
              notifyExternalChatId: { type: "string" },
            },
            required: ["title", "folderPath"],
            additionalProperties: false,
          },
        },
        {
          name: "watcher_manage",
          description: "Enable, disable, scan immediately (`scan_now`), or delete a Keyline folder watcher. Deleting a watcher requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              watcherId: { type: "string" },
              action: { type: "string", enum: ["enable", "disable", "scan_now", "delete"] },
            },
            required: ["watcherId", "action"],
            additionalProperties: false,
          },
        },
        {
          name: "quick_action_list",
          description: "List Keyline Launcher quick actions and Playbooks (slash commands, extension shortcuts, and text transforms).",
          inputSchema: {
            type: "object",
            properties: {
              surface: { type: "string", enum: ["launcher", "context"] },
              kind: { type: "string", enum: ["agent_prompt", "extension", "transform_copy"] },
              projectId: { type: "string", description: "Optional project ID filter; pass 'global' for global-only shortcuts." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "quick_action_upsert",
          description: "Create or update a Keyline Launcher quick action or Playbook (e.g. a slash prompt template or a shortcut launching an installed micro-tool).",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Existing quick action ID to update; omit to create." },
              projectId: { type: "string", description: "Optional TaskProject ID to bind this shortcut to that project's Toolbox; omit or pass empty string for global." },
              title: { type: "string" },
              description: { type: "string" },
              kind: { type: "string", enum: ["agent_prompt", "extension", "transform_copy"] },
              slashSlug: { type: "string", description: "Optional slash command slug without leading '/'." },
              defaultMode: { type: "string", enum: ["chat", "task"] },
              agentId: { type: "string", description: "Target partner ID for agent_prompt playbooks." },
              promptTemplate: { type: "string", description: "Prompt template for agent_prompt playbooks." },
              autoSend: { type: "boolean" },
              extensionId: { type: "string", description: "Tool/extension ID for kind='extension'." },
              openInWindow: { type: "boolean" },
              transform: { type: "string", enum: ["strip_formatting", "json_format", "json_minify", "url_decode", "url_encode"] },
              showInLauncher: { type: "boolean" },
              showInContext: { type: "boolean" },
              acceptsInput: { type: "string", enum: ["any", "text", "image", "file", "folder", "none"] },
              matchApps: { type: "array", items: { type: "string" }, description: "Optional app names/aliases or bundle IDs (e.g. ['飞书', 'Cursor']) limiting where this shortcut auto-surfaces." },
              matchUrlPatterns: { type: "array", items: { type: "string" }, description: "Optional URL/domain substrings (e.g. ['github.com', 'feishu.cn']) limiting where this shortcut auto-surfaces." },
              pinned: { type: "boolean" },
            },
            required: ["title", "kind"],
            additionalProperties: false,
          },
        },
        {
          name: "quick_action_delete",
          description: "Delete a custom Keyline quick action / Playbook. Requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
            },
            required: ["id"],
            additionalProperties: false,
          },
        },
        {
          name: "project_list",
          description: "List Task Projects / workspaces in the current Keyline organization.",
          inputSchema: {
            type: "object",
            properties: {
              includeArchived: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "project_upsert",
          description: "Create or update a Keyline Task Project / workspace in the current organization. When updating an existing project by id (e.g. assigning defaultAgentId), name is optional.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Existing project ID to update; omit to create." },
              name: { type: "string", description: "Required when creating a new project; optional when updating an existing project by id." },
              description: { type: "string" },
              color: { type: "string" },
              defaultCwd: { type: "string", description: "Optional default repository/directory path for tasks in this project." },
              wikiDir: { type: "string", description: "Optional custom directory for the project's AGENTS.md & Wiki files (omit to use Keyline's clean managed folder)." },
              contextUrls: { type: "array", items: { type: "string" }, description: "Optional website URLs/domains (e.g. ['github.com/org/superun']) used to auto-detect this project in Flash/Launcher." },
              defaultAgentId: { type: "string", description: "Optional default owner partner ID for this project." },
              archived: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
      );
    }

    if (policy.artifacts || policy.team || policy.partnerAdmin) {
      tools.push(
        {
          name: "project_wiki_list",
          description: "List a Keyline project's AGENTS.md, Wiki markdown/text docs, archived Library files/assets (`files/`, `wiki/...`), repo AGENTS.md, and reference paths. Omit projectId inside a project task to inspect the current project.",
          inputSchema: {
            type: "object",
            properties: {
              projectId: { type: "string", description: "Project ID (optional when running inside a task belonging to a project)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "project_wiki_read",
          description: "Read a markdown/text document from a project's Library (e.g. 'AGENTS.md' or 'wiki/architecture.md') or its repo AGENTS.md (rootKey='repo'). For binary/non-text archived Library files (e.g. 'files/releases/cert.cer'), returns structured file metadata and local `absolutePath` instead of raw binary bytes.",
          inputSchema: {
            type: "object",
            properties: {
              projectId: { type: "string", description: "Project ID (optional when running inside a task belonging to a project)." },
              relativePath: { type: "string", description: "Relative file path inside the project Library, e.g. 'AGENTS.md', 'wiki/architecture.md', or 'files/releases/cert.cer'." },
              rootKey: { type: "string", description: "Root key: 'wiki' (default), 'repo', or 'ref:<index>'." },
            },
            required: ["relativePath"],
            additionalProperties: false,
          },
        },
        {
          name: "project_wiki_search",
          description: "Search across a project's AGENTS.md, Wiki markdown documents, and archived Library filenames (or all projects in the current org if projectId is omitted).",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Keywords or phrase to search." },
              projectId: { type: "string", description: "Optional project ID to restrict search scope." },
              limit: { type: "number", description: "Max hits (1-20, default 8)." },
            },
            required: ["query"],
            additionalProperties: false,
          },
        },
      );
      if (trustScope === "owner") {
        tools.push(
          {
            name: "project_wiki_write",
            description: "Create or update a Markdown/text document in a project's Library (such as 'AGENTS.md' or 'wiki/architecture.md'). Never pollutes the project's Git repo unless the user explicitly bound wikiDir to it. For binary/non-text project files (.cer, .certSigningRequest, .pdf, images, templates, archives), use `project_wiki_save_file` instead.",
            inputSchema: {
              type: "object",
              properties: {
                projectId: { type: "string", description: "Project ID (optional when running inside a project task)." },
                relativePath: { type: "string", description: "Relative path inside project Library, e.g. 'AGENTS.md' or 'wiki/decisions/001-sidebar.md'." },
                content: { type: "string", description: "Full UTF-8 Markdown or plain-text content to write." },
              },
              required: ["relativePath", "content"],
              additionalProperties: false,
            },
          },
          {
            name: "project_wiki_save_file",
            description:
              "Archive a durable non-Markdown or binary file (such as a public certificate .cer/.certSigningRequest, formal spec/contract PDF, brand/design image, spreadsheet, template, or reference package) directly into a project's persistent Library folder (`files/...` or alongside related docs in `wiki/...`). Provide either `sourcePath` (local file path) or `artifactId` (existing Keyline artifact/attachment). Files saved here appear directly in the Project Library sidebar tree with built-in preview/download and are indexed for future tasks. Proactively use this for durable project assets that future tasks or the owner will need again instead of leaving them only in transient task artifacts; NEVER archive one-off temp logs/screenshots, bulky installers, or private secrets (.p12/.pfx/private keys/passwords/API keys/tokens/.env).",
            inputSchema: {
              type: "object",
              properties: {
                projectId: { type: "string", description: "Project ID (optional when running inside a task belonging to a project)." },
                sourcePath: { type: "string", description: "Local file path to copy into the project Library (absolute, ~/..., or relative to current cwd). Mutually exclusive with artifactId." },
                artifactId: { type: "string", description: "Existing Keyline artifact or uploaded attachment ID to copy into the project Library. Mutually exclusive with sourcePath." },
                relativePath: { type: "string", description: "Target relative path inside the project Library, e.g. 'files/releases/Mofli-Bowong-DeveloperID-20261216.cer' or 'wiki/releases/cert.cer'. If omitted or ending with '/', saves under 'files/' (or that folder) using the source filename." },
                overwrite: { type: "boolean", description: "Whether to overwrite an existing file at the same path (default true)." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "matter_extract_wiki_adr",
            description: "Package a completed Matter's decisions, reviews, subtasks, and artifacts into a structured ADR or Postmortem Markdown draft, and optionally write it directly into the Project Wiki (`wiki/adr/...`).",
            inputSchema: {
              type: "object",
              properties: {
                rootTaskId: { type: "string", description: "Matter task ID (defaults to current Matter)." },
                projectId: { type: "string", description: "Optional target project ID." },
                kind: { type: "string", enum: ["adr", "postmortem"] },
                relativePath: { type: "string" },
                customMarkdown: { type: "string", description: "Optional refined Markdown authored by the agent." },
                writeToWiki: { type: "boolean", description: "Set true to write directly into Project Wiki." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "matter_get_trace_for_distill",
            description: "Extract concrete execution-trace tool calls, URLs, file paths, and a pre-populated deterministic 0-Token micro-tool draft from a Matter so the agent can distill repeatable workflows into a real `.kltool` script.",
            inputSchema: {
              type: "object",
              properties: {
                rootTaskId: { type: "string", description: "Matter task ID (defaults to current Matter)." },
              },
              additionalProperties: false,
            },
          },
        );
      }
    }

    if (policy.team || policy.partnerAdmin) {
      tools.push({
        name: "runtime_list_providers",
        description: "List installed/configured local CLI & ACP runtime engines (e.g. rt:codex, rt:claude, rt:gemini, rt:agy) along with readiness/health status, configured default model, and live/catalog available model IDs (models[].id & displayName). Always call this before changing a partner's runtimeProviderId or model via team_upsert_agent — never inspect Keyline's UI or SQLite.",
        inputSchema: {
          type: "object",
          properties: {
            providerId: {
              type: "string",
              description: "Optional filter by provider ID, preset, or name substring (e.g. 'rt:agy', 'agy', 'rt:gemini', 'gemini').",
            },
            includeModels: {
              type: "boolean",
              description: "Include available model catalogs for matched available providers (default true).",
            },
            refreshModels: {
              type: "boolean",
              description: "Bypass the 60s model discovery cache and re-probe live CLI models (default false).",
            },
            includeUnavailable: {
              type: "boolean",
              description: "Also include uninstalled/unavailable configured providers (default false).",
            },
          },
          additionalProperties: false,
        },
      });
    }

    if (policy.partnerAdmin) {
      tools.push(
        {
          name: "skill_upsert",
          description: "Create, update, or import a reusable shared Agent Skill folder package (SKILL.md + optional scripts/, references/, assets/) in Keyline's skill catalog so any partner can bind it via skillIds. Pass sourceDir to import a complete local skill folder, or pass id + description + instructions (+ optional files map) to create/update a skill package. Follow progressive disclosure: write a clear trigger-oriented description for L1 discovery, keep SKILL.md concise (core SOP & red lines), and put long specs/templates/scripts in references/, assets/, or scripts/.",
          inputSchema: {
            type: "object",
            properties: {
              sourceDir: { type: "string", description: "Optional absolute path to a local skill directory containing SKILL.md (and scripts/references/assets) to import as a full package." },
              id: { type: "string", description: "Lowercase kebab-case skill ID (e.g. 'motion-video-director'). Required when sourceDir is omitted." },
              name: { type: "string", description: "Human-readable skill title." },
              description: { type: "string", description: "Concise 1-2 sentence description of when and how to use this skill. Required when sourceDir is omitted." },
              instructions: { type: "string", description: "Full Markdown instructions (SOP, commands, templates, acceptance checklist). Required when sourceDir is omitted." },
              files: { type: "object", additionalProperties: { type: "string" }, description: "Optional map of relative supporting files (e.g. {'scripts/run.sh': '...', 'references/spec.md': '...'}) to write into the skill package folder." },
              replace: { type: "boolean", description: "Overwrite existing custom skill with same ID (default true)." },
            },
            additionalProperties: false,
          },
        },
        ...(trustScope === "owner" ? [{
          name: "skill_manage",
          description: "Enable, disable, or remove a skill in Keyline's shared skill catalog and refresh bound partner workspaces. Removing a skill requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Installed skill ID." },
              action: { type: "string", enum: ["enable", "disable", "remove"] },
            },
            required: ["id", "action"],
            additionalProperties: false,
          },
        }] : []),
        {
          name: "mcp_server_upsert",
          description: "Register or update a reusable external MCP server (stdio or streamable_http/sse) in Keyline's shared MCP catalog so any partner can bind it via mcpServerIds.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Lowercase identifier (a-z0-9_-, cannot be 'keyline')." },
              name: { type: "string" },
              transport: { type: "string", enum: ["stdio", "streamable_http", "sse"] },
              command: { type: "string", description: "Executable command (required for stdio)." },
              args: { type: "array", items: { type: "string" }, description: "CLI arguments (for stdio)." },
              url: { type: "string", description: "HTTP(S) endpoint URL (required for streamable_http or sse)." },
              env: { type: "object", additionalProperties: { type: "string" }, description: "Environment variables (for stdio)." },
              headers: { type: "object", additionalProperties: { type: "string" }, description: "HTTP request headers (for streamable_http or sse)." },
              enabled: { type: "boolean" },
            },
            required: ["name", "transport"],
            additionalProperties: false,
          },
        },
        ...(trustScope === "owner" ? [{
          name: "mcp_server_delete",
          description: "Delete a registered external MCP server from Keyline's shared catalog and clear its stored secrets. Requires owner approval.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Registered MCP server ID." },
            },
            required: ["id"],
            additionalProperties: false,
          },
        }] : []),
        {
          name: "team_upsert_agent",
          description: "Create or update a partner in the current organization, designing or updating their Mofli visual appearance (color, tactile material, skin, accessories) and binding shared skillIds, Keyline extensionIds, shared external mcpServerIds, capability flags, runtime engine/model/fallbacks, and optional workspace seedFiles. When updating an existing partner by id, omitted fields preserve their existing values. Always use runtime_list_providers + team_upsert_agent to inspect and switch partner engines or models — NEVER drive the Keyline desktop UI or touch SQLite.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", description: "Existing partner ID to update (supports safe partial updates — omitted fields keep their existing values); omit to create a new partner." },
              name: { type: "string", description: "Partner display name (required when creating a new partner; optional when updating by id)." },
              roleTitle: { type: "string" },
              description: { type: "string", description: "Concise responsibility summary (required when creating a new partner; optional when updating by id)." },
              systemPrompt: {
                type: "string",
                description: "Role instructions for this partner (required when creating a new partner; optional when updating by id). NEVER hardcode the organization's literal name (organizations can be renamed); use the dynamic {{org_name}} / {{org_mission}} placeholders or neutral phrasing like '本组织'.",
              },
              appearance: {
                type: "object",
                description: "Design this partner's Mofli visual appearance (color, tactile material, skin, shape, eyes, temperament, accessories). When creating a new partner, intentionally choose a vibrant, role-matched color and tactile material distinct from existing teammates instead of leaving default monochrome matte.",
                properties: {
                  color: {
                    type: "string",
                    description: "Body color ID: bleu(钴蓝), turquoise(青黛), vert(森绿), violet(紫罗兰), orange(暖橙), ambre(琥珀), rouge(朱红), rose(柔粉), brun(栗棕), gris(雾灰), creme(奶白), encre(墨黑), or a #RRGGBB hex.",
                  },
                  material: {
                    type: "string",
                    enum: [...MOFLI_VALID_MATERIALS],
                    description: "Surface tactile material: ceramic(陶瓷), clay(陶泥), vinyl(乙烯), fluffy(毛绒), felt(毛毡), velvet(丝绒), paper(纸感), matte(哑光).",
                  },
                  skin: {
                    type: "string",
                    enum: [...MOFLI_VALID_SKIN_IDS],
                    description: "Character base: mofli-dough(棉花糖), mofli-bean(豆豆), mofli-stone(鹅卵石), bloub-reference(经典团).",
                  },
                  shape: {
                    type: "string",
                    enum: [...MOFLI_VALID_SHAPE_IDS],
                    description: "Optional torso silhouette shape ID.",
                  },
                  preset: {
                    type: "string",
                    description: "Optional starter preset (gentleman, scholar, artist, cool, royal, sprout, angel, dapper-cat, bunny, puppy, wizard, dj, imp, cherub, pirate, chef, baby, kitsune).",
                  },
                  eyes: {
                    type: "string",
                    enum: [...MOFLI_VALID_EYES],
                    description: "Eye style: solid or socket.",
                  },
                  temperament: {
                    type: "string",
                    enum: [...MOFLI_VALID_TEMPERAMENTS],
                    description: "Animation temperament: mellow, spry, steady, or classic.",
                  },
                  accessories: {
                    type: "array",
                    maxItems: 4,
                    items: { type: "string" },
                    description: "1-3 role-matched accessory IDs (e.g. square-glasses, round-glasses, sunglasses, monocle, hat, beret, crown, witch-hat, beanie, cap, sprout, antenna, headphones, cat-ears, fox-ears, scarf, necktie, bow, cape-collar, orbit-stars, cheek-blush).",
                  },
                },
                additionalProperties: false,
              },
              runtimeProviderId: {
                type: "string",
                description: "Optional runtime provider ID from runtime_list_providers (e.g. 'rt:codex', 'rt:claude', 'rt:gemini', 'rt:agy'); defaults to a ready local CLI when creating. When changing an existing partner's runtimeProviderId without specifying model, the old engine's model override is automatically cleared.",
              },
              model: {
                type: "string",
                description: "Optional model ID override for the chosen runtime provider (use an exact models[].id from runtime_list_providers, e.g. 'gemini-4-neon-xhigh' for rt:agy); pass empty string '' to clear override and follow the CLI's default model.",
              },
              fallbackRuntimeProviderIds: {
                type: "array",
                items: { type: "string" },
                description: "Optional ordered fallback runtime provider IDs (from runtime_list_providers) used for automatic failover when the primary engine is rate-limited or unavailable.",
              },
              skillIds: { type: "array", items: { type: "string" }, description: "Shared skill IDs to bind and sync into the partner workspace." },
              extensionIds: { type: "array", items: { type: "string" }, description: "Allowed Keyline tool/extension IDs or ['*'] for all." },
              mcpServerIds: { type: "array", items: { type: "string" }, description: "Shared external MCP server IDs from mcp_server_list / mcp_server_upsert." },
              team: { type: "boolean", description: "Allow team collaboration tools (default true)." },
              extensions: { type: "boolean", description: "Allow Keyline tool/extension access (default true)." },
              partnerAdmin: { type: "boolean", description: "Grant partner/skill/MCP catalog admin privilege (default false)." },
              memoryMode: { type: "string", enum: ["private_only", "read_global_write_private", "shared_global"] },
              workspacePolicy: { type: "string", enum: ["shared", "isolated_dir", "git_worktree"] },
              defaultCwd: { type: "string" },
              seedFiles: {
                type: "array",
                maxItems: 24,
                description: "Optional template, scaffold, or script files to pre-populate into the partner's persistent workspace directory.",
                items: {
                  type: "object",
                  properties: {
                    relativePath: { type: "string" },
                    content: { type: "string" },
                  },
                  required: ["relativePath", "content"],
                  additionalProperties: false,
                },
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: "connector_list",
          description: "List Keyline's native external platform connectors (Feishu / Lark, DingTalk, WeChat iLink, WeCom Smart Bot, Reddit, Webhook) with binding policies, live connection status, and channel counts. Secrets are redacted. Always use this instead of querying SQLite or inspecting UI.",
          inputSchema: {
            type: "object",
            properties: {
              agentId: { type: "string", description: "Optional filter by partner agentId." },
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "connector_qr_begin",
          description: "Start Keyline's native QR device-authorization onboarding flow for WeChat (个人微信 iLink), Feishu / Lark (飞书), or DingTalk (钉钉). Returns sessionId, verificationUri, and a ready-to-render keyline-card (`cardSnippet`) that displays a live scannable QR code with automatic polling directly inside the chat stream. WARNING: For Feishu, this registers a BRAND-NEW bot app — if a Feishu connector ALREADY exists and you only need document/wiki/drive permissions or CLI/MCP linkage, NEVER call connector_qr_begin; call feishu_oauth_begin or feishu_bridge_sync instead. Never drive the desktop UI to show QR codes.",
          inputSchema: {
            type: "object",
            properties: {
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat"] },
              agentId: { type: "string", description: "Target partner agentId to bind after the user scans. Defaults to the current partner if omitted." },
              feishuRegion: { type: "string", enum: ["feishu", "lark"], description: "Only for platform='feishu': 'feishu' (China) or 'lark' (Global)." },
              label: { type: "string", description: "Optional custom display label for this connector." },
            },
            required: ["platform"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_qr_poll",
          description: "Poll an active QR onboarding session (WeChat / Feishu / DingTalk) and automatically save & start the partner connector binding once the user finishes scanning on mobile. Space retries by >=5-10s rather than 1s loops.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              agentId: { type: "string" },
              label: { type: "string" },
            },
            required: ["sessionId", "agentId"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_upsert",
          description: "Create or update a partner's native external platform connector (WeCom Smart Bot via Bot ID + Secret long connection, WeChat iLink via Bot Token, Feishu, DingTalk, Reddit, Webhook) directly via Keyline's connector manager and start it immediately. Always use this tool instead of clicking desktop settings or touching SQLite.",
          inputSchema: {
            type: "object",
            properties: {
              agentId: { type: "string", description: "Target partner agentId." },
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
              bindingId: { type: "string", description: "Optional existing bindingId to update in place." },
              endpointId: { type: "string", description: "Optional existing endpointId to update in place." },
              label: { type: "string", description: "Human-friendly connection display name." },
              enabled: { type: "boolean", description: "Whether to start the connector immediately (defaults to true)." },
              externalAppId: { type: "string", description: "Optional platform app/bot identifier (auto-derived from secrets.botId / appId / clientId when omitted)." },
              domain: { type: "string", description: "Optional platform domain/endpoint URL (e.g. 'feishu'/'lark', WeChat iLink base URL, or WeCom WebSocket URL)." },
              robotCode: { type: "string", description: "Optional DingTalk robotCode." },
              webhookFormat: { type: "string", enum: ["generic", "slack", "discord", "wecom"] },
              pollUrl: { type: "string", description: "Optional JSON feed poll URL for webhook platform." },
              subreddits: { type: "array", items: { type: "string" } },
              keywords: { type: "array", items: { type: "string" } },
              pollIntervalSec: { type: "integer" },
              secrets: {
                type: "object",
                description: "Platform credentials stored securely in Keyline keychain (never echoed back).",
                properties: {
                  appId: { type: "string" },
                  appSecret: { type: "string" },
                  clientId: { type: "string" },
                  clientSecret: { type: "string" },
                  robotCode: { type: "string" },
                  botToken: { type: "string" },
                  botId: { type: "string" },
                  botSecret: { type: "string" },
                  webhookUrl: { type: "string" },
                  webhookSecret: { type: "string" },
                  redditClientId: { type: "string" },
                  redditClientSecret: { type: "string" },
                  redditRefreshToken: { type: "string" },
                },
                additionalProperties: false,
              },
              modes: { type: "array", items: { type: "string", enum: ["interactive", "observe_and_digest", "draft_and_approve"] } },
              outboundPolicy: { type: "string", enum: ["read_only", "require_approval", "auto_in_allowlist"] },
              scope: {
                type: "object",
                properties: {
                  allowDm: { type: "boolean" },
                  dmPolicy: { type: "string", enum: ["owner_only", "allowlist", "open"] },
                  ownerCanonicalIds: { type: "array", items: { type: "string" } },
                  allowSenderIds: { type: "array", items: { type: "string" } },
                  groupPolicy: { type: "string", enum: ["disabled", "mention_only", "allowlist", "all_messages"] },
                  groupReplyMode: { type: "string", enum: ["mention_only", "smart_judge"] },
                  typingReaction: { type: "boolean" },
                  allowChatIds: { type: "array", items: { type: "string" } },
                  pollIntervalSec: { type: "integer" },
                },
                additionalProperties: false,
              },
              relayPolicy: {
                type: "object",
                properties: {
                  allowInternalCollab: { type: "boolean" },
                  allowInGroupRelay: { type: "boolean" },
                  maxGroupRelayHops: { type: "integer" },
                },
                additionalProperties: false,
              },
              triagePolicy: {
                type: "object",
                properties: {
                  enabled: { type: "boolean" },
                  notifyOnUrgency: { type: "string", enum: ["P0", "P1", "P2"] },
                  urgentKeywords: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
            required: ["agentId", "platform"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_test",
          description: "Verify connectivity and credentials for an existing connector (by bindingId/endpointId) or candidate credentials before saving.",
          inputSchema: {
            type: "object",
            properties: {
              bindingId: { type: "string" },
              endpointId: { type: "string" },
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
              domain: { type: "string" },
              externalAppId: { type: "string" },
              secrets: {
                type: "object",
                properties: {
                  appId: { type: "string" },
                  appSecret: { type: "string" },
                  clientId: { type: "string" },
                  clientSecret: { type: "string" },
                  robotCode: { type: "string" },
                  botToken: { type: "string" },
                  botId: { type: "string" },
                  botSecret: { type: "string" },
                  webhookUrl: { type: "string" },
                  webhookSecret: { type: "string" },
                },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: "connector_delete",
          description: "Remove a partner's external platform connector binding and stop its connection cleanly.",
          inputSchema: {
            type: "object",
            properties: {
              bindingId: { type: "string" },
            },
            required: ["bindingId"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_update_binding",
          description: "Update a partner's existing native external connector binding (enable/disable, modes, DM/group scope, allowChatIds, ownerCanonicalIds, outboundPolicy, relayPolicy, triagePolicy) cleanly without touching SQLite or UI.",
          inputSchema: {
            type: "object",
            properties: {
              bindingId: { type: "string" },
              enabled: { type: "boolean" },
              modes: { type: "array", items: { type: "string", enum: ["interactive", "observe_and_digest", "draft_and_approve"] } },
              outboundPolicy: { type: "string", enum: ["read_only", "require_approval", "auto_in_allowlist"] },
              scope: {
                type: "object",
                properties: {
                  allowDm: { type: "boolean" },
                  dmPolicy: { type: "string", enum: ["owner_only", "allowlist", "open"] },
                  ownerCanonicalIds: { type: "array", items: { type: "string" } },
                  allowSenderIds: { type: "array", items: { type: "string" } },
                  groupPolicy: { type: "string", enum: ["disabled", "mention_only", "allowlist", "all_messages"] },
                  groupReplyMode: { type: "string", enum: ["mention_only", "smart_judge"] },
                  typingReaction: { type: "boolean" },
                  allowChatIds: { type: "array", items: { type: "string" } },
                  pollIntervalSec: { type: "integer" },
                },
                additionalProperties: false,
              },
              relayPolicy: {
                type: "object",
                properties: {
                  allowInternalCollab: { type: "boolean" },
                  allowInGroupRelay: { type: "boolean" },
                  maxGroupRelayHops: { type: "integer" },
                },
                additionalProperties: false,
              },
              triagePolicy: {
                type: "object",
                properties: {
                  enabled: { type: "boolean" },
                  notifyOnUrgency: { type: "string", enum: ["P0", "P1", "P2"] },
                  urgentKeywords: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
            required: ["bindingId"],
            additionalProperties: false,
          },
        },
        {
          name: "connector_list_chats",
          description: "Inspect a partner's discovered external chats/groups (externalChatId, channelId, sourceKind, title, trustScope) and recent inbound events to verify connectivity or find group chat IDs. Automatically refreshes joined group lists from platforms that support it (such as Feishu) unless refresh=false.",
          inputSchema: {
            type: "object",
            properties: {
              agentId: { type: "string" },
              platform: { type: "string", enum: ["feishu", "dingtalk", "wechat", "wecom", "reddit", "webhook"] },
              refresh: { type: "boolean", description: "Pull latest joined groups from the platform before listing (default: true)." },
              includeRecentEvents: { type: "boolean" },
              limit: { type: "integer" },
            },
            required: ["agentId"],
            additionalProperties: false,
          },
        },
      );
    }

    const feishuEndpoints = ctx.store.connectors.listEndpoints("feishu");
    const hasAnyFeishuConnector = feishuEndpoints.length > 0;
    const agentHasFeishuBinding = ctx.store.connectors
      .listPartnerConnectors(grant.agentId)
      .some((r) => r.endpoint.platform === "feishu" && r.binding.enabled);

    if (ctx.callbacks.onFeishuDocRead && hasAnyFeishuConnector && trustScope === "owner") {
      tools.push(
        {
          name: "feishu_workspace_status",
          description: "Inspect Keyline's existing Feishu / Lark bot connector(s), their App ID, User OAuth authorization status & scopes, and whether lark-cli or official lark-mcp is linked to the existing bot (including `cli.installed`, `cli.path`, `cli.configuredForThisApp`, and `cli.profileName`). Always call this before asking about Feishu setup; if `cli.configuredForThisApp` is already true, use `lark-cli --profile <cli.profileName>` directly and do NOT call `feishu_bridge_sync` again.",
          inputSchema: {
            type: "object",
            properties: {
              endpointId: { type: "string", description: "Optional specific Feishu connector endpointId." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "feishu_doc_read",
          description: "Read a Feishu / Lark document, Wiki page, Sheet, or Bitable directly via Feishu OpenAPI using Keyline's existing Feishu connector (auto-prefers User OAuth if authorized, otherwise Bot identity). ALWAYS use this FIRST for feishu.cn / larksuite.com / larkoffice.com doc links instead of browser_open! For Bitables (including Wiki-wrapped Bitables), automatically honors `?table=...&view=...` in the URL (applying view filtering & sorting), auto-paginates up to `maxRecords` (default 500, up to 2000 per call), and returns `meta.tables`, `meta.views`, `meta.total`, `meta.hasMore`, and `meta.nextPageToken` for unlimited pagination via `pageToken`. Also supports `tableId`, `viewId`, `fieldNames`, `filter`, `sort`, and Sheet `sheetId`/`range`. When permissions are missing (99991672 app scope, 99991679/user_oauth_required, or 1770032 doc permission), returns structured guidance with a ready-to-render permission card or OAuth upgrade instruction.",
          inputSchema: {
            type: "object",
            properties: {
              urlOrToken: { type: "string", description: "Full Feishu/Lark URL (e.g. https://xxx.feishu.cn/docx/..., /wiki/..., /sheets/...?sheet=..., /base/...?table=...&view=...) or document/wiki token." },
              kind: { type: "string", enum: ["auto", "docx", "doc", "wiki", "sheet", "bitable", "file", "folder"], description: "Optional explicit resource type; defaults to 'auto'." },
              endpointId: { type: "string", description: "Optional Feishu connector endpointId if multiple bots are connected." },
              authMode: { type: "string", enum: ["auto", "user", "bot"], description: "Identity preference: 'auto' (default, prefers owner User OAuth then Bot), 'user', or 'bot'." },
              maxChars: { type: "integer", description: "Optional maximum characters to return (default 30000 for docs, 60000 for bitable/sheet, max 120000)." },
              tableId: { type: "string", description: "Bitable only: explicit table_id (overrides `?table=` in URL)." },
              viewId: { type: "string", description: "Bitable only: explicit view_id to apply that view's filter & sort (overrides `?view=` in URL)." },
              sheetId: { type: "string", description: "Spreadsheet only: explicit sheet_id (overrides `?sheet=` in URL)." },
              range: { type: "string", description: "Spreadsheet only: cell range such as 'A1:Z200' or 'A1:AZ500'." },
              pageSize: { type: "integer", description: "Bitable only: API page size per request (1-500, default 500)." },
              maxRecords: { type: "integer", description: "Bitable only: max records to auto-paginate in one call (1-2000, default 500 for single table)." },
              pageToken: { type: "string", description: "Bitable only: continuation cursor from previous `meta.nextPageToken` to fetch subsequent pages." },
              fieldNames: { type: "array", items: { type: "string" }, description: "Bitable only: optional list of column names to return for compact output on wide tables." },
              filter: { type: "object", description: "Bitable only: optional Feishu records/search filter object `{ conjunction: 'and'|'or', conditions: [...] }`." },
              sort: {
                type: "array",
                description: "Bitable only: optional sort rules `[{ field_name, desc }]`.",
                items: {
                  type: "object",
                  properties: {
                    field_name: { type: "string" },
                    desc: { type: "boolean" },
                  },
                  required: ["field_name"],
                  additionalProperties: false,
                },
              },
            },
            required: ["urlOrToken"],
            additionalProperties: false,
          },
        },
        {
          name: "feishu_doc_search",
          description: "Search Feishu / Lark cloud docs, wikis, sheets, and bitables by keyword via Feishu OpenAPI (uses owner User OAuth on the existing Feishu connector). If User OAuth is not yet authorized, returns guidance to call feishu_oauth_begin.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Search keyword." },
              docsTypes: { type: "array", items: { type: "string" }, description: "Optional filter e.g. ['docx','wiki','sheet','bitable']." },
              count: { type: "integer", description: "Number of results (1-50, default 15)." },
              offset: { type: "integer", description: "Pagination offset (default 0)." },
              endpointId: { type: "string", description: "Optional Feishu connector endpointId." },
            },
            required: ["query"],
            additionalProperties: false,
          },
        },
        {
          name: "feishu_wiki_list",
          description: "List Feishu / Lark Wiki spaces (when spaceId is omitted) or child nodes inside a Wiki space using Keyline's existing Feishu connector.",
          inputSchema: {
            type: "object",
            properties: {
              spaceId: { type: "string", description: "Optional Wiki space_id to list nodes inside." },
              parentNodeToken: { type: "string", description: "Optional parent_node_token for nested Wiki browsing." },
              pageSize: { type: "integer", description: "Page size (1-50, default 25)." },
              endpointId: { type: "string", description: "Optional Feishu connector endpointId." },
              authMode: { type: "string", enum: ["auto", "user", "bot"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "feishu_drive_list",
          description: "List files and folders in Feishu / Lark Drive using Keyline's existing Feishu connector.",
          inputSchema: {
            type: "object",
            properties: {
              folderToken: { type: "string", description: "Optional folder token; omit to list root space." },
              pageSize: { type: "integer", description: "Page size (1-50, default 25)." },
              endpointId: { type: "string", description: "Optional Feishu connector endpointId." },
              authMode: { type: "string", enum: ["auto", "user", "bot"] },
            },
            additionalProperties: false,
          },
        },
        {
          name: "feishu_oauth_begin",
          description: "Initiate Feishu / Lark User OAuth 2.0 Device Flow on the EXISTING Feishu connector's App ID (NEVER creates a new bot!). Returns a ready-to-render `connector_qr` (flow='feishu_user_oauth') keyline-card so the user can scan once in chat to grant read permissions for their personal docs/wikis/drive. If the existing app lacks console scopes, automatically returns an `action` card linking straight to that App ID's Feishu permission page.",
          inputSchema: {
            type: "object",
            properties: {
              endpointId: { type: "string", description: "Optional existing Feishu connector endpointId." },
              scopes: { type: "array", items: { type: "string" }, description: "Optional additional OAuth scopes to request alongside default doc read scopes." },
              includeDefaultDocScopes: { type: "boolean", description: "Include default read-only docs/wiki/drive/search scopes (default true)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "feishu_oauth_poll",
          description: "Poll an active Feishu User OAuth device session initiated by feishu_oauth_begin and persist the authorized user token + refresh token into Keyline's keychain. Space retries by >=5-10s rather than 1s loops.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
            },
            required: ["sessionId"],
            additionalProperties: false,
          },
        },
        {
          name: "feishu_bridge_sync",
          description: "Reuse Keyline's EXISTING Feishu connector credentials (App ID + App Secret from Keychain, without ever exposing the secret or creating a new bot) to sync `~/.lark-cli/config.json` for official `lark-cli` and/or register & bind the official `@larksuiteoapi/lark-mcp` MCP server. Only call this when `feishu_workspace_status` shows `cli.configuredForThisApp === false` (for `lark_cli`) or `larkMcp.registered === false` / unbound (for `lark_mcp`); if `cli.configuredForThisApp` is already true, skip calling this tool and use `lark-cli` directly.",
          inputSchema: {
            type: "object",
            properties: {
              target: { type: "string", enum: ["lark_cli", "lark_mcp", "both"], description: "What to link with the existing Feishu connector: 'lark_cli', 'lark_mcp', or 'both'." },
              endpointId: { type: "string", description: "Optional existing Feishu connector endpointId." },
              profileName: { type: "string", description: "Optional lark-cli profile name (defaults to 'default' if empty or 'keyline')." },
              bindToAgentId: { type: "string", description: "Optional partner agentId to bind `feishu-lark-mcp` to (defaults to current partner)." },
            },
            required: ["target"],
            additionalProperties: false,
          },
        },
      );
    } else if (ctx.callbacks.onFeishuDocRead && agentHasFeishuBinding && trustScope !== "owner") {
      // External colleague chats: strictly read-only Bot identity only (never owner's User OAuth)
      tools.push({
        name: "feishu_doc_read",
        description: "Read a Feishu / Lark document, Wiki page, Sheet, or Bitable that has been explicitly shared with this Feishu bot (runs strictly under Bot identity; never accesses the owner's private documents). Supports URL `?table=...&view=...` view filtering and Bitable pagination via `tableId`, `viewId`, `maxRecords`, `pageToken`, and `fieldNames`.",
        inputSchema: {
          type: "object",
          properties: {
            urlOrToken: { type: "string", description: "Full Feishu/Lark document or Wiki URL or token." },
            kind: { type: "string", enum: ["auto", "docx", "doc", "wiki", "sheet", "bitable"] },
            maxChars: { type: "integer" },
            tableId: { type: "string" },
            viewId: { type: "string" },
            sheetId: { type: "string" },
            range: { type: "string" },
            pageSize: { type: "integer" },
            maxRecords: { type: "integer" },
            pageToken: { type: "string" },
            fieldNames: { type: "array", items: { type: "string" } },
          },
          required: ["urlOrToken"],
          additionalProperties: false,
        },
      });
    }

    if (ctx.callbacks.onGitHubStatus && trustScope === "owner") {
      const githubEndpoints = ctx.store.connectors.listEndpoints("github").filter((ep) => ep.enabled);
      if (githubEndpoints.length > 0) {
        tools.push(
          {
            name: "github_connections_status",
            description: "List Keyline's software-level GitHub account connections (endpointId, label, login, API base URL, scopes). Use endpointId if multiple GitHub accounts are connected.",
            inputSchema: {
              type: "object",
              properties: {
                endpointId: { type: "string", description: "Optional specific GitHub connection endpointId." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "github_repo_list",
            description: "List accessible GitHub repositories for a connected software-level GitHub account.",
            inputSchema: {
              type: "object",
              properties: {
                endpointId: { type: "string" },
                query: { type: "string", description: "Optional substring filter on repo name or description." },
                perPage: { type: "integer" },
                page: { type: "integer" },
              },
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_list",
            description: "List Issues (and optionally Pull Requests) in a GitHub repository (owner/repo) via Keyline's software-level GitHub connection.",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format or GitHub URL." },
                state: { type: "string", enum: ["open", "closed", "all"] },
                labels: { type: "array", items: { type: "string" } },
                perPage: { type: "integer" },
                includePullRequests: { type: "boolean", description: "Set false to exclude Pull Requests (default true)." },
                endpointId: { type: "string" },
              },
              required: ["repo"],
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_read",
            description: "Read full details and comments of a GitHub Issue or Pull Request.",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format or GitHub URL." },
                issueNumber: { type: "integer", description: "Issue or PR number." },
                includeComments: { type: "boolean" },
                maxComments: { type: "integer" },
                endpointId: { type: "string" },
              },
              required: ["repo", "issueNumber"],
              additionalProperties: false,
            },
          },
          {
            name: "github_pr_read",
            description: "Read Pull Request metadata, branch refs, and changed files / diff patches.",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format or GitHub URL." },
                pullNumber: { type: "integer", description: "Pull Request number." },
                includeFiles: { type: "boolean" },
                maxFiles: { type: "integer" },
                endpointId: { type: "string" },
              },
              required: ["repo", "pullNumber"],
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_search",
            description: "Search GitHub Issues and Pull Requests by keyword (optionally scoped to a repository).",
            inputSchema: {
              type: "object",
              properties: {
                query: { type: "string", description: "GitHub issue search query." },
                repo: { type: "string", description: "Optional owner/repo scope." },
                perPage: { type: "integer" },
                endpointId: { type: "string" },
              },
              required: ["query"],
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_comment",
            description: "Post a Markdown comment on a GitHub Issue or Pull Request using Keyline's software-level GitHub connection. Automatically records posted comment IDs to prevent watcher self-echo loops; requires user approval unless running inside an auto_reply GitHub watcher.",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format." },
                issueNumber: { type: "integer", description: "Issue or PR number." },
                body: { type: "string", description: "Markdown comment content." },
                endpointId: { type: "string" },
              },
              required: ["repo", "issueNumber", "body"],
              additionalProperties: false,
            },
          },
          {
            name: "github_issue_create",
            description: "Create a new GitHub Issue in a repository (requires user approval).",
            inputSchema: {
              type: "object",
              properties: {
                repo: { type: "string", description: "Repository in owner/repo format." },
                title: { type: "string", description: "Issue title." },
                body: { type: "string", description: "Optional Markdown body." },
                labels: { type: "array", items: { type: "string" } },
                endpointId: { type: "string" },
              },
              required: ["repo", "title"],
              additionalProperties: false,
            },
          },
          {
            name: "github_watcher_list",
            description: "List GitHub repository event watchers configured in Keyline's Automation Center.",
            inputSchema: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
          },
        );
      }
    }

    if (ctx.callbacks.browser && trustScope === "owner") {
      tools.push(
        {
          name: "browser_open",
          description: "Open a webpage inside Keyline's embedded multi-tab browser (prefer Keyline's embedded browser tools over desktop Computer Use for webpage operations). NOTE: For Feishu/Lark docs/wikis when a Feishu connector exists, ALWAYS try `feishu_doc_read` and its permission/OAuth guidance BEFORE falling back to browser_open. Automatically isolates tabs per task and agent so concurrent tasks/agents never overwrite each other. Returns tabId, url, title, and isNewTab.",
          inputSchema: {
            type: "object",
            properties: {
              url: { type: "string", description: "Target HTTP(S) URL to open." },
              tabId: { type: "string", description: "Optional existing tabId owned by your task/agent to navigate in place." },
              profileId: { type: "string", description: "Optional isolated cookie/session profile ID (e.g. 'default', 'work', 'personal', 'ephemeral')." },
              newTab: { type: "boolean", description: "Set true to open an additional tab owned by your task/agent alongside existing ones." },
            },
            required: ["url"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_list_tabs",
          description: "List all embedded browser tabs owned by your current task and agent (with tabId, url, title, isActive, controlState).",
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: "browser_switch_tab",
          description: "Switch your task/agent's default active browser tab to another tabId owned by you.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Target tabId returned by browser_open or browser_list_tabs." },
            },
            required: ["tabId"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_snapshot",
          description: "Read a webpage's compact text excerpt and indexed interactive elements (ref='e1', 'e2', ... with tag, role, label, type, value, href). Call this before browser_click or browser_type.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              maxElements: { type: "integer", description: "Maximum interactive elements to index (default 80, max 200)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "browser_click",
          description: "Click an interactive element on your webpage tab by its snapshot ref (e.g. 'e12') or CSS selector.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              ref: { type: "string", description: "Element ref returned by browser_snapshot (e.g. 'e12')." },
              selector: { type: "string", description: "Optional CSS selector fallback when ref is unavailable." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "browser_type",
          description: "Type text into an input, textarea, select, or contenteditable element by ref or CSS selector (compatible with React/Vue inputs).",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              ref: { type: "string", description: "Element ref returned by browser_snapshot." },
              selector: { type: "string", description: "Optional CSS selector fallback." },
              text: { type: "string", description: "Text to type." },
              clear: { type: "boolean", description: "Replace existing value before typing (default true)." },
              submit: { type: "boolean", description: "Press Enter / submit parent form after typing (default false)." },
            },
            required: ["text"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_scroll",
          description: "Scroll your webpage tab up, down, to top, or to bottom.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              direction: { type: "string", enum: ["down", "up", "top", "bottom"] },
              amountPx: { type: "integer", description: "Pixels to scroll for up/down (default 640)." },
            },
            required: ["direction"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_navigate",
          description: "Navigate your webpage tab to a new URL, go back/forward in history, or reload the current page.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              action: { type: "string", enum: ["url", "back", "forward", "reload"] },
              url: { type: "string", description: "Required when action is 'url'." },
            },
            required: ["action"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_screenshot",
          description: "Capture a PNG screenshot of your webpage tab and optionally publish it as a conversation artifact so the user can view it inline.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              saveAsArtifact: { type: "boolean", description: "Save PNG as a Keyline conversation artifact (default true)." },
              name: { type: "string", description: "Optional PNG filename (default 'browser-screenshot.png')." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "browser_diagnostics",
          description: "Inspect captured console.error / console.warn messages, uncaught page exceptions, and failed fetch/XHR network requests (>=400) from a webpage tab for web debugging.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              includeWarnings: { type: "boolean", description: "Include console.warn entries in addition to errors (default false)." },
              limit: { type: "integer", description: "Max diagnostic entries to return (1-60, default 30)." },
            },
            additionalProperties: false,
          },
        },
        {
          name: "browser_request_takeover",
          description: "Pause web automation on this tab and invite the human user to take over directly inside Keyline's embedded browser (for login/QR scan, CAPTCHA, payment, final submit confirmation, or manual steps). Reveals this tab inside Keyline and surfaces a resume decision card on Desktop & Mobile IM. This call blocks until the user hands control back or cancels—await it directly without a short yield timeout, and once control returns call browser_snapshot first to inspect the updated page.",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId; defaults to your task/agent's active tab." },
              reason: { type: "string", enum: ["login", "captcha", "payment", "confirm_submit", "manual_step"] },
              summary: { type: "string", description: "Clear 1-2 sentence instruction telling the user what to do before clicking '已完成，交还伙伴继续'." },
            },
            required: ["reason", "summary"],
            additionalProperties: false,
          },
        },
        {
          name: "browser_close",
          description: "Close your task/agent's browser tab cleanly (never affects other tasks or user tabs).",
          inputSchema: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "Optional tabId to close; defaults to your task/agent's active tab." },
            },
            additionalProperties: false,
          },
        },
      );
    }

    if (trustScope === "owner") {
      tools.push(
        {
          name: "web_watcher_list",
          description: "List first-class WebWatchers monitoring URLs with 0-Token SHA-1 diff gating.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          name: "web_watcher_upsert",
          description: "Create or update a WebWatcher that monitors a webpage URL (with optional CSS selector or JSON path) and wakes a partner only when extracted content changes (0-Token diff gate).",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              url: { type: "string" },
              selector: { type: "string", description: "Optional #id, .class, HTML tag, or JSON dotted path." },
              extractMode: { type: "string", enum: ["text", "html", "links", "json"] },
              intervalMinutes: { type: "integer", description: "Check interval in minutes (5-10080, default 60)." },
              promptTemplate: { type: "string" },
            },
            required: ["title", "url"],
            additionalProperties: false,
          },
        },
        {
          name: "web_watcher_manage",
          description: "Enable, disable, or delete a WebWatcher by ID.",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
              action: { type: "string", enum: ["enable", "disable", "delete"] },
            },
            required: ["id", "action"],
            additionalProperties: false,
          },
        },
      );

      if (ctx.callbacks.asyncCommands) {
        tools.push(
          {
            name: "async_command_start",
            description: "Run a long-running local shell command (build, archive, test suite, deploy, or capped-interval remote CI/status watcher script expected to take >20-30s) inside Keyline's host process with 0-token event-driven wakeup. Returns immediately with jobId and logPath. After calling this tool, briefly tell the user what is running and FINISH your turn immediately—do NOT poll or wait. Keyline listens for process exit (or timeout) and wakes you automatically within milliseconds with exitCode and trailing output. For short commands (<20-30s), run them synchronously in your normal shell instead.",
            inputSchema: {
              type: "object",
              properties: {
                command: { type: "string", description: "Shell command or script to execute in Keyline's host process." },
                label: { type: "string", description: "Short human-readable task label shown in UI status and wakeup notices (e.g. 'iOS Release 构建')." },
                cwd: { type: "string", description: "Optional working directory (absolute or relative to workspace cwd; defaults to current workspace cwd)." },
                timeoutSec: { type: "integer", description: "Maximum runtime in seconds before Keyline terminates the process tree and wakes you (1-7200, default 1800)." },
                wakeNote: { type: "string", description: "Optional concise reminder for yourself upon wakeup (e.g. '构建成功后继续上传 TestFlight，失败则分析报错')." },
                wakeOnComplete: { type: "boolean", description: "Automatically wake you when the command exits or times out (default true)." },
              },
              required: ["command"],
              additionalProperties: false,
            },
          },
          {
            name: "async_command_status",
            description: "Inspect one host async command by jobId, or list active/recent async commands in the current task/channel. Do NOT call this in a polling loop after async_command_start—Keyline wakes you automatically on completion.",
            inputSchema: {
              type: "object",
              properties: {
                jobId: { type: "string", description: "Optional jobId returned by async_command_start; omit to list jobs in this task/channel." },
                tailChars: { type: "integer", description: "Max trailing output characters to include (0-12000, default 3000)." },
              },
              additionalProperties: false,
            },
          },
          {
            name: "async_command_cancel",
            description: "Terminate a running host async command (and its entire process tree) by jobId and suppress its completion wakeup.",
            inputSchema: {
              type: "object",
              properties: {
                jobId: { type: "string", description: "The jobId returned by async_command_start." },
                reason: { type: "string", description: "Optional reason for cancelling the background command." },
              },
              required: ["jobId"],
              additionalProperties: false,
            },
          },
        );
      }

      if (process.platform === "darwin") {
        tools.push(
          {
            name: "apple_calendar_list",
            description: "List upcoming macOS Apple Calendar events for the next N days.",
            inputSchema: {
              type: "object",
              properties: {
                daysAhead: { type: "integer", description: "Days ahead to scan (1-90, default 7)." },
                calendarName: { type: "string" },
                limit: { type: "integer" },
              },
              additionalProperties: false,
            },
          },
          {
            name: "apple_calendar_create",
            description: "Create a new event in macOS Apple Calendar.",
            inputSchema: {
              type: "object",
              properties: {
                calendarName: { type: "string" },
                summary: { type: "string" },
                startIso: { type: "string" },
                endIso: { type: "string" },
                location: { type: "string" },
                notes: { type: "string" },
              },
              required: ["summary", "startIso", "endIso"],
              additionalProperties: false,
            },
          },
          {
            name: "apple_reminders_list",
            description: "List macOS Apple Reminders items.",
            inputSchema: {
              type: "object",
              properties: {
                listName: { type: "string" },
                includeCompleted: { type: "boolean" },
                limit: { type: "integer" },
              },
              additionalProperties: false,
            },
          },
          {
            name: "apple_reminders_create",
            description: "Create a new reminder in macOS Apple Reminders.",
            inputSchema: {
              type: "object",
              properties: {
                listName: { type: "string" },
                name: { type: "string" },
                body: { type: "string" },
                dueIso: { type: "string" },
              },
              required: ["name"],
              additionalProperties: false,
            },
          },
          {
            name: "apple_mail_search",
            description: "Search recent inbox messages in macOS Apple Mail.",
            inputSchema: {
              type: "object",
              properties: {
                query: { type: "string" },
                unreadOnly: { type: "boolean" },
                limit: { type: "integer" },
              },
              additionalProperties: false,
            },
          },
        );
      }
    }

    const isReadonlyMode = grant.agent.executionSafetyMode === "readonly";
    const readonlyHiddenTools = isReadonlyMode
      ? new Set([
        "skill_install",
        "skill_bind",
        "skill_sync",
        "skill_upsert",
        "skill_manage",
        "schedule_upsert",
        "schedule_manage",
        "watcher_upsert",
        "watcher_manage",
        "quick_action_upsert",
        "quick_action_delete",
        "project_upsert",
        "project_wiki_write",
        "project_wiki_save_file",
        "web_watcher_upsert",
        "web_watcher_manage",
        "apple_calendar_create",
        "apple_reminders_create",
        "mcp_server_upsert",
        "mcp_server_delete",
        "team_upsert_agent",
        "connector_upsert",
        "connector_delete",
        "connector_update_binding",
        "async_command_start",
        "async_command_cancel",
      ])
      : undefined;

    const seenNames = new Set<string>();
    const deduped: McpToolDescriptor[] = [];
    for (const tool of tools) {
      if (readonlyHiddenTools?.has(tool.name)) continue;
      if (seenNames.has(tool.name)) continue;
      seenNames.add(tool.name);
      deduped.push(annotateKeylineMcpTool(tool));
    }
    return deduped;
  }
