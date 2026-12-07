import fs from 'node:fs';
import path from 'node:path';
import {
  type CanonicalAgentEvent,
  type ContextDeliveryReceipt,
  ContextDeliveryReceiptSchema,
  type ReceiptMcpItem,
  type ReceiptSkillItem,
  type ReceiptSummaryCounts,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import type { ProcessRunsRepository } from '../db/repositories/process-runs.js';

export interface ReceiptTrackerOptions {
  readonly processRunsRepo?: Pick<ProcessRunsRepository, 'updateContextReceipt' | 'findById'>;
  readonly eventBus?: Pick<EventBus, 'publish'>;
  readonly isStoreOpen?: () => boolean;
}

export interface RegisterReceiptRunOptions {
  readonly overlaySkillsDir?: string;
  readonly suppressBusEvents?: boolean;
}

export interface ObserveMcpHubInvocationInput {
  readonly runId: string;
  readonly mcpServerId: string;
  readonly serverName?: string;
  readonly toolName?: string;
  readonly invokedAt: string;
  readonly isError?: boolean;
}

interface TrackedToolCall {
  readonly toolName: string;
  readonly input: unknown;
  readonly startedAt: string;
  readonly overlaySkillsDir: string | undefined;
}

interface TrackedRunState {
  receipt: ContextDeliveryReceipt;
  processRunId: string | null;
  overlaySkillsDir: string | undefined;
  suppressBusEvents: boolean;
  readonly toolCallsById: Map<string, TrackedToolCall>;
  readonly latestMcpStartedAtByServerId: Map<string, string>;
  readonly unmatchedHubVerifiedAtByServerId: Map<string, string>;
}

const SKILL_READ_TOOLS = new Set<string>([
  'read',
  'read_file',
  'view',
  'view_file',
  'cat',
  'read_many_files',
  'skill',
]);

const PATH_KEYS = ['file_path', 'filePath', 'path', 'target_file', 'targetFile'] as const;

function normalizeToolKey(toolName: string): string {
  return toolName
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-.\s]+/g, '_')
    .toLowerCase();
}

function normalizeAbsolutePathForMatch(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const isWinDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  const isPosixAbs = trimmed.startsWith('/') && !isUnc;

  if (!isWinDrive && !isUnc && !isPosixAbs) {
    // Reject relative paths (e.g. "skills/<name>/SKILL.md") so workspace files cannot spoof overlay mounts.
    return null;
  }

  if (isWinDrive || isUnc) {
    const normalizedWin = path.win32
      .normalize(trimmed.replaceAll('/', '\\'))
      .replaceAll('\\', '/')
      .replace(/\/+$/, '');
    return normalizedWin.toLowerCase();
  }

  const normalizedPosix = path.posix.normalize(trimmed.replaceAll('\\', '/')).replace(/\/+$/, '');
  return process.platform === 'win32' ? normalizedPosix.toLowerCase() : normalizedPosix;
}

function normalizeSkillSegment(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

function isSafeSkillPathSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..')
  );
}

function appendNormalizedDirWithRealpath(out: Set<string>, rawDir: string | null | undefined): void {
  if (rawDir === undefined || rawDir === null || rawDir.trim().length === 0) {
    return;
  }
  const norm = normalizeAbsolutePathForMatch(rawDir);
  if (norm !== null) {
    out.add(norm);
  }
  try {
    const real = fs.realpathSync(rawDir);
    const normReal = normalizeAbsolutePathForMatch(real);
    if (normReal !== null) {
      out.add(normReal);
    }
  } catch {
    // Directory may not exist on disk in synthetic/diskless unit tests.
  }
}

function collectMountedSkillRoots(
  receipt: ContextDeliveryReceipt,
  overlaySkillsDir: string | undefined,
): string[] {
  const roots = new Set<string>();
  appendNormalizedDirWithRealpath(roots, overlaySkillsDir);

  if (receipt.overlayDir.trim().length > 0) {
    const base = receipt.overlayDir.trim();
    const joinSub = (...segments: string[]): string =>
      /^[A-Za-z]:[\\/]/.test(base) || base.includes('\\')
        ? path.win32.join(base, ...segments)
        : path.posix.join(base, ...segments);

    appendNormalizedDirWithRealpath(roots, joinSub('skills'));
    appendNormalizedDirWithRealpath(roots, joinSub('claude-config', 'skills'));
    appendNormalizedDirWithRealpath(roots, joinSub('codex-home', '.agents', 'skills'));
    appendNormalizedDirWithRealpath(roots, joinSub('opencode-config', 'skills'));
    appendNormalizedDirWithRealpath(roots, joinSub('pi-agent', 'skills'));
  }

  if (receipt.claudeConfigDir !== null && receipt.claudeConfigDir.trim().length > 0) {
    const claudeDir = receipt.claudeConfigDir.trim();
    const claudeSkills =
      /^[A-Za-z]:[\\/]/.test(claudeDir) || claudeDir.includes('\\')
        ? path.win32.join(claudeDir, 'skills')
        : path.posix.join(claudeDir, 'skills');
    appendNormalizedDirWithRealpath(roots, claudeSkills);
  }

  return [...roots];
}

