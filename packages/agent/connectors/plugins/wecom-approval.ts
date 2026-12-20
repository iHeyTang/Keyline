import { randomUUID } from "node:crypto";
import { APPROVAL_CARD_ACTION, formatRemoteApprovalPrompt, isDestructiveOption, type RemoteApprovalCardParams } from "../remote-approval.ts";
import type { ConnectorPluginContext } from "../types.ts";

interface Card {
  taskId: string;
  title: string;
  prompt: string;
  buttons: Array<{ key: string; text: string; style: number }>;
  actions: Map<string, Record<string, unknown>>;
}

// Approval IDs and option values never come from the callback. The button and
// task identifiers are opaque, scoped to the socket that delivered the card.
const pending = new WeakMap<Record<string, unknown>, Card>();

export function wecomApprovalCard(params: RemoteApprovalCardParams): Record<string, unknown> {
  const { approval, shortCode } = params;
  const options = approval.options?.length ? approval.options : [
    { id: "approve", label: "批准执行", tone: "primary" as const },
    { id: "reject", label: "驳回取消", tone: "destructive" as const },
  ];
  const payload = { kind: "wecom-approval", shortCode };
  const prompt = formatRemoteApprovalPrompt(params);
  // Keep the ordinary text workflow if the card would hide choices or details.
  if (params.state !== "pending" || options.length > 6 || options.some(o => o.label.length > 10) || prompt.length > 500) {
    return payload;
  }
  const actions = new Map<string, Record<string, unknown>>();
  const buttons = options.map(option => {
    const key = randomUUID();
    const rejected = isDestructiveOption(option);
    actions.set(key, {
      kl_action: APPROVAL_CARD_ACTION, approval_id: approval.id,
      status: rejected ? "rejected" : "approved",
      ...(approval.options?.length ? { option_id: option.id, option_label: option.label } : {}),
    });
    return { key, text: option.label, style: rejected ? 2 : 1 };
  });
  pending.set(payload, { taskId: randomUUID(), title: "待拍板 " + shortCode, prompt, buttons, actions });
  return payload;
}

export class WeComApprovals {
  private active = new Map<string, { card: Card; user: string; sentAt: number }>();

  take(payload: Record<string, unknown>, user: string) {
    const card = pending.get(payload);
    if (!card) return;
    pending.delete(payload);
    for (const [id, item] of this.active) {
      if (Date.now() - item.sentAt >= 24 * 3600_000) this.active.delete(id);
    }
    this.active.set(card.taskId, { card, user, sentAt: Date.now() });
    return {
      card_type: "button_interaction", main_title: { title: card.title },
      sub_title_text: card.prompt, button_list: card.buttons, task_id: card.taskId,
    };
  }

  drop(id: string) { this.active.delete(id); }

  async resolve(ctx: ConnectorPluginContext, body: Record<string, unknown>) {
    const event = body.event as { task_id?: string; event_key?: string } | undefined;
    const user = (body.from as { userid?: string } | undefined)?.userid;
    if (!event?.task_id || !event.event_key || !user || body.chattype === "group" || !ctx.onCardAction) return;
    const item = this.active.get(event.task_id);
    const action = item?.card.actions.get(event.event_key);
    if (!item || !action || item.user !== user || Date.now() - item.sentAt >= 24 * 3600_000) return;
    this.drop(event.task_id);
    const result = await ctx.onCardAction({
      platform: "wecom", endpointId: ctx.endpoint.id, actionValue: action, actionTag: "button",
      eventId: String(body.msgid ?? event.event_key), externalChatId: user,
      operatorOpenId: user, operatorUnionId: user, operatorUserId: user, timestamp: Date.now(),
    });
    return {
      response_type: "update_template_card",
      userids: [user],
      template_card: { card_type: "text_notice", main_title: { title: result?.toast?.content || "请在 Keyline 核对审批状态" } },
    };
  }
}
