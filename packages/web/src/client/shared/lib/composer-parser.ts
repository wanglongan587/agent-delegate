import type { AdapterId, ReasoningEffort, RosterAgent, Skill } from '@agent-delegate/contracts';

export interface AutocompleteTrigger {
  readonly kind: 'mention' | 'skill';
  readonly query: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

export type AutocompleteItem =
  | { readonly kind: 'everyone' }
  | { readonly kind: 'mention'; readonly agent: RosterAgent }
  | { readonly kind: 'skill'; readonly skill: Skill };

export function detectAutocompleteTrigger(
  text: string,
  cursorPos: number,
): AutocompleteTrigger | null {
  const safePos = Math.max(0, Math.min(cursorPos, text.length));
  const beforeCursor = text.slice(0, safePos);
  const match = /(?:^|\s)([@/])([^\s@/]*)$/.exec(beforeCursor);
  if (match === null) {
    return null;
  }
  const symbol = match[1];
  const query = match[2] ?? '';
  const tokenStart = beforeCursor.lastIndexOf(symbol);
  if (tokenStart < 0) {
    return null;
  }
  return {
    kind: symbol === '@' ? 'mention' : 'skill',
    query,
    startIndex: tokenStart,
    endIndex: safePos,
  };
}

export function applyAutocompleteReplacement(
  draft: string,
  trigger: AutocompleteTrigger,
  item: AutocompleteItem,
): { readonly nextText: string; readonly nextCursor: number } {
  const replacement =
    item.kind === 'everyone'
      ? '@所有人 '
      : item.kind === 'mention'
        ? `@${item.agent.displayName} `
        : `/${item.skill.name} `;
  const nextText = draft.slice(0, trigger.startIndex) + replacement + draft.slice(trigger.endIndex);
  return {
    nextText,
    nextCursor: trigger.startIndex + replacement.length,
  };
}

export function defaultEffortsForAdapter(adapterId: AdapterId): readonly ReasoningEffort[] {
  return adapterId === 'codex' || adapterId === 'pi'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
}

function isSafeMentionStart(content: string, atIndex: number): boolean {
  if (atIndex === 0) {
    return true;
  }
  return !/[A-Za-z0-9_]/.test(content[atIndex - 1] ?? '');
}

function isSafeSkillStart(content: string, slashIndex: number): boolean {
  if (slashIndex === 0) {
    return true;
  }
  return !/[A-Za-z0-9._:/\\-]/.test(content[slashIndex - 1] ?? '');
}

function isSafeTokenEnd(
  content: string,
  endIndex: number,
  token: string,
  extraAsciiBlock: string = '',
): boolean {
  if (endIndex >= content.length) {
    return true;
  }
  const next = content[endIndex] ?? '';
  if (next === '.' && endIndex + 1 < content.length) {
    const afterDot = content[endIndex + 1] ?? '';
    if (/[A-Za-z0-9_]/.test(afterDot) || (extraAsciiBlock.includes('/') && afterDot === '/')) {
      return false;
    }
  }
  const lastChar = token[token.length - 1] ?? '';
  if (/[A-Za-z0-9_-]/.test(lastChar)) {
    const blocked = extraAsciiBlock.includes('/') ? /[A-Za-z0-9_/-]/ : /[A-Za-z0-9_-]/;
    if (blocked.test(next)) {
      return false;
    }
  }
  return true;
}

export function resolveMentionsFromText(
  content: string,
  candidates: readonly RosterAgent[],
  trackedIds: readonly string[],
  allowEveryone: boolean,
): readonly string[] {
  if (content.length === 0 || candidates.length === 0) {
    return [];
  }
  const trackedSet = new Set(trackedIds);
  const candidateById = new Set(candidates.map((c) => c.id));
  const resolved: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string): void => {
    if (candidateById.has(id) && !seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  };

  type TokenCand =
    | { readonly kind: 'everyone'; readonly tokenLower: string }
    | {
        readonly kind: 'agent';
        readonly tokenLower: string;
        readonly isId: boolean;
        readonly id: string;
      };

  const tokens: TokenCand[] = [];
  const quotedLookup = new Map<string, string>();
  if (allowEveryone) {
    tokens.push({ kind: 'everyone', tokenLower: '所有人' });
    tokens.push({ kind: 'everyone', tokenLower: 'everyone' });
    tokens.push({ kind: 'everyone', tokenLower: 'all' });
  }
  for (const agent of candidates) {
    const nameLower = agent.displayName.trim().toLowerCase();
    const idLower = agent.id.trim().toLowerCase();
    if (nameLower.length > 0) {
      if (!quotedLookup.has(nameLower) || trackedSet.has(agent.id)) {
        quotedLookup.set(nameLower, agent.id);
      }
      tokens.push({ kind: 'agent', tokenLower: nameLower, isId: false, id: agent.id });
    }
    if (idLower.length > 0) {
      if (!quotedLookup.has(idLower) || trackedSet.has(agent.id)) {
        quotedLookup.set(idLower, agent.id);
      }
      tokens.push({ kind: 'agent', tokenLower: idLower, isId: true, id: agent.id });
    }
  }

  tokens.sort((a, b) => {
    if (b.tokenLower.length !== a.tokenLower.length) {
      return b.tokenLower.length - a.tokenLower.length;
    }
    if (a.kind !== b.kind) {
      return a.kind === 'everyone' ? -1 : 1;
    }
    if (a.kind === 'agent' && b.kind === 'agent') {
      const aTracked = trackedSet.has(a.id);
      const bTracked = trackedSet.has(b.id);
      if (aTracked !== bTracked) {
        return aTracked ? -1 : 1;
      }
      if (a.isId !== b.isId) {
        return a.isId ? -1 : 1;
      }
      return a.id.localeCompare(b.id);
    }
    return 0;
  });

  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== '@' || !isSafeMentionStart(content, i)) {
      continue;
    }
    if (content[i + 1] === '"') {
      const closeIdx = content.indexOf('"', i + 2);
      if (closeIdx > i + 2) {
        const inner = content
          .slice(i + 2, closeIdx)
          .trim()
          .toLowerCase();
        const quotedId = quotedLookup.get(inner);
        if (quotedId !== undefined) {
          addId(quotedId);
          i = closeIdx;
          continue;
        }
      }
    }
    for (const cand of tokens) {
      const endIdx = i + 1 + cand.tokenLower.length;
      if (endIdx > content.length) {
        continue;
      }
      const sliceLower = content.slice(i + 1, endIdx).toLowerCase();
      if (sliceLower === cand.tokenLower && isSafeTokenEnd(content, endIdx, cand.tokenLower)) {
        if (cand.kind === 'everyone') {
          for (const agent of candidates) {
            addId(agent.id);
          }
        } else {
          addId(cand.id);
        }
        i = endIdx - 1;
        break;
      }
    }
  }

  return resolved;
}

