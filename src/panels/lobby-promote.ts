export interface LobbyIntentChip {
  id: string;
  labelZh: string;
  labelEn: string;
  prefillZh: string;
  prefillEn: string;
}

export interface LobbyGreeting {
  title: string;
  subtitle: string;
}

/**
 * Resolve a warm, time-aware first-person greeting for the empty main chat state.
 */
export function resolveLobbyGreeting(dateOrHour: Date | number, isEn: boolean): LobbyGreeting {
  const rawHour = typeof dateOrHour === "number" ? dateOrHour : dateOrHour.getHours();
  const hour = Number.isFinite(rawHour) ? ((Math.floor(rawHour) % 24) + 24) % 24 : 14;

  let title: string;
  if (hour >= 5 && hour < 12) {
    title = isEn ? "Good morning, I'm here" : "早上好，我在";
  } else if (hour >= 12 && hour < 14) {
    title = isEn ? "Good afternoon, I'm here" : "中午好，我在";
  } else if (hour >= 14 && hour < 18) {
    title = isEn ? "Good afternoon, I'm here" : "下午好，我在";
  } else if (hour >= 18 && hour < 23) {
    title = isEn ? "Good evening, I'm here" : "晚上好，我在";
  } else {
    title = isEn ? "Still here with you" : "夜深了，我还在";
  }

  const subtitle = isEn
    ? "Got a quick question or thought? Just say the word."
    : "有什么随口想问的，直接说就好。";

  return { title, subtitle };
}

export const LOBBY_INTENT_CHIPS: readonly LobbyIntentChip[] = [
  {
    id: "translate",
    labelZh: "帮我翻译一下",
    labelEn: "Translate this",
    prefillZh: "帮我翻译或润色一下这段话：\n\n",
    prefillEn: "Can you translate or smooth this out?\n\n",
  },
  {
    id: "quick-ask",
    labelZh: "顺手问个事",
    labelEn: "Quick question",
    prefillZh: "顺手问一下：",
    prefillEn: "Quick question: ",
  },
  {
    id: "summarize",
    labelZh: "理一下思路",
    labelEn: "Sort out a thought",
    prefillZh: "帮我把下面这些内容理一下重点：\n\n",
    prefillEn: "Help me sort out the key points here:\n\n",
  },
  {
    id: "draft-reply",
    labelZh: "帮我写段回复",
    labelEn: "Draft a reply",
    prefillZh: "帮我写一段简短得体的回复，背景是：",
    prefillEn: "Help me draft a brief, natural reply for this: ",
  },
];

export interface LobbyPromoteInput {
  userText?: string;
  assistantText?: string;
  isEn?: boolean;
}

export interface LobbyPromotePrefill {
  title: string;
  text: string;
}

function normalizeClip(raw: string | undefined, maxLen: number): string {
  const cleaned = (raw ?? "").replace(/\r\n/g, "\n").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen).trimEnd()}…`;
}

function deriveTaskTitle(userText: string, assistantText: string, isEn: boolean): string {
  const candidateSource = userText || assistantText;
  const firstLine = candidateSource
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim())
    .find(Boolean) ?? "";
  if (!firstLine) {
    return isEn ? "Follow-up task from chat" : "来自对话的任务";
  }
  return firstLine.length > 36 ? `${firstLine.slice(0, 36).trimEnd()}…` : firstLine;
}

/**
 * Build a clean, self-contained task prefill when promoting a Quick Chat turn
 * (or recent exchange) into a formal tracked Task.
 */
export function buildLobbyPromoteToTaskPrefill(input: LobbyPromoteInput): LobbyPromotePrefill {
  const isEn = Boolean(input.isEn);
  const userText = normalizeClip(input.userText, 1200);
  const assistantText = normalizeClip(input.assistantText, 1600);
  const title = deriveTaskTitle(userText, assistantText, isEn);

  const sections: string[] = [];
  if (userText) {
    sections.push(userText);
  }
  if (assistantText) {
    sections.push(
      isEn
        ? `Context from chat:\n${assistantText}`
        : `对话已有整理/回复：\n${assistantText}`,
    );
  }
  if (sections.length === 0) {
    sections.push(isEn ? "Continue this topic as a formal task." : "将刚才的对话转为正式任务继续推进。");
  }

  return {
    title,
    text: sections.join("\n\n"),
  };
}