function maxIsoTimestamp(primary: string, other: string | undefined): string {
  if (other === undefined) {
    return primary;
  }
  const primaryMs = Date.parse(primary);
  const otherMs = Date.parse(other);
  if (Number.isFinite(primaryMs) && Number.isFinite(otherMs)) {
    return otherMs > primaryMs ? other : primary;
  }
  return primary;
}

function isTimestampEarlier(candidate: string, reference: string): boolean {
  const candidateMs = Date.parse(candidate);
  const referenceMs = Date.parse(reference);
  if (Number.isFinite(candidateMs) && Number.isFinite(referenceMs)) {
    return candidateMs < referenceMs;
  }
  return false;
}

function isMcpToolOutputError(output: unknown): boolean {
  if (output === null || output === undefined || typeof output !== 'object' || Array.isArray(output)) {
    return false;
  }
  const rec = output as Record<string, unknown>;
  if (rec['isError'] === true || rec['is_error'] === true) {
    return true;
  }
  const nested = rec['result'];
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
    const nestedRec = nested as Record<string, unknown>;
    if (nestedRec['isError'] === true || nestedRec['is_error'] === true) {
      return true;
    }
  }
  return false;
}

function resolveMatchedMcpServerId(
  mcps: readonly ReceiptMcpItem[],
  toolName: string,
  input: unknown,
  category: Extract<CanonicalAgentEvent, { type: 'tool_call_started' }>['category'],
): string | null {
  const trimmedTool = toolName.trim();
  const lowerTool = trimmedTool.toLowerCase();
  const isHubPrefixed =
    lowerTool.startsWith('mcp__delegate_mcp_hub__') ||
    lowerTool.startsWith('mcp__delegate-mcp-hub__');
  const isInvokeMetaTool =
    lowerTool === 'invoke_mcp_tool' ||
    lowerTool === 'mcp__delegate_mcp_hub__invoke_mcp_tool' ||
    lowerTool === 'mcp__delegate-mcp-hub__invoke_mcp_tool';

  if (category !== 'mcp' && !isHubPrefixed && !isInvokeMetaTool && !trimmedTool.includes('__')) {
    return null;
  }

  let targetServerName: string | null = null;
  if (isInvokeMetaTool && input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const rawServer = (input as Record<string, unknown>)['serverName'];
    if (typeof rawServer === 'string' && rawServer.trim().length > 0) {
      targetServerName = rawServer.trim();
    }
  }

  const sortedMcps = [...mcps].sort((a, b) => b.name.length - a.name.length);
  if (targetServerName !== null) {
    const match = sortedMcps.find((m) => m.name.toLowerCase() === targetServerName!.toLowerCase());
    return match?.mcpServerId ?? null;
  }

  const strippedHub = isHubPrefixed
    ? trimmedTool.replace(/^mcp__delegate[_-]mcp[_-]hub__/i, '')
    : trimmedTool.replace(/^mcp__/i, '');
  const strippedLower = strippedHub.toLowerCase();

  for (const mcp of sortedMcps) {
    const prefix = `${mcp.name.toLowerCase()}__`;
    if (strippedLower.startsWith(prefix) && strippedLower.length > prefix.length) {
      return mcp.mcpServerId;
    }
  }

  return null;
}

function extractCandidatePaths(payload: unknown): string[] {
  if (typeof payload === 'string') {
    return payload.trim().length > 0 ? [payload.trim()] : [];
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return [];
  }
  const obj = payload as Record<string, unknown>;
  const out: string[] = [];
  for (const key of PATH_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      out.push(val.trim());
    }
  }
  if (Array.isArray(obj['paths'])) {
    for (const item of obj['paths']) {
      if (typeof item === 'string' && item.trim().length > 0) {
        out.push(item.trim());
      }
    }
  }
  return out;
}

