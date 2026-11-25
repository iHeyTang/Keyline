export const CAPABILITY_EXAMPLES = ["writing", "comparison", "web", "images"] as const;
type CapabilityExample = (typeof CAPABILITY_EXAMPLES)[number];

interface CapabilityCopy {
  examples: Record<CapabilityExample, string>;
  introduction: (examples: string[]) => string;
  desktop: string;
  desktopReply: string;
  desktopUnconfirmed: string;
}

const copy = {
  "zh-CN": {
    examples: {
      writing: "把资料整理成要点或草稿",
      comparison: "找出两份材料的差别",
      web: "查找并核对公开资料",
      images: "看看你发来的图片里有什么",
    },
    introduction: (examples) => `我可以帮你${examples.join("、")}。`,
    desktop: "电脑上的一些事也可以直接交给我。",
    desktopReply: "可以，我能用 Keyline 直接帮你处理一些电脑上的事。",
    desktopUnconfirmed: "我暂时还不能确认能直接操作这台电脑。",
  },
  "zh-TW": {
    examples: {
      writing: "把資料整理成重點或草稿",
      comparison: "比較兩份資料的差異",
      web: "查找並核對公開資料",
      images: "看看你傳來的圖片裡有什麼",
    },
    introduction: (examples) => `我可以幫你${examples.join("、")}。`,
    desktop: "電腦上的一些事也可以直接交給我。",
    desktopReply: "可以，我能用 Keyline 直接幫你處理一些電腦上的事。",
    desktopUnconfirmed: "我暫時還不能確認能直接操作這台電腦。",
  },
  en: {
    examples: {
      writing: "turn your notes into a summary or draft",
      comparison: "find what changed between two versions",
      web: "look up public information and check its sources",
      images: "look through an image you share",
    },
    introduction: (examples) => `I can help you ${examples.join(" or ")}.`,
    desktop: "I can also do some work on your computer through Keyline.",
    desktopReply: "Yes, I can do some work directly on your computer through Keyline.",
    desktopUnconfirmed: "I can't confirm that I can work directly on this computer right now.",
  },
  ja: {
    examples: {
      writing: "資料の要約や下書き作り",
      comparison: "2つの資料の見比べ",
      web: "公開情報の調査や出典の確認",
      images: "送ってもらった画像の内容の確認",
    },
    introduction: (examples) => `${examples.join("、")}などをお手伝いできます。`,
    desktop: "Keylineを使って、パソコン上の作業の一部も直接お手伝いできます。",
    desktopReply: "はい。Keylineを使って、パソコン上の作業の一部を直接お手伝いできます。",
    desktopUnconfirmed: "このパソコンで直接作業できるかは、まだ確認できていません。",
  },
  ko: {
    examples: {
      writing: "자료 요약이나 초안 작성",
      comparison: "두 자료의 차이 비교",
      web: "공개 정보 검색과 출처 확인",
      images: "보내 주신 이미지의 내용 확인",
    },
    introduction: (examples) => `${examples.join(", ")} 등을 도와드릴 수 있어요.`,
    desktop: "Keyline을 통해 컴퓨터에서 할 수 있는 작업도 일부 직접 처리해 드릴 수 있어요.",
    desktopReply: "네. Keyline을 통해 컴퓨터의 일부 작업을 직접 처리해 드릴 수 있어요.",
    desktopUnconfirmed: "이 컴퓨터에서 직접 작업할 수 있는지는 아직 확인되지 않았어요.",
  },
  fr: {
    examples: {
      writing: "résumer vos documents ou préparer un brouillon",
      comparison: "repérer les différences entre deux versions",
      web: "chercher des informations publiques et vérifier les sources",
      images: "examiner une image que vous m’envoyez",
    },
    introduction: (examples) => `Je peux vous aider à ${examples.join(" ou à ")}.`,
    desktop: "Je peux aussi effectuer certaines tâches sur votre ordinateur avec Keyline.",
    desktopReply: "Oui, je peux effectuer certaines tâches directement sur votre ordinateur avec Keyline.",
    desktopUnconfirmed: "Je n’ai pas encore pu vérifier si je peux agir directement sur cet ordinateur.",
  },
  de: {
    examples: {
      writing: "deine Unterlagen zusammenfassen oder einen Entwurf schreiben",
      comparison: "die Unterschiede zwischen zwei Versionen finden",
      web: "öffentliche Informationen suchen und die Quellen prüfen",
      images: "ein Bild ansehen, das du mir schickst",
    },
    introduction: (examples) => `Ich kann ${examples.join(" oder ")}.`,
    desktop: "Über Keyline kann ich auch einige Aufgaben direkt auf deinem Rechner erledigen.",
    desktopReply: "Ja, über Keyline kann ich einige Aufgaben direkt auf deinem Rechner erledigen.",
    desktopUnconfirmed: "Ich kann gerade nicht bestätigen, ob ich direkt auf diesem Rechner arbeiten kann.",
  },
  es: {
    examples: {
      writing: "resumir tus documentos o preparar un borrador",
      comparison: "encontrar las diferencias entre dos versiones",
      web: "buscar información pública y comprobar las fuentes",
      images: "revisar una imagen que me envíes",
    },
    introduction: (examples) => `Puedo ayudarte a ${examples.join(" o a ")}.`,
    desktop: "También puedo hacer algunas tareas directamente en tu equipo con Keyline.",
    desktopReply: "Sí, puedo hacer algunas tareas directamente en tu equipo con Keyline.",
    desktopUnconfirmed: "Por ahora no puedo confirmar si puedo trabajar directamente en este equipo.",
  },
  it: {
    examples: {
      writing: "riassumere i tuoi documenti o preparare una bozza",
      comparison: "trovare le differenze tra due versioni",
      web: "cercare informazioni pubbliche e verificarne le fonti",
      images: "esaminare un’immagine che mi invii",
    },
    introduction: (examples) => `Posso aiutarti a ${examples.join(" o a ")}.`,
    desktop: "Con Keyline posso anche svolgere alcune attività direttamente sul tuo computer.",
    desktopReply: "Sì, con Keyline posso svolgere alcune attività direttamente sul tuo computer.",
    desktopUnconfirmed: "Per ora non posso confermare di poter lavorare direttamente su questo computer.",
  },
  pt: {
    examples: {
      writing: "resumir os seus documentos ou preparar um rascunho",
      comparison: "encontrar as diferenças entre duas versões",
      web: "pesquisar informações públicas e verificar as fontes",
      images: "analisar uma imagem que me envie",
    },
    introduction: (examples) => `Posso ajudar a ${examples.join(" ou a ")}.`,
    desktop: "Com o Keyline, também posso realizar algumas tarefas diretamente no seu computador.",
    desktopReply: "Sim, com o Keyline posso realizar algumas tarefas diretamente no seu computador.",
    desktopUnconfirmed: "Ainda não posso confirmar se consigo trabalhar diretamente neste computador.",
  },
  ru: {
    examples: {
      writing: "кратко изложить содержание документов или подготовить черновик",
      comparison: "найти различия между двумя версиями",
      web: "найти общедоступную информацию и проверить источники",
      images: "посмотреть изображение, которое вы пришлёте",
    },
    introduction: (examples) => `Могу ${examples.join(" или ")}.`,
    desktop: "Через Keyline я также могу выполнять некоторые задачи прямо на вашем компьютере.",
    desktopReply: "Да, через Keyline я могу выполнять некоторые задачи прямо на вашем компьютере.",
    desktopUnconfirmed: "Пока не могу подтвердить, что могу работать прямо на этом компьютере.",
  },
} satisfies Record<string, CapabilityCopy>;

