import { createHash } from 'node:crypto';
import {
  type AdapterDoctorStatus,
  type AdapterId,
  type DoctorReport,
  GROUP_ROUTE_EVERYONE,
  type GroupRoom,
  type GroupRoutingDecision,
  type GroupRoutingTier,
  type Message,
  OpenMausRouteModelOutputSchema,
  parseSafeNativeSessionId,
  type RosterAgent,
} from '@agent-delegate/contracts';
import { resolveSessionOverlayDir, type StatePaths } from '../config/index.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import { type DriverRunPolicyFailureKind, type DriverRunService, hasPiSessionFile, safeUnlinkPiSessionFile } from '../application/runs/index.js';
import { isPolicyFailureCompletion } from '../domain/runs/turn-event-projection.js';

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

export const DEFAULT_L2_TIMEOUT_MS = 5000;
export const DEFAULT_L1_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_WARM_L1_TURNS = 20;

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

export interface GroupRouterL2Config {
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface GroupRouterOptions {
  readonly driverRunService?: DriverRunService;
  readonly doctorService?: DoctorService;
  readonly statePaths?: StatePaths;
  readonly l2Config?: GroupRouterL2Config;
  readonly fetchImpl?: typeof fetch;
  readonly l1AdapterId?: AdapterId;
  readonly l1AdapterPreference?: readonly AdapterId[];
  readonly l1Model?: string;
  readonly l1TimeoutMs?: number;
  readonly maxWarmL1Turns?: number;
}

export interface RouterMemberDescriptor {
  readonly agent: RosterAgent;
  readonly roleInRoom?: string | null;
}

export type GroupRouterMemberInput = RosterAgent | RouterMemberDescriptor;

export interface GroupRouteInput {
  readonly room: GroupRoom;
  readonly enabledMembers?: readonly GroupRouterMemberInput[];
  readonly members?: readonly GroupRouterMemberInput[];
  readonly recentMessages: readonly Message[];
  readonly latestMessage?: Message | null;
}

export interface GroupRouteResult {
  readonly tier: GroupRoutingTier;
  readonly decision: GroupRoutingDecision;
  readonly adapterId?: AdapterId | null;
  readonly latencyMs?: number;
}

interface NormalizedRouterMember {
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
}

function normalizeRouterMember(entry: GroupRouterMemberInput): NormalizedRouterMember {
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

function sanitizeOpenMausDecision(
  rawText: string,
  enabledMembers: readonly NormalizedRouterMember[],
  enabledIdSet: ReadonlySet<string>,
): GroupRoutingDecision | null {
  const parsedJson = parseJsonObjectFromText(rawText);
  if (parsedJson === null) {
    return null;
  }
  const validated = OpenMausRouteModelOutputSchema.safeParse(parsedJson);
  if (!validated.success) {
    return null;
  }

  // Only high-confidence choices are accepted directly; low confidence falls back silently to Lead.
  if (validated.data.confidence !== 'high') {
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

function extractResponseContentFromL2Json(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const record = body as Record<string, unknown>;

  // Direct OpenMaus JSON response
  if ('target' in record && 'confidence' in record) {
    return JSON.stringify(record);
  }

  // OpenAI Chat Completions shape: choices[0].message.content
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

  // Anthropic Messages shape: content[0].text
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

function buildOpenMausPrompt(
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

function detectRoutingScenarioMarker(messages: readonly Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const match = /\[scenario:(group-route|stale-session)\]/i.exec(messages[i]!.content);
    if (match?.[0]) {
      return match[0];
    }
  }
  return null;
}

interface RoomL1SessionState {
  readonly roomId: string;
  readonly adapterId: AdapterId;
  readonly sessionId: string;
  nativeSessionId?: string;
  turnCount: number;
}

const WARMUP_L1_PROMPT =
  'Warm up silent group router session. Respond with strict JSON only: {"ready":true}';

/**
 * OpenMaus Group Chat single-turn router (`L0 -> L2 -> L1 -> deterministic Lead fallback`).
 * Lazy on boot (0 spawns until a multi-member Group Chat explicitly warms up or routes via L1).
 */
export class GroupRouter {
  private readonly driverRunService: DriverRunService | undefined;
  private readonly doctorService: DoctorService | undefined;
  private readonly statePaths: StatePaths | undefined;
  private readonly l2Config: GroupRouterL2Config | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly l1AdapterId: AdapterId | undefined;
  private readonly l1AdapterPreference: readonly AdapterId[];
  private readonly l1Model: string | undefined;
  private readonly l1TimeoutMs: number;
  private readonly maxWarmL1Turns: number;

  private disposed = false;
  private readonly roomL1Mutexes = new Map<string, Promise<void>>();
  private readonly roomL1Sessions = new Map<string, RoomL1SessionState>();
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly activeL1RunIds = new Map<string, string>(); // runId -> roomId
  private readonly inflightTasks = new Set<Promise<unknown>>();

  constructor(options: GroupRouterOptions = {}) {
    this.driverRunService = options.driverRunService;
    this.doctorService = options.doctorService;
    this.statePaths = options.statePaths;
    this.l2Config = options.l2Config;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.l1AdapterId = options.l1AdapterId;
    this.l1AdapterPreference = options.l1AdapterPreference ?? DEFAULT_L1_ADAPTER_PREFERENCE;
    this.l1Model = options.l1Model;
    this.l1TimeoutMs = options.l1TimeoutMs ?? DEFAULT_L1_TIMEOUT_MS;
    this.maxWarmL1Turns = Math.max(1, options.maxWarmL1Turns ?? DEFAULT_MAX_WARM_L1_TURNS);
  }

  private trackTask<T>(promise: Promise<T>): Promise<T> {
    this.inflightTasks.add(promise);
    void promise.finally(() => {
      this.inflightTasks.delete(promise);
    });
    return promise;
  }

  private roomL1Key(roomId: string, adapterId: AdapterId): string {
    return `${roomId}::${adapterId}`;
  }

  private getOrCreateRoomL1State(roomId: string, adapterId: AdapterId): RoomL1SessionState {
    const key = this.roomL1Key(roomId, adapterId);
    let state = this.roomL1Sessions.get(key);
    if (state === undefined) {
      state = {
        roomId,
        adapterId,
        sessionId: buildL1RouterSessionId(roomId, adapterId),
        turnCount: 0,
      };
      this.roomL1Sessions.set(key, state);
    }
    return state;
  }

  private async tryL2(
    input: GroupRouteInput,
    enabledMembers: readonly NormalizedRouterMember[],
    enabledIdSet: ReadonlySet<string>,
  ): Promise<GroupRouteResult | null> {
    if (this.l2Config === undefined || this.disposed) {
      return null;
    }

    const controller = new AbortController();
    this.activeAbortControllers.add(controller);
    const timeoutMs = this.l2Config.timeoutMs ?? DEFAULT_L2_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const prompt = buildOpenMausPrompt(input.room, enabledMembers, input.recentMessages, null);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(this.l2Config.headers ?? {}),
      };
      if (this.l2Config.apiKey !== undefined && this.l2Config.apiKey.trim().length > 0) {
        headers['Authorization'] = `Bearer ${this.l2Config.apiKey.trim()}`;
      }

      const response = await this.fetchImpl(this.l2Config.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.l2Config.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: `You are a strict JSON router. Output only valid JSON matching {"target": "<memberId | ${GROUP_ROUTE_EVERYONE}>", "confidence": "high" | "low", "reason": string}.`,
            },
            { role: 'user', content: prompt },
          ],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        return null;
      }

      const rawBody = await response.text();
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = null;
      }

      const contentText =
        parsedBody !== null ? (extractResponseContentFromL2Json(parsedBody) ?? rawBody) : rawBody;
      const decision = sanitizeOpenMausDecision(contentText, enabledMembers, enabledIdSet);
      if (decision === null) {
        return null;
      }
      return { tier: 'L2', decision, adapterId: null };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      this.activeAbortControllers.delete(controller);
    }
  }

