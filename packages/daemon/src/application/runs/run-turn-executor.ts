import {
  type CanonicalAgentEvent,
  type CreateDriverRunRequest,
  type DriverRunStatus,
  isTerminalDriverRunStatus,
} from '@agent-delegate/contracts';
import {
  collectDeltaText,
  extractPathsFromToolInput,
  isFileWritingTool,
} from '../../domain/runs/run-policy.js';
import { projectToolInputForEvent } from '../../domain/tools/tool-input-projector.js';
import type {
  DriverTurnHandle,
  DriverTurnResult,
  PermissionBrokerPort,
} from '../../ports/agent-driver.js';
import type { EventBusPort, McpSessionServerPort } from '../../ports/runtime.js';
import type { SessionOverlayPort } from '../../ports/workspace-vcs.js';
import { raceWithDeadline } from './run-cwd-and-skills.js';
import {
  type AfterWritableTurnContext,
  EVENT_DRAIN_GRACE_MS,
  type RunRecord,
  toCompletion,
} from './run-types.js';
import type { SessionLifecycleRegistry } from './session-lifecycle-registry.js';
import type { WorkspaceChangeNotifier } from './workspace-change-notifier.js';

interface RunEventConsumerCallbacks {
  readonly isDisposed: () => boolean;
  readonly eventBus: EventBusPort;
  readonly workspaceChanges: WorkspaceChangeNotifier;
  readonly onRecordTurnStarted: (record: RunRecord) => void;
  readonly onRecordUsageSnapshot: (
    record: RunRecord,
    inputTokens: number,
    outputTokens: number,
  ) => void;
  readonly onTransition: (record: RunRecord, next: DriverRunStatus) => void;
}

const DELTA_COALESCE_INTERVAL_MS = 40;
const DELTA_COALESCE_MAX_CHARS = 512;

type TextDeltaEvent = Extract<CanonicalAgentEvent, { type: 'text_delta' }>;
type ThinkingDeltaEvent = Extract<CanonicalAgentEvent, { type: 'thinking_delta' }>;
type CoalesceableDeltaEvent = TextDeltaEvent | ThinkingDeltaEvent;

