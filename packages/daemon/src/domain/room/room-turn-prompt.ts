import crypto from 'node:crypto';
import {
  ADAPTER_IDS,
  type AdapterId,
  EntityIdSchema,
  type GroupRoom,
  type Message,
  type RoomMode,
  type RosterAgent,
  type SafeSessionId,
  SafeSessionIdSchema,
  type Skill,
  type Workspace,
} from '@agent-delegate/contracts';

export interface GroupParticipant {
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
}

function isSafeSkillStartBoundary(content: string, slashIndex: number): boolean {
  if (slashIndex === 0) {
    return true;
  }
  const prev = content[slashIndex - 1] ?? '';
  return !/[A-Za-z0-9._:/\\-]/.test(prev);
}

function isSafeSkillEndBoundary(content: string, endIndex: number): boolean {
  if (endIndex >= content.length) {
    return true;
  }
  const next = content[endIndex] ?? '';
  if (/[\p{L}\p{N}_/-]/u.test(next)) {
    return false;
  }
  if (next === '.' && endIndex + 1 < content.length) {
    const afterDot = content[endIndex + 1] ?? '';
    if (/[\p{L}\p{N}_/]/u.test(afterDot)) {
      return false;
    }
  }
  return true;
}

/**
 * Parses `/<skillName>` or `/<skillId>` tokens (longest token first, case-insensitive, path/URL-safe
 * boundaries) against `skills`, merged with optional `explicitMentionedSkillIds`, deduplicated while
 * preserving order.
 */
export function parseSkillMentions(
  content: string,
  skills: readonly Skill[],
  explicitMentionedSkillIds?: readonly string[],
): string[] {
  if (skills.length === 0) {
    return [];
  }

  const validIdSet = new Set(skills.map((s) => s.id));
  const result: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (id: string): void => {
    if (validIdSet.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  };

  if (explicitMentionedSkillIds !== undefined) {
    for (const id of explicitMentionedSkillIds) {
      pushUnique(id);
    }
  }

  if (content.length === 0) {
    return result;
  }

  const candidates: Array<{ readonly tokenLower: string; readonly isId: boolean; readonly id: string }> = [];
  for (const skill of skills) {
    const nameLower = skill.name.trim().toLowerCase();
    const idLower = skill.id.trim().toLowerCase();
    if (nameLower.length > 0) {
      candidates.push({ tokenLower: nameLower, isId: false, id: skill.id });
    }
    if (idLower.length > 0 && idLower !== nameLower) {
      candidates.push({ tokenLower: idLower, isId: true, id: skill.id });
    }
  }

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
    if (content[i] !== '/') {
      continue;
    }
    if (!isSafeSkillStartBoundary(content, i)) {
      continue;
    }

    for (const cand of candidates) {
      const endIdx = i + 1 + cand.tokenLower.length;
      if (endIdx > content.length) {
        continue;
      }
      const sliceLower = content.slice(i + 1, endIdx).toLowerCase();
      if (sliceLower === cand.tokenLower && isSafeSkillEndBoundary(content, endIdx)) {
        pushUnique(cand.id);
        i = endIdx - 1;
        break;
      }
    }
  }

  return result;
}

/**
 * Computes a deterministic `SafeSessionId` for `(channelId, rosterAgentId)` plus optional
 * per-room `adapterOverride`, truncating with a 16-hex SHA-256 suffix when the combined
 * identifier exceeds 256 characters.
 */
export function buildGroupSessionId(
  channelId: string,
  rosterAgentId: string,
  adapterOverride?: AdapterId | null,
): SafeSessionId {
  const validChannelId = EntityIdSchema.parse(channelId);
  const validAgentId = EntityIdSchema.parse(rosterAgentId);
  const raw =
    adapterOverride != null
      ? `grp_${validChannelId}_${validAgentId}_${adapterOverride}`
      : `grp_${validChannelId}_${validAgentId}`;
  if (raw.length <= 256) {
    return SafeSessionIdSchema.parse(raw);
  }
  const digest = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
  const maxPrefixLen = 256 - 1 - digest.length;
  let prefix = raw.slice(0, maxPrefixLen);
  if (prefix.endsWith('.')) {
    prefix = prefix.slice(0, -1);
  }
  return SafeSessionIdSchema.parse(`${prefix}_${digest}`);
}

/**
 * Every session id a group channel/agent pair can own: the roster-bound session plus one per
 * per-room engine override.
 */
export function buildAllGroupSessionIds(
  channelId: string,
  rosterAgentId: string,
): readonly SafeSessionId[] {
  const ids = new Set<SafeSessionId>([buildGroupSessionId(channelId, rosterAgentId)]);
  for (const adapterId of ADAPTER_IDS) {
    ids.add(buildGroupSessionId(channelId, rosterAgentId, adapterId));
  }
  return [...ids];
}