function overviewLocale(language?: string): keyof typeof copy | undefined {
  if (!language?.trim()) return "en";
  let locale: Intl.Locale;
  try {
    locale = new Intl.Locale(language.trim().replaceAll("_", "-"));
  } catch {
    return "en";
  }
  if (locale.language === "zh") return locale.maximize().script === "Hant" ? "zh-TW" : "zh-CN";
  return Object.hasOwn(copy, locale.language) ? locale.language as keyof typeof copy : undefined;
}

export function renderCapabilityOverview({
  language, examples, focus, images, web, desktop,
}: {
  language?: string;
  examples: readonly string[];
  focus: "general" | "desktop";
  images: boolean;
  web: boolean;
  desktop: boolean;
}): string | undefined {
  const locale = overviewLocale(language);
  if (!locale) return undefined;
  const text = copy[locale];
  const available = CAPABILITY_EXAMPLES.filter((id) =>
    (id !== "images" || images) && (id !== "web" || web));
  const selected = [...new Set(examples)]
    .filter((example): example is CapabilityExample => available.some((id) => id === example))
    .slice(0, 2);
  if (focus === "desktop" && desktop && !selected.length) return text.desktopReply;
  const outcomes = selected.length ? selected : ["writing", "comparison"] as const;
  const introduction = text.introduction(outcomes.map((id) => text.examples[id]));
  const sentences = focus === "desktop" ? [desktop ? text.desktopReply : text.desktopUnconfirmed, introduction]
    : desktop ? [introduction, text.desktop] : [introduction];
  return sentences.join(locale === "zh-CN" || locale === "zh-TW" || locale === "ja" ? "" : " ");
}