  private selectL1Adapter(): AdapterId | null {
    const preference: readonly AdapterId[] =
      this.l1AdapterId !== undefined
        ? [this.l1AdapterId, ...this.l1AdapterPreference.filter((id) => id !== this.l1AdapterId)]
        : this.l1AdapterPreference;

    if (this.doctorService === undefined) {
      return this.l1AdapterId ?? null;
    }

    const report = this.doctorService.getCachedReport();
    if (report === null) {
      return null;
    }

    const byId = new Map<AdapterId, AdapterDoctorStatus>(
      report.adapters.map((entry) => [entry.adapterId, entry]),
    );

    for (const id of preference) {
      const st = byId.get(id);
      if (st?.installed && st.authStatus === 'authenticated') {
        return id;
      }
    }
    for (const id of preference) {
      const st = byId.get(id);
      if (st?.installed) {
        return id;
      }
    }
    return null;
  }

  private async runL1Once(
    roomId: string,
    sessionId: string,
    adapterId: AdapterId,
    prompt: string,
    resumeNativeSessionId: string | undefined,
    model?: string,
  ): Promise<{
    status: string;
    failureReason: string | null;
    policyFailureKind: DriverRunPolicyFailureKind | null;
    error: string | null;
    text: string;
    nativeSessionId: string | null;
  } | null> {
    if (this.driverRunService === undefined || this.disposed) {
      return null;
    }
    let runId: string;
    try {
      const created = await this.driverRunService.create(
        {
          adapterId,
          sessionId,
          prompt,
          ...(model !== undefined && model.trim().length > 0 ? { model: model.trim() } : {}),
          ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
          disableAllTools: true,
          workspaceBound: false,
          readOnly: true,
          timeoutMs: this.l1TimeoutMs,
        },
        {
          suppressBusEvents: true,
          mcpSessionRole: 'group_member',
        },
      );
      runId = created.runId;
    } catch {
      return null;
    }

    this.activeL1RunIds.set(runId, roomId);
    try {
      const completion = await this.driverRunService.waitForRun(runId);
      return {
        status: completion.status,
        failureReason: completion.failureReason,
        policyFailureKind: completion.policyFailureKind ?? null,
        error: completion.error,
        text: completion.text,
        nativeSessionId: completion.nativeSessionId,
      };
    } catch {
      return null;
    } finally {
      this.activeL1RunIds.delete(runId);
    }
  }

