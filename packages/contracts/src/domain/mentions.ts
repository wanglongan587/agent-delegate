import type { RosterAgent } from './agents.js';

/**
 * `@mention` parsing shared by the daemon router and the web client (M3 C1-A).
 *
 * Moved verbatim from `packages/daemon/src/group/delta-envelope.ts` so the client derives
 * "who was mentioned" with the exact same algorithm the router uses — no second implementation.
 */

/** Structural subset of a room participant (`{ agent, roleInRoom }`). */
export interface MentionableAgentRef {
  readonly agent: RosterAgent;
  readonly roleInRoom?: string | null;
}

export type MentionableMember =
  | RosterAgent
  | MentionableAgentRef
  | {
      readonly rosterAgentId: string;
      readonly displayName: string;
      readonly enabled?: boolean;
    };

interface NormalizedMentionable {
  readonly id: string;
  readonly displayName: string;
  readonly enabled: boolean;
}

function normalizeMentionable(member: MentionableMember): NormalizedMentionable {
  if ('agent' in member) {
    return {
      id: member.agent.id,
      displayName: member.agent.displayName,
      enabled: member.agent.enabled,
    };
  }
  if ('rosterAgentId' in member) {
    return {
      id: member.rosterAgentId,
      displayName: member.displayName,
      enabled: member.enabled !== false,
    };
  }
  return {
    id: member.id,
    displayName: member.displayName,
    enabled: member.enabled,
  };
}

function isSafeMentionStartBoundary(content: string, atIndex: number): boolean {
  if (atIndex === 0) {
    return true;
  }
  const prev = content[atIndex - 1] ?? '';
  return !/[A-Za-z0-9_]/.test(prev);
}

function isSafeMentionEndBoundary(
  content: string,
  endIndex: number,
  matchedToken?: string,
): boolean {
  if (endIndex >= content.length) {
    return true;
  }
  const next = content[endIndex] ?? '';
  if (
    matchedToken !== undefined &&
    /\p{Script=Han}$/u.test(matchedToken) &&
    /\p{Script=Han}/u.test(next)
  ) {
    return true;
  }
  if (/[\p{L}\p{N}_-]/u.test(next)) {
    return false;
  }
  if (next === '.' && endIndex + 1 < content.length) {
    const afterDot = content[endIndex + 1] ?? '';
    if (/[\p{L}\p{N}_]/u.test(afterDot)) {
      return false;
    }
  }
  return true;
}

const EVERYONE_MENTION_TOKENS = ['所有人', 'everyone'] as const;

/**
 * Detects `@所有人` or `@everyone` (case-insensitive) with safe start/end boundaries
 * so email addresses and code identifiers (e.g. `user@example.com`) are ignored.
 */
export function parseEveryoneMention(content: string): boolean {
  if (content.length === 0) {
    return false;
  }
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== '@') {
      continue;
    }
    if (!isSafeMentionStartBoundary(content, i)) {
      continue;
    }
    for (const token of EVERYONE_MENTION_TOKENS) {
      const endIdx = i + 1 + token.length;
      if (endIdx > content.length) {
        continue;
      }
      const slice = content.slice(i + 1, endIdx).toLowerCase();
      if (slice === token && isSafeMentionEndBoundary(content, endIdx, token)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Parses `@<agentId>`, `@"<displayName>"`, and `@<displayName>` (longest `displayName` first,
 * case-insensitive, safe word-boundary checks) restricted to active enabled members, merged with
 * optional `explicitMentionedIds`, deduplicated while preserving order.
 */
export function parseAgentMentions(
  content: string,
  members: readonly MentionableMember[],
  explicitMentionedIds?: readonly string[],
): string[] {
  const enabledMembers = members.map(normalizeMentionable).filter((m) => m.enabled);
  if (enabledMembers.length === 0) {
    return [];
  }

  const enabledIdSet = new Set(enabledMembers.map((m) => m.id));
  const result: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (id: string): void => {
    if (enabledIdSet.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  };

  if (explicitMentionedIds !== undefined) {
    for (const id of explicitMentionedIds) {
      pushUnique(id);
    }
  }

  if (content.length === 0) {
    return result;
  }

  const quotedLookup = new Map<string, string>();
  const candidates: Array<{
    readonly tokenLower: string;
    readonly isId: boolean;
    readonly id: string;
  }> = [];

  for (const m of enabledMembers) {
    const nameLower = m.displayName.trim().toLowerCase();
    const idLower = m.id.trim().toLowerCase();
    if (nameLower.length > 0) {
      if (!quotedLookup.has(nameLower)) {
        quotedLookup.set(nameLower, m.id);
      }
      candidates.push({ tokenLower: nameLower, isId: false, id: m.id });
    }
    if (idLower.length > 0) {
      if (!quotedLookup.has(idLower)) {
        quotedLookup.set(idLower, m.id);
      }
      candidates.push({ tokenLower: idLower, isId: true, id: m.id });
    }
  }

  // Longest token first so e.g. "@Main Planner" beats "@Main" and "@Dev2" beats "@Dev".
  candidates.sort((a, b) => {
    if (b.tokenLower.length !== a.tokenLower.length) {
      return b.tokenLower.length - a.tokenLower.length;
    }
    if (a.isId !== b.isId) {
      return a.isId ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  });

  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== '@') {
      continue;
    }
    if (!isSafeMentionStartBoundary(content, i)) {
      continue;
    }

    if (content[i + 1] === '"') {
      const closeIdx = content.indexOf('"', i + 2);
      if (closeIdx > i + 2) {
        const inner = content
          .slice(i + 2, closeIdx)
          .trim()
          .toLowerCase();
        const matchedId = quotedLookup.get(inner);
        if (matchedId !== undefined) {
          pushUnique(matchedId);
          i = closeIdx;
          continue;
        }
      }
    }

    for (const cand of candidates) {
      const endIdx = i + 1 + cand.tokenLower.length;
      if (endIdx > content.length) {
        continue;
      }
      const sliceLower = content.slice(i + 1, endIdx).toLowerCase();
      if (
        sliceLower === cand.tokenLower &&
        isSafeMentionEndBoundary(content, endIdx, cand.tokenLower)
      ) {
        pushUnique(cand.id);
        i = endIdx - 1;
        break;
      }
    }
  }

  return result;
}
