import {
  type AdapterId,
  AdapterIdSchema,
  type CanonicalAgentEvent,
  CanonicalAgentEventSchema,
  type DriverRunDetailResponse,
  DriverRunDetailResponseSchema,
  type DriverRunStatus,
  type EventEnvelope,
  type ProcessRunRecord,
  SafeSessionIdSchema,
} from '@agent-delegate/contracts';
import { INTERRUPTED_RUN_ERROR_MESSAGE } from './run-policy.js';

const RUN_STATUS_EVENT_TYPES = [
  'run.starting',
  'run.running',
  'run.awaiting_permission',
  'run.completed',
  'run.failed',
  'run.aborted',
  'run.timed_out',
  'run.stopped',
] as const;

const RUN_STATUS_EVENT_TYPE_SET: ReadonlySet<string> = new Set<string>(RUN_STATUS_EVENT_TYPES);

const TERMINAL_RUN_EVENT_STATUS: Readonly<Record<string, DriverRunStatus>> = {
  'run.completed': 'completed',
  'run.failed': 'failed',
  'run.aborted': 'aborted',
  'run.timed_out': 'timed_out',
  'run.stopped': 'stopped',
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function selectMostRecentProcessRun(
  rows: readonly (ProcessRunRecord | null)[],
): ProcessRunRecord | null {
  let best: ProcessRunRecord | null = null;
  for (const row of rows) {
    if (row !== null && (best === null || row.startedAt > best.startedAt)) {
      best = row;
    }
  }
  return best;
}

export function reconstructRecoveredRunDetailFromHistory(input: {
  readonly runId: string;
  readonly envelopes: readonly EventEnvelope[];
  readonly linkedProcess: ProcessRunRecord | null;
  readonly nowIso: string;
}): DriverRunDetailResponse | null {
  let sessionId: string | null = null;
  let adapterId: AdapterId | null = null;
  let startedAt: string | null = null;
  let terminalStatus: DriverRunStatus | null = null;
  let terminalError: string | null = null;
  let terminalAt: string | null = null;
  let nativeSessionId: string | null = null;
  let earliestAgentEventAt: string | null = null;
  const events: CanonicalAgentEvent[] = [];

  for (const envelope of input.envelopes) {
    const payload = isPlainRecord(envelope.payload) ? envelope.payload : null;
    if (RUN_STATUS_EVENT_TYPE_SET.has(envelope.event_type)) {
      if (sessionId === null && payload !== null) {
        const parsedSession = SafeSessionIdSchema.safeParse(payload['sessionId']);
        if (parsedSession.success) {
          sessionId = parsedSession.data;
        }
      }
      if (adapterId === null && payload !== null) {
        const parsedAdapter = AdapterIdSchema.safeParse(payload['adapterId']);
        if (parsedAdapter.success) {
          adapterId = parsedAdapter.data;
        }
      }
      startedAt = startedAt ?? envelope.created_at;
      const terminal = TERMINAL_RUN_EVENT_STATUS[envelope.event_type];
      if (terminal !== undefined) {
        terminalStatus = terminal;
        terminalAt = envelope.created_at;
        terminalError =
          payload !== null && typeof payload['error'] === 'string' ? payload['error'] : null;
      }
      continue;
    }
    if (!envelope.event_type.startsWith('agent.')) {
      continue;
    }
    const parsedEvent = CanonicalAgentEventSchema.safeParse(envelope.payload);
    if (!parsedEvent.success || parsedEvent.data.runId !== input.runId) {
      continue;
    }
    const event = parsedEvent.data;
    events.push(event);
    earliestAgentEventAt = earliestAgentEventAt ?? envelope.created_at;
    if (sessionId === null) {
      sessionId = event.sessionId;
    }
    if (adapterId === null && event.type === 'turn_started') {
      adapterId = event.adapterId;
    }
    if (
      nativeSessionId === null &&
      'nativeSessionId' in event &&
      typeof event.nativeSessionId === 'string'
    ) {
      nativeSessionId = event.nativeSessionId;
    }
  }

  if (sessionId === null || adapterId === null) {
    return null;
  }

  const linkedProcess = input.linkedProcess;
  let status: DriverRunStatus;
  let error: string | null;
  let finishedAt: string;
  if (terminalStatus !== null) {
    status = terminalStatus;
    error = terminalError;
    finishedAt = terminalAt ?? startedAt ?? input.nowIso;
  } else {
    status = linkedProcess?.status === 'stopped' ? 'aborted' : 'failed';
    error = INTERRUPTED_RUN_ERROR_MESSAGE;
    finishedAt = input.nowIso;
  }

  const candidate = {
    runId: input.runId,
    sessionId,
    adapterId,
    status,
    nativeSessionId,
    processRunId: linkedProcess?.id ?? null,
    logPath: linkedProcess?.logPath ?? null,
    stderrPath: linkedProcess?.stderrPath ?? null,
    events,
    startedAt: startedAt ?? earliestAgentEventAt ?? linkedProcess?.startedAt ?? finishedAt,
    finishedAt,
    error,
  };
  const parsedDetail = DriverRunDetailResponseSchema.safeParse(candidate);
  return parsedDetail.success ? parsedDetail.data : null;
}