function extractSkillIdentifiers(payload: unknown): string[] {
  if (typeof payload === 'string') {
    return payload.trim().length > 0 ? [payload.trim()] : [];
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return [];
  }
  const obj = payload as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['skill', 'name', 'skillName', 'skill_name', 'skillId', 'skill_id', 'path']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      out.push(val.trim());
    }
  }
  return out;
}

function computeSummary(receipt: {
  readonly memoryBlocks: ContextDeliveryReceipt['memoryBlocks'];
  readonly skills: readonly ReceiptSkillItem[];
  readonly mcps: readonly ReceiptMcpItem[];
}): ReceiptSummaryCounts {
  return {
    memoryCount: receipt.memoryBlocks.length,
    memoryBytes: receipt.memoryBlocks.reduce((sum, item) => sum + item.bytes, 0),
    skillsMounted: receipt.skills.length,
    skillsVerified: receipt.skills.filter((s) => s.status === 'verified_used').length,
    mcpsMounted: receipt.mcps.length,
    mcpsVerified: receipt.mcps.filter((m) => m.status === 'verified_used').length,
  };
}

function cloneReceipt(receipt: ContextDeliveryReceipt): ContextDeliveryReceipt {
  return {
    ...receipt,
    memoryBlocks: receipt.memoryBlocks.map((m) => ({ ...m })),
    skills: receipt.skills.map((s) => ({ ...s })),
    mcps: receipt.mcps.map((m) => ({ ...m, enabledTools: [...m.enabledTools] })),
    ...(receipt.warnings !== undefined ? { warnings: [...receipt.warnings] } : {}),
    summary: computeSummary(receipt),
  };
}

/**
 * Event-driven live receipt tracker (`SPEC_M5.md §6.3`):
 * - Buffers receipts in memory keyed by `runId` until `attachProcessRun(runId, processRunId)`
 *   flushes to `process_runs.context_receipt_json`.
 * - Promotes `skills[].status` (`mounted -> verified_used`) strictly on authentic
 *   `CanonicalAgentEvent` `tool_call_finished` (`isError === false`) reading mounted
 *   `<overlaySkillsDir>/<name>/SKILL.md` (or adapter-mirrored overlay skill dirs) or `skill` tool invocations,
 *   clamping `verifiedAt >= tool_call_started`.
 * - Promotes `mcps[].status` (`mounted -> verified_used`) strictly on successful `/api/mcp/hub`
 *   `tools/call` (`observeMcpHubInvocation`) or non-error `tool_call_finished` (`observeDriverEvent`),
 *   clamping `verifiedAt >= tool_call_started`.
 * - Zero timers, zero simulated promotions.
 */
export class ReceiptTracker {
  private readonly processRunsRepo?: Pick<ProcessRunsRepository, 'updateContextReceipt' | 'findById'>;
  private readonly eventBus?: Pick<EventBus, 'publish'>;
  private readonly isStoreOpen: () => boolean;
  private readonly activeByRunId = new Map<string, TrackedRunState>();

  constructor(options: ReceiptTrackerOptions = {}) {
    this.processRunsRepo = options.processRunsRepo;
    this.eventBus = options.eventBus;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
  }

  private persistIfAttached(state: TrackedRunState): void {
    if (state.processRunId === null || this.processRunsRepo === undefined || !this.isStoreOpen()) {
      return;
    }
    try {
      this.processRunsRepo.updateContextReceipt(state.processRunId, state.receipt);
    } catch {
      // Best-effort persistence: process_runs row may be absent for synthetic drivers or closed DB.
    }
  }

  private emitReceiptUpdated(state: TrackedRunState): void {
    if (state.suppressBusEvents || this.eventBus === undefined || !this.isStoreOpen()) {
      return;
    }
    try {
      this.eventBus.publish({
        event_type: 'context.receipt_updated',
        workspace_id: state.receipt.workspaceId,
        channel_id: state.receipt.channelId,
        run_id: state.receipt.runId,
        created_at: state.receipt.updatedAt,
        payload: {
          workspaceId: state.receipt.workspaceId,
          channelId: state.receipt.channelId,
          runId: state.receipt.runId,
          receipt: state.receipt,
        },
      });
    } catch {
      // EventBus/store may close concurrently during shutdown.
    }
  }

