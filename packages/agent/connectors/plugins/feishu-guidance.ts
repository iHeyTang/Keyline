import { parseStoredUserOAuthState, resolveLarkCliWritableDirs } from "./feishu-workspace.ts";
import type { LegacyConnectorGuidance } from "./bundled-capabilities.ts";

/** Preserve the original connector behavior for older setups and external chats. */
export const legacyFeishuGuidance: LegacyConnectorGuidance = {
  skillIds: ["feishu-liaison"],
  writableDirs: store => store.listEndpoints("feishu").some(ep => ep.enabled)
    ? resolveLarkCliWritableDirs({ensureTokenDir:true}) : [],
  ownsServer: server => server.id === "feishu-lark-mcp" ||
    !!server.args?.some(arg => arg.includes("@larksuiteoapi/lark-mcp")),
  prompt(connectors, agent, trustScope) {
    const sections: string[] = [];
    // Surface Feishu guidance concisely for non-Feishu partners (full guidance is injected when the
    // partner owns a Feishu connector / `feishu-liaison` skill, or on-demand in `turnContext`).
    const feishuConnectors = connectors
      .listPartnerConnectors(trustScope === "owner" ? undefined : agent.id)
      .filter((r) => r.endpoint.platform === "feishu");
    if (feishuConnectors.length > 0) {
      const ownFeishu = feishuConnectors.filter((r) => r.binding.agentId === agent.id);
      const hasFeishuSkill = (agent.skillIds ?? []).includes("feishu-liaison");
      const primary = ownFeishu.find((r) => r.binding.enabled)
        ?? feishuConnectors.find((r) => r.binding.enabled)
        ?? feishuConnectors[0]!;
      const ep = primary.endpoint;
      if (trustScope !== "owner") {
        sections.push([
          "【飞书原生联动与文档能力】",
          "- 当前为外部会话，可使用 `feishu_doc_read` 读取已明确分享给本机器人的飞书文档（严格以机器人身份访问，不会触碰主人的个人文档与授权）。",
          "- 群聊/话题排查遇到 `[图片]` / `[文件]` 时，优先查看本轮已自动附带的上文输入附件；若检索本群历史（`partner_search_channel_history`）返回 `attachments[].artifactId`，或当前会话/事项 `artifact_list` 存在对应附件，必须先用 `artifact_materialize` 落盘查看原件，勿直接跳过或重复向用户要图。",
        ].join("\n"));
      } else if (ownFeishu.length > 0 || hasFeishuSkill) {
        const oauthState = parseStoredUserOAuthState(ep, {});
        sections.push([
          "【飞书原生联动与文档能力】",
          `- 已复用现有飞书机器人：${ep.label}${ep.externalAppId ? `（App ID: \`${ep.externalAppId}\`）` : ""}${ep.externalActorName ? ` · @${ep.externalActorName}` : ""} · 个人身份授权（User OAuth）：${oauthState.authorizedAt ? `已授权（${oauthState.scopes.join("、") || "文档只读"}）` : "尚未授权（当前仅机器人身份）"}。`,
          "- 读取或搜索飞书 / Lark 云文档、知识库、电子表格、多维表格或云盘时，**必须优先调用 Keyline 原生工具 `feishu_doc_read` / `feishu_doc_search` / `feishu_wiki_list` / `feishu_drive_list`**，严禁未尝试飞书工具就直接用 `browser_open` 打开飞书文档。",
          "- 检索飞书群聊/私聊历史（`partner_search_channel_history`）或核查带 `[图片]` / `[文件]` 的反馈时，**禁止停留在占位符文本或直接说没拿到原图**；必须先检查返回结果中的 `attachments[].artifactId`（以及 `observedMessages`）和 `artifact_list` 中的当前会话/任务附件，并调用 `artifact_materialize(artifactId)` 落盘查看原件。",
          "- 遇到权限不足时严格走分级引导（**绝对禁止让用户新建机器人或重复调用 `connector_qr_begin`，也禁止遇 `230027` 直接放弃或让用户手工贴链接**）：\n"
            + "  1. 返回 `app_scope_missing`（飞书 `99991672` 或 IM `230027`）：原样输出返回的 `cardSnippet`，引导用户在**现有应用**确认应用身份权限并发布版本；若 `230027` 在 `lark-cli` 链路出现，先跑 `lark-cli auth scopes` 核实用户态是否已开 `im:message.group_msg:get_as_user`，已开则当轮直接发起个人授权改用 `--as user`；\n"
            + "  2. 返回 `user_oauth_required` / `user_scope_missing` 或 `doc_permission_denied` 且 `canStartUserOAuth: true`：直接调用 `feishu_oauth({ action: \"begin\" })` 复用现有 App ID 生成对话内扫码授权卡片并原样输出；\n"
            + "  3. 仅当飞书资源类型不受 API 支持、或用户本人无权查看且用户明确同意时，才以内置浏览器作为兜底。",
          "- 当需要使用 `lark-cli` 或官方飞书 MCP（`@larksuiteoapi/lark-mcp`）时，先调用 `feishu_workspace_status` 检查现状（未直挂时经 `keyline_toolset_help({ toolset: \"feishu\" })` 查看并调用）：**若返回 `cli.configuredForThisApp: true`，直接按返回的 `cli.profileName`（及 `cli.path`）调用 `lark-cli`，严禁重复调用 `feishu_bridge_sync`**；仅在尚未配置时才调用 `feishu_bridge_sync` 复用现有机器人凭证，严禁执行 `lark-cli config init --new` 或引导新建机器人。",
        ].join("\n"));
      } else {
        sections.push(
          `【飞书原生联动】已接入飞书连接器（${ep.label}${ep.externalAppId ? `，App ID: \`${ep.externalAppId}\`` : ""}），涉及飞书/Lark 文档、多维表格、群联络或 lark-cli/MCP 时优先使用原生工具 \`feishu_doc_read\` / \`feishu_doc_search\` / \`feishu_oauth_begin\` / \`feishu_bridge_sync\`（勿直接 \`browser_open\` 或新建机器人）；若 \`lark-cli\` 遇 \`need_user_authorization\` 或 bot 态 \`99991672\`/\`41050\`/\`230027\`，先查 \`lark-cli auth scopes\` 并在本轮直接发起授权引导，勿仅贴手工文案或让用户贴消息链接放弃。`,
        );
      }
    }
    return sections;
  },
  turnPrompt(connectors, agent, text) {
    return /(?:feishu|lark|飞书|多维表格|bitable|发群|发布群|群里\s*@|群内\s*@|在群里|发消息给)/i.test(text)
      && !(agent.skillIds ?? []).includes("feishu-liaison")
      && !connectors.listPartnerConnectors(agent.id).some((r) => r.endpoint.platform === "feishu")
      && connectors.listPartnerConnectors().some((r) => r.endpoint.platform === "feishu")
      ? [
        "【飞书权限分级指引】",
        "涉及飞书文档、群消息或 `lark-cli` 遇权限不足时禁止让用户新建机器人，也不要只贴手工文案放弃：",
        "1) 原生工具返回 `app_scope_missing`（99991672 / 230027）：原样输出 `cardSnippet` 引导在现有应用开通权限并发布版本；",
        "2) 原生工具返回 `user_oauth_required` / `user_scope_missing` / `doc_permission_denied` 且 `canStartUserOAuth: true`：当轮直接调 `feishu_oauth_begin` 生成扫码授权卡；",
        "3) `lark-cli` 遇 `need_user_authorization` 或 bot 态 `99991672`/`41050`/`230027`：先查 `lark-cli auth scopes` 核实用户态权限，已有则当轮直接跑 `lark-cli auth login --no-wait --json` 把授权链接放主按钮，确实缺应用权限则直出该现有 App ID 的权限页链接；",
        "4) 仅当 `feishu_workspace_status` 显示 `cli.configuredForThisApp: false` 或未挂载官方飞书 MCP 时才调 `feishu_bridge_sync` 复用现有凭证；已同步时直接用现有 `profileName` 调用 `lark-cli`，勿重复同步。",
      ].join(" ")
      : undefined;
  },
};