export interface BuildRoomSystemInstructionsInput {
  readonly room: GroupRoom;
  readonly workspace: Workspace;
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
  readonly participants: readonly GroupParticipant[];
}

export function buildRoomModeInstructions(roomMode: RoomMode | undefined): string[] {
  switch (roomMode) {
    case 'consensus':
      return [
        'Room mode: consensus. Aim to converge on a decision: state your position, then explicitly agree wherever the evidence supports it, and name what is still open.',
      ];
    case 'debate':
      return [
        'Room mode: debate (adversarial). Do NOT agree by default. You must take the opposing side of the previous speaker or of the proposal, name the strongest objection, and give the concrete evidence for it.',
        'Explicit agreement is only allowed after you have named a concrete objection that the other side has already answered. Agreement without a prior objection is a failure of this mode.',
      ];
    case 'roleplay':
      return [
        'Room mode: roleplay. Stay inside your assigned role and argue from that role\'s priorities and incentives; do not converge on consensus unless your role\'s stance demands it.',
      ];
    default:
      return [];
  }
}

/**
 * Builds `extraInstructions` for a Group Chat member turn, injected into `<session>/system-prompt.md`.
 */
export function buildRoomSystemInstructions(input: BuildRoomSystemInstructionsInput): string[] {
  const { room, workspace, agent, roleInRoom, participants } = input;
  const instructions: string[] = [];

  instructions.push(`You are participating in Group Chat "${room.title}".`);

  if (roleInRoom !== null && roleInRoom.trim().length > 0) {
    instructions.push(`Your assigned role in this group: ${roleInRoom.trim()}.`);
  }

  if (participants.length > 0) {
    const rosterLines = participants.map((p) => {
      const parts = [p.agent.displayName];
      if (p.roleInRoom !== null && p.roleInRoom.trim().length > 0) {
        parts.push(`role: ${p.roleInRoom.trim()}`);
      }
      if (p.agent.specialtySummary.trim().length > 0) {
        parts.push(`specialty: ${p.agent.specialtySummary.trim()}`);
      }
      return `${parts[0]} (${parts.slice(1).join('; ') || p.agent.id})`;
    });
    instructions.push(`Group members: ${rosterLines.join(' | ')}.`);
  }

  instructions.push(
    `Output ONLY your own single turn as "${agent.displayName}". NEVER impersonate or write dialogue for other members or [User].`,
  );
  instructions.push(
    'If you want a specific teammate in the group to follow up next, mention them explicitly using @MemberName (for example @"<Name>" or @<Name>). NEVER use @everyone or @所有人 in your reply.',
  );

  if (workspace.repoPath !== null) {
    instructions.push(
      `Shared workspace directory: ${workspace.repoPath}. Read-only triage/review mode: you may inspect and search repository files for discussion and RFC review, but you must not modify files or run mutating commands. Hand off any code changes or write operations by distilling a RequirementCard for a PlannerChannel.`,
    );
  } else {
    instructions.push(
      'Workspace boundary: this is a virtual repo-less group chat in toolless read-only mode (no filesystem or shell tools available). Hand off any code changes or write operations by distilling a RequirementCard for a PlannerChannel.',
    );
  }

  instructions.push(...buildRoomModeInstructions(room.roomMode));

  if (agent.defaultStance === 'pro') {
    instructions.push(
      'Default roundtable stance: pro (constructive advocate). Focus on concrete viable proposals, clarify trade-offs, and defend practical paths forward.',
    );
  } else if (agent.defaultStance === 'con') {
    instructions.push(
      'Default roundtable stance: con (critical challenger). Scrutinize assumptions, boundary flaws, security risks, and failure modes before agreeing.',
    );
  }

  return instructions;
}

/**
 * Formats unseen messages into a clean tagged delta transcript for a single GroupRoom speaker.
 */
export function buildDeltaTranscript(
  messages: readonly Message[],
  agentNamesById: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string {
  const getName = (agentId: string | null): string => {
    if (agentId === null) {
      return 'Agent';
    }
    if (agentNamesById instanceof Map) {
      return agentNamesById.get(agentId) ?? agentId;
    }
    return (agentNamesById as Readonly<Record<string, string>>)[agentId] ?? agentId;
  };

  const blocks: string[] = [];
  for (const msg of messages) {
    switch (msg.senderType) {
      case 'user':
        blocks.push(`[User]: ${msg.content}`);
        break;
      case 'agent':
        if (msg.metadata.toolOnlyTurn === true) {
          blocks.push(
            `[${getName(msg.senderAgentId)}]: （本轮仅执行了工具操作，无自然语言输出）`,
          );
        } else {
          blocks.push(`[${getName(msg.senderAgentId)}]: ${msg.content}`);
        }
        break;
      case 'director':
      case 'system':
        blocks.push(`[System]: ${msg.content}`);
        break;
    }
  }
  return blocks.join('\n\n');
}
