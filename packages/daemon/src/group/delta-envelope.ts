import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  EntityIdSchema,
  type GroupRoom,
  type Message,
  type MessageMetadata,
  parseSafeNativeSessionId,
  type ReasoningEffort,
  type RebuttalTarget,
  type RosterAgent,
  type SafeSessionId,
  SafeSessionIdSchema,
  type Skill,
  type Workspace,
} from '@agent-delegate/shared';
import { resolveSandboxDir, type StatePaths } from '../config/index.js';
import type { MessagesRepository, RoomAgentSessionsRepository } from '../db/repositories/channels.js';
import { extractToolTargets } from '../drivers/core/tool-categorizer.js';
import type { McpHubService } from '../mcp-hub/index.js';
import type { ScenarioAssembler } from '../overlay/index.js';
import type { DriverRunCompletion, DriverRunService } from '../server/driver-run-service.js';
import type { ReceiptTracker } from '../services/receipt-tracker.js';

export interface GroupParticipant {
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
  readonly stanceRole?: string | null;
}

export type MentionableMember =
  | RosterAgent
  | GroupParticipant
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

function isSafeMentionEndBoundary(content: string, endIndex: number): boolean {
  if (endIndex >= content.length) {
    return true;
  }
  const next = content[endIndex] ?? '';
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
  const candidates: Array<{ readonly tokenLower: string; readonly isId: boolean; readonly id: string }> = [];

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
        const inner = content.slice(i + 2, closeIdx).trim().toLowerCase();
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
      if (sliceLower === cand.tokenLower && isSafeMentionEndBoundary(content, endIdx)) {
        pushUnique(cand.id);
        i = endIdx - 1;
        break;
      }
    }
  }

  return result;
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
 * Computes a deterministic `SafeSessionId` for `(channelId, rosterAgentId)`, truncating with a
 * 16-hex SHA-256 suffix when the combined identifier exceeds 256 characters.
 */
export function buildGroupSessionId(channelId: string, rosterAgentId: string): SafeSessionId {
  const validChannelId = EntityIdSchema.parse(channelId);
  const validAgentId = EntityIdSchema.parse(rosterAgentId);
  const raw = `grp_${validChannelId}_${validAgentId}`;
  if (raw.length <= 256) {
    return SafeSessionIdSchema.parse(raw);
  }
  const digest = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
  const maxPrefixLen = 256 - 1 - digest.length;
  let prefix = raw.slice(0, maxPrefixLen);
  while (prefix.endsWith('.')) {
    prefix = prefix.slice(0, -1);
  }
  return SafeSessionIdSchema.parse(`${prefix}_${digest}`);
}

export interface BuildRoomSystemInstructionsInput {
  readonly room: GroupRoom;
  readonly workspace: Workspace;
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
  readonly stanceRole?: string | null;
  readonly participants: readonly GroupParticipant[];
}

function getRoomModeDirective(roomMode: GroupRoom['roomMode']): string {
  switch (roomMode) {
    case 'consensus':
      return 'Room mode is "consensus": collaborate constructively, surface key trade-offs, resolve disagreements, and converge on clear actionable decisions.';
    case 'debate':
      return 'Room mode is "debate": rigorously stress-test assumptions, edge cases, and failure modes; challenge weak claims with concrete evidence rather than agreeing prematurely.';
    case 'roleplay':
      return 'Room mode is "roleplay": stay strictly in your assigned persona, voice, and perspective; react authentically to participants and stage cues.';
  }
}

function getRfcRuleDirective(rfcRule: GroupRoom['rfcRule']): string {
  switch (rfcRule) {
    case 'debate':
      return 'RFC review rule is "debate": apply Red/Blue adversarial critique — challenge unstated assumptions, probe edge cases and failure modes, and explicitly rebut opposing claims.';
    case 'audit':
      return 'RFC review rule is "audit": apply strict boundary, security, and contract auditing — hunt regressions, concurrency hazards, missing validation guards, and compliance gaps.';
    case 'roundtable':
      return 'RFC review rule is "roundtable": apply multi-perspective collaborative synthesis — compare architectural and operational trade-offs across roles to reach clear consensus.';
  }
}

/**
 * Builds `extraInstructions` for a GroupRoom member turn, injected into `<sandbox>/system-prompt.md`.
 */
