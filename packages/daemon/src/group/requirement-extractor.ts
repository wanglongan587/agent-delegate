import { randomUUID } from 'node:crypto';
import {
  type AdapterDoctorStatus,
  type AdapterId,
  EntityIdSchema,
  ExtractRequirementCardRequestSchema,
  type GroupRoom,
  HandoffRequirementCardRequestSchema,
  type IsolationMode,
  type Message,
  type PlannerChannel,
  RepoRelativeAllowPathSchema,
  type RequirementCard,
  type RequirementCardExtractionMode,
  RfcSynthesizeRequestSchema,
  type RfcSynthesizeResponse,
  RfcSynthesizeResponseSchema,
  supportsPlannerMcp,
  UpdateRequirementCardRequestSchema,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import type {
  ChannelsRepository,
  MessagesRepository,
  RequirementCardsRepository,
} from '../db/repositories/channels.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { SqliteStoreLike } from '../db/row-normalizer.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import type { DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { buildDeltaTranscript } from './delta-envelope.js';
import {
  DEFAULT_L1_ADAPTER_PREFERENCE,
  DEFAULT_L2_TIMEOUT_MS,
  type GroupRouterL2Config,
  parseJsonObjectFromText,
  resolveL1RouterModel,
} from './group-router.js';

export const DEFAULT_EXTRACTION_MESSAGE_LIMIT = 200;
export const DEFAULT_EXTRACTION_CLI_TIMEOUT_MS = 45_000;

export interface ExtractRequirementCardResult {
  readonly card: RequirementCard;
  readonly extractionMode: RequirementCardExtractionMode;
}

export interface RequirementExtractorOptions {
  readonly store: SqliteStoreLike;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly messagesRepo: MessagesRepository;
  readonly requirementCardsRepo: RequirementCardsRepository;
  readonly rosterAgentsRepo?: RosterAgentsRepository;
  readonly eventBus: EventBus;
  readonly driverRunService?: DriverRunService;
  readonly doctorService?: DoctorService;
  readonly l2Config?: GroupRouterL2Config;
  readonly fetchImpl?: typeof fetch;
  readonly l1AdapterId?: AdapterId;
  readonly l1AdapterPreference?: readonly AdapterId[];
  readonly l1Model?: string;
  readonly extractionTimeoutMs?: number;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
  readonly onPlannerHandoff?: (input: {
    readonly card: RequirementCard;
    readonly plannerChannel: PlannerChannel;
    readonly handoffMessage: Message;
    readonly startPlannerTurn: boolean;
  }) => Promise<void> | void;
}

export interface HandoffRequirementCardResult {
  readonly card: RequirementCard;
  readonly plannerChannel: PlannerChannel;
  readonly handoffMessage: Message;
  readonly sourceLinkMessage: Message;
}

export interface HandoffRequirementCardInternalOptions {
  readonly forceNewPlannerChannel?: boolean;
  readonly plannerAgentId?: string | null;
  readonly channelTitle?: string;
  readonly activeScenarioId?: string | null;
  readonly isolationMode?: IsolationMode;
  readonly startPlannerTurn?: boolean;
}

interface ExtractedFields {
  readonly title: string;
  readonly backgroundGoal: string;
  readonly agreedDecisions: string[];
  readonly excludedScope: string[];
  readonly relatedCodePaths: string[];
}

function deduplicateStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function sanitizeRelatedCodePaths(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim().replace(/^\.\//, '');
    if (trimmed.length === 0) {
      continue;
    }
    const parsed = RepoRelativeAllowPathSchema.safeParse(trimmed);
    if (parsed.success && !seen.has(parsed.data)) {
      seen.add(parsed.data);
      valid.push(parsed.data);
    }
  }
  return valid;
}

function scanPathTokensFromText(text: string): string[] {
  const tokens: string[] = [];
  // Match POSIX path-like tokens (e.g. packages/daemon/src/index.ts, README.md, src/auth.ts)
  // Avoid leading '/' or '../' so path-traversal / absolute tokens are excluded cleanly, and
  // also let RepoRelativeAllowPathSchema perform full security validation.
  const regex = /(?:^|[\s(`'"\[,:;])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+|[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|yml|yaml|sql|py|rs|go|css|html))/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[1];
    if (!raw) {
      continue;
    }
    const cleaned = raw.replace(/[.,;:!?)'"`\]]+$/, '');
    if (cleaned.length > 0) {
      tokens.push(cleaned);
    }
  }
  return tokens;
}

function collectInspectedAndScannedPaths(messages: readonly Message[]): string[] {
  const candidates: string[] = [];
  for (const msg of messages) {
    if (msg.metadata.inspectedFiles !== undefined) {
      candidates.push(...msg.metadata.inspectedFiles);
    }
  }
  for (const msg of messages) {
    candidates.push(...scanPathTokensFromText(msg.content));
  }
  return sanitizeRelatedCodePaths(candidates);
}

function extractDeterministicFields(
  room: GroupRoom,
  messages: readonly Message[],
  titleOverride?: string,
): ExtractedFields {
  const userMessages = messages.filter((m) => m.senderType === 'user');
  const agentMessages = messages.filter((m) => m.senderType === 'agent');

  const backgroundParts: string[] = [];
  if (room.scenarioPrompt !== null && room.scenarioPrompt.trim().length > 0) {
    backgroundParts.push(room.scenarioPrompt.trim());
  }
  for (const u of userMessages.slice(-5)) {
    const cleaned = u.content.replace(/\[scenario:[a-z0-9-]+\]/gi, '').trim();
    if (cleaned.length > 0) {
      backgroundParts.push(cleaned);
    }
  }
  if (backgroundParts.length === 0) {
    for (const m of messages.slice(0, 3)) {
      const cleaned = m.content.replace(/\[scenario:[a-z0-9-]+\]/gi, '').trim();
      if (cleaned.length > 0) {
        backgroundParts.push(cleaned);
      }
    }
  }

  let backgroundGoal = deduplicateStrings(backgroundParts).join('\n').trim();
  if (backgroundGoal.length === 0) {
    backgroundGoal = `Requirements distilled from Group Room "${room.title}".`;
  }
  if (backgroundGoal.length > 2000) {
    backgroundGoal = `${backgroundGoal.slice(0, 1997)}...`;
  }

  const excludedScope: string[] = [];
  const agreedDecisions: string[] = [];

  const exclusionCueRegex =
    /(?:^|\b)(?:out\s+of\s+scope|not\s+in\s+scope|exclude[ds]?|non-?goal|won'?t\s+do)|(?:排除|不做|不在范围)/i;
  const decisionCueRegex =
    /(?:^|\b)(?:decision|decided|agreed?|consensus|conclude[ds]?|resolution)|(?:结论|决定|共识|方案)/i;

  for (const msg of [...agentMessages, ...userMessages]) {
    const lines = msg.content.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
      if (line.length === 0) {
        continue;
      }
      if (exclusionCueRegex.test(line)) {
        excludedScope.push(line);
      } else if (decisionCueRegex.test(line)) {
        agreedDecisions.push(line);
      }
    }
  }

  if (agreedDecisions.length === 0 && agentMessages.length > 0) {
    const lastByAgent = new Map<string, string>();
    for (const msg of agentMessages) {
      if (msg.senderAgentId !== null) {
        const firstLine = msg.content
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        if (firstLine) {
          lastByAgent.set(msg.senderAgentId, firstLine.slice(0, 300));
        }
      }
    }
    agreedDecisions.push(...lastByAgent.values());
  }

  return {
    title: titleOverride?.trim() || room.title,
    backgroundGoal,
    agreedDecisions: deduplicateStrings(agreedDecisions).slice(0, 12),
    excludedScope: deduplicateStrings(excludedScope).slice(0, 12),
    relatedCodePaths: collectInspectedAndScannedPaths(messages),
  };
}

const PLACEHOLDER_FIELD_NAMES = new Set([
  'title',
  'backgroundgoal',
  'agreeddecisions',
  'excludedscope',
  'relatedcodepaths',
]);

function isPlaceholderText(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (/^[.\u2026]+$/.test(trimmed)) {
    return true;
  }
  if (/^<[^<>]+>$/.test(trimmed)) {
    return true;
  }
  return PLACEHOLDER_FIELD_NAMES.has(trimmed.toLowerCase());
}

function parseLlmExtractedFields(
  rawText: string,
  fallback: ExtractedFields,
  titleOverride?: string,
): ExtractedFields | null {
  const parsed = parseJsonObjectFromText(rawText);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  const rawTitle = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
  const rawGoal = typeof rec['backgroundGoal'] === 'string' ? rec['backgroundGoal'].trim() : '';
  if (rawTitle.length === 0 && rawGoal.length === 0) {
    return null;
  }
  if (
    (rawTitle.length > 0 && isPlaceholderText(rawTitle)) ||
    (rawGoal.length > 0 && isPlaceholderText(rawGoal))
  ) {
    return null;
  }

  const toStringArray = (val: unknown): string[] => {
    if (!Array.isArray(val)) {
      return [];
    }
    return deduplicateStrings(val.filter((item): item is string => typeof item === 'string'));
  };

  const rawDecisions = toStringArray(rec['agreedDecisions']);
  if (rawDecisions.length > 0 && rawDecisions.every(isPlaceholderText)) {
    return null;
  }
  const decisions = rawDecisions.filter((item) => !isPlaceholderText(item));
  const excluded = toStringArray(rec['excludedScope']).filter((item) => !isPlaceholderText(item));

  const rawPaths = toStringArray(rec['relatedCodePaths']).filter((item) => !isPlaceholderText(item));
  const validRawPaths = sanitizeRelatedCodePaths(rawPaths);
  const mergedPaths = sanitizeRelatedCodePaths([
    ...validRawPaths,
    ...fallback.relatedCodePaths,
  ]);

  return {
    title: titleOverride?.trim() || rawTitle || fallback.title,
    backgroundGoal: rawGoal || fallback.backgroundGoal,
    agreedDecisions: decisions.length > 0 ? decisions : fallback.agreedDecisions,
    excludedScope: excluded.length > 0 ? excluded : fallback.excludedScope,
    relatedCodePaths: mergedPaths,
  };
}

function extractTextFromL2Response(rawBody: string): string {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const choices = rec['choices'];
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
        }
      }
    }
  } catch {
    // Return raw body as fallback for parseJsonObjectFromText.
  }
  return rawBody;
}

