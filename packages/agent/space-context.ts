import { resolve, sep } from "node:path";
import type { ConnectorTrustScope, ExternalChannelLink } from "./connectors/types.ts";
import type { TaskProject } from "./protocol.ts";

export type SpaceContextScopeMode = "self" | "linked";

export interface SpaceMentionMatch {
  kind: "space" | "channel";
  id: string;
  name: string;
}

export interface PeerContextResolution {
  /** Whether the caller has unrestricted read access across all spaces & external channels (e.g. local user or Owner DM). */
  unrestricted: boolean;
  /** Space IDs allowed for read-only reference in this turn (excludes currentProjectId). */
  readableSpaceIds: string[];
  /** External channel IDs allowed for read-only reference in this turn (excludes currentChannelId). */
  readableChannelIds: string[];
  /** Explicit temporary @space / @channel mentions parsed from the current user prompt. */
  explicitMentions: SpaceMentionMatch[];
}

export interface CrossSpaceWriteGuardResult {
  allowed: boolean;
  targetSpace?: Pick<TaskProject, "id" | "name" | "icon">;
  reason?: string;
}

export interface SpaceReadOnlyDigest {
  spaceId: string;
  name: string;
  icon: string;
  summary: string;
  recentDeliveries: Array<{
    taskId: string;
    title: string;
    summary: string;
    deliveredAt: number;
  }>;
  wikiFiles: string[];
  tools: Array<{ id: string; title: string; description: string }>;
}

export interface ExternalChannelReadOnlyDigest {
  channelId: string;
  title: string;
  platform: string;
  recentMessages: Array<{
    sender: string;
    text: string;
    createdAt: number;
  }>;
}

/**
 * Extracts `@SpaceName` and `@ChannelTitle` mentions from user input text.
 * Matches longest names first so multi-word/prefix names resolve deterministically.
 */
