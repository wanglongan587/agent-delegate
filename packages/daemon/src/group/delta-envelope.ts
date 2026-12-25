import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ADAPTER_IDS,
  type AdapterId,
  type CanonicalAgentEvent,
  EntityIdSchema,
  type GroupRoom,
  type Message,
  type MessageChangedFileRef,
  type MessageMetadata,
  parseSafeNativeSessionId,
  PositiveSafeIntSchema,
  type ReasoningEffort,
  type RoomMode,
  type RosterAgent,
  type SafeSessionId,
  SafeSessionIdSchema,
  type Skill,
  type Workspace,
} from '@agent-delegate/contracts';
import { resolveSessionOverlayDir, type StatePaths } from '../config/index.js';
import type { MessagesRepository, RoomAgentSessionsRepository } from '../db/repositories/channels.js';
import { extractToolTargets } from '../domain/tools/tool-categorizer.js';
import type { DriverImageAttachment } from '../drivers/core/types.js';
import type { ChannelAttachmentService } from '../services/channel-attachment-service.js';
import {
  extractFallbackChangedFilesFromEvents,
  extractTurnTimeline,
  extractWorkTraceSteps,
  safeBuildTurnMessageMetadata,
  TOOL_ONLY_TURN_CONTENT,
} from '../planner/turn-timeline.js';
import type { DriverRunCompletion, DriverRunService } from '../server/driver-run-service.js';

export interface GroupParticipant {
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
}

export type { MentionableMember } from '@agent-delegate/contracts';
export { parseAgentMentions, parseEveryoneMention } from '@agent-delegate/contracts';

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
  while (prefix.endsWith('.')) {
    prefix = prefix.slice(0, -1);
  }
  return SafeSessionIdSchema.parse(`${prefix}_${digest}`);
}

/**
 * Every session id a group channel/agent pair can own: the roster-bound session plus one per
 * per-room engine override, because overriding the engine must never resume a native session
 * that belongs to another CLI.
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

/**
 * M5 ④（07 §7 / §4 S5）：房间调性的提示词分支。
 * 三种调性必须是**可区分**的三份指令（07 判据：同一输入跑三种调性，「同意」出现率可区分，
 * 对抗模式 < 30%）。不写 roomMode（旧房间）→ 不加调性块，行为与 M4 完全一致。
 */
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
 * Builds `extraInstructions` for an OpenMaus Group Chat member turn, injected into `<sandbox>/system-prompt.md`.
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
      `Shared workspace directory: ${workspace.repoPath}. You have normal read/write and tool execution access within this workspace; out-of-bounds operations require user permission approval.`,
    );
  } else {
    instructions.push(
      'Workspace boundary: this is a virtual repo-less group chat in toolless mode (no filesystem or shell tools available).',
    );
  }

  // M5 ④：调性分支（无 roomMode → 不加块，零行为变化）。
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
    if (
      ev.type !== 'tool_call_started' &&
      ev.type !== 'tool_call_updated' &&
      ev.type !== 'tool_call_finished'
    ) {
      continue;
    }
    if (ev.category !== 'read' && ev.category !== 'search') {
      continue;
    }

    const payload = ev.type === 'tool_call_finished' ? ev.output : ev.input;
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
  readonly channelAttachments?: Pick<ChannelAttachmentService, 'getAttachment'>;
  readonly isStoreOpen?: () => boolean;
  readonly getLastTurnChangedFiles?: (input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly runId: string;
    readonly roleCode: string | null;
  }) => Promise<readonly MessageChangedFileRef[]> | readonly MessageChangedFileRef[];
}

export interface DeltaEnvelopeTurnInput {
  readonly room: GroupRoom;
  readonly workspace: Workspace;
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
  readonly participants: readonly GroupParticipant[];
  readonly agentNamesById: ReadonlyMap<string, string>;
  readonly transientSkillIds?: readonly string[];
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly relayHop?: number;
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
  private readonly channelAttachments: Pick<ChannelAttachmentService, 'getAttachment'> | undefined;
  private readonly isStoreOpen: () => boolean;
  private readonly getLastTurnChangedFiles: DeltaEnvelopeRunnerOptions['getLastTurnChangedFiles'];

  constructor(options: DeltaEnvelopeRunnerOptions) {
    this.roomAgentSessionsRepo = options.roomAgentSessionsRepo;
    this.messagesRepo = options.messagesRepo;
    this.driverRunService = options.driverRunService;
    this.statePaths = options.statePaths;
    this.channelAttachments = options.channelAttachments;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.getLastTurnChangedFiles = options.getLastTurnChangedFiles;
  }

