import crypto from 'node:crypto';
import {
  type AdapterId,
  EntityIdSchema,
  type PermissionDecision,
  PermissionDecisionSchema,
  type PermissionRequest,
  type PermissionRequestedEvent,
  type PermissionResolvedEvent,
  type ToolCategory,
  type TrustMode,
} from '@agent-delegate/contracts';
import type {
  ListPermissionRequestsFilterPort as ListPermissionRequestsFilter,
  PermissionRequestsRepositoryPort as PermissionRequestsRepository,
} from '../../../ports/repositories.js';
import { assertSafeSessionId } from '../../../domain/runs/session-and-failure-policy.js';
import type { BrokerResolveResult } from '../../../ports/agent-driver.js';
import type { GuardianAutoReviewerPort } from '../../../ports/quota-governor.js';
import { type GuardianInflightHandle, launchGuardianAutoReview } from './guardian-auto-reviewer.js';
import { createCanonicalEvent, sanitizePlainJson } from './event-stream.js';
import {
  computeGrantSnapshot,
  computeSessionGrantKey,
  unwrapPersistedPermissionRequest,
  wrapPersistedRawInput,
} from './permission-grant-key.js';

export type PermissionBrokerEvent = PermissionRequestedEvent | PermissionResolvedEvent;
export type PermissionEventListener = (event: PermissionBrokerEvent) => void | Promise<void>;

interface PermissionBrokerOptions {
  readonly repository: PermissionRequestsRepository;
  readonly guardianReviewer?: GuardianAutoReviewerPort;
  readonly onEvent?: PermissionEventListener;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

interface RequestApprovalInput {
  readonly requestId?: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly description: string;
  readonly targetPaths?: readonly string[];
  readonly cwdPaths?: readonly string[];
  readonly command?: string | null;
  readonly rawInput?: unknown;
  readonly processRunId?: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly grantKey?: string;
  readonly bypassSessionCache?: boolean;
  readonly trustMode?: TrustMode;
  readonly cwd?: string;
  readonly allowPaths?: readonly string[];
  readonly readOnly?: boolean;
  readonly workspaceBound?: boolean;
  readonly disableAllTools?: boolean;
  readonly onEvent?: PermissionEventListener;
  readonly signal?: AbortSignal;
}

interface ApprovalOutcome {
  readonly requestId: string | null;
  readonly decision: PermissionDecision;
  readonly expired: boolean;
  readonly fromSessionCache: boolean;
  readonly reason?: string;
  readonly request?: PermissionRequest;
  readonly grantKey?: string;
  readonly grantCreated?: boolean;
}

type BrokerExpireResult =
  | {
      readonly status: 'expired';
      readonly outcome: 'expired';
      readonly request: PermissionRequest | null;
    }
  | {
      readonly status: 'already_resolved';
      readonly outcome: 'already_resolved';
      readonly request: PermissionRequest;
    }
  | {
      readonly status: 'not_found';
      readonly outcome: 'not_found';
      readonly request: null;
    };

interface PendingWaiterEntry {
  readonly request: PermissionRequest;
  readonly grantKey: string;
  readonly resolvePromise: (outcome: ApprovalOutcome) => void;
  readonly cleanupAbort: () => void;
  readonly perRequestOnEvent?: PermissionEventListener;
}

function defaultRequestIdGenerator(): string {
  return `perm_${crypto.randomBytes(12).toString('hex')}`;
}

function extractAbortReason(signal: AbortSignal): string {
  const reason = signal.reason;
  if (reason instanceof Error && reason.message.trim().length > 0) {
    return reason.message.trim();
  }
  if (typeof reason === 'string' && reason.trim().length > 0) {
    return reason.trim();
  }
  return 'Permission request aborted before resolution.';
}

function invokeListenerSafely(
  listener: PermissionEventListener | undefined,
  event: PermissionBrokerEvent,
): void {
  if (listener === undefined) {
    return;
  }
  try {
    const maybePromise = listener(event);
    if (maybePromise !== undefined && typeof (maybePromise as Promise<void>).catch === 'function') {
      (maybePromise as Promise<void>).catch(() => {});
    }
  } catch {
    // Isolate listener errors so broker state & waiters always stay consistent.
  }
}

/**
 * SQLite-backed runtime permission broker:
 * - Persists pending requests via `PermissionRequestsRepository`
 * - Emits `EventEnvelopeSchema`-valid `permission_requested` and `permission_resolved` events (zero `undefined` keys)
 * - Suspends caller Promises until atomically resolved, aborted, or expired
 * - Supports narrow per-session `allow_session` caching cleared by `clearSession` / `disposeSession`
 * - Guarantees closed-DB-safe settlement of all pending waiters with zero unhandled rejections
 */
export class PermissionBroker {
  private readonly repository: PermissionRequestsRepository;
  private guardianReviewer?: GuardianAutoReviewerPort;
  private readonly onEvent?: PermissionEventListener;
  private readonly idGenerator: () => string;
  private readonly now: () => string;