export function resolveSkillsFromText(
  content: string,
  enabledSkills: readonly Skill[],
  trackedSkillIds: readonly string[],
): readonly string[] {
  if (content.length === 0 || enabledSkills.length === 0) {
    return [];
  }
  const trackedSet = new Set(trackedSkillIds);
  const resolved: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  };

  const tokens: Array<{
    readonly tokenLower: string;
    readonly isId: boolean;
    readonly id: string;
  }> = [];
  for (const sk of enabledSkills) {
    const nameLower = sk.name.trim().toLowerCase();
    const idLower = sk.id.trim().toLowerCase();
    if (nameLower.length > 0) {
      tokens.push({ tokenLower: nameLower, isId: false, id: sk.id });
    }
    if (idLower.length > 0) {
      tokens.push({ tokenLower: idLower, isId: true, id: sk.id });
    }
  }

  tokens.sort((a, b) => {
    if (b.tokenLower.length !== a.tokenLower.length) {
      return b.tokenLower.length - a.tokenLower.length;
    }
    const aTracked = trackedSet.has(a.id);
    const bTracked = trackedSet.has(b.id);
    if (aTracked !== bTracked) {
      return aTracked ? -1 : 1;
    }
    if (a.isId !== b.isId) {
      return a.isId ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  });

  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== '/' || !isSafeSkillStart(content, i)) {
      continue;
    }
    for (const cand of tokens) {
      const endIdx = i + 1 + cand.tokenLower.length;
      if (endIdx > content.length) {
        continue;
      }
      const sliceLower = content.slice(i + 1, endIdx).toLowerCase();
      if (sliceLower === cand.tokenLower && isSafeTokenEnd(content, endIdx, cand.tokenLower, '/')) {
        addId(cand.id);
        i = endIdx - 1;
        break;
      }
    }
  }

  return resolved;
}

export function insertMentionToken(
  draft: string,
  selectionStart: number,
  selectionEnd: number,
  rawToken: string,
): { readonly nextText: string; readonly nextCursor: number } {
  const token = rawToken.trim();
  const safeStart = Math.max(0, Math.min(selectionStart, draft.length));
  const safeEnd = Math.max(safeStart, Math.min(selectionEnd, draft.length));
  if (token.length === 0) {
    return { nextText: draft, nextCursor: safeStart };
  }

  if (safeStart === safeEnd) {
    const activeTrigger = detectAutocompleteTrigger(draft, safeStart);
    if (activeTrigger !== null && activeTrigger.kind === 'mention') {
      const before = draft.slice(0, activeTrigger.startIndex);
      const after = draft.slice(activeTrigger.endIndex);
      const trailSpace = after.length === 0 || !/^\s/.test(after) ? ' ' : '';
      const nextText = `${before}${token}${trailSpace}${after}`;
      const nextCursor = before.length + token.length + (trailSpace.length > 0 ? 1 : 0);
      return { nextText, nextCursor };
    }
  }

  if (safeStart === 0 && safeEnd === 0 && draft.startsWith(`${token} `)) {
    return { nextText: draft, nextCursor: token.length + 1 };
  }

  const before = draft.slice(0, safeStart);
  const after = draft.slice(safeEnd);
  const leadSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const trailSpace = after.length === 0 || !/^\s/.test(after) ? ' ' : '';
  const inserted = `${leadSpace}${token}${trailSpace}`;
  const nextText = `${before}${inserted}${after}`;
  const nextCursor = before.length + inserted.length;
  return { nextText, nextCursor };
}

export function shortModelLabel(rawModel: string | null | undefined): string | null {
  if (!rawModel) {
    return null;
  }
  const lastSlash = rawModel.lastIndexOf('/');
  const leaf =
    lastSlash >= 0 && lastSlash < rawModel.length - 1 ? rawModel.slice(lastSlash + 1) : rawModel;
  return leaf.replace(/^claude-/, '');
}
