import { randomUUID } from "node:crypto";
import { APPROVAL_CARD_ACTION, formatRemoteApprovalPrompt, type RemoteApprovalCardParams } from "../remote-approval.ts";
import type { ConnectorPluginContext } from "../types.ts";

export const DINGTALK_APPROVAL_TOPIC = "/v1.0/card/instances/callback";

export function dingTalkApprovalTemplate(ctx: ConnectorPluginContext) {
  const value = ctx.endpoint.config.approvalCardTemplateId;
  return typeof value === "string" ? value.trim() : "";
}

interface CardRef {
  approvalId: string;
  staffId: string;
  chatId: string;
  space: string;
  sentAt: number;
  useOptionId: boolean;
}

const issuedCards = new WeakMap<object, RemoteApprovalCardParams>();

export function buildDingTalkApproval(params: RemoteApprovalCardParams): Record<string, unknown> {
  const payload = { kind: "dingtalk-approval" };
  issuedCards.set(payload, params);
  return payload;
}

export function approvalCardUpdate(payload: object | undefined) {
  const params = payload && issuedCards.get(payload);
  if (!params || params.state !== "resolved") throw new Error("缺少钉钉审批结果。");
  return {
    approvalId: params.approval.id,
    status: params.approval.status,
    label: params.chosenLabel || params.approval.status,
  };
}

function parseAction(value: unknown): "approve" | "reject" | undefined {
  try {
    const obj = typeof value === "string" ? JSON.parse(value) : value;
    const actions = (obj as { cardPrivateData?: { actionIds?: unknown[] } })?.cardPrivateData?.actionIds;
    if (!Array.isArray(actions) || actions.length !== 1) return;
    return actions[0] === "approve" || actions[0] === "reject" ? actions[0] : undefined;
  } catch { return; }
}

/** A template must declare the two callback action IDs and template variables below.
 * Other workflows (e.g. custom option sets) retain Keyline's full text prompt. */
export class DingTalkApprovals {
  readonly template: string;
  private active = new Map<string, CardRef>();
  private resolving = new Set<string>();

  constructor(template: string) { this.template = template; }

  prepare(payload: object, staffId: string, chatId: string, robotCode: string) {
    const params = issuedCards.get(payload);
    if (!params || params.state !== "pending" || !this.template || !staffId || /[;\s]/.test(staffId)) return;
    const { approval } = params;
    const options = approval.options ?? [];
    if (options.length && (options.length !== 2 || !options.some(o => o.id === "approve" && o.tone !== "destructive")
      || !options.some(o => o.id === "reject"))) return;
    const outTrackId = "kl_" + randomUUID();
    const openSpaceId = "dtv1.card//IM_ROBOT." + staffId;
    const cardParamMap = {
      title: approval.title, prompt: formatRemoteApprovalPrompt(params), shortCode: params.shortCode,
      approveLabel: options.find(o => o.id === "approve")?.label || "批准执行",
      rejectLabel: options.find(o => o.id === "reject")?.label || "驳回取消",
      status: "pending", result: "",
    };
    for (const [id, entry] of this.active) {
      if (Date.now() - entry.sentAt >= 24 * 3600_000) this.active.delete(id);
    }
    this.active.set(outTrackId, {
      staffId, chatId, space: openSpaceId, approvalId: approval.id,
      sentAt: Date.now(), useOptionId: !!options.length,
    });
    return {
      outTrackId, openSpaceId, callbackType: "STREAM", cardTemplateId: this.template, userIdType: 1,
      imRobotOpenDeliverModel: { spaceType: "IM_ROBOT", robotCode }, cardData: { cardParamMap },
    };
  }

  drop(outTrackId: string) { this.active.delete(outTrackId); }

  complete(outTrackId: string, approvalId: string) {
    if (this.active.get(outTrackId)?.approvalId !== approvalId) throw new Error("钉钉卡片已失效。");
    this.drop(outTrackId);
  }

  async resolve(ctx: ConnectorPluginContext, payload: Record<string, unknown>, eventId: string) {
    const track = payload.outTrackId;
    if (typeof track !== "string" || !ctx.onCardAction || this.resolving.has(track)) return;
    const ref = this.active.get(track);
    if (!ref || Date.now() - ref.sentAt >= 24 * 3600_000 || ref.staffId !== payload.userId ||
        (payload.userIdType != null && Number(payload.userIdType) !== 1) ||
        (payload.spaceType && payload.spaceType !== "IM_ROBOT") ||
        (payload.spaceId && payload.spaceId !== ref.space && payload.spaceId !== ref.staffId)) return;
    const action = parseAction(payload.value ?? payload.cardActionData ?? payload);
    if (!action) return;
    this.resolving.add(track);
    try {
      return await ctx.onCardAction({
        eventId, endpointId: ctx.endpoint.id, platform: "dingtalk", externalChatId: ref.chatId, externalMessageId: track,
        operatorUserId: ref.staffId, operatorUnionId: ref.staffId, operatorOpenId: ref.staffId,
        actionTag: "button", timestamp: Date.now(),
        actionValue: {
          kl_action: APPROVAL_CARD_ACTION, approval_id: ref.approvalId,
          status: action === "reject" ? "rejected" : "approved",
          ...(ref.useOptionId ? { option_id: action } : {}),
        },
      });
    } finally {
      this.drop(track);
      this.resolving.delete(track);
    }
  }
}