export function buildRoomSystemInstructions(input: BuildRoomSystemInstructionsInput): string[] {
  const { room, workspace, agent, roleInRoom, stanceRole, participants } = input;
  const instructions: string[] = [];

  instructions.push(`You are participating in Group Room "${room.title}" (roomMode: ${room.roomMode}, rfcRule: ${room.rfcRule ?? 'debate'}).`);
  instructions.push(getRoomModeDirective(room.roomMode));
  instructions.push(getRfcRuleDirective(room.rfcRule ?? 'debate'));

  if (room.scenarioPrompt !== null && room.scenarioPrompt.trim().length > 0) {
    instructions.push(`Room scenario / background: ${room.scenarioPrompt.trim()}`);
  }

  if (roleInRoom !== null && roleInRoom.trim().length > 0) {
    instructions.push(`Your assigned role in this room: ${roleInRoom.trim()}.`);
  }

  if (stanceRole !== undefined && stanceRole !== null && stanceRole.trim().length > 0) {
    instructions.push(`Your RFC stance role: ${stanceRole.trim()}.`);
  }

  if (participants.length > 0) {
    const rosterLines = participants.map((p) => {
      const parts = [p.agent.displayName];
      if (p.roleInRoom !== null && p.roleInRoom.trim().length > 0) {
        parts.push(`role: ${p.roleInRoom.trim()}`);
      }
      if (p.stanceRole !== undefined && p.stanceRole !== null && p.stanceRole.trim().length > 0) {
        parts.push(`stance: ${p.stanceRole.trim()}`);
      }
      if (p.agent.specialtySummary.trim().length > 0) {
        parts.push(`specialty: ${p.agent.specialtySummary.trim()}`);
      }
      return `${parts[0]} (${parts.slice(1).join('; ') || p.agent.id})`;
    });
    instructions.push(`Room participants: ${rosterLines.join(' | ')}.`);
  }

  instructions.push(
    'When challenging or responding to a specific earlier claim, cite it using [rebuttal:<AuthorName>|<short quote>] at the start of your response (or a standard blockquote "> @<AuthorName>: <short quote>").',
  );
  instructions.push(
    'Stage cues marked [🎬 Director] are out-of-character background shifts or steering instructions: adjust your stance and actions accordingly, and NEVER address or reply to [🎬 Director] as an in-room character.',
  );
  instructions.push(
    `Output ONLY your own single turn as "${agent.displayName}". NEVER impersonate or write dialogue for other agents or [User].`,
  );

  if (workspace.repoPath !== null) {
    instructions.push(
      'Workspace boundary: this Group Room is strictly read-only. You may use read/search tools to inspect repository files, and must NEVER modify files, create commits, or execute mutating commands.',
    );
  } else {
    instructions.push(
      'Workspace boundary: this is a strictly read-only, repo-less discussion space in toolless mode (no filesystem or shell tools available).',
    );
  }

  return instructions;
}

export interface ParsedRebuttalOutput {
  readonly cleanContent: string;
  readonly rebuttalTarget?: RebuttalTarget;
}

function resolveRebuttalMessageId(
  author: string,
  quote: string,
  recentMessages: readonly Message[],
  agentNamesById: ReadonlyMap<string, string>,
): number | undefined {
  const authorLower = author.trim().toLowerCase();
  const quoteLower = quote.trim().toLowerCase();
  let fallbackAuthorMsgId: number | undefined;

  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const msg = recentMessages[i]!;
    let senderName = '';
    if (msg.senderType === 'agent' && msg.senderAgentId !== null) {
      senderName = agentNamesById.get(msg.senderAgentId) ?? msg.senderAgentId;
    } else if (msg.senderType === 'user') {
      senderName = 'User';
    } else {
      continue;
    }
    const matchesAuthor =
      senderName.trim().toLowerCase() === authorLower ||
      (msg.senderAgentId !== null && msg.senderAgentId.trim().toLowerCase() === authorLower);
    if (!matchesAuthor) {
      continue;
    }
    if (fallbackAuthorMsgId === undefined) {
      fallbackAuthorMsgId = msg.id;
    }
    if (quoteLower.length > 0 && msg.content.toLowerCase().includes(quoteLower)) {
      return msg.id;
    }
  }
  return fallbackAuthorMsgId;
}

/**
 * Extracts `[rebuttal:<author>|<quote>]` (stripping the machine tag from visible content) or a
 * leading `> @<author>: <quote>` blockquote (preserving it in visible content).
 */
