import { createHash } from 'node:crypto';
import {
  type AdapterId,
  type DoctorReport,
  GROUP_ROUTE_EVERYONE,
  type GroupRoom,
  type GroupRoutingDecision,
  type Message,
  OpenMausRouteModelOutputSchema,
  type RosterAgent,
} from '@agent-delegate/contracts';

export const DEFAULT_L1_ADAPTER_PREFERENCE: readonly AdapterId[] = [
  'claude-code',
  'antigravity',
  'pi',
  'codex',
  'opencode',
] as const;

export const DEFAULT_L1_FAST_MODELS: Readonly<Partial<Record<AdapterId, string>>> = {
  'claude-code': 'haiku',
  codex: 'gpt-5.1-codex-mini',
};

export interface RouterMemberDescriptor {
  readonly agent: RosterAgent;
  readonly roleInRoom?: string | null;
}

export type GroupRouterMemberInput = RosterAgent | RouterMemberDescriptor;

export interface NormalizedRouterMember {
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
}

export function normalizeRouterMember(entry: GroupRouterMemberInput): NormalizedRouterMember {
  if ('agent' in entry) {
    return {
      agent: entry.agent,
      roleInRoom: entry.roleInRoom ?? null,
    };
  }
  return {
    agent: entry,
    roleInRoom: null,
  };
}

export function buildL1RouterSessionId(roomId: string, adapterId: AdapterId): string {
  const sanitized = roomId.replace(/[^A-Za-z0-9_-]/g, '_');
  const needsHash = sanitized !== roomId || sanitized.length === 0 || sanitized.length > 56;
  const roomPart = needsHash
    ? `${sanitized.slice(0, 32) || 'room'}_${createHash('sha256').update(roomId).digest('hex').slice(0, 10)}`
    : sanitized;
  return `l1_warm_router_${roomPart}_${adapterId}`;
}

export function resolveL1RouterModel(input: {
  readonly adapterId: AdapterId;
  readonly doctorReport?: DoctorReport | null;
  readonly explicitL1Model?: string;
  readonly memberFallbackModel?: string;
}): string | undefined {
  if (input.explicitL1Model !== undefined && input.explicitL1Model.trim().length > 0) {
    return input.explicitL1Model.trim();
  }
  const available =
    input.doctorReport?.adapters.find((entry) => entry.adapterId === input.adapterId)
      ?.availableModels ?? [];

  if (input.adapterId === 'claude-code') {
    const matchedHaiku = available.find((m) => /haiku/i.test(m));
    return matchedHaiku ?? DEFAULT_L1_FAST_MODELS['claude-code'];
  }
  if (input.adapterId === 'codex') {
    const matchedMini = available.find((m) => /mini|spark/i.test(m));
    if (matchedMini !== undefined) {
      return matchedMini;
    }
    return input.memberFallbackModel ?? DEFAULT_L1_FAST_MODELS['codex'];
  }
  if (input.adapterId === 'antigravity') {
    const matchedFast = available.find((m) => /helium|hydrogen|flash|low/i.test(m));
    if (matchedFast !== undefined) {
      return matchedFast;
    }
    return input.memberFallbackModel;
  }
  const matchedFast = available.find((m) => /haiku|mini|flash|small|fast/i.test(m));
  if (matchedFast !== undefined) {
    return matchedFast;
  }
  return input.memberFallbackModel;
}

/**
 * Extracts and parses the first valid JSON object from raw LLM/CLI output (supports raw JSON,
 * markdown ```json fences, or JSON embedded inside surrounding prose).
 */
export function parseJsonObjectFromText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return null;
  }

  try {
    const direct: unknown = JSON.parse(trimmed);
    if (typeof direct === 'object' && direct !== null && !Array.isArray(direct)) {
      return direct;
    }
  } catch {
    // Fall through to fence and balanced-brace scanning.
  }

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const inner = fenceMatch[1]?.trim();
    if (!inner) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(inner);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Try next fence.
    }
  }

  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] !== '{') {
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let end = start; end < trimmed.length; end += 1) {
      const ch = trimmed[end]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = trimmed.slice(start, end + 1);
          try {
            const parsed: unknown = JSON.parse(candidate);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              return parsed;
            }
          } catch {
            // Try next opening brace.
          }
          break;
        }
      }
    }
  }

  return null;
}