  private resolveTurnImages(
    channelId: string,
    messages: readonly Message[],
  ): DriverImageAttachment[] {
    if (this.channelAttachments === undefined) {
      return [];
    }
    const seen = new Set<string>();
    const images: DriverImageAttachment[] = [];
    for (const msg of messages) {
      const atts = msg.metadata.attachments;
      if (!atts || atts.length === 0) {
        continue;
      }
      for (const att of atts) {
        if (seen.has(att.id)) {
          continue;
        }
        const resolved = this.channelAttachments.getAttachment(channelId, att.id);
        if (resolved !== null) {
          seen.add(att.id);
          images.push({
            id: resolved.id,
            name: resolved.name,
            mimeType: resolved.mimeType,
            filePath: resolved.filePath,
            sizeBytes: resolved.sizeBytes,
          });
        }
      }
    }
    return images;
  }

  private loadMessagesAfter(channelId: string, afterMsgId: number): Message[] {
    const all: Message[] = [];
    let cursor = afterMsgId;
    for (;;) {
      const page = this.messagesRepo.listAfterId(channelId, cursor, 500, {
        fields: 'content_only',
      });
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
    effectiveAdapterId: AdapterId,
    prompt: string,
    extraInstructions: readonly string[],
    resumeNativeSessionId: string | undefined,
    effectiveModel: string | undefined,
    effectiveEffort: ReasoningEffort | undefined,
    images?: readonly DriverImageAttachment[],
  ): Promise<{ completion: DriverRunCompletion | null; runId: string | null; startError: string | null }> {
    const isRepoBound = input.workspace.repoPath !== null;
    let createdRunId: string;
    try {
      const created = await this.driverRunService.create(
        {
          workspaceId: input.room.workspaceId,
          channelId: input.room.id,
          rosterAgentId: input.agent.id,
          adapterId: effectiveAdapterId,
          sessionId,
          prompt,
          ...(isRepoBound && input.workspace.repoPath !== null ? { cwd: input.workspace.repoPath } : {}),
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(input.transientSkillIds !== undefined && input.transientSkillIds.length > 0
            ? { skillIds: input.transientSkillIds }
            : {}),
          ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
          readOnly: !isRepoBound,
          workspaceBound: isRepoBound,
          disableAllTools: !isRepoBound,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        {
          mcpSessionRole: 'group_member',
          allowDisabledRosterAgent: false,
          extraInstructions,
          allowWholeWorkspace: isRepoBound,
          isolationMode: input.room.isolationMode,
          roleCode: input.agent.monogram ?? null,
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(images !== undefined && images.length > 0 ? { images } : {}),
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
    const adapterOverride = input.room.sessionAdapterOverride ?? null;
    const hasAdapterOverride =
      adapterOverride !== null && adapterOverride !== input.agent.adapterId;
    const effectiveAdapterId: AdapterId = hasAdapterOverride
      ? adapterOverride
      : input.agent.adapterId;
    const sessionId = buildGroupSessionId(
      input.room.id,
      input.agent.id,
      hasAdapterOverride ? effectiveAdapterId : null,
    );

    if (input.abortSignal?.aborted || !this.isStoreOpen()) {
      return {
        status: 'aborted',
        runId: null,
        sessionId,
        adapterId: effectiveAdapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession: false,
        completion: null,
        error: 'Turn aborted before start.',
      };
    }

    const storedSession = this.roomAgentSessionsRepo.find(input.room.id, input.agent.id);
    const defaultSandboxPath = resolveSessionOverlayDir(this.statePaths, sessionId);
    // Switching engines starts a distinct native session while retaining AD's own room transcript.
    // A stored session from another adapter's sandbox must never be resumed into the new CLI.
    const switchedAdapterSandbox =
      storedSession !== null &&
      storedSession.sandboxPath !== null &&
      storedSession.sandboxPath !== defaultSandboxPath;
    if (switchedAdapterSandbox && effectiveAdapterId === 'pi') {
      safeUnlinkPiSessionFile(defaultSandboxPath, this.statePaths.sessionsDir);
    }
    const existingSession = switchedAdapterSandbox ? null : storedSession;
    const knownSandboxPath = existingSession?.sandboxPath ?? defaultSandboxPath;
    const piSessionFilePath = path.join(knownSandboxPath, 'pi-agent', 'session.jsonl');
    const hadPiSessionFile =
      effectiveAdapterId === 'pi' &&
      isContainedNonRoot(this.statePaths.sessionsDir, knownSandboxPath) &&
      isRegularNonSymlinkFile(piSessionFilePath);
    const effectiveResumeCliSessionId =
      effectiveAdapterId === 'pi' ? undefined : (existingSession?.cliSessionId ?? undefined);
    const hadPriorSession =
      effectiveAdapterId === 'pi'
        ? hadPiSessionFile
        : Boolean(effectiveResumeCliSessionId);

    const lastSeenMsgId = existingSession?.lastSeenMsgId ?? 0;
    const unseenMessages = this.loadMessagesAfter(input.room.id, lastSeenMsgId);
    let maxInputMsgId =
      unseenMessages.length > 0 ? unseenMessages[unseenMessages.length - 1]!.id : lastSeenMsgId;
    const promptMessages = hadPriorSession
      ? unseenMessages.filter((m) => !(m.senderType === 'agent' && m.senderAgentId === input.agent.id))
      : unseenMessages;
    const prompt = this.buildPrompt(promptMessages, input.agentNamesById);
    const turnImages = this.resolveTurnImages(input.room.id, promptMessages);
    const effectiveModel =
      input.modelOverride ??
      input.room.sessionModelOverride ??
      (hasAdapterOverride ? undefined : (input.agent.model ?? undefined));
    const effectiveEffort =
      input.effortOverride ??
      input.room.sessionEffortOverride ??
      (hasAdapterOverride ? undefined : (input.agent.reasoningEffort ?? undefined));
    const extraInstructions = buildRoomSystemInstructions({
      room: input.room,
      workspace: input.workspace,
      agent: input.agent,
      roleInRoom: input.roleInRoom,
      participants: input.participants,
    });

    let recoveredFromStaleSession = false;
    let attempt = await this.executeRun(
      input,
      sessionId,
      effectiveAdapterId,
      prompt,
      extraInstructions,
      effectiveResumeCliSessionId,
      effectiveModel,
      effectiveEffort,
      turnImages,
    );

    if (attempt.completion === null) {
      return {
        status: input.abortSignal?.aborted ? 'aborted' : 'failed',
        runId: attempt.runId,
        sessionId,
        adapterId: effectiveAdapterId,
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
        safeUnlinkPiSessionFile(existingSession.sandboxPath, this.statePaths.sessionsDir);
      }
      safeUnlinkPiSessionFile(defaultSandboxPath, this.statePaths.sessionsDir);

      if (!input.abortSignal?.aborted && this.isStoreOpen()) {
        recoveredFromStaleSession = true;
        const fullMessages = this.loadMessagesAfter(input.room.id, 0);
        maxInputMsgId =
          fullMessages.length > 0 ? fullMessages[fullMessages.length - 1]!.id : 0;
        const fullPrompt = this.buildPrompt(fullMessages, input.agentNamesById);
        const fullImages = this.resolveTurnImages(input.room.id, fullMessages);
        attempt = await this.executeRun(
          input,
          sessionId,
          effectiveAdapterId,
          fullPrompt,
          extraInstructions,
          undefined,
          effectiveModel,
          effectiveEffort,
          fullImages,
        );

        if (attempt.completion === null) {
          return {
            status: input.abortSignal?.aborted ? 'aborted' : 'failed',
            runId: attempt.runId,
            sessionId,
            adapterId: effectiveAdapterId,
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
    const traceRepoPath = input.workspace.repoPath;
    const workTraceSteps = extractWorkTraceSteps(completion.events, traceRepoPath);
    const { timeline, durationMs } = extractTurnTimeline(completion.events, {
      repoPath: traceRepoPath,
    });
    if (trimmedContent.length === 0 && timeline.length === 0 && workTraceSteps.length === 0) {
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

    const isToolOnly = trimmedContent.length === 0;
    const toolCallCount =
      timeline.filter((item) => item.kind === 'tool_call').length || workTraceSteps.length;
    const finalContent = isToolOnly ? TOOL_ONLY_TURN_CONTENT(toolCallCount) : trimmedContent;
    const validRelayHop =
      input.relayHop !== undefined ? PositiveSafeIntSchema.parse(input.relayHop) : undefined;

    const inspectedFiles = extractInspectedFiles(completion.events, traceRepoPath);
    const thinking = extractThinkingText(completion.events);
    const roleCode = input.agent.monogram?.trim() ? input.agent.monogram.trim() : null;
    let changedFiles: readonly MessageChangedFileRef[] = [];
    if (this.getLastTurnChangedFiles !== undefined && input.workspace.kind !== 'virtual') {
      try {
        changedFiles = await this.getLastTurnChangedFiles({
          workspaceId: input.room.workspaceId,
          channelId: input.room.id,
          runId: completion.runId,
          roleCode,
        });
      } catch {
        changedFiles = [];
      }
    } else if (input.workspace.kind !== 'virtual') {
      changedFiles = extractFallbackChangedFilesFromEvents(
        completion.events,
        traceRepoPath,
        roleCode,
      );
    }
    const resolvedModelMeta =
      effectiveModel ?? (hasAdapterOverride ? undefined : (input.agent.model ?? undefined));
    const legacyBase: MessageMetadata = {
      runId: completion.runId,
      adapterId: completion.adapterId,
      ...(resolvedModelMeta !== undefined ? { model: resolvedModelMeta } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(validRelayHop !== undefined ? { relayHop: validRelayHop } : {}),
      ...(workTraceSteps.length > 0 ? { workTraceSteps } : {}),
      ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
      ...(changedFiles.length > 0 ? { changedFiles: [...changedFiles] } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(isToolOnly ? { toolOnlyTurn: true } : {}),
    };
    const metadata = safeBuildTurnMessageMetadata(
      legacyBase,
      {
        ...(timeline.length > 0 ? { timeline } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
      (warn) => {
        process.stderr.write(`[delta-envelope] timeline metadata fallback: ${warn}\n`);
      },
    );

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