export async function consumeRunEventStream(
  record: RunRecord,
  handle: DriverTurnHandle,
  abortController: AbortController,
  callbacks: RunEventConsumerCallbacks,
): Promise<void> {
  const coalesceState: {
    pendingDelta: CoalesceableDeltaEvent | null;
    flushTimer: ReturnType<typeof setTimeout> | null;
  } = { pendingDelta: null, flushTimer: null };

  const clearFlushTimer = (): void => {
    if (coalesceState.flushTimer !== null) {
      clearTimeout(coalesceState.flushTimer);
      coalesceState.flushTimer = null;
    }
  };

  const emitEvent = (ev: CanonicalAgentEvent): void => {
    if (callbacks.isDisposed()) {
      return;
    }
    record.events.push(ev);
    if (!record.suppressBusEvents) {
      callbacks.eventBus.publishCanonicalAgentEvent(ev, {
        workspace_id: record.workspaceId ?? undefined,
        channel_id: record.channelId ?? undefined,
      });
    }
    applyObservedRunEvent(record, ev, callbacks);
  };

  const flushPendingDelta = (allowRecordWhenDisposed = false): void => {
    clearFlushTimer();
    const ready = coalesceState.pendingDelta;
    if (ready === null) {
      return;
    }
    coalesceState.pendingDelta = null;
    if (callbacks.isDisposed()) {
      if (allowRecordWhenDisposed) {
        record.events.push(ready);
      }
      return;
    }
    emitEvent(ready);
  };

  record.flushPendingEvents = () => flushPendingDelta(true);

  try {
    for await (const rawEv of handle.events) {
      if (callbacks.isDisposed()) {
        break;
      }
      if (rawEv.type === 'text_delta' || rawEv.type === 'thinking_delta') {
        const cur = coalesceState.pendingDelta;
        if (
          cur !== null &&
          cur.type === 'text_delta' &&
          rawEv.type === 'text_delta' &&
          cur.runId === rawEv.runId &&
          cur.sessionId === rawEv.sessionId
        ) {
          coalesceState.pendingDelta = {
            ...cur,
            delta: cur.delta + rawEv.delta,
            timestamp: rawEv.timestamp,
          };
        } else if (
          cur !== null &&
          cur.type === 'thinking_delta' &&
          rawEv.type === 'thinking_delta' &&
          cur.runId === rawEv.runId &&
          cur.sessionId === rawEv.sessionId
        ) {
          coalesceState.pendingDelta = {
            ...cur,
            delta: cur.delta + rawEv.delta,
            timestamp: rawEv.timestamp,
          };
        } else {
          flushPendingDelta();
          coalesceState.pendingDelta = rawEv;
        }
        if (coalesceState.pendingDelta.delta.length >= DELTA_COALESCE_MAX_CHARS) {
          flushPendingDelta();
        } else if (coalesceState.flushTimer === null) {
          coalesceState.flushTimer = setTimeout(() => {
            try {
              flushPendingDelta();
            } catch {
              // Event bus may close during daemon teardown.
            }
          }, DELTA_COALESCE_INTERVAL_MS);
          if (typeof (coalesceState.flushTimer as { unref?: () => void }).unref === 'function') {
            (coalesceState.flushTimer as { unref: () => void }).unref();
          }
        }
        continue;
      }

      flushPendingDelta();
      let ev: CanonicalAgentEvent = rawEv;
      if (
        (rawEv.type === 'tool_call_started' || rawEv.type === 'tool_call_updated') &&
        rawEv.input !== undefined
      ) {
        const projected = projectToolInputForEvent(rawEv.toolName ?? 'tool', rawEv.input);
        ev = {
          ...rawEv,
          input: projected.input,
          ...(projected.inputTruncated === true || rawEv.inputTruncated === true
            ? { inputTruncated: true }
            : {}),
        };
      }
      emitEvent(ev);
    }
  } catch (err) {
    if (!abortController.signal.aborted) {
      record.error = record.error ?? (err instanceof Error ? err.message : String(err));
    }
  } finally {
    flushPendingDelta(true);
    record.flushPendingEvents = undefined;
  }
}