export function sanitizeOpenMausDecision(
  rawText: string,
  enabledMembers: readonly NormalizedRouterMember[],
  enabledIdSet: ReadonlySet<string>,
): GroupRoutingDecision | null {
  const parsedJson = parseJsonObjectFromText(rawText);
  if (parsedJson === null) {
    return null;
  }
  const validated = OpenMausRouteModelOutputSchema.safeParse(parsedJson);
  if (!validated.success || validated.data.confidence !== 'high') {
    return null;
  }

  const { target, reason } = validated.data;
  const trimmedReason = reason.trim() || 'OpenMaus router selected target.';

  if (target === GROUP_ROUTE_EVERYONE) {
    return {
      target: GROUP_ROUTE_EVERYONE,
      confidence: 'high',
      nextSpeakerIds: enabledMembers.map((m) => m.agent.id),
      reason: trimmedReason,
      reasonCode: 'router_model',
      isLeadFallback: false,
    };
  }

  if (!enabledIdSet.has(target)) {
    return null;
  }

  return {
    target,
    confidence: 'high',
    nextSpeakerIds: [target],
    reason: trimmedReason,
    reasonCode: 'router_model',
    isLeadFallback: false,
  };
}

export function extractResponseContentFromL2Json(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const record = body as Record<string, unknown>;

  if ('target' in record && 'confidence' in record) {
    return JSON.stringify(record);
  }

  const choices = record['choices'];
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === 'object' && first !== null) {
      const msg = (first as Record<string, unknown>)['message'];
      if (typeof msg === 'object' && msg !== null) {
        const content = (msg as Record<string, unknown>)['content'];
        if (typeof content === 'string') {
          return content;
        }
      }
      const text = (first as Record<string, unknown>)['text'];
      if (typeof text === 'string') {
        return text;
      }
    }
  }

  const contentArr = record['content'];
  if (Array.isArray(contentArr)) {
    const parts: string[] = [];
    for (const block of contentArr) {
      if (typeof block === 'object' && block !== null) {
        const text = (block as Record<string, unknown>)['text'];
        if (typeof text === 'string') {
          parts.push(text);
        }
      }
    }
    if (parts.length > 0) {
      return parts.join('\n');
    }
  }

  return null;
}

export function buildOpenMausPrompt(
  room: GroupRoom,
  members: readonly NormalizedRouterMember[],
  recentMessages: readonly Message[],
  passthroughScenarioMarker: string | null,
): string {
  const memberById = new Map(members.map((m) => [m.agent.id, m.agent.displayName]));
  const tailMessages = recentMessages.slice(-12);
  const candidates = [...members.map((m) => m.agent.id), GROUP_ROUTE_EVERYONE];

  const lines: string[] = [];
  if (passthroughScenarioMarker !== null) {
    lines.push(passthroughScenarioMarker);
  }
  lines.push(
    'You are the OpenMaus single-turn router for a multi-agent Group Chat. Select the best target to answer the user message.',
  );
  lines.push(`Group Chat: "${room.title}"`);
  lines.push(`Candidate targets: ${candidates.join(', ')}`);
  lines.push('Members (first member is the group Lead):');
  for (let i = 0; i < members.length; i += 1) {
    const m = members[i]!;
    const leadTag = i === 0 ? ' [Lead]' : '';
    const rolePart = m.roleInRoom ? ` | role: ${m.roleInRoom}` : '';
    const specPart = m.agent.specialtySummary.trim()
      ? ` | specialty: ${m.agent.specialtySummary.trim()}`
      : '';
    lines.push(`- ${m.agent.id} (${m.agent.displayName}${leadTag}${rolePart}${specPart})`);
  }
  lines.push(
    `- ${GROUP_ROUTE_EVERYONE} (Select ONLY when the user explicitly asks the whole team / everyone for input)`,
  );

  lines.push('Recent messages:');
  if (tailMessages.length === 0) {
    lines.push('(empty)');
  } else {
    for (const msg of tailMessages) {
      const label =
        msg.senderType === 'agent'
          ? (memberById.get(msg.senderAgentId ?? '') ?? msg.senderAgentId ?? 'Agent')
          : msg.senderType === 'user'
            ? 'User'
            : 'System';
      const snippet = msg.content.length > 400 ? `${msg.content.slice(0, 400)}...` : msg.content;
      lines.push(`[${label}]: ${snippet}`);
    }
  }

  lines.push(
    `Respond with strict JSON only: {"target":"<memberId | ${GROUP_ROUTE_EVERYONE}>","confidence":"high" | "low","reason":"<brief reason>"}`,
  );
  return lines.join('\n');
}

export function detectRoutingScenarioMarker(messages: readonly Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const match = /\[scenario:(group-route|stale-session)\]/i.exec(messages[i]!.content);
    if (match?.[0]) {
      return match[0];
    }
  }
  return null;
}
