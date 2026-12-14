import type { Artifact, MatterDocument } from "../../packages/agent/protocol.ts";

const INLINE_ARTIFACT_ID_RE = /keyline:\/\/artifact\/([A-Za-z0-9._:@%-]+)/gi;

function normalizeArtifactStem(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\.(?:md|markdown|txt|json|html?|csv|yaml|yml)$/i, "")
    .replace(/[\s_\-·•、，,。；;（）()[\]【】《》「」『』]+/g, "");
}

function normalizeMimeBucket(art: Pick<Artifact, "name" | "mimeType">): string {
  const mime = (art.mimeType || "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime === "text/markdown" || mime === "text/x-markdown" || /\.(?:md|markdown)$/i.test(art.name)) {
    return "markdown";
  }
  if (mime.startsWith("text/")) return "text";
  return mime || "binary";
}

function isNearDuplicateName(a: string, b: string): boolean {
  const sa = normalizeArtifactStem(a);
  const sb = normalizeArtifactStem(b);
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  if (sa.length >= 4 && sb.length >= 4 && (sa.includes(sb) || sb.includes(sa))) {
    return true;
  }
  // Character-level Jaccard overlap for near-identical Chinese/ASCII report titles
  // e.g. "12月前的14个个人mr复核" vs "12月前个人mr复核"
  const setA = new Set(Array.from(sa));
  const setB = new Set(Array.from(sb));
  let inter = 0;
  for (const ch of setA) {
    if (setB.has(ch)) inter += 1;
  }
  const minSize = Math.min(setA.size, setB.size);
  return minSize >= 4 && inter / minSize >= 0.72;
}

export function extractReferencedArtifactIds(replyText?: string | null): Set<string> {
  const ids = new Set<string>();
  if (!replyText || !replyText.includes("keyline://artifact/")) return ids;
  INLINE_ARTIFACT_ID_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_ARTIFACT_ID_RE.exec(replyText)) !== null) {
    const raw = m[1]?.trim();
    if (!raw) continue;
    try {
      ids.add(decodeURIComponent(raw));
    } catch {
      ids.add(raw);
    }
  }
  return ids;
}

/**
 * Deduplicate artifacts attached to a single assistant turn so duplicate twins
 * (e.g. a titled Markdown export "12 月前的 14 个个人 MR 复核" alongside a
 * workspace file "12月前个人MR复核.md" with identical size, or repeated filenames
 * across retries) collapse cleanly into one card.
 */
export function dedupeTurnArtifacts(
  artifacts: readonly Artifact[],
  opts?: {
    replyText?: string | null;
    matterDocs?: readonly MatterDocument[];
  },
): Artifact[] {
  if (artifacts.length <= 1) return [...artifacts];
  const referencedIds = extractReferencedArtifactIds(opts?.replyText);

  const scoreCandidate = (art: Artifact): number => {
    let score = 0;
    if (referencedIds.has(art.id)) score += 100;
    if (/\.[a-z0-9]{1,8}$/i.test(art.name.trim())) score += 10;
    return score;
  };

  const kept: Artifact[] = [];
  const seenIds = new Set<string>();

  for (const art of artifacts) {
    if (seenIds.has(art.id)) continue;
    seenIds.add(art.id);

    const exactNameKey = art.name.trim().toLowerCase();
    const bucket = normalizeMimeBucket(art);

    const dupIdx = kept.findIndex((existing) => {
      // 1. Exact same filename (case-insensitive)
      if (existing.name.trim().toLowerCase() === exactNameKey) {
        return true;
      }
      // 2. Identical non-zero byte size + same document/media bucket with either
      //    a near-duplicate title or one side explicitly referenced in the reply.
      if (
        art.size > 0
        && existing.size === art.size
        && normalizeMimeBucket(existing) === bucket
        && (
          isNearDuplicateName(existing.name, art.name)
          || referencedIds.has(existing.id)
          || referencedIds.has(art.id)
        )
      ) {
        return true;
      }
      return false;
    });

    if (dupIdx === -1) {
      kept.push(art);
    } else {
      const prev = kept[dupIdx]!;
      const prevScore = scoreCandidate(prev);
      const nextScore = scoreCandidate(art);
      if (nextScore > prevScore || (nextScore === prevScore && art.createdAt >= prev.createdAt)) {
        kept[dupIdx] = art;
      }
    }
  }

  return kept;
}