  registerRun(
    initialReceipt: ContextDeliveryReceipt,
    options?: RegisterReceiptRunOptions,
  ): ContextDeliveryReceipt {
    const validated = ContextDeliveryReceiptSchema.parse(initialReceipt);
    const cloned = cloneReceipt(validated);
    const state: TrackedRunState = {
      receipt: cloned,
      processRunId: null,
      overlaySkillsDir: options?.overlaySkillsDir ?? `${cloned.overlayDir}/skills`,
      suppressBusEvents: options?.suppressBusEvents === true,
      toolCallsById: new Map(),
      latestMcpStartedAtByServerId: new Map(),
      unmatchedHubVerifiedAtByServerId: new Map(),
    };
    this.activeByRunId.set(cloned.runId, state);
    this.emitReceiptUpdated(state);
    return cloneReceipt(state.receipt);
  }

  getActiveReceipt(runId: string): ContextDeliveryReceipt | null {
    const state = this.activeByRunId.get(runId);
    return state !== undefined ? cloneReceipt(state.receipt) : null;
  }

  attachProcessRun(runId: string, processRunId: string): boolean {
    const state = this.activeByRunId.get(runId);
    if (state === undefined) {
      return false;
    }
    state.processRunId = processRunId;
    this.persistIfAttached(state);
    return true;
  }

  observeDriverEvent(
    runId: string,
    event: CanonicalAgentEvent,
    context?: { readonly overlaySkillsDir?: string },
  ): boolean {
    const state = this.activeByRunId.get(runId);
    if (state === undefined) {
      return false;
    }

    if (event.type !== 'tool_call_started' && event.type !== 'tool_call_finished') {
      return false;
    }

    if (event.type === 'tool_call_started') {
      state.toolCallsById.set(event.toolCallId, {
        toolName: event.toolName,
        input: event.input,
        startedAt: event.timestamp,
        overlaySkillsDir: context?.overlaySkillsDir,
      });

      const startedMcpServerId = resolveMatchedMcpServerId(
        state.receipt.mcps,
        event.toolName,
        event.input,
        event.category,
      );
      if (startedMcpServerId !== null) {
        const prevStarted = state.latestMcpStartedAtByServerId.get(startedMcpServerId);
        state.latestMcpStartedAtByServerId.set(
          startedMcpServerId,
          maxIsoTimestamp(event.timestamp, prevStarted),
        );

        const earlyHubTimestamp = state.unmatchedHubVerifiedAtByServerId.get(startedMcpServerId);
        if (earlyHubTimestamp !== undefined) {
          state.unmatchedHubVerifiedAtByServerId.delete(startedMcpServerId);
          let clampedEarlyMcp = false;
          const nextMcps = state.receipt.mcps.map((m) => {
            if (
              m.mcpServerId === startedMcpServerId &&
              m.status === 'verified_used' &&
              m.verifiedAt !== null &&
              isTimestampEarlier(m.verifiedAt, event.timestamp)
            ) {
              clampedEarlyMcp = true;
              return {
                ...m,
                verifiedAt: event.timestamp,
              };
            }
            return m;
          });
          if (clampedEarlyMcp) {
            state.receipt = {
              ...state.receipt,
              mcps: nextMcps,
              updatedAt: maxIsoTimestamp(state.receipt.updatedAt, event.timestamp),
              summary: computeSummary(state.receipt),
            };
            this.persistIfAttached(state);
            this.emitReceiptUpdated(state);
            return true;
          }
        }
      }

      return false;
    }

    const tracked = state.toolCallsById.get(event.toolCallId);
    state.toolCallsById.delete(event.toolCallId);
    if (event.isError) {
      return false;
    }

    const effectiveToolName = event.toolName ?? tracked?.toolName ?? '';
    const effectiveInput = tracked?.input;
    const effectiveTimestamp = maxIsoTimestamp(event.timestamp, tracked?.startedAt);

    if (effectiveToolName.trim().length === 0) {
      return false;
    }

    const overlaySkillsDir = context?.overlaySkillsDir ?? tracked?.overlaySkillsDir ?? state.overlaySkillsDir;
    let changed = false;

    // 1. Skill Verification (only on tool_call_finished with isError === false, canonical overlay containment)
    const normalizedTool = normalizeToolKey(effectiveToolName);
    if (SKILL_READ_TOOLS.has(normalizedTool)) {
      const mountedSkillRoots = collectMountedSkillRoots(state.receipt, overlaySkillsDir);
      const skillMdSegment = normalizeSkillSegment('SKILL.md');
      const candidatePaths = extractCandidatePaths(effectiveInput)
        .map((rawPath) => normalizeAbsolutePathForMatch(rawPath))
        .filter((p): p is string => p !== null);
      const skillIdentifiers =
        normalizedTool === 'skill' ? extractSkillIdentifiers(effectiveInput) : [];

      const nextSkills: ReceiptSkillItem[] = state.receipt.skills.map((skill) => {
        if (skill.status === 'verified_used') {
          return skill;
        }

        let matched = false;
        if (isSafeSkillPathSegment(skill.name) && mountedSkillRoots.length > 0 && candidatePaths.length > 0) {
          const normSkillName = normalizeSkillSegment(skill.name);
          const expectedTargets = new Set(
            mountedSkillRoots.map((root) => `${root}/${normSkillName}/${skillMdSegment}`),
          );
          matched = candidatePaths.some((normPath) => expectedTargets.has(normPath));
        }

        if (!matched && normalizedTool === 'skill') {
          matched = skillIdentifiers.some(
            (ident) =>
              ident.toLowerCase() === skill.name.toLowerCase() ||
              ident.toLowerCase() === skill.skillId.toLowerCase(),
          );
        }

        if (!matched) {
          return skill;
        }
        changed = true;
        return {
          ...skill,
          status: 'verified_used',
          verifiedAt: effectiveTimestamp,
        };
      });

      if (changed) {
        state.receipt = {
          ...state.receipt,
          skills: nextSkills,
        };
      }
    }

    // 2. MCP Verification via CanonicalAgentEvent (only on non-error tool_call_finished)
    if (!isMcpToolOutputError(event.output)) {
      const matchedMcpServerId = resolveMatchedMcpServerId(
        state.receipt.mcps,
        effectiveToolName,
        effectiveInput,
        event.category,
      );

      if (matchedMcpServerId !== null) {
        let mcpChanged = false;
        const nextMcps = state.receipt.mcps.map((m) => {
          if (m.mcpServerId !== matchedMcpServerId || m.status === 'verified_used') {
            return m;
          }
          mcpChanged = true;
          return {
            ...m,
            status: 'verified_used' as const,
            verifiedAt: effectiveTimestamp,
          };
        });
        if (mcpChanged) {
          changed = true;
          state.receipt = {
            ...state.receipt,
            mcps: nextMcps,
          };
        }
      }
    }

    if (!changed) {
      return false;
    }

    state.receipt = {
      ...state.receipt,
      updatedAt: maxIsoTimestamp(state.receipt.updatedAt, effectiveTimestamp),
      summary: computeSummary(state.receipt),
    };
    this.persistIfAttached(state);
    this.emitReceiptUpdated(state);
    return true;
  }