export function parseRebuttalFromOutput(
  rawContent: string,
  recentMessages: readonly Message[] = [],
  agentNamesById: ReadonlyMap<string, string> = new Map(),
): ParsedRebuttalOutput {
  const trimmed = rawContent.trim();
  if (trimmed.length === 0) {
    return { cleanContent: trimmed };
  }

  const tagRegex = /\[rebuttal\s*:\s*([^|\]]+?)\s*\|\s*([^\]]+?)\s*\]/i;
  const tagMatch = tagRegex.exec(trimmed);
  if (tagMatch && tagMatch[1] && tagMatch[2]) {
    const author = tagMatch[1].trim();
    const quote = tagMatch[2].trim();
    const stripped = trimmed
      .replace(/\[rebuttal\s*:\s*[^|\]]+?\s*\|\s*[^\]]+?\s*\]\s*/gi, '')
      .trim();
    const messageId = resolveRebuttalMessageId(author, quote, recentMessages, agentNamesById);
    return {
      cleanContent: stripped.length > 0 ? stripped : trimmed,
      rebuttalTarget: {
        author,
        quote,
        ...(messageId !== undefined ? { messageId } : {}),
      },
    };
  }

  const quoteRegex = /^>\s*@(?:"([^"]+)"|([^:\n]+?))\s*:\s*(.+)$/m;
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
  const quoteMatch = quoteRegex.exec(firstLine);
  if (quoteMatch) {
    const author = (quoteMatch[1] ?? quoteMatch[2] ?? '').trim();
    const quote = (quoteMatch[3] ?? '').trim();
    if (author.length > 0 && quote.length > 0) {
      const messageId = resolveRebuttalMessageId(author, quote, recentMessages, agentNamesById);
      return {
        cleanContent: trimmed,
        rebuttalTarget: {
          author,
          quote,
          ...(messageId !== undefined ? { messageId } : {}),
        },
      };
    }
  }

  return { cleanContent: trimmed };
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
        blocks.push(`[${getName(msg.senderAgentId)}]: ${msg.content}`);
        break;
      case 'director':
        blocks.push(`[🎬 Director]: ${msg.content}`);
        break;
      case 'system':
        blocks.push(`[System]: ${msg.content}`);
        break;
    }
  }
  return blocks.join('\n\n');
}

function normalizeInspectedPath(rawTarget: string, repoPath: string | null): string | null {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (repoPath !== null) {
    const resolvedRepo = path.resolve(repoPath);
    const resolvedTarget = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(resolvedRepo, trimmed);
    const rel = path.relative(resolvedRepo, resolvedTarget);
    if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const posix = rel === '' ? '.' : rel.split(path.sep).join('/');
      const normalized = posix.length > 1 && posix.endsWith('/') ? posix.slice(0, -1) : posix;
      return normalized.length > 0 ? normalized : null;
    }
  }

  const fallback = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const normalizedFallback =
    fallback.length > 1 && fallback.endsWith('/') ? fallback.slice(0, -1) : fallback;
  return normalizedFallback.length > 0 ? normalizedFallback : null;
}

/**
 * Collapses `tool_call_started` and `tool_call_finished` (`read` | `search`) events into a
 * deduplicated list of inspected file/directory paths, normalized relative to `repoPath` when contained.
 */