function applyObservedRunEvent(
  record: RunRecord,
  ev: CanonicalAgentEvent,
  callbacks: RunEventConsumerCallbacks,
): void {
  switch (ev.type) {
    case 'turn_started':
      if (
        ev.nativeSessionId !== undefined &&
        ev.nativeSessionId.length > 0 &&
        record.nativeSessionId === null
      ) {
        record.nativeSessionId = ev.nativeSessionId;
      }
      callbacks.onRecordTurnStarted(record);
      if (record.status === 'starting') {
        callbacks.onTransition(record, 'running');
      }
      break;
    case 'usage_updated':
      callbacks.onRecordUsageSnapshot(record, ev.inputTokens, ev.outputTokens);
      break;
    case 'tool_call_started': {
      const extractedPaths = extractPathsFromToolInput(ev.input);
      record.toolInputsByCallId.set(ev.toolCallId, {
        toolName: ev.toolName,
        paths: extractedPaths,
      });
      if (
        ev.category === 'read' ||
        ev.category === 'search' ||
        ev.category === 'edit' ||
        isFileWritingTool(ev.category, ev.toolName)
      ) {
        callbacks.workspaceChanges.recordReferencedPaths(record, extractedPaths);
      }
      break;
    }
    case 'tool_call_updated': {
      if (ev.input !== undefined) {
        const extractedPaths = extractPathsFromToolInput(ev.input);
        const prev = record.toolInputsByCallId.get(ev.toolCallId);
        const toolName = ev.toolName ?? prev?.toolName ?? 'tool';
        const mergedPaths = Array.from(new Set([...(prev?.paths ?? []), ...extractedPaths]));
        record.toolInputsByCallId.set(ev.toolCallId, { toolName, paths: mergedPaths });
        if (
          ev.category === 'read' ||
          ev.category === 'search' ||
          ev.category === 'edit' ||
          isFileWritingTool(ev.category, toolName)
        ) {
          callbacks.workspaceChanges.recordReferencedPaths(record, extractedPaths);
        }
      }
      break;
    }
    case 'tool_call_finished': {
      const tracked = record.toolInputsByCallId.get(ev.toolCallId);
      record.toolInputsByCallId.delete(ev.toolCallId);
      const effectiveToolName = ev.toolName ?? tracked?.toolName ?? null;
      if (
        tracked &&
        (ev.category === 'read' ||
          ev.category === 'search' ||
          ev.category === 'edit' ||
          isFileWritingTool(ev.category, effectiveToolName ?? undefined))
      ) {
        callbacks.workspaceChanges.recordReferencedPaths(record, tracked.paths);
      }
      if (!ev.isError && isFileWritingTool(ev.category, effectiveToolName ?? undefined)) {
        record.hasEditTools = true;
        record.hasUnflushedEditTools = true;
        callbacks.workspaceChanges.scheduleFilesChanged(
          record,
          effectiveToolName,
          tracked?.paths ?? [],
        );
      }
      break;
    }
    case 'turn_completed':
    case 'turn_failed':
      callbacks.onRecordTurnStarted(record);
      break;
    case 'permission_requested':
      if (record.status === 'running' || record.status === 'starting') {
        callbacks.onTransition(record, 'awaiting_permission');
      }
      break;
    case 'permission_resolved':
      if (ev.decision === 'deny') {
        record.permissionDenied = true;
      }
      if (record.status === 'awaiting_permission') {
        callbacks.onTransition(record, 'running');
      }
      break;
    default:
      break;
  }
}