function formatHandoffMarkdown(card: RequirementCard): string {
  const lines: string[] = [
    `## Requirement Card: ${card.title}`,
    `- Card ID: \`${card.id}\``,
    `- Source Group Room: \`${card.sourceGroupRoomId}\``,
    '',
    '### Background & Goal',
    card.backgroundGoal,
  ];

  if (card.agreedDecisions.length > 0) {
    lines.push('', '### Agreed Decisions');
    for (const item of card.agreedDecisions) {
      lines.push(`- ${item}`);
    }
  }

  if (card.excludedScope.length > 0) {
    lines.push('', '### Excluded Scope');
    for (const item of card.excludedScope) {
      lines.push(`- ${item}`);
    }
  }

  if (card.relatedCodePaths.length > 0) {
    lines.push('', '### Related Code Paths');
    for (const p of card.relatedCodePaths) {
      lines.push(`- \`${p}\``);
    }
  }

  return lines.join('\n');
}

/**
 * Distills GroupRoom transcripts into structured `RequirementCard` records (via optional L2/CLI
 * JSON extraction with deterministic fallback), validates edits, and performs atomic handoff to
 * a `PlannerChannel`.
 */
export class RequirementExtractor {
  private readonly store: SqliteStoreLike;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly channelsRepo: ChannelsRepository;
  private readonly messagesRepo: MessagesRepository;
  private readonly requirementCardsRepo: RequirementCardsRepository;
  private readonly rosterAgentsRepo: RosterAgentsRepository | undefined;
  private readonly eventBus: EventBus;
  private readonly driverRunService: DriverRunService | undefined;
  private readonly doctorService: DoctorService | undefined;
  private readonly l2Config: GroupRouterL2Config | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly l1AdapterId: AdapterId | undefined;
  private readonly l1AdapterPreference: readonly AdapterId[];
  private readonly l1Model: string | undefined;
  private readonly extractionTimeoutMs: number;
  private readonly idGenerator: () => string;
  private readonly now: () => string;
  private readonly onPlannerHandoff: RequirementExtractorOptions['onPlannerHandoff'];