export function extractInspectedFiles(
  events: readonly CanonicalAgentEvent[],
  repoPath: string | null,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const ev of events) {
    if (ev.type !== 'tool_call_started' && ev.type !== 'tool_call_finished') {
      continue;
    }
    if (ev.category !== 'read' && ev.category !== 'search') {
      continue;
    }

    const payload = ev.type === 'tool_call_started' ? ev.input : ev.output;
    if (payload === undefined) {
      continue;
    }

    const targets = extractToolTargets(ev.toolName ?? 'tool', payload).targetPaths;
    for (const rawTarget of targets) {
      const normalized = normalizeInspectedPath(rawTarget, repoPath);
      if (normalized !== null && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
  }

  return out;
}

export const MAX_PERSISTED_THINKING_CHARS = 65_536;

/**
 * Extracts and concatenates `thinking_delta` canonical events from a completed turn for
 * persistence in `Message.metadata.thinking`. Returns `undefined` if no non-empty thinking text.
 */
export function extractThinkingText(events: readonly CanonicalAgentEvent[]): string | undefined {
  let acc = '';
  for (const ev of events) {
    if (ev.type === 'thinking_delta' && ev.delta.length > 0) {
      acc += ev.delta;
      if (acc.length > MAX_PERSISTED_THINKING_CHARS) {
        acc = `${acc.slice(0, MAX_PERSISTED_THINKING_CHARS - 12)}\n...[truncated]`;
        break;
      }
    }
  }
  const trimmed = acc.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isContainedNonRoot(parentDir: string, childPath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childPath);
  const rel = path.relative(resolvedParent, resolvedChild);
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function hasPiSessionFile(sandboxPath: string, sandboxesDir: string): boolean {
  return (
    isContainedNonRoot(sandboxesDir, sandboxPath) &&
    isRegularNonSymlinkFile(path.join(sandboxPath, 'pi-agent', 'session.jsonl'))
  );
}

export function safeUnlinkPiSessionFile(sandboxPath: string, sandboxesDir: string): void {
  if (!isContainedNonRoot(sandboxesDir, sandboxPath)) {
    return;
  }
  try {
    const realSandboxes = fs.realpathSync(path.resolve(sandboxesDir));
    const resolvedSandbox = path.resolve(sandboxPath);
    const sbStat = fs.lstatSync(resolvedSandbox);
    if (sbStat.isSymbolicLink() || !sbStat.isDirectory()) {
      return;
    }
    const realSandbox = fs.realpathSync(resolvedSandbox);
    if (!isContainedNonRoot(realSandboxes, realSandbox)) {
      return;
    }

    const piAgentDir = path.join(realSandbox, 'pi-agent');
    const piDirStat = fs.lstatSync(piAgentDir);
    if (piDirStat.isSymbolicLink() || !piDirStat.isDirectory()) {
      return;
    }

    const sessionJsonlPath = path.join(piAgentDir, 'session.jsonl');
    const fileStat = fs.lstatSync(sessionJsonlPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return;
    }
    fs.unlinkSync(sessionJsonlPath);
  } catch {
    // ENOENT or already removed — safe no-op.
  }
}

export interface DeltaEnvelopeRunnerOptions {
  readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  readonly messagesRepo: MessagesRepository;
  readonly driverRunService: DriverRunService;
  readonly statePaths: StatePaths;
  readonly scenarioAssembler?: ScenarioAssembler;
  readonly receiptTracker?: ReceiptTracker;
  readonly mcpHub?: Pick<McpHubService, 'reapSession' | 'reapWorktree'>;
  readonly isStoreOpen?: () => boolean;
}

export interface DeltaEnvelopeTurnInput {
  readonly room: GroupRoom;
  readonly workspace: Workspace;
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
  readonly stanceRole?: string | null;
  readonly participants: readonly GroupParticipant[];
  readonly agentNamesById: ReadonlyMap<string, string>;
  readonly transientSkillIds?: readonly string[];
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly onRunStarted?: (runId: string) => void;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
}

export interface DeltaEnvelopeTurnResult {
  readonly status: 'completed' | 'aborted' | 'failed' | 'timed_out';
  readonly runId: string | null;
  readonly sessionId: SafeSessionId;
  readonly adapterId: AdapterId;
  readonly message: Message | null;
  readonly inspectedFiles: readonly string[];
  readonly recoveredFromStaleSession: boolean;
  readonly completion: DriverRunCompletion | null;
  readonly error: string | null;
}

const EMPTY_DELTA_CONTINUATION_PROMPT =
  'No new messages since your last turn. Continue the room discussion from your role perspective.';

const NON_RETRYABLE_POLICY_ERROR_RE = /out-of-scope edits|allow_paths verification failed|permission denied/i;

export function isPolicyFailureCompletion(
  completion: Pick<DriverRunCompletion, 'policyFailureKind' | 'error'>,
): boolean {
  if (completion.policyFailureKind != null) {
    return true;
  }
  return completion.error !== null && NON_RETRYABLE_POLICY_ERROR_RE.test(completion.error);
}

/**
 * Executes a single GroupRoom agent turn using `(channel_id, roster_agent_id)` delta transcript
 * envelopes (`id > last_seen_msg_id`), persistent native CLI session reuse, and single-retry
 * stale-session recovery.
 */
export class DeltaEnvelopeRunner {
  private readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  private readonly messagesRepo: MessagesRepository;
  private readonly driverRunService: DriverRunService;
  private readonly statePaths: StatePaths;
  private readonly scenarioAssembler: ScenarioAssembler | undefined;
  private readonly receiptTracker: ReceiptTracker | undefined;
  private readonly mcpHub: Pick<McpHubService, 'reapSession' | 'reapWorktree'> | undefined;
  private readonly isStoreOpen: () => boolean;

  constructor(options: DeltaEnvelopeRunnerOptions) {
    this.roomAgentSessionsRepo = options.roomAgentSessionsRepo;
    this.messagesRepo = options.messagesRepo;
    this.driverRunService = options.driverRunService;
    this.statePaths = options.statePaths;
    this.scenarioAssembler = options.scenarioAssembler;
    this.receiptTracker = options.receiptTracker;
    this.mcpHub = options.mcpHub;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
  }

  private loadMessagesAfter(channelId: string, afterMsgId: number): Message[] {
    const all: Message[] = [];
    let cursor = afterMsgId;
    for (;;) {
      const page = this.messagesRepo.listAfterId(channelId, cursor, 500);
      if (page.length === 0) {
        break;
      }
      all.push(...page);
      if (page.length < 500) {
        break;
      }
      cursor = page[page.length - 1]!.id;
    }
    return all;
  }

  private buildPrompt(unseenMessages: readonly Message[], agentNamesById: ReadonlyMap<string, string>): string {
    const transcript = buildDeltaTranscript(unseenMessages, agentNamesById).trim();
    return transcript.length > 0 ? transcript : EMPTY_DELTA_CONTINUATION_PROMPT;
  }

  private async executeRun(
    input: DeltaEnvelopeTurnInput,
    sessionId: SafeSessionId,
    prompt: string,
    extraInstructions: readonly string[],
    resumeNativeSessionId: string | undefined,
    effectiveModel: string | undefined,
    effectiveEffort: ReasoningEffort | undefined,
  ): Promise<{ completion: DriverRunCompletion | null; runId: string | null; startError: string | null }> {
    let createdRunId: string;
    try {
      const created = await this.driverRunService.create(
        {
          workspaceId: input.room.workspaceId,
          channelId: input.room.id,
          rosterAgentId: input.agent.id,
          sessionId,
          prompt,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(input.transientSkillIds !== undefined && input.transientSkillIds.length > 0
            ? { skillIds: input.transientSkillIds }
            : {}),
          ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
          readOnly: true,
          workspaceBound: input.workspace.repoPath !== null,
          disableAllTools: input.workspace.repoPath === null,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        {
          mcpSessionRole: 'group_member',
          allowDisabledRosterAgent: false,
          extraInstructions,
          isolationMode: input.room.isolationMode,
          roleCode: input.agent.monogram ?? null,
          ...(input.room.activeScenarioId !== null
            ? { scenarioProfileId: input.room.activeScenarioId }
            : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        },
      );
      createdRunId = created.runId;
    } catch (err) {
      return {
        completion: null,
        runId: null,
        startError: err instanceof Error ? err.message : String(err),
      };
    }

    try {
      input.onRunStarted?.(createdRunId);
    } catch {
      // Ignore callback errors so run lifecycle stays deterministic.
    }

    let onAbort: (() => void) | undefined;
    if (input.abortSignal !== undefined) {
      if (input.abortSignal.aborted) {
        void this.driverRunService.abort(createdRunId).catch(() => {});
      } else {
        onAbort = () => {
          void this.driverRunService.abort(createdRunId).catch(() => {});
        };
        input.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    try {
      const completion = await this.driverRunService.waitForRun(createdRunId);
      return { completion, runId: createdRunId, startError: null };
    } catch (err) {
      return {
        completion: null,
        runId: createdRunId,
        startError: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (input.abortSignal !== undefined && onAbort !== undefined) {
        input.abortSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  async runTurn(input: DeltaEnvelopeTurnInput): Promise<DeltaEnvelopeTurnResult> {
    const sessionId = buildGroupSessionId(input.room.id, input.agent.id);

    if (input.abortSignal?.aborted || !this.isStoreOpen()) {
      return {
        status: 'aborted',
        runId: null,
        sessionId,
        adapterId: input.agent.adapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession: false,
        completion: null,
        error: 'Turn aborted before start.',
      };
    }

    const existingSession = this.roomAgentSessionsRepo.find(input.room.id, input.agent.id);
    const defaultSandboxPath = resolveSandboxDir(this.statePaths, sessionId);
    const knownSandboxPath = existingSession?.sandboxPath ?? defaultSandboxPath;
    const piSessionFilePath = path.join(knownSandboxPath, 'pi-agent', 'session.jsonl');
    const hadPiSessionFile =
      isContainedNonRoot(this.statePaths.sandboxesDir, knownSandboxPath) &&
      isRegularNonSymlinkFile(piSessionFilePath);
    const hadPriorSession = Boolean(existingSession?.cliSessionId) || hadPiSessionFile;

    const lastSeenMsgId = existingSession?.lastSeenMsgId ?? 0;
    const unseenMessages = this.loadMessagesAfter(input.room.id, lastSeenMsgId);
    let maxInputMsgId =
      unseenMessages.length > 0 ? unseenMessages[unseenMessages.length - 1]!.id : lastSeenMsgId;
    const promptMessages = hadPriorSession
      ? unseenMessages.filter((m) => !(m.senderType === 'agent' && m.senderAgentId === input.agent.id))
      : unseenMessages;
    const prompt = this.buildPrompt(promptMessages, input.agentNamesById);
    const effectiveStanceRole = (input.stanceRole ?? null)?.trim() || null;
    const effectiveModel =
      input.modelOverride ?? input.room.sessionModelOverride ?? input.agent.model ?? undefined;
    const effectiveEffort =
      input.effortOverride ??
      input.room.sessionEffortOverride ??
      input.agent.reasoningEffort ??
      undefined;
    const extraInstructions = buildRoomSystemInstructions({
      room: input.room,
      workspace: input.workspace,
      agent: input.agent,
      roleInRoom: input.roleInRoom,
      stanceRole: effectiveStanceRole,
      participants: input.participants,
    });

    let recoveredFromStaleSession = false;
    let attempt = await this.executeRun(
      input,
      sessionId,
      prompt,
      extraInstructions,
      existingSession?.cliSessionId ?? undefined,
      effectiveModel,
      effectiveEffort,
    );

    if (attempt.completion === null) {
      return {
        status: input.abortSignal?.aborted ? 'aborted' : 'failed',
        runId: attempt.runId,
        sessionId,
        adapterId: input.agent.adapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession: false,
        completion: null,
        error: attempt.startError ?? 'Driver run failed to start.',
      };
    }

    // Stale/corrupt cli_session_id or Pi session.jsonl recovery (single fresh retry).
    // Never retry readOnly / allow_paths / permission_denied policy failures, or a tampered
    // workspace would be re-baselined on retry.
    if (
      hadPriorSession &&
      attempt.completion.status === 'failed' &&
      attempt.completion.failureReason === 'error' &&
      !isPolicyFailureCompletion(attempt.completion) &&
      !input.abortSignal?.aborted &&
      this.isStoreOpen()
    ) {
      this.roomAgentSessionsRepo.clearCliSession(input.room.id, input.agent.id, {
        resetLastSeen: true,
      });
      await this.driverRunService.disposeSession(sessionId);
      if (existingSession?.sandboxPath) {
        safeUnlinkPiSessionFile(existingSession.sandboxPath, this.statePaths.sandboxesDir);
      }
      safeUnlinkPiSessionFile(defaultSandboxPath, this.statePaths.sandboxesDir);

      if (!input.abortSignal?.aborted && this.isStoreOpen()) {
        recoveredFromStaleSession = true;
        const fullMessages = this.loadMessagesAfter(input.room.id, 0);
        maxInputMsgId =
          fullMessages.length > 0 ? fullMessages[fullMessages.length - 1]!.id : 0;
        const fullPrompt = this.buildPrompt(fullMessages, input.agentNamesById);
        attempt = await this.executeRun(
          input,
          sessionId,
          fullPrompt,
          extraInstructions,
          undefined,
          effectiveModel,
          effectiveEffort,
        );

        if (attempt.completion === null) {
          return {
            status: input.abortSignal?.aborted ? 'aborted' : 'failed',
            runId: attempt.runId,
            sessionId,
            adapterId: input.agent.adapterId,
            message: null,
            inspectedFiles: [],
            recoveredFromStaleSession,
            completion: null,
            error: attempt.startError ?? 'Retry driver run failed to start.',
          };
        }
      }
    }

    const persistAbortedSession = (abortedCompletion: DriverRunCompletion): void => {
      if (!this.isStoreOpen()) {
        return;
      }
      const abortedNativeId = parseSafeNativeSessionId(abortedCompletion.nativeSessionId);
      if (abortedNativeId !== null || existingSession !== null) {
        this.roomAgentSessionsRepo.upsert({
          channelId: input.room.id,
          rosterAgentId: input.agent.id,
          cliSessionId: abortedNativeId ?? existingSession?.cliSessionId ?? null,
          sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
          lastSeenMsgId: existingSession?.lastSeenMsgId ?? 0,
        });
      }
    };

    const completion = attempt.completion;
    if (input.abortSignal?.aborted || !this.isStoreOpen()) {
      persistAbortedSession(completion);
      return {
        status: 'aborted',
        runId: completion.runId,
        sessionId,
        adapterId: completion.adapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession,
        completion,
        error: completion.error ?? 'Run aborted.',
      };
    }

    if (completion.status !== 'completed') {
      const normalizedStatus =
        completion.status === 'aborted' || completion.status === 'stopped'
          ? 'aborted'
          : completion.status === 'timed_out'
            ? 'timed_out'
            : 'failed';
      if (normalizedStatus === 'aborted') {
        persistAbortedSession(completion);
      }
      return {
        status: normalizedStatus,
        runId: completion.runId,
        sessionId,
        adapterId: completion.adapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession,
        completion,
        error: completion.error,
      };
    }

    const trimmedContent = completion.text.trim();
    if (trimmedContent.length === 0) {
      return {
        status: 'failed',
        runId: completion.runId,
        sessionId,
        adapterId: completion.adapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession,
        completion,
        error: 'Agent completed turn with empty response.',
      };
    }

    const recentMessages = this.messagesRepo.listRecent(input.room.id, 30);
    const parsedRebuttal = parseRebuttalFromOutput(
      trimmedContent,
      recentMessages,
      input.agentNamesById,
    );
    const finalContent = parsedRebuttal.cleanContent;

    const inspectedFiles = extractInspectedFiles(completion.events, input.workspace.repoPath);
    const thinking = extractThinkingText(completion.events);
    const resolvedModelMeta = effectiveModel ?? input.agent.model ?? undefined;
    const metadata: MessageMetadata = {
      runId: completion.runId,
      adapterId: completion.adapterId,
      ...(resolvedModelMeta !== undefined ? { model: resolvedModelMeta } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(effectiveStanceRole !== null ? { stanceRole: effectiveStanceRole } : {}),
      ...(parsedRebuttal.rebuttalTarget !== undefined
        ? { rebuttalTarget: parsedRebuttal.rebuttalTarget }
        : {}),
      ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
    };

    const agentMessage = this.messagesRepo.create({
      channelId: input.room.id,
      senderType: 'agent',
      senderAgentId: input.agent.id,
      content: finalContent,
      metadata,
    });

    const nextCliSessionId =
      parseSafeNativeSessionId(completion.nativeSessionId) ??
      (recoveredFromStaleSession ? null : (existingSession?.cliSessionId ?? null));

    // Do not advance lastSeenMsgId past messages (e.g. mid-turn director cues or
    // triggerTurnLoop:false user messages) that arrived while executeRun was in flight.
    const concurrentUnseen = this.loadMessagesAfter(input.room.id, maxInputMsgId).filter(
      (m) => m.id !== agentMessage.id && m.id < agentMessage.id,
    );
    const nextLastSeenMsgId =
      concurrentUnseen.length === 0
        ? agentMessage.id
        : Math.max(maxInputMsgId, concurrentUnseen[0]!.id - 1);

    this.roomAgentSessionsRepo.upsert({
      channelId: input.room.id,
      rosterAgentId: input.agent.id,
      cliSessionId: nextCliSessionId,
      sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
      lastSeenMsgId: nextLastSeenMsgId,
    });

    return {
      status: 'completed',
      runId: completion.runId,
      sessionId,
      adapterId: completion.adapterId,
      message: agentMessage,
      inspectedFiles,
      recoveredFromStaleSession,
      completion,
      error: null,
    };
  }
}