export async function awaitAndVerifyTurnResult(params: {
  readonly record: RunRecord;
  readonly handle: DriverTurnHandle;
  readonly baselineRef: { current: unknown };
  readonly effectiveCwd: string | undefined;
  readonly req: CreateDriverRunRequest;
  readonly eventsDrained: Promise<void>;
  readonly allowWholeWorkspace: boolean;
  readonly readonlyPaths: readonly string[];
  readonly skipNestedGitScan: boolean;
  readonly mounter: SessionOverlayPort;
  readonly onAfterWritableTurn:
    ((context: AfterWritableTurnContext) => Promise<void> | void) | undefined;
  readonly finalizeWithCleanup: (
    record: RunRecord,
    status: DriverRunStatus,
    error: string | null,
    result?: DriverTurnResult,
  ) => Promise<void>;
}): Promise<void> {
  const { record, handle, baselineRef, effectiveCwd, req } = params;
  let verifiedChangedPaths: readonly string[] | null = null;

  const capturePostTurnSnapshotIfNeeded = async (
    status: DriverRunStatus,
    changedPaths: readonly string[] | null,
  ): Promise<void> => {
    if (
      record.writableTurnContext === null ||
      params.onAfterWritableTurn === undefined ||
      !record.beforeWritableTurnCompleted
    ) {
      return;
    }
    let effectiveChanged = changedPaths;
    if (effectiveChanged === null && baselineRef.current !== null && effectiveCwd !== undefined) {
      try {
        const verification = await params.mounter.verifyAllowPaths(
          effectiveCwd,
          baselineRef.current,
          [],
          { allowWholeWorkspace: true, skipNestedGitScan: true },
        );
        effectiveChanged = verification.changedPaths;
      } catch {
        effectiveChanged = [];
      }
    }
    try {
      await params.onAfterWritableTurn({
        ...record.writableTurnContext,
        changedPaths: effectiveChanged ?? [],
        status,
      });
    } catch {
      // Best-effort post-turn snapshot capture.
    }
  };

  const finish = async (
    status: DriverRunStatus,
    error: string | null,
    res?: DriverTurnResult,
    changedPaths: readonly string[] | null = verifiedChangedPaths,
  ): Promise<void> => {
    await capturePostTurnSnapshotIfNeeded(status, changedPaths);
    await params.finalizeWithCleanup(record, status, error, res);
  };

  try {
    let result: DriverTurnResult;
    try {
      result = await handle.result;
    } catch (err) {
      await finish('failed', err instanceof Error ? err.message : String(err));
      return;
    }

    await raceWithDeadline(params.eventsDrained, EVENT_DRAIN_GRACE_MS);

    record.executionMode = result.executionMode ?? null;
    record.executionDiagnostic = result.executionDiagnostic ?? null;
    if (result.policyFailureKind !== undefined) {
      record.policyFailureKind = result.policyFailureKind;
    }
    const baseline = baselineRef.current;

    const driverReportedOutOfScope = result.outOfScopePaths ?? [];
    if (driverReportedOutOfScope.length > 0) {
      record.policyFailureKind = 'allow_paths_violation';
      await finish(
        'failed',
        `Out-of-scope edits detected: ${driverReportedOutOfScope.join(', ')}`,
        result,
      );
      return;
    }

    if (result.allowPathsVerified === true && params.readonlyPaths.length === 0) {
      verifiedChangedPaths = result.verifiedChangedPaths ?? [];
    } else if (
      baseline !== null &&
      effectiveCwd !== undefined &&
      result.status === 'completed' &&
      record.status !== 'aborted' &&
      record.status !== 'timed_out'
    ) {
      try {
        const verification = await params.mounter.verifyAllowPaths(
          effectiveCwd,
          baseline,
          req.allowPaths ?? [],
          {
            readOnly: req.readOnly === true || req.disableAllTools === true,
            allowWholeWorkspace:
              params.allowWholeWorkspace && req.readOnly !== true && req.disableAllTools !== true,
            ...(params.readonlyPaths.length > 0 ? { readonlyPaths: params.readonlyPaths } : {}),
            skipNestedGitScan: params.skipNestedGitScan,
          },
        );
        verifiedChangedPaths = verification.changedPaths;
        if (!verification.ok && verification.outOfScopePaths.length > 0) {
          record.policyFailureKind = 'allow_paths_violation';
          await finish(
            'failed',
            `Out-of-scope edits detected: ${verification.outOfScopePaths.join(', ')}`,
            result,
          );
          return;
        }
      } catch (err) {
        record.policyFailureKind = 'allow_paths_violation';
        await finish(
          'failed',
          `allow_paths verification failed: ${err instanceof Error ? err.message : String(err)}`,
          result,
        );
        return;
      }
    }

    record.nativeSessionId = result.nativeSessionId;
    record.processRunId = result.processRunId;
    record.logPath = result.logPath;
    record.stderrPath = result.stderrPath;

    if (record.timedOut) {
      await finish('timed_out', `Driver run timed out after ${String(req.timeoutMs)}ms.`, result);
      return;
    }
    if (record.abortRequested) {
      await finish('aborted', result.errorMessage ?? 'Run aborted.', result);
      return;
    }
    if (record.permissionDenied && result.status === 'completed') {
      record.policyFailureKind = 'permission_denied';
      await finish('failed', 'Permission denied for this run.', result);
      return;
    }

    switch (result.status) {
      case 'completed':
        await finish('completed', null, result);
        break;
      case 'failed':
        await finish('failed', result.errorMessage ?? 'Driver reported a failed turn.', result);
        break;
      case 'aborted':
        await finish('aborted', result.errorMessage ?? null, result);
        break;
      case 'timed_out':
        await finish('timed_out', result.errorMessage ?? 'Run timed out.', result);
        break;
      default:
        await finish(
          'failed',
          result.errorMessage ?? 'Driver returned an unknown terminal status.',
          result,
        );
        break;
    }
  } finally {
    record.releaseSessionGate();
  }
}