export function extractSpaceAndChannelMentions(
  text: string,
  spaces: ReadonlyArray<Pick<TaskProject, "id" | "name" | "slug" | "archived">>,
  externalChannels: ReadonlyArray<Pick<ExternalChannelLink, "channelId" | "externalTitle">>,
): SpaceMentionMatch[] {
  const input = typeof text === "string" ? text : "";
  if (!input.includes("@")) return [];

  const candidates: Array<{ token: string; match: SpaceMentionMatch }> = [];
  for (const s of spaces) {
    if (s.archived) continue;
    const name = s.name.trim();
    if (name) candidates.push({ token: name, match: { kind: "space", id: s.id, name } });
    const slug = s.slug?.trim();
    if (slug && slug.toLowerCase() !== name.toLowerCase()) {
      candidates.push({ token: slug, match: { kind: "space", id: s.id, name: name || slug } });
    }
  }
  for (const ch of externalChannels) {
    const title = ch.externalTitle.trim();
    if (title) {
      candidates.push({ token: title, match: { kind: "channel", id: ch.channelId, name: title } });
    }
  }

  candidates.sort((a, b) => b.token.length - a.token.length);

  const lower = input.toLowerCase();
  const seen = new Set<string>();
  const matches: SpaceMentionMatch[] = [];

  for (const cand of candidates) {
    const key = `${cand.match.kind}:${cand.match.id}`;
    if (seen.has(key)) continue;
    const needle = `@${cand.token.toLowerCase()}`;
    let idx = lower.indexOf(needle);
    while (idx !== -1) {
      const before = idx > 0 ? lower[idx - 1]! : " ";
      const after = lower[idx + needle.length] ?? " ";
      const validBefore = idx === 0 || /[\s,.;:!?()[\]{}<>"'，。；：！？（）【】、]/.test(before);
      const validAfter = !after || /[\s,.;:!?()[\]{}<>"'，。；：！？（）【】、]/.test(after);
      if (validBefore && validAfter) {
        seen.add(key);
        matches.push(cand.match);
        break;
      }
      idx = lower.indexOf(needle, idx + 1);
    }
  }

  return matches;
}

/**
 * Resolves peer-level read-only context access for both local Spaces and External Channels:
 * - Local Space: linked spaces & linked external channels (when `contextScopeMode === 'linked'`)
 *   PLUS any explicit temporary `@space` / `@channel` mentions in the prompt.
 * - External Owner DM (`trustScope === 'owner'`): unrestricted access across all spaces & channels.
 * - External Group / Non-Owner Channel (`trustScope !== 'owner'`): strictly limited to the
 *   explicitly linked spaces (`externalLink.linkedProjectIds` + `bindingLinkedProjectIds`);
 *   unlinked spaces and other external channels are never exposed even if mentioned.
 */
export function resolvePeerContextScope(params: {
  currentProject?: TaskProject;
  currentExternalLink?: ExternalChannelLink;
  bindingLinkedProjectIds?: string[];
  trustScope?: ConnectorTrustScope;
  allSpaces: ReadonlyArray<TaskProject>;
  allExternalLinks: ReadonlyArray<ExternalChannelLink>;
  promptText?: string;
}): PeerContextResolution {
  const activeSpaceIds = new Set(params.allSpaces.filter((s) => !s.archived).map((s) => s.id));
  const activeChannelIds = new Set(params.allExternalLinks.map((c) => c.channelId));
  const explicitMentions = params.promptText
    ? extractSpaceAndChannelMentions(params.promptText, params.allSpaces, params.allExternalLinks)
    : [];

  // External channel context (peer to Spaces)
  if (params.currentExternalLink) {
    const effectiveTrust = params.trustScope ?? params.currentExternalLink.trustScope;
    if (effectiveTrust === "owner") {
      // Owner DM: equivalent to desktop/mobile app — unrestricted read across all spaces & external channels
      return {
        unrestricted: true,
        readableSpaceIds: [...activeSpaceIds],
        readableChannelIds: [...activeChannelIds].filter((id) => id !== params.currentExternalLink!.channelId),
        explicitMentions,
      };
    }
    // External group / non-owner: hard minimum-exposure guardrail — ONLY explicitly linked spaces
    const allowedSpaces = new Set<string>();
    for (const id of params.currentExternalLink.linkedProjectIds ?? []) {
      if (activeSpaceIds.has(id)) allowedSpaces.add(id);
    }
    for (const id of params.bindingLinkedProjectIds ?? []) {
      if (activeSpaceIds.has(id)) allowedSpaces.add(id);
    }
    return {
      unrestricted: false,
      readableSpaceIds: [...allowedSpaces],
      readableChannelIds: [],
      explicitMentions: explicitMentions.filter((m) => m.kind === "space" && allowedSpaces.has(m.id)),
    };
  }

  // Local Space (or unassigned general task)
  const spaceIds = new Set<string>();
  const channelIds = new Set<string>();

  if (params.currentProject) {
    if (params.currentProject.contextScopeMode === "linked") {
      for (const id of params.currentProject.linkedProjectIds ?? []) {
        if (id !== params.currentProject.id && activeSpaceIds.has(id)) {
          spaceIds.add(id);
        }
      }
      for (const id of params.currentProject.linkedChannelIds ?? []) {
        if (activeChannelIds.has(id)) {
          channelIds.add(id);
        }
      }
    }
    // Temporary @mentions in local desktop/mobile prompt always allow read-only lookup
    for (const m of explicitMentions) {
      if (m.kind === "space" && m.id !== params.currentProject.id && activeSpaceIds.has(m.id)) {
        spaceIds.add(m.id);
      } else if (m.kind === "channel" && activeChannelIds.has(m.id)) {
        channelIds.add(m.id);
      }
    }
    return {
      unrestricted: false,
      readableSpaceIds: [...spaceIds],
      readableChannelIds: [...channelIds],
      explicitMentions,
    };
  }

  // Unassigned top-level local task (general inbox): can read any active space/channel on demand
  return {
    unrestricted: true,
    readableSpaceIds: [...activeSpaceIds],
    readableChannelIds: [...activeChannelIds],
    explicitMentions,
  };
}

function isPathInside(targetPath: string, rootDir: string): boolean {
  const normTarget = resolve(targetPath);
  const normRoot = resolve(rootDir);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${sep}`);
}

/**
 * Hard Guardrail #1: Cross-space references are strictly read-only.
 * Blocks direct write operations from Space A (or an external group) into Space B's
 * working directory (`defaultCwd`), Wiki directory (`wikiDir`), or explicit `targetProjectId`.
 */
export function checkCrossSpaceWriteGuard(params: {
  currentProjectId?: string | null;
  isExternalNonOwner?: boolean;
  targetProjectId?: string | null;
  targetPath?: string | null;
  allSpaces: ReadonlyArray<Pick<TaskProject, "id" | "name" | "icon" | "defaultCwd" | "wikiDir" | "archived">>;
}): CrossSpaceWriteGuardResult {
  const currentId = params.currentProjectId?.trim() || null;

  // 1. Explicit targetProjectId mismatch
  if (params.targetProjectId && params.targetProjectId.trim()) {
    const targetId = params.targetProjectId.trim();
    if (params.isExternalNonOwner || (currentId && targetId !== currentId)) {
      const target = params.allSpaces.find((s) => s.id === targetId);
      return {
        allowed: false,
        ...(target ? { targetSpace: { id: target.id, name: target.name, icon: target.icon } } : {}),
        reason: target
          ? `跨空间参考默认仅只读，不能直接写入空间「${target.name}」。请审批确认或切换到该空间执行。`
          : "跨空间参考默认仅只读，不能直接写入其他空间。",
      };
    }
  }

  // 2. Filesystem path falls inside another Space's defaultCwd or wikiDir
  if (params.targetPath && params.targetPath.trim()) {
    const currentSpace = currentId ? params.allSpaces.find((s) => s.id === currentId) : undefined;
    // If target path is inside the current space's own cwd/wikiDir, always allowed
    if (currentSpace) {
      if (currentSpace.defaultCwd && isPathInside(params.targetPath, currentSpace.defaultCwd)) {
        return { allowed: true };
      }
      if (currentSpace.wikiDir && isPathInside(params.targetPath, currentSpace.wikiDir)) {
        return { allowed: true };
      }
    }

    for (const space of params.allSpaces) {
      if (space.archived) continue;
      if (currentId && space.id === currentId) continue;
      const hitsCwd = Boolean(space.defaultCwd && isPathInside(params.targetPath, space.defaultCwd));
      const hitsWiki = Boolean(space.wikiDir && isPathInside(params.targetPath, space.wikiDir));
      if (hitsCwd || hitsWiki) {
        if (currentId || params.isExternalNonOwner) {
          return {
            allowed: false,
            targetSpace: { id: space.id, name: space.name, icon: space.icon },
            reason: `路径属于空间「${space.name}」的${hitsWiki ? "资料库 Wiki" : "工作目录"}；跨空间参考默认仅只读，禁止直接写入。`,
          };
        }
      }
    }
  }

  return { allowed: true };
}