  private serializeRoomL1<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.roomL1Mutexes.get(roomId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.roomL1Mutexes.set(roomId, settled);
    void settled.finally(() => {
      if (this.roomL1Mutexes.get(roomId) === settled) {
        this.roomL1Mutexes.delete(roomId);
      }
    });
    return next;
  }

  private async resetRoomL1SessionState(state: RoomL1SessionState): Promise<void> {
    state.nativeSessionId = undefined;
    state.turnCount = 0;
    if (this.driverRunService !== undefined) {
      await this.driverRunService.disposeSession(state.sessionId).catch(() => {});
    }
    if (state.adapterId === 'pi' && this.statePaths !== undefined) {
      const piSandboxDir = resolveSessionOverlayDir(this.statePaths, state.sessionId);
      safeUnlinkPiSessionFile(piSandboxDir, this.statePaths.sessionsDir);
    }
  }

  /**
   * Lazily warms up a persistent toolless L1 router session for a specific Group Chat.
   */
  async warmupRoom(
    roomId: string,
    opts?: { readonly adapterId?: AdapterId; readonly model?: string },
  ): Promise<boolean> {
    return this.trackTask(this.warmupRoomInternal(roomId, opts));
  }

  private async warmupRoomInternal(
    roomId: string,
    opts?: { readonly adapterId?: AdapterId; readonly model?: string },
  ): Promise<boolean> {
    if (this.driverRunService === undefined || this.disposed || this.l2Config !== undefined) {
      return false;
    }
    const adapterId = opts?.adapterId ?? this.selectL1Adapter();
    if (adapterId === null) {
      return false;
    }

    return this.serializeRoomL1(roomId, async () => {
      if (this.disposed) {
        return false;
      }
      const state = this.getOrCreateRoomL1State(roomId, adapterId);
      if (state.nativeSessionId !== undefined && state.turnCount < this.maxWarmL1Turns) {
        return true;
      }

      const doctorReport = this.doctorService?.getCachedReport() ?? null;
      const model = resolveL1RouterModel({
        adapterId,
        doctorReport,
        explicitL1Model: opts?.model ?? this.l1Model,
      });

      const result = await this.runL1Once(
        roomId,
        state.sessionId,
        adapterId,
        WARMUP_L1_PROMPT,
        undefined,
        model,
      );
      if (result === null || result.status !== 'completed') {
        return false;
      }

      const safeNativeId = parseSafeNativeSessionId(result.nativeSessionId);
      if (safeNativeId !== null) {
        state.nativeSessionId = safeNativeId;
      }
      state.turnCount = 1;
      return true;
    });
  }