export function publishRunStatusEvent(
  eventBus: EventBusPort,
  record: RunRecord,
  status: DriverRunStatus,
): void {
  if (record.suppressBusEvents) {
    return;
  }
  const payload: Record<string, unknown> = {
    runId: record.runId,
    sessionId: record.sessionId,
    adapterId: record.adapterId,
    status,
    ...(record.error !== null ? { error: record.error } : {}),
  };
  try {
    eventBus.publish({
      event_type: `run.${status}`,
      run_id: record.runId,
      workspace_id: record.workspaceId ?? undefined,
      channel_id: record.channelId ?? undefined,
      payload,
    });
  } catch {
    // Bus closed during shutdown.
  }
}

export function finalizeRunRecord(params: {
  readonly record: RunRecord;
  readonly status: DriverRunStatus;
  readonly error: string | null;
  readonly result?: DriverTurnResult;
  readonly now: () => string;
  readonly keepCompletedSessions: boolean;
  readonly sessions: SessionLifecycleRegistry;
  readonly workspaceChanges: WorkspaceChangeNotifier;
  readonly eventBus: EventBusPort;
  readonly mcpServer: McpSessionServerPort;
  readonly permissionBroker: PermissionBrokerPort;
  readonly onRecordUsageSnapshot: (
    record: RunRecord,
    inputTokens: number,
    outputTokens: number,
  ) => void;
}): void {
  const { record, status, error, result } = params;
  record.releaseSessionGate();
  if (isTerminalDriverRunStatus(record.status)) {
    return;
  }
  params.sessions.unregisterLiveProcess(record.runId, record.adapterId);
  if (record.timeoutTimer !== null) {
    clearTimeout(record.timeoutTimer);
    record.timeoutTimer = null;
  }
  if (result !== undefined) {
    record.nativeSessionId = result.nativeSessionId ?? record.nativeSessionId;
    record.processRunId = result.processRunId;
    record.logPath = result.logPath;
    record.stderrPath = result.stderrPath;
    if (result.usage !== undefined) {
      params.onRecordUsageSnapshot(record, result.usage.inputTokens, result.usage.outputTokens);
    }
  }
  record.flushPendingEvents?.();
  const deltaText = collectDeltaText(record.events);
  record.text = result !== undefined && result.text.length > 0 ? result.text : deltaText;
  if (status === 'completed') {
    record.failureReason = null;
  } else if (status === 'aborted') {
    record.failureReason = 'aborted';
  } else {
    const failedEv = [...record.events].reverse().find((ev) => ev.type === 'turn_failed');
    record.failureReason =
      result?.failureReason ?? (failedEv?.type === 'turn_failed' ? failedEv.reason : 'error');
    if (record.permissionDenied && status === 'failed' && record.policyFailureKind === null) {
      record.policyFailureKind = 'permission_denied';
    }
  }
  record.status = status;
  record.error = error;
  record.finishedAt = params.now();
  record.handle = null;
  if (record.hasUnflushedEditTools && record.workspaceId !== null) {
    params.workspaceChanges.flushFilesChanged(record.workspaceId, record);
  }
  params.workspaceChanges.scheduleReferencedPathsGc(record);
  publishRunStatusEvent(params.eventBus, record, status);

  const keepSession = params.keepCompletedSessions && status === 'completed';
  if (!keepSession && !params.sessions.isSessionOwnedByAnotherRun(record)) {
    try {
      params.mcpServer.revokeSession(record.sessionId);
    } catch {
      // Session may already be revoked by the driver.
    }
    params.sessions.sessionTokens.delete(record.sessionId);
  }
  try {
    params.permissionBroker.expirePendingForRun(record.runId);
  } catch {
    // Closed-DB safe in broker.
  }
  record.resolveCompletion(toCompletion(record));
}