  constructor(options: RequirementExtractorOptions) {
    this.store = options.store;
    this.workspacesRepo = options.workspacesRepo;
    this.channelsRepo = options.channelsRepo;
    this.messagesRepo = options.messagesRepo;
    this.requirementCardsRepo = options.requirementCardsRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.eventBus = options.eventBus;
    this.driverRunService = options.driverRunService;
    this.doctorService = options.doctorService;
    this.l2Config = options.l2Config;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.l1AdapterId = options.l1AdapterId;
    this.l1AdapterPreference = options.l1AdapterPreference ?? DEFAULT_L1_ADAPTER_PREFERENCE;
    this.l1Model = options.l1Model;
    this.extractionTimeoutMs = options.extractionTimeoutMs ?? DEFAULT_EXTRACTION_CLI_TIMEOUT_MS;
    this.idGenerator = options.idGenerator ?? (() => `req_${randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
    this.onPlannerHandoff = options.onPlannerHandoff;
  }

  private buildExtractionPrompt(
    room: GroupRoom,
    messages: readonly Message[],
    agentNamesById: ReadonlyMap<string, string>,
  ): string {
    const hasCardMarker = messages.some((m) =>
      /\[scenario:extract-requirement-card\]/i.test(m.content),
    );
    const hasRfcMarker = messages.some((m) =>
      /\[scenario:rfc-debate-synthesize\]/i.test(m.content),
    );
    const lines: string[] = [];
    if (hasCardMarker) {
      lines.push('[scenario:extract-requirement-card]');
    } else if (hasRfcMarker) {
      lines.push('[scenario:rfc-debate-synthesize]');
    }
    lines.push(
      'Extract a structured RequirementCard JSON object from the following Group Room discussion.',
    );
    lines.push(`Room Title: ${room.title}`);
    if (room.scenarioPrompt !== null && room.scenarioPrompt.trim().length > 0) {
      lines.push(`Scenario: ${room.scenarioPrompt.trim()}`);
    }
    lines.push('Transcript:');
    lines.push(buildDeltaTranscript(messages, agentNamesById));
    lines.push(
      'Respond with a single strict JSON object containing string fields "title" and "backgroundGoal", plus string-array fields "agreedDecisions", "excludedScope", and "relatedCodePaths" (repo-relative paths only). Output JSON only with no markdown or extra prose.',
    );
    return lines.join('\n');
  }

  private selectCliAdapter(): AdapterId | null {
    if (this.driverRunService === undefined) {
      return null;
    }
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

  private async tryExtractViaL2(
    prompt: string,
    fallback: ExtractedFields,
    titleOverride?: string,
  ): Promise<ExtractedFields | null> {
    if (this.l2Config === undefined) {
      return null;
    }
    const controller = new AbortController();
    const timeoutMs = this.l2Config.timeoutMs ?? DEFAULT_L2_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(this.l2Config.headers ?? {}),
      };
      if (this.l2Config.apiKey !== undefined && this.l2Config.apiKey.trim().length > 0) {
        headers['Authorization'] = `Bearer ${this.l2Config.apiKey.trim()}`;
      }
      const res = await this.fetchImpl(this.l2Config.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.l2Config.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: 'Output only strict JSON for a RequirementCard.',
            },
            { role: 'user', content: prompt },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        return null;
      }
      const rawBody = await res.text();
      return parseLlmExtractedFields(extractTextFromL2Response(rawBody), fallback, titleOverride);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async tryExtractViaCli(
    prompt: string,
    fallback: ExtractedFields,
    titleOverride?: string,
  ): Promise<ExtractedFields | null> {
    const adapterId = this.selectCliAdapter();
    if (adapterId === null || this.driverRunService === undefined) {
      return null;
    }
    const resolvedModel = resolveL1RouterModel({
      adapterId,
      doctorReport: this.doctorService?.getCachedReport() ?? null,
      explicitL1Model: this.l1Model,
    });
    try {
      const created = await this.driverRunService.create(
        {
          adapterId,
          sessionId: `req_extract_${adapterId}`,
          prompt,
          ...(resolvedModel !== undefined && resolvedModel.trim().length > 0
            ? { model: resolvedModel.trim() }
            : {}),
          disableAllTools: true,
          workspaceBound: false,
          readOnly: true,
          timeoutMs: this.extractionTimeoutMs,
        },
        {
          suppressBusEvents: true,
          mcpSessionRole: 'group_member',
        },
      );
      const completion = await this.driverRunService.waitForRun(created.runId);
      if (completion.status !== 'completed') {
        return null;
      }
      return parseLlmExtractedFields(completion.text, fallback, titleOverride);
    } catch {
      return null;
    }
  }

  async extract(channelId: string, rawInput?: unknown): Promise<RequirementCard> {
    const { card } = await this.extractWithMeta(channelId, rawInput);
    return card;
  }

  async extractWithMeta(
    channelId: string,
    rawInput?: unknown,
  ): Promise<ExtractRequirementCardResult> {
    const parsedChannelId = EntityIdSchema.safeParse(channelId);
    if (!parsedChannelId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid channel id "${String(channelId)}".`, {
        details: parsedChannelId.error.issues,
      });
    }