  async disposeRoom(roomId: string): Promise<void> {
    if (this.driverRunService !== undefined) {
      const aborts: Promise<unknown>[] = [];
      for (const [runId, ownerRoomId] of this.activeL1RunIds.entries()) {
        if (ownerRoomId === roomId) {
          aborts.push(this.driverRunService.abort(runId).catch(() => {}));
        }
      }
      if (aborts.length > 0) {
        await Promise.allSettled(aborts);
      }
    }

    const pendingMutex = this.roomL1Mutexes.get(roomId);
    if (pendingMutex !== undefined) {
      await pendingMutex.catch(() => {});
    }

    const statesToDispose: RoomL1SessionState[] = [];
    for (const [key, state] of this.roomL1Sessions.entries()) {
      if (state.roomId === roomId) {
        statesToDispose.push(state);
        this.roomL1Sessions.delete(key);
      }
    }
    for (const state of statesToDispose) {
      await this.resetRoomL1SessionState(state);
    }
  }

  private async tryL1(
    input: GroupRouteInput,
    enabledMembers: readonly NormalizedRouterMember[],
    enabledIdSet: ReadonlySet<string>,
  ): Promise<GroupRouteResult | null> {
    if (this.driverRunService === undefined || this.disposed) {
      return null;
    }
    const adapterId = this.selectL1Adapter();
    if (adapterId === null) {
      return null;
    }

    const roomId = input.room.id;
    return this.serializeRoomL1(roomId, async () => {
      if (this.disposed) {
        return null;
      }
      const state = this.getOrCreateRoomL1State(roomId, adapterId);

      if (state.turnCount >= this.maxWarmL1Turns) {
        await this.resetRoomL1SessionState(state);
      }

      const marker = detectRoutingScenarioMarker(input.recentMessages);
      const prompt = buildOpenMausPrompt(input.room, enabledMembers, input.recentMessages, marker);
      const sessionId = state.sessionId;
      const cachedNativeId = state.nativeSessionId;
      const piSandboxDir =
        adapterId === 'pi' && this.statePaths !== undefined
          ? resolveSessionOverlayDir(this.statePaths, sessionId)
          : null;
      const hadPiSessionFile =
        piSandboxDir !== null &&
        this.statePaths !== undefined &&
        hasPiSessionFile(piSandboxDir, this.statePaths.sessionsDir);
      const hadPriorSession = cachedNativeId !== undefined || hadPiSessionFile;

      const memberFallbackModel =
        enabledMembers.find(
          (m) =>
            m.agent.adapterId === adapterId &&
            typeof m.agent.model === 'string' &&
            m.agent.model.trim().length > 0,
        )?.agent.model ?? undefined;
      const doctorReport = this.doctorService?.getCachedReport() ?? null;
      const resolvedModel = resolveL1RouterModel({
        adapterId,
        doctorReport,
        explicitL1Model: this.l1Model,
        memberFallbackModel,
      });

      let result = await this.runL1Once(
        roomId,
        sessionId,
        adapterId,
        prompt,
        cachedNativeId,
        resolvedModel,
      );
      if (result === null) {
        return null;
      }

      if (
        hadPriorSession &&
        result.status === 'failed' &&
        result.failureReason === 'error' &&
        result.policyFailureKind === null &&
        !isPolicyFailureCompletion(result) &&
        !this.disposed
      ) {
        await this.resetRoomL1SessionState(state);
        result = await this.runL1Once(
          roomId,
          sessionId,
          adapterId,
          prompt,
          undefined,
          resolvedModel,
        );
        if (result === null) {
          return null;
        }
      }

      if (result.status !== 'completed') {
        return null;
      }

      const safeNativeId = parseSafeNativeSessionId(result.nativeSessionId);
      if (safeNativeId !== null) {
        state.nativeSessionId = safeNativeId;
      }
      state.turnCount += 1;

      const decision = sanitizeOpenMausDecision(result.text, enabledMembers, enabledIdSet);
      if (decision === null) {
        return null;
      }
      return { tier: 'L1', decision, adapterId };
    });
  }