  private readonly pending = new Map<string, PendingWaiterEntry>();
  private readonly sessionGrants = new Map<string, Set<string>>();
  private readonly guardianInflight = new Map<string, GuardianInflightHandle>();

  constructor(options: PermissionBrokerOptions) {
    this.repository = options.repository;
    if (options.guardianReviewer !== undefined) {
      this.guardianReviewer = options.guardianReviewer;
    }
    if (options.onEvent !== undefined) {
      this.onEvent = options.onEvent;
    }
    this.idGenerator = options.idGenerator ?? defaultRequestIdGenerator;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  setGuardianReviewer(reviewer: GuardianAutoReviewerPort | undefined): void {
    this.guardianReviewer = reviewer;
  }

  private cancelGuardian(pred: (e: GuardianInflightHandle) => boolean, id?: string): void {
    for (const [k, e] of [...this.guardianInflight]) {
      if ((id && k !== id) || !pred(e)) continue;
      this.guardianInflight.delete(k);
      clearTimeout(e.timer);
      if (!e.abort.signal.aborted) e.abort.abort(new Error('Guardian review cancelled.'));
    }
  }

  pendingCount(): number {
    return this.pending.size;
  }

  hasSessionGrant(sessionId: string, grantKey: string): boolean {
    const grants = this.sessionGrants.get(sessionId);
    return grants !== undefined && grants.has(grantKey);
  }

  hasPending(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  revokeSessionGrant(sessionId: string, grantKey: string): boolean {
    const grants = this.sessionGrants.get(sessionId);
    if (grants === undefined) {
      return false;
    }
    const removed = grants.delete(grantKey);
    if (grants.size === 0) {
      this.sessionGrants.delete(sessionId);
    }
    return removed;
  }

  get(requestId: string): PermissionRequest | null {
    if (!EntityIdSchema.safeParse(requestId).success) {
      return null;
    }
    const row = this.repository.findById(requestId);
    return row === null ? null : unwrapPersistedPermissionRequest(row).request;
  }

  list(filter?: ListPermissionRequestsFilter): PermissionRequest[] {
    return this.repository.list(filter).map((row) => unwrapPersistedPermissionRequest(row).request);
  }

  private emitEvent(
    event: PermissionBrokerEvent,
    perRequestOnEvent?: PermissionEventListener,
  ): void {
    invokeListenerSafely(this.onEvent, event);
    if (perRequestOnEvent !== undefined && perRequestOnEvent !== this.onEvent) {
      invokeListenerSafely(perRequestOnEvent, event);
    }
  }

  private buildRequestedEvent(request: PermissionRequest): PermissionRequestedEvent {
    const base: Record<string, unknown> = {
      type: 'permission_requested',
      runId: request.runId,
      sessionId: request.sessionId,
      timestamp: request.createdAt,
      requestId: request.id,
      toolName: request.toolName,
      category: request.category,
      description: request.description,
    };
    if (request.targetPaths.length > 0) {
      base['targetPaths'] = [...request.targetPaths];
    }
    if (request.command !== null && request.command.length > 0) {
      base['command'] = request.command;
    }
    return createCanonicalEvent(base as unknown as PermissionRequestedEvent);
  }

  private buildResolvedEvent(params: {
    readonly runId: string;
    readonly sessionId: string;
    readonly requestId: string;
    readonly decision: PermissionDecision;
    readonly reason?: string | null;
    readonly timestamp: string;
  }): PermissionResolvedEvent {
    const base: Record<string, unknown> = {
      type: 'permission_resolved',
      runId: params.runId,
      sessionId: params.sessionId,
      timestamp: params.timestamp,
      requestId: params.requestId,
      decision: params.decision,
    };
    if (typeof params.reason === 'string' && params.reason.trim().length > 0) {
      base['reason'] = params.reason.trim();
    }
    return createCanonicalEvent(base as unknown as PermissionResolvedEvent);
  }

  private addSessionGrant(sessionId: string, grantKey: string): void {
    let grants = this.sessionGrants.get(sessionId);
    if (grants === undefined) {
      grants = new Set<string>();
      this.sessionGrants.set(sessionId, grants);
    }
    grants.add(grantKey);
  }

  requestApproval(input: RequestApprovalInput): Promise<ApprovalOutcome> {
    const safeSessionId = assertSafeSessionId(input.sessionId);
    const validRunId = EntityIdSchema.parse(input.runId);
    const cleanTargetPaths = (input.targetPaths ?? [])
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    const cleanCommand =
      typeof input.command === 'string' && input.command.trim().length > 0
        ? input.command.trim()
        : null;

    const sanitizedRawInput =
      input.rawInput !== undefined ? sanitizePlainJson(input.rawInput) : undefined;

    const grantSnapshot = computeGrantSnapshot({
      toolName: input.toolName,
      category: input.category,
      targetPaths: cleanTargetPaths,
      ...(input.cwdPaths !== undefined ? { cwdPaths: input.cwdPaths } : {}),
      command: cleanCommand,
      ...(sanitizedRawInput !== undefined ? { rawInput: sanitizedRawInput } : {}),
    });

    const hasCustomGrantKey =
      typeof input.grantKey === 'string' && input.grantKey.trim().length > 0;
    const grantKey = hasCustomGrantKey ? input.grantKey! : grantSnapshot.grantKey;
    const persistedTargetPaths = grantSnapshot.persistedTargetPaths;

    if (input.bypassSessionCache !== true && this.hasSessionGrant(safeSessionId, grantKey)) {
      return Promise.resolve({
        requestId: null,
        decision: 'allow_session',
        expired: false,
        fromSessionCache: true,
        reason: 'Matched active session allow_session grant.',
        grantKey,
        grantCreated: false,
      });
    }

    if (input.signal?.aborted) {
      return Promise.resolve({
        requestId: null,
        decision: 'deny',
        expired: true,
        fromSessionCache: false,
        reason: extractAbortReason(input.signal),
      });
    }

    const requestId = EntityIdSchema.parse(input.requestId ?? this.idGenerator());
    const createdAt = this.now();

    const persistedRow = this.repository.create({
      id: requestId,
      runId: validRunId,
      sessionId: safeSessionId,
      processRunId: input.processRunId ?? null,
      workspaceId: input.workspaceId ?? null,
      channelId: input.channelId ?? null,
      subtaskId: input.subtaskId ?? null,
      agentId: input.agentId ?? null,
      adapterId: input.adapterId,
      toolName: input.toolName,
      category: input.category,
      description:
        input.description.trim().length > 0
          ? input.description.trim()
          : `Approve tool "${input.toolName}"`,
      targetPaths: persistedTargetPaths,
      command: cleanCommand,
      rawInput: wrapPersistedRawInput(grantKey, hasCustomGrantKey, sanitizedRawInput),
      status: 'pending',
      createdAt,
    });
    const persisted = unwrapPersistedPermissionRequest(persistedRow).request;

    return new Promise<ApprovalOutcome>((resolvePromise) => {
      let abortListener: (() => void) | undefined;

      const cleanupAbort = (): void => {
        if (input.signal !== undefined && abortListener !== undefined) {
          input.signal.removeEventListener('abort', abortListener);
          abortListener = undefined;
        }
      };

      const entry: PendingWaiterEntry = {
        request: persisted,
        grantKey,
        resolvePromise,
        cleanupAbort,
        ...(input.onEvent !== undefined ? { perRequestOnEvent: input.onEvent } : {}),
      };

      this.pending.set(requestId, entry);

      if (input.signal !== undefined) {
        abortListener = () => {
          this.expire(requestId, extractAbortReason(input.signal!));
        };
        input.signal.addEventListener('abort', abortListener, { once: true });
      }

      const requestedEvent = this.buildRequestedEvent(persisted);
      this.emitEvent(requestedEvent, input.onEvent);
      if (this.guardianReviewer !== undefined) {
        launchGuardianAutoReview({
          reviewer: this.guardianReviewer,
          req: {
            ...input,
            requestId,
            runId: validRunId,
            sessionId: safeSessionId,
            description: persisted.description,
            targetPaths: persistedTargetPaths,
            command: cleanCommand,
            rawInput: sanitizedRawInput,
          },
          hasPending: (id) => this.hasPending(id),
          inflightMap: this.guardianInflight,
          onCancel: (id) => this.cancelGuardian(() => true, id),
          onAllowOnce: (id, r) => this.resolve(id, 'allow_once', r),
        });
      }
    });
  }

  resolve(requestId: string, decision: PermissionDecision, reason?: string): BrokerResolveResult {
    const validDecision = PermissionDecisionSchema.parse(decision);
    if (!EntityIdSchema.safeParse(requestId).success) {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }
    this.cancelGuardian(() => true, requestId);

    const resolvedAt = this.now();
    const dbOutcome = this.repository.resolve(requestId, {
      decision: validDecision,
      resolutionReason: reason ?? null,
      resolvedAt,
    });

    if (dbOutcome.outcome === 'not_found') {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }
    if (dbOutcome.outcome === 'already_resolved') {
      return {
        status: 'already_resolved',
        outcome: 'already_resolved',
        request: unwrapPersistedPermissionRequest(dbOutcome.request).request,
      };
    }

    const {
      request: resolvedRequest,
      frozenGrantKey,
      corruptedEnvelope,
    } = unwrapPersistedPermissionRequest(dbOutcome.request);
    const waiter = this.pending.get(requestId);
    if (waiter !== undefined) {
      this.pending.delete(requestId);
      waiter.cleanupAbort();
    }

    let grantCreated = false;
    let resolvedGrantKey: string | undefined;
    if (validDecision === 'allow_session' && (waiter !== undefined || !corruptedEnvelope)) {
      const grantKey =
        waiter?.grantKey ??
        frozenGrantKey ??
        computeSessionGrantKey({
          toolName: resolvedRequest.toolName,
          category: resolvedRequest.category,
          targetPaths: resolvedRequest.targetPaths,
          command: resolvedRequest.command,
          ...(resolvedRequest.rawInput !== undefined ? { rawInput: resolvedRequest.rawInput } : {}),
        });
      grantCreated = !this.hasSessionGrant(resolvedRequest.sessionId, grantKey);
      resolvedGrantKey = grantKey;
      this.addSessionGrant(resolvedRequest.sessionId, grantKey);
    }

    const resolvedEvent = this.buildResolvedEvent({
      runId: resolvedRequest.runId,
      sessionId: resolvedRequest.sessionId,
      requestId: resolvedRequest.id,
      decision: validDecision,
      reason: resolvedRequest.resolutionReason,
      timestamp: resolvedRequest.resolvedAt ?? resolvedAt,
    });
    this.emitEvent(resolvedEvent, waiter?.perRequestOnEvent);

    if (waiter !== undefined) {
      waiter.resolvePromise({
        requestId: resolvedRequest.id,
        decision: validDecision,
        expired: false,
        fromSessionCache: false,
        ...(resolvedRequest.resolutionReason !== null
          ? { reason: resolvedRequest.resolutionReason }
          : {}),
        request: resolvedRequest,
        ...(resolvedGrantKey !== undefined ? { grantKey: resolvedGrantKey, grantCreated } : {}),
      });
    }

    return {
      status: 'resolved',
      outcome: 'resolved',
      request: resolvedRequest,
    };
  }

  expire(requestId: string, reason = 'Permission request expired.'): BrokerExpireResult {
    if (!EntityIdSchema.safeParse(requestId).success) {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }
    this.cancelGuardian(() => true, requestId);

    const resolvedAt = this.now();
    let dbOutcome: ReturnType<PermissionRequestsRepository['expire']> | null;
    try {
      dbOutcome = this.repository.expire(requestId, {
        resolutionReason: reason,
        resolvedAt,
      });
    } catch {
      dbOutcome = null;
    }

    if (dbOutcome !== null && dbOutcome.outcome === 'already_resolved') {
      const existingRequest = unwrapPersistedPermissionRequest(dbOutcome.request).request;
      const staleWaiter = this.pending.get(requestId);
      if (staleWaiter !== undefined) {
        this.pending.delete(requestId);
        staleWaiter.cleanupAbort();
        staleWaiter.resolvePromise({
          requestId,
          decision: existingRequest.decision ?? 'deny',
          expired: existingRequest.status === 'expired',
          fromSessionCache: false,
          ...(existingRequest.resolutionReason !== null
            ? { reason: existingRequest.resolutionReason }
            : {}),
          request: existingRequest,
        });
      }
      return {
        status: 'already_resolved',
        outcome: 'already_resolved',
        request: existingRequest,
      };
    }

    const waiter = this.pending.get(requestId);
    if (dbOutcome !== null && dbOutcome.outcome === 'not_found' && waiter === undefined) {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }

    if (waiter !== undefined) {
      this.pending.delete(requestId);
      waiter.cleanupAbort();
    }

    const targetReq =
      dbOutcome?.outcome === 'expired'
        ? unwrapPersistedPermissionRequest(dbOutcome.request).request
        : (waiter?.request ?? null);
    if (targetReq !== null) {
      const resolvedEvent = this.buildResolvedEvent({
        runId: targetReq.runId,
        sessionId: targetReq.sessionId,
        requestId: targetReq.id,
        decision: 'deny',
        reason,
        timestamp: targetReq.resolvedAt ?? resolvedAt,
      });
      this.emitEvent(resolvedEvent, waiter?.perRequestOnEvent);
    }

    if (waiter !== undefined) {
      waiter.resolvePromise({
        requestId,
        decision: 'deny',
        expired: true,
        fromSessionCache: false,
        reason,
        ...(targetReq !== null ? { request: targetReq } : {}),
      });
    }

    return {
      status: 'expired',
      outcome: 'expired',
      request: targetReq,
    };
  }

  expirePendingForRun(
    runId: string,
    reason = 'Run terminated before permission was resolved.',
  ): number {
    if (!EntityIdSchema.safeParse(runId).success) {
      return 0;
    }
    this.cancelGuardian((e) => e.runId === runId);

    const resolvedAt = this.now();
    let dbExpiredCount = 0;
    try {
      dbExpiredCount = this.repository.expirePendingForRun(runId, {
        resolutionReason: reason,
        resolvedAt,
      });
    } catch {
      // Closed-DB safe: still drain in-memory waiters below.
    }

    let inMemoryExpired = 0;
    for (const [reqId, waiter] of [...this.pending.entries()]) {
      if (waiter.request.runId !== runId) {
        continue;
      }
      this.pending.delete(reqId);
      waiter.cleanupAbort();
      inMemoryExpired += 1;

      const resolvedEvent = this.buildResolvedEvent({
        runId: waiter.request.runId,
        sessionId: waiter.request.sessionId,
        requestId: waiter.request.id,
        decision: 'deny',
        reason,
        timestamp: resolvedAt,
      });
      this.emitEvent(resolvedEvent, waiter.perRequestOnEvent);

      waiter.resolvePromise({
        requestId: waiter.request.id,
        decision: 'deny',
        expired: true,
        fromSessionCache: false,
        reason,
      });
    }

    return Math.max(dbExpiredCount, inMemoryExpired);
  }

  expireAllPending(reason = 'Daemon shutting down; expiring pending permission requests.'): number {
    this.cancelGuardian(() => true);
    const resolvedAt = this.now();
    const runIds = new Set<string>();
    for (const waiter of this.pending.values()) {
      runIds.add(waiter.request.runId);
    }

    let dbTotal = 0;
    try {
      const dbPending = this.repository.list({ status: 'pending' });
      for (const req of dbPending) {
        // Persistent plan-level HighRiskDiffFuse approvals have no live in-memory driver waiter
        // and must remain pending in Inbox across daemon restarts until signed off or denied.
        if (req.toolName === 'high_risk_diff_fuse' && !this.pending.has(req.id)) {
          continue;
        }
        runIds.add(req.runId);
      }
      for (const runId of runIds) {
        dbTotal += this.repository.expirePendingForRun(runId, {
          resolutionReason: reason,
          resolvedAt,
        });
      }
    } catch {
      // Closed-DB safe.
    }

    let inMemoryTotal = 0;
    for (const [reqId, waiter] of [...this.pending.entries()]) {
      this.pending.delete(reqId);
      waiter.cleanupAbort();
      inMemoryTotal += 1;

      const resolvedEvent = this.buildResolvedEvent({
        runId: waiter.request.runId,
        sessionId: waiter.request.sessionId,
        requestId: waiter.request.id,
        decision: 'deny',
        reason,
        timestamp: resolvedAt,
      });
      this.emitEvent(resolvedEvent, waiter.perRequestOnEvent);

      waiter.resolvePromise({
        requestId: waiter.request.id,
        decision: 'deny',
        expired: true,
        fromSessionCache: false,
        reason,
      });
    }

    return Math.max(dbTotal, inMemoryTotal);
  }

  clearSession(sessionId: string): void {
    this.sessionGrants.delete(sessionId);
  }

  disposeSession(
    sessionId: string,
    reason = 'Session disposed before permission was resolved.',
  ): number {
    this.sessionGrants.delete(sessionId);
    this.cancelGuardian((e) => e.sessionId === sessionId);

    let expiredCount = 0;
    const targetIds = new Set<string>();
    for (const [reqId, waiter] of this.pending.entries()) {
      if (waiter.request.sessionId === sessionId) {
        targetIds.add(reqId);
      }
    }
    try {
      const dbPending = this.repository.list({ status: 'pending', sessionId });
      for (const req of dbPending) {
        targetIds.add(req.id);
      }
    } catch {
      // Closed-DB safe.
    }

    for (const reqId of targetIds) {
      const res = this.expire(reqId, reason);
      if (res.status === 'expired') {
        expiredCount += 1;
      }
    }

    return expiredCount;
  }

  disposeAll(reason = 'PermissionBroker disposed.'): number {
    this.sessionGrants.clear();
    return this.expireAllPending(reason);
  }
}