    let titleOverride: string | undefined;
    let messageLimit = DEFAULT_EXTRACTION_MESSAGE_LIMIT;
    if (rawInput !== undefined) {
      const parsedInput = ExtractRequirementCardRequestSchema.safeParse(rawInput);
      if (!parsedInput.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid extract requirement card request.', {
          details: parsedInput.error.issues,
        });
      }
      titleOverride = parsedInput.data?.title;
      messageLimit = parsedInput.data?.messageLimit ?? DEFAULT_EXTRACTION_MESSAGE_LIMIT;
    }

    const channel = this.channelsRepo.findById(parsedChannelId.data);
    if (channel === null) {
      throw new DaemonServiceError(
        404,
        'CHANNEL_NOT_FOUND',
        `Channel "${parsedChannelId.data}" not found.`,
      );
    }
    if (channel.type !== 'group') {
      throw new DaemonServiceError(
        400,
        'INVALID_CHANNEL_TYPE',
        `Channel "${channel.id}" is type "${channel.type}"; expected "group".`,
      );
    }

    const tailMessages = this.messagesRepo.listRecent(channel.id, messageLimit);
    const extractableMessages = tailMessages.filter(
      (m) => m.senderType === 'user' || m.senderType === 'agent' || m.senderType === 'director',
    );
    if (extractableMessages.length === 0) {
      throw new DaemonServiceError(
        400,
        'NO_MESSAGES_TO_EXTRACT',
        `GroupRoom "${channel.id}" has no user, agent, or director messages to extract.`,
      );
    }

    const agentNamesById = new Map<string, string>();
    if (this.rosterAgentsRepo !== undefined) {
      for (const agent of this.rosterAgentsRepo.list()) {
        agentNamesById.set(agent.id, agent.displayName);
      }
    }

    const deterministic = extractDeterministicFields(channel, extractableMessages, titleOverride);
    const prompt = this.buildExtractionPrompt(channel, extractableMessages, agentNamesById);

    const llmExtracted =
      (await this.tryExtractViaL2(prompt, deterministic, titleOverride)) ??
      (await this.tryExtractViaCli(prompt, deterministic, titleOverride));
    const extractionMode: RequirementCardExtractionMode = llmExtracted !== null ? 'llm' : 'fallback';
    const extracted = llmExtracted ?? deterministic;

    if (!this.store.isOpen) {
      throw new DaemonServiceError(503, 'STORE_CLOSED', 'SQLite store is closed.');
    }

    const now = this.now();
    const id = EntityIdSchema.parse(this.idGenerator());
    const card = this.requirementCardsRepo.create({
      id,
      workspaceId: channel.workspaceId,
      sourceGroupRoomId: channel.id,
      targetPlannerChannelId: null,
      sourceMessageIds: extractableMessages.map((m) => m.id),
      title: extracted.title,
      backgroundGoal: extracted.backgroundGoal,
      agreedDecisions: extracted.agreedDecisions,
      excludedScope: extracted.excludedScope,
      relatedCodePaths: sanitizeRelatedCodePaths(extracted.relatedCodePaths),
      status: 'draft',
      createdAt: now,
      updatedAt: now,
    });

    this.eventBus.publish({
      event_type: 'requirement_card.created',
      workspace_id: card.workspaceId,
      channel_id: channel.id,
      created_at: card.createdAt,
      payload: { card },
    });

    return { card, extractionMode };
  }

  async synthesizeRfcConsensus(
    channelId: string,
    rawInput?: unknown,
  ): Promise<RfcSynthesizeResponse> {
    const parsedChannelId = EntityIdSchema.safeParse(channelId);
    if (!parsedChannelId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid channel id "${String(channelId)}".`, {
        details: parsedChannelId.error.issues,
      });
    }

    const parsedBody = RfcSynthesizeRequestSchema.safeParse(rawInput);
    if (!parsedBody.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid RFC synthesize request.', {
        details: parsedBody.error.issues,
      });
    }

    const channel = this.channelsRepo.findById(parsedChannelId.data);
    if (channel === null) {
      throw new DaemonServiceError(
        404,
        'CHANNEL_NOT_FOUND',
        `Channel "${parsedChannelId.data}" not found.`,
      );
    }
    if (channel.type !== 'group') {
      throw new DaemonServiceError(
        400,
        'INVALID_CHANNEL_TYPE',
        `Channel "${channel.id}" is type "${channel.type}"; expected "group".`,
      );
    }

    const lock = parsedBody.data?.lock !== false;
    const extractPayload =
      parsedBody.data !== undefined &&
      (parsedBody.data.title !== undefined || parsedBody.data.messageLimit !== undefined)
        ? {
            ...(parsedBody.data.title !== undefined ? { title: parsedBody.data.title } : {}),
            ...(parsedBody.data.messageLimit !== undefined
              ? { messageLimit: parsedBody.data.messageLimit }
              : {}),
          }
        : undefined;

    const { card: extractedCard, extractionMode } = await this.extractWithMeta(
      channel.id,
      extractPayload,
    );

    let finalCard = extractedCard;
    let consensusLocked = false;
    if (lock) {
      const updatedAt = this.now();
      const confirmed = this.requirementCardsRepo.update(extractedCard.id, {
        status: 'confirmed',
        updatedAt,
      });
      if (confirmed !== null) {
        finalCard = confirmed;
        consensusLocked = true;
        this.eventBus.publish({
          event_type: 'requirement_card.updated',
          workspace_id: finalCard.workspaceId,
          channel_id: channel.id,
          created_at: finalCard.updatedAt,
          payload: { card: finalCard },
        });
        this.eventBus.publish({
          event_type: 'rfc.consensus_locked',
          workspace_id: finalCard.workspaceId,
          channel_id: channel.id,
          created_at: finalCard.updatedAt,
          payload: {
            workspaceId: finalCard.workspaceId,
            channelId: channel.id,
            requirementCardId: finalCard.id,
            rfcRule: channel.rfcRule,
            summary: finalCard.title,
          },
        });
      }
    }

    return RfcSynthesizeResponseSchema.parse({
      channelId: channel.id,
      card: finalCard,
      extractionMode,
      rfcRule: channel.rfcRule,
      consensusLocked,
    });
  }

  get(cardId: string): RequirementCard {
    const parsedId = EntityIdSchema.safeParse(cardId);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid requirement card id "${String(cardId)}".`, {
        details: parsedId.error.issues,
      });
    }
    const card = this.requirementCardsRepo.findById(parsedId.data);
    if (card === null) {
      throw new DaemonServiceError(
        404,
        'REQUIREMENT_CARD_NOT_FOUND',
        `RequirementCard "${parsedId.data}" not found.`,
      );
    }
    return card;
  }

  listByWorkspace(workspaceId: string): RequirementCard[] {
    const parsedWsId = EntityIdSchema.safeParse(workspaceId);
    if (!parsedWsId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid workspace id "${String(workspaceId)}".`, {
        details: parsedWsId.error.issues,
      });
    }
    const ws = this.workspacesRepo.findById(parsedWsId.data);
    if (ws === null) {
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${parsedWsId.data}" not found.`,
      );
    }
    return this.requirementCardsRepo.listByWorkspace(ws.id);
  }

  listBySourceRoom(channelId: string): RequirementCard[] {
    const parsedChannelId = EntityIdSchema.safeParse(channelId);
    if (!parsedChannelId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid channel id "${String(channelId)}".`, {
        details: parsedChannelId.error.issues,
      });
    }
    const channel = this.channelsRepo.findById(parsedChannelId.data);
    if (channel === null) {
      throw new DaemonServiceError(
        404,
        'CHANNEL_NOT_FOUND',
        `Channel "${parsedChannelId.data}" not found.`,
      );
    }
    if (channel.type !== 'group') {
      throw new DaemonServiceError(
        400,
        'INVALID_CHANNEL_TYPE',
        `Channel "${channel.id}" is type "${channel.type}"; expected "group".`,
      );
    }
    return this.requirementCardsRepo.listBySourceRoom(channel.id);
  }

  update(cardId: string, rawPatch: unknown): RequirementCard {
    const existing = this.get(cardId);
    if (existing.status === 'handed_off') {
      throw new DaemonServiceError(
        409,
        'CARD_ALREADY_HANDED_OFF',
        `RequirementCard "${existing.id}" has already been handed off and cannot be modified.`,
      );
    }

    const parsed = UpdateRequirementCardRequestSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update requirement card request.', {
        details: parsed.error.issues,
      });
    }

    const patch = parsed.data;
    const updatedAt = this.now();
    const updated = this.requirementCardsRepo.update(existing.id, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.backgroundGoal !== undefined ? { backgroundGoal: patch.backgroundGoal } : {}),
      ...(patch.agreedDecisions !== undefined
        ? { agreedDecisions: deduplicateStrings(patch.agreedDecisions) }
        : {}),
      ...(patch.excludedScope !== undefined
        ? { excludedScope: deduplicateStrings(patch.excludedScope) }
        : {}),
      ...(patch.relatedCodePaths !== undefined
        ? { relatedCodePaths: sanitizeRelatedCodePaths(patch.relatedCodePaths) }
        : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt,
    });

    if (updated === null) {
      throw new DaemonServiceError(
        404,
        'REQUIREMENT_CARD_NOT_FOUND',
        `RequirementCard "${existing.id}" not found.`,
      );
    }

    this.eventBus.publish({
      event_type: 'requirement_card.updated',
      workspace_id: updated.workspaceId,
      channel_id: updated.sourceGroupRoomId,
      created_at: updated.updatedAt,
      payload: { card: updated },
    });

    return updated;
  }

  handoff(
    cardId: string,
    rawInput?: unknown,
    internalOpts?: HandoffRequirementCardInternalOptions,
  ): HandoffRequirementCardResult {
    const card = this.get(cardId);
    if (card.status === 'handed_off') {
      throw new DaemonServiceError(
        409,
        'CARD_ALREADY_HANDED_OFF',
        `RequirementCard "${card.id}" has already been handed off.`,
      );
    }
    if (card.status === 'archived') {
      throw new DaemonServiceError(
        409,
        'CARD_ARCHIVED',
        `RequirementCard "${card.id}" is archived and cannot be handed off.`,
      );
    }

    let requestedPlannerId: string | undefined;
    let startPlannerTurn = false;
    let autoCreatePlannerChannel = false;
    if (rawInput !== undefined) {
      const parsed = HandoffRequirementCardRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid requirement card handoff request.', {
          details: parsed.error.issues,
        });
      }
      requestedPlannerId = parsed.data?.targetPlannerChannelId;
      startPlannerTurn = parsed.data?.startPlannerTurn === true;
      autoCreatePlannerChannel = parsed.data?.autoCreatePlannerChannel === true;
    }
    if (internalOpts?.startPlannerTurn !== undefined) {
      startPlannerTurn = internalOpts.startPlannerTurn;
    }

    let existingPlannerChannel: PlannerChannel | null = null;
    let shouldCreatePlannerChannel = false;
    if (requestedPlannerId !== undefined) {
      const target = this.channelsRepo.findById(requestedPlannerId);
      if (target === null) {
        throw new DaemonServiceError(
          404,
          'CHANNEL_NOT_FOUND',
          `Target planner channel "${requestedPlannerId}" not found.`,
        );
      }
      if (target.type !== 'planner') {
        throw new DaemonServiceError(
          400,
          'INVALID_CHANNEL_TYPE',
          `Channel "${target.id}" is type "${target.type}"; expected "planner".`,
        );
      }
      if (target.workspaceId !== card.workspaceId) {
        throw new DaemonServiceError(
          409,
          'WORKSPACE_MISMATCH',
          `Target planner channel "${target.id}" belongs to workspace "${target.workspaceId}", expected "${card.workspaceId}".`,
        );
      }
      existingPlannerChannel = target;
    } else if (internalOpts?.forceNewPlannerChannel === true) {
      shouldCreatePlannerChannel = true;
    } else {
      const planners = this.channelsRepo
        .listByWorkspace(card.workspaceId, 'planner')
        .filter((ch): ch is PlannerChannel => ch.type === 'planner');
      if (planners.length === 1) {
        existingPlannerChannel = planners[0]!;
      } else if (planners.length === 0 && autoCreatePlannerChannel) {
        shouldCreatePlannerChannel = true;
      } else {
        throw new DaemonServiceError(
          400,
          'PLANNER_CHANNEL_REQUIRED',
          planners.length === 0
            ? `Workspace "${card.workspaceId}" has no planner channel.`
            : `Workspace "${card.workspaceId}" has ${planners.length} planner channels; targetPlannerChannelId is required.`,
        );
      }
    }

    const now = this.now();
    const txResult = this.store.withTransaction(() => {
      const freshCard = this.requirementCardsRepo.findById(card.id);
      if (freshCard === null) {
        throw new DaemonServiceError(
          404,
          'REQUIREMENT_CARD_NOT_FOUND',
          `RequirementCard "${card.id}" not found.`,
        );
      }
      if (freshCard.status === 'handed_off') {
        throw new DaemonServiceError(
          409,
          'CARD_ALREADY_HANDED_OFF',
          `RequirementCard "${freshCard.id}" has already been handed off.`,
        );
      }
      if (freshCard.status === 'archived') {
        throw new DaemonServiceError(
          409,
          'CARD_ARCHIVED',
          `RequirementCard "${freshCard.id}" is archived and cannot be handed off.`,
        );
      }

      let resolvedPlannerChannel = existingPlannerChannel;
      let createdPlannerChannel: PlannerChannel | null = null;
      if (resolvedPlannerChannel === null && shouldCreatePlannerChannel) {
        const enabledAgents =
          this.rosterAgentsRepo?.list().filter((a) => a.enabled && supportsPlannerMcp(a.adapterId)) ??
          [];
        const defaultPlanner =
          enabledAgents.find((a) => a.id === 'preset_main_planner') ??
          enabledAgents.find((a) => a.canDelegate) ??
          enabledAgents[0] ??
          null;
        const resolvedPlannerAgentId =
          internalOpts?.plannerAgentId !== undefined
            ? internalOpts.plannerAgentId
            : (defaultPlanner?.id ?? null);
        const created = this.channelsRepo.create({
          id: EntityIdSchema.parse(`ch_${randomUUID()}`),
          workspaceId: freshCard.workspaceId,
          type: 'planner',
          title: internalOpts?.channelTitle?.trim() || 'Planner',
          plannerAgentId: resolvedPlannerAgentId,
          defaultRoleId: resolvedPlannerAgentId,
          activePlanId: null,
          ...(internalOpts?.activeScenarioId !== undefined
            ? { activeScenarioId: internalOpts.activeScenarioId }
            : {}),
          ...(internalOpts?.isolationMode !== undefined
            ? { isolationMode: internalOpts.isolationMode }
            : {}),
          createdAt: now,
          updatedAt: now,
        }) as PlannerChannel;
        resolvedPlannerChannel = created;
        createdPlannerChannel = created;
      }
      const targetPlanner = resolvedPlannerChannel!;

      const handoffMessage = this.messagesRepo.create({
        channelId: targetPlanner.id,
        senderType: 'system',
        senderAgentId: null,
        content: formatHandoffMarkdown(freshCard),
        metadata: { requirementCardId: freshCard.id },
        createdAt: now,
      });

      const sourceLinkMessage = this.messagesRepo.create({
        channelId: freshCard.sourceGroupRoomId,
        senderType: 'system',
        senderAgentId: null,
        content: `Handed off Requirement Card "${freshCard.title}" (${freshCard.id}) to planner channel "${targetPlanner.title}" (${targetPlanner.id}).`,
        metadata: { requirementCardId: freshCard.id },
        createdAt: now,
      });

      const updatedCard = this.requirementCardsRepo.update(freshCard.id, {
        status: 'handed_off',
        targetPlannerChannelId: targetPlanner.id,
        updatedAt: now,
      });
      if (updatedCard === null) {
        throw new DaemonServiceError(
          404,
          'REQUIREMENT_CARD_NOT_FOUND',
          `RequirementCard "${freshCard.id}" not found.`,
        );
      }

      return {
        card: updatedCard,
        plannerChannel: targetPlanner,
        createdPlannerChannel,
        handoffMessage,
        sourceLinkMessage,
      };
    });

    if (txResult.createdPlannerChannel !== null) {
      this.eventBus.publish({
        event_type: 'channel.created',
        workspace_id: txResult.createdPlannerChannel.workspaceId,
        channel_id: txResult.createdPlannerChannel.id,
        created_at: txResult.createdPlannerChannel.createdAt,
        payload: { channel: txResult.createdPlannerChannel },
      });
    }

    this.eventBus.publish({
      event_type: 'message.created',
      workspace_id: txResult.card.workspaceId,
      channel_id: txResult.plannerChannel.id,
      created_at: txResult.handoffMessage.createdAt,
      payload: { message: txResult.handoffMessage },
    });

    this.eventBus.publish({
      event_type: 'message.created',
      workspace_id: txResult.card.workspaceId,
      channel_id: txResult.card.sourceGroupRoomId,
      created_at: txResult.sourceLinkMessage.createdAt,
      payload: { message: txResult.sourceLinkMessage },
    });

    this.eventBus.publish({
      event_type: 'requirement_card.handed_off',
      workspace_id: txResult.card.workspaceId,
      channel_id: txResult.card.sourceGroupRoomId,
      created_at: txResult.card.updatedAt,
      payload: {
        card: txResult.card,
        targetPlannerChannelId: txResult.plannerChannel.id,
        handoffMessageId: txResult.handoffMessage.id,
      },
    });

    if (startPlannerTurn && this.onPlannerHandoff !== undefined) {
      try {
        const hookResult = this.onPlannerHandoff({
          card: txResult.card,
          plannerChannel: txResult.plannerChannel,
          handoffMessage: txResult.handoffMessage,
          startPlannerTurn: true,
        });
        if (hookResult !== undefined) {
          void Promise.resolve(hookResult).catch(() => {
            // Async planner wakeup errors are surfaced on the EventBus / planner channel.
          });
        }
      } catch {
        // Keep synchronous handoff deterministic; wakeup errors do not roll back the committed handoff.
      }
    }

    return {
      card: txResult.card,
      plannerChannel: txResult.plannerChannel,
      handoffMessage: txResult.handoffMessage,
      sourceLinkMessage: txResult.sourceLinkMessage,
    };
  }
}