  observeMcpHubInvocation(input: ObserveMcpHubInvocationInput): boolean {
    if (input.isError === true) {
      return false;
    }

    const state = this.activeByRunId.get(input.runId);
    if (state === undefined) {
      return false;
    }

    let changed = false;
    let latestAppliedAt = input.invokedAt;
    const nextMcps = state.receipt.mcps.map((m) => {
      const matchesId = m.mcpServerId === input.mcpServerId;
      const matchesName =
        input.serverName !== undefined &&
        m.name.toLowerCase() === input.serverName.trim().toLowerCase();
      if ((!matchesId && !matchesName) || m.status === 'verified_used') {
        return m;
      }
      const startedAt = state.latestMcpStartedAtByServerId.get(m.mcpServerId);
      const effectiveVerifiedAt = maxIsoTimestamp(input.invokedAt, startedAt);
      if (startedAt === undefined) {
        state.unmatchedHubVerifiedAtByServerId.set(m.mcpServerId, effectiveVerifiedAt);
      }
      latestAppliedAt = maxIsoTimestamp(latestAppliedAt, effectiveVerifiedAt);
      changed = true;
      return {
        ...m,
        status: 'verified_used' as const,
        verifiedAt: effectiveVerifiedAt,
      };
    });

    if (!changed) {
      return false;
    }

    state.receipt = {
      ...state.receipt,
      mcps: nextMcps,
      updatedAt: maxIsoTimestamp(state.receipt.updatedAt, latestAppliedAt),
      summary: computeSummary(state.receipt),
    };
    this.persistIfAttached(state);
    this.emitReceiptUpdated(state);
    return true;
  }

  finalizeRun(runId: string): ContextDeliveryReceipt | null {
    const state = this.activeByRunId.get(runId);
    if (state === undefined) {
      return null;
    }
    this.persistIfAttached(state);
    const snapshot = cloneReceipt(state.receipt);
    this.activeByRunId.delete(runId);
    return snapshot;
  }

  clear(): void {
    this.activeByRunId.clear();
  }
}