  private leadFallback(
    enabledMembers: readonly NormalizedRouterMember[],
    reason = 'Deterministic Lead fallback.',
  ): GroupRouteResult {
    if (enabledMembers.length === 0) {
      return {
        tier: 'fallback',
        decision: {
          nextSpeakerIds: [],
          reason: 'No enabled members in room.',
          reasonCode: 'no_members',
          isLeadFallback: false,
        },
        adapterId: null,
      };
    }

    const leadId = enabledMembers[0]!.agent.id;
    return {
      tier: 'fallback',
      decision: {
        target: leadId,
        confidence: 'low',
        nextSpeakerIds: [leadId],
        reason,
        reasonCode: 'lead_fallback',
        isLeadFallback: true,
      },
      adapterId: null,
    };
  }

  async routeOpenMaus(input: GroupRouteInput): Promise<GroupRouteResult> {
    return this.trackTask(this.routeOpenMausInternal(input));
  }

  async route(input: GroupRouteInput): Promise<GroupRouteResult> {
    return this.routeOpenMaus(input);
  }

  private async routeOpenMausInternal(input: GroupRouteInput): Promise<GroupRouteResult> {
    const startedAtMs = Date.now();
    const withLatency = (res: GroupRouteResult): GroupRouteResult => ({
      ...res,
      latencyMs: Math.max(0, Date.now() - startedAtMs),
    });

    const rawMembers = input.enabledMembers ?? input.members ?? [];
    const enabledMembers = rawMembers
      .map(normalizeRouterMember)
      .filter((m) => m.agent.enabled);
    const enabledIdSet = new Set(enabledMembers.map((m) => m.agent.id));

    if (this.disposed) {
      return withLatency({
        tier: 'L0',
        decision: {
          nextSpeakerIds: [],
          reason: 'GroupRouter disposed.',
          reasonCode: 'router_disposed',
        },
        adapterId: null,
      });
    }

    if (enabledMembers.length === 0) {
      return withLatency({
        tier: 'L0',
        decision: {
          nextSpeakerIds: [],
          reason: 'No enabled members in room.',
          reasonCode: 'no_members',
        },
        adapterId: null,
      });
    }

    if (enabledMembers.length === 1) {
      const soleId = enabledMembers[0]!.agent.id;
      return withLatency({
        tier: 'L0',
        decision: {
          target: soleId,
          confidence: 'high',
          nextSpeakerIds: [soleId],
          reason: 'Single-member group.',
          reasonCode: 'single_member',
          isLeadFallback: false,
        },
        adapterId: null,
      });
    }

    // Tier L2 (optional direct HTTP LLM API)
    const l2 = await this.tryL2(input, enabledMembers, enabledIdSet);
    if (l2 !== null) {
      return withLatency(l2);
    }
    if (this.disposed) {
      return withLatency({
        tier: 'L0',
        decision: {
          nextSpeakerIds: [],
          reason: 'GroupRouter disposed.',
          reasonCode: 'router_disposed',
        },
        adapterId: null,
      });
    }

    // Tier L1 (lazy warm per-room toolless CLI session)
    const l1 = await this.tryL1(input, enabledMembers, enabledIdSet);
    if (l1 !== null) {
      return withLatency(l1);
    }
    if (this.disposed) {
      return withLatency({
        tier: 'L0',
        decision: {
          nextSpeakerIds: [],
          reason: 'GroupRouter disposed.',
          reasonCode: 'router_disposed',
        },
        adapterId: null,
      });
    }

    // Tier Fallback: silent deterministic Lead fallback (members[0])
    return withLatency(
      this.leadFallback(
        enabledMembers,
        'Router unavailable or uncertain; falling back to group Lead.',
      ),
    );
  }

  abortAll(): void {
    this.disposed = true;
    for (const controller of this.activeAbortControllers) {
      controller.abort();
    }
    if (this.driverRunService !== undefined) {
      for (const runId of this.activeL1RunIds.keys()) {
        void this.driverRunService.abort(runId).catch(() => {});
      }
    }
  }

  async whenIdle(): Promise<void> {
    await Promise.allSettled([...this.inflightTasks, ...this.roomL1Mutexes.values()]);
  }
}
