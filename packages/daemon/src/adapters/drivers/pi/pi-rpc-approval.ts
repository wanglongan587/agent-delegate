import type { CanonicalAgentEvent, PermissionDecision } from '@agent-delegate/contracts';
import { buildToolDescription } from '../_shared/driver-utils.js';
import {
  categorizeTool,
  createCanonicalEvent,
  evaluatePermissionPolicy,
  extractToolTargets,
  sanitizeNativeSessionId,
  type PermissionBroker,
  type PermissionPolicyContext,
} from '../core/index.js';
import type { PiUiResponsePayload } from './pi-rpc-process.js';
import { samePiSessionPath } from './pi-rpc-protocol.js';

export type PiRpcFailureKind = 'permission_denied' | 'ungated_tool_execution';

export interface PiRpcState {
  readonly sessionFile: string;
  readonly nativeSessionId: string;
  readonly modelId: string;
}

export interface PiRpcTrackedToolEntry {
  readonly toolName: string;
  readonly args: unknown;
  state: 'open' | 'ended';
  poisoned: boolean;
  uiId: string | null;
  requestId: string | null;
  allowWritten: boolean;
}

/** Validates a `get_state` response payload against the planned session and optional idle invariants. */
export function validatePiRpcStateData(
  data: Record<string, unknown>,
  plannedSessionPath: string,
  opts?: { readonly requireIdle?: boolean; readonly expectedNativeSessionId?: string },
):
  | { readonly ok: true; readonly state: PiRpcState }
  | { readonly ok: false; readonly message: string } {
  if (opts?.requireIdle === true) {
    if (data['isStreaming'] !== false) {
      return {
        ok: false,
        message: `Pi RPC get_state reported busy session (isStreaming=${String(data['isStreaming'])}).`,
      };
    }
    if (data['isCompacting'] !== false) {
      return {
        ok: false,
        message: `Pi RPC get_state reported busy session (isCompacting=${String(data['isCompacting'])}).`,
      };
    }
    const pending = data['pendingMessageCount'];
    if (typeof pending !== 'number' || !Number.isFinite(pending) || pending > 0) {
      return {
        ok: false,
        message: `Pi RPC get_state reported pending messages (${String(pending)}).`,
      };
    }
  }
  const sessionFile = data['sessionFile'];
  if (typeof sessionFile !== 'string' || !samePiSessionPath(sessionFile, plannedSessionPath)) {
    return {
      ok: false,
      message: `Pi RPC get_state.sessionFile does not match the planned session path (got ${String(sessionFile)}).`,
    };
  }
  const model = data['model'];
  const modelId =
    typeof model === 'object' && model !== null && !Array.isArray(model)
      ? (model as Record<string, unknown>)['id']
      : undefined;
  if (typeof modelId !== 'string' || modelId.length === 0) {
    return { ok: false, message: 'Pi RPC get_state reported no valid model.' };
  }
  const nativeSessionId = sanitizeNativeSessionId(data['sessionId']);
  if (nativeSessionId === null) {
    return { ok: false, message: 'Pi RPC get_state reported no usable sessionId.' };
  }
  if (
    opts?.expectedNativeSessionId !== undefined &&
    nativeSessionId !== opts.expectedNativeSessionId
  ) {
    return {
      ok: false,
      message: `Pi RPC get_state.sessionId mismatch (expected ${opts.expectedNativeSessionId}, got ${nativeSessionId}).`,
    };
  }
  return { ok: true, state: { sessionFile, nativeSessionId, modelId } };
}

export async function approvePiRpcToolCall(params: {
  readonly entry: PiRpcTrackedToolEntry;
  readonly uiId: string;
  readonly policyContext: PermissionPolicyContext;
  readonly broker: PermissionBroker;
  readonly runId: string;
  readonly sessionId: string;
  readonly processRunId: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly signal: AbortSignal;
  readonly liveRequests: Map<string, string>;
  readonly onBrokerRow: () => void;
  readonly emit: (ev: CanonicalAgentEvent) => void;
  readonly respond: (
    uiId: string,
    payload: PiUiResponsePayload,
  ) => Promise<'written' | 'duplicate' | 'closed' | 'failed'>;
  readonly isSettledOrTerminating: () => boolean;
  readonly onFatal: (message: string) => void;
  readonly onPermissionDenied: () => void;
}): Promise<void> {
  const { entry, uiId } = params;
  const toolName = entry.toolName;
  const category = categorizeTool(toolName);
  const targets = extractToolTargets(toolName, entry.args);
  const policy = evaluatePermissionPolicy({
    toolName,
    category,
    rawInput: entry.args,
    ...(targets.command !== undefined ? { command: targets.command } : {}),
    targetPaths: [...targets.targetPaths],
    context: params.policyContext,
  });

  if (policy.decision === 'allow') {
    const res = await params.respond(uiId, { confirmed: true });
    if (res === 'written') {
      entry.allowWritten = true;
    } else if (!params.isSettledOrTerminating()) {
      params.onFatal('Pi RPC transport closed while writing an approval response');
    }
    return;
  }
  if (policy.decision === 'deny') {
    await params.respond(uiId, { cancelled: true });
    return;
  }

  const description = `${buildToolDescription(toolName, targets)} (${policy.reason})`;
  params.onBrokerRow();
  const outcome = await params.broker.requestApproval({
    runId: params.runId,
    sessionId: params.sessionId,
    adapterId: 'pi',
    toolName,
    category: policy.category,
    description,
    targetPaths: [...targets.targetPaths],
    cwdPaths: [...targets.cwdPaths],
    ...(targets.command !== undefined ? { command: targets.command } : {}),
    rawInput: entry.args,
    processRunId: params.processRunId,
    workspaceId: params.workspaceId ?? null,
    channelId: params.channelId ?? null,
    subtaskId: params.subtaskId ?? null,
    agentId: params.agentId ?? null,
    signal: params.signal,
    onEvent: (ev) => {
      if (ev.type === 'permission_requested') {
        entry.requestId = ev.requestId;
        params.liveRequests.set(ev.requestId, uiId);
      } else if (ev.type === 'permission_resolved') {
        params.liveRequests.delete(ev.requestId);
      }
      params.emit(createCanonicalEvent(ev));
    },
  });
  if (outcome.requestId !== null) {
    params.liveRequests.delete(outcome.requestId);
  }

  const decision: PermissionDecision = outcome.decision;
  const allowed = !outcome.expired && (decision === 'allow_once' || decision === 'allow_session');
  if (allowed) {
    const res = await params.respond(uiId, { confirmed: true });
    if (res === 'written') {
      entry.allowWritten = true;
      return;
    }
    if (
      decision === 'allow_session' &&
      outcome.grantCreated === true &&
      outcome.grantKey !== undefined &&
      !outcome.fromSessionCache
    ) {
      params.broker.revokeSessionGrant(params.sessionId, outcome.grantKey);
    }
    if (!params.isSettledOrTerminating()) {
      params.onFatal('Pi RPC transport closed while delivering an approval response');
    }
    return;
  }

  await params.respond(uiId, { cancelled: true });
  if (!outcome.expired && decision === 'deny' && !params.isSettledOrTerminating()) {
    params.onPermissionDenied();
  }
}
