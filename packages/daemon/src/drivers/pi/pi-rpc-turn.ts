import type { CanonicalAgentEvent, PermissionDecision } from '@agent-delegate/contracts';
import type { StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';
import { buildToolDescription, toRawLogPointer } from '../_shared/driver-utils.js';
import {
  categorizeTool,
  createCanonicalEvent,
  evaluatePermissionPolicy,
  extractToolTargets,
  sanitizeNativeSessionId,
  type PermissionBroker,
  type PermissionPolicyContext,
} from '../core/index.js';
import {
  PiRpcClosedError,
  PiRpcCommandTimeoutError,
  type PiRpcExit,
  type PiRpcProcess,
  type PiRpcRecordSink,
  type PiRpcResponse,
  type PiUiResponsePayload,
} from './pi-rpc-process.js';
import { classifyUiRequest, samePiSessionPath } from './pi-rpc-protocol.js';
import { PiStreamParser } from './pi-stream-parser.js';

export interface PiRpcTimeouts {
  readonly handshakeMs: number;
  readonly commandMs: number;
  readonly abortWaitMs: number;
  readonly exitWaitMs: number;
  readonly graceMs: number;
}

export const DEFAULT_PI_RPC_TIMEOUTS: PiRpcTimeouts = {
  handshakeMs: 10_000,
  commandMs: 10_000,
  abortWaitMs: 1_000,
  exitWaitMs: 1_000,
  graceMs: 3_000,
};

export const PI_AMBIGUOUS_TOOL_CALL_ID_MESSAGE = 'ambiguous duplicate toolCallId';

export type PiRpcFailureKind = 'permission_denied' | 'ungated_tool_execution';

export type PiRpcTurnOutcome =
  | { readonly kind: 'settled'; readonly aborted: boolean }
  | { readonly kind: 'handled' }
  | { readonly kind: 'prompt_rejected'; readonly message: string }
  | {
      readonly kind: 'terminated';
      readonly cause: 'user' | 'timeout' | 'fatal' | 'permission_denied';
      readonly message: string;
      readonly policyFailureKind?: PiRpcFailureKind;
    }
  | { readonly kind: 'closed'; readonly exit: PiRpcExit | null; readonly message: string }
  | { readonly kind: 'handshake_failed'; readonly message: string };

export interface PiRpcState {
  readonly sessionFile: string;
  readonly nativeSessionId: string;
  readonly modelId: string;
}

export interface PiRpcTurnOptions {
  readonly process: PiRpcProcess;
  readonly broker: PermissionBroker;
  readonly runId: string;
  readonly sessionId: string;
  readonly processRunId: string | null;
  readonly policyContext: PermissionPolicyContext;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly plannedSessionPath: string;
  readonly timeouts?: Partial<PiRpcTimeouts>;
  /** Canonical event sink (the driver's queue). */
  readonly emit: (event: CanonicalAgentEvent) => void;
  readonly now?: () => string;
}

interface ToolEntry {
  readonly toolName: string;
  readonly args: unknown;
  state: 'open' | 'ended';
  poisoned: boolean;
  uiId: string | null;
  requestId: string | null;
  allowWritten: boolean;
}

interface UiEntry {
  readonly toolCallId: string | null;
  status: 'open' | 'answered';
}

export interface PiRpcTurnStats {
  unknownRecords: number;
  ignoredSettled: number;
  duplicateSettled: number;
  lateRecords: number;
  duplicateUiRequests: number;
  brokerRows: number;
  cancelledUi: number;
  confirmedUi: number;
}

const KNOWN_NON_CRITICAL = new Set([
  'agent_start',
  'turn_start',
  'message_start',
  'message_end',
  'queue_update',
  'compaction_start',
  'compaction_end',
  'auto_retry_start',
  'auto_retry_end',
  'extension_error',
  'session',
  'tool_execution_update',
]);
const PARSER_FORWARDED = new Set(['message_update', 'turn_end', 'agent_end', 'tool_execution_update', 'session']);

function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve('timeout');
      },
    );
  });
}

/**
 * One turn of Pi RPC protocol state: owns a FRESH parser, tool table, UI table and abort state.
 * It is the sole sink of its `PiRpcProcess` while the turn is active.
 */
export class PiRpcTurnRuntime implements PiRpcRecordSink {
  readonly parser = new PiStreamParser();
  readonly stats: PiRpcTurnStats = {
    unknownRecords: 0,
    ignoredSettled: 0,
    duplicateSettled: 0,
    lateRecords: 0,
    duplicateUiRequests: 0,
    brokerRows: 0,
    cancelledUi: 0,
    confirmedUi: 0,
  };
  readonly outcome: Promise<PiRpcTurnOutcome>;

  private readonly timeouts: PiRpcTimeouts;
  private readonly tools = new Map<string, ToolEntry>();
  private readonly ui = new Map<string, UiEntry>();
  private readonly liveRequests = new Map<string, string>();
  private readonly writeTasks = new Set<Promise<unknown>>();
  private readonly approvalTasks = new Set<Promise<unknown>>();
  private readonly turnAbort = new AbortController();
  private resolveOutcome!: (o: PiRpcTurnOutcome) => void;
  private outcomeResolved = false;
  private terminalRequest:
    | {
        cause: 'user' | 'timeout' | 'fatal' | 'permission_denied';
        message: string;
        policyFailureKind?: PiRpcFailureKind;
      }
    | null = null;
  private terminationPromise: Promise<void> | null = null;
  private promptWritten = false;
  private promptAccepted = false;
  private settledSeen = false;
  private settledAborted = false;
  private state: PiRpcState | null = null;
  private detachedForPool = false;
  private lastPolicyContext: PermissionPolicyContext;

  constructor(private readonly opts: PiRpcTurnOptions) {
    this.timeouts = { ...DEFAULT_PI_RPC_TIMEOUTS, ...(opts.timeouts ?? {}) };
    this.lastPolicyContext = opts.policyContext;
    this.outcome = new Promise<PiRpcTurnOutcome>((resolve) => {
      this.resolveOutcome = resolve;
    });
    this.outcome.catch(() => {});
    opts.process.setSink(this);
  }

  get nativeState(): PiRpcState | null {
    return this.state;
  }

  get wasPromptWritten(): boolean {
    return this.promptWritten;
  }

  get abortCause(): 'user' | 'timeout' | 'fatal' | 'permission_denied' | null {
    return this.terminalRequest?.cause ?? null;
  }

  get isTerminating(): boolean {
    return this.terminalRequest !== null;
  }

  seedVerifiedState(state: PiRpcState): void {
    this.state = state;
  }

  async waitForTurnTasks(): Promise<void> {
    await Promise.allSettled([...this.approvalTasks, ...this.writeTasks]);
  }

  /**
   * Detaches this turn from a persistent `PiRpcProcess` being returned to the warm pool.
   * Once detached, late `abort()` / `finalize()` calls on this turn become no-ops so they can
   * never close stdin or stop a process subsequently reused by Turn N+1.
   */
  detachForPool(): void {
    if (this.detachedForPool) {
      return;
    }
    this.detachedForPool = true;
    for (const ui of this.ui.values()) {
      ui.status = 'answered';
    }
    this.liveRequests.clear();
    this.opts.broker.expirePendingForRun(this.opts.runId, 'Turn finished before permission was resolved.');
    if (this.opts.process.currentSink === this) {
      this.opts.process.setSink(null);
    }
  }

  isPermissionRequestLive(requestId: string): boolean {
    if (this.detachedForPool) {
      return false;
    }
    const uiId = this.liveRequests.get(requestId);
    if (uiId === undefined || this.opts.process.closed || this.terminalRequest !== null || this.outcomeResolved) {
      return false;
    }
    const ui = this.ui.get(uiId);
    return ui !== undefined && ui.status === 'open' && !this.opts.process.hasResponded(uiId);
  }

  // ------------------------------------------------------------------ handshake / prompt

  async handshake(): Promise<{ readonly ok: true; readonly state: PiRpcState } | { readonly ok: false; readonly message: string }> {
    const p = this.opts.process;
    const run = async (): Promise<{ ok: true; state: PiRpcState } | { ok: false; message: string }> => {
      const statePromise = p.sendCommand('get_state', {}, this.timeouts.handshakeMs);
      statePromise.catch(() => {});
      await p.waitForReady();
      if (!p.readySeen) {
        return { ok: false, message: 'Pi RPC process exited before the approval hook reported ready.' };
      }
      let res: PiRpcResponse;
      try {
        res = await statePromise;
      } catch (err) {
        return { ok: false, message: `Pi RPC get_state failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (!res.success || res.data === undefined) {
        return { ok: false, message: `Pi RPC get_state was rejected: ${res.error ?? 'no data'}` };
      }
      return validatePiRpcStateData(res.data, this.opts.plannedSessionPath);
    };
    const raced = await raceTimeout(run(), this.timeouts.handshakeMs);
    let result: { ok: true; state: PiRpcState } | { ok: false; message: string };
    if (raced === 'timeout') {
      result = { ok: false, message: `Pi RPC handshake timed out after ${this.timeouts.handshakeMs}ms (ready/get_state).` };
    } else {
      result = raced;
    }
    if (result.ok) {
      this.state = result.state;
      return result;
    }
    if (!this.outcomeResolved && this.terminalRequest === null) {
      // No prompt was written: tear down without clear_queue/abort commands.
      void this.beginTermination({ cause: 'fatal', message: result.message }, { handshakeFailed: true });
    }
    return result;
  }

  /** Writes the user prompt. Resolution flows through `outcome`. */
  submitPrompt(prompt: string): void {
    if (this.promptWritten || this.outcomeResolved || this.terminalRequest !== null) {
      return;
    }
    this.promptWritten = true;
    void (async () => {
      let res: PiRpcResponse;
      try {
        res = await this.opts.process.sendCommand('prompt', { message: prompt }, this.timeouts.commandMs);
      } catch (err) {
        if (this.outcomeResolved || this.terminalRequest !== null) {
          return;
        }
        if (err instanceof PiRpcClosedError) {
          // `onClosed` reports the closure outcome.
          return;
        }
        const message =
          err instanceof PiRpcCommandTimeoutError
            ? `Pi RPC prompt received no response within ${this.timeouts.commandMs}ms.`
            : `Pi RPC prompt failed: ${err instanceof Error ? err.message : String(err)}`;
        this.fatal(message);
        return;
      }
      if (this.outcomeResolved || this.terminalRequest !== null) {
        return;
      }
      this.handlePromptResponse(res);
    })();
  }

  private handlePromptResponse(res: PiRpcResponse): void {
    if (!res.success) {
      this.settle({ kind: 'prompt_rejected', message: res.error ?? 'Pi rejected the prompt.' });
      return;
    }
    const disposition = res.data?.['disposition'];
    if (disposition === 'started') {
      this.promptAccepted = true;
      if (this.settledSeen) {
        this.settle({ kind: 'settled', aborted: this.settledAborted });
      }
      return;
    }
    if (disposition === 'handled') {
      this.settle({ kind: 'handled' });
      return;
    }
    if (disposition === 'queued') {
      this.fatal('unexpectedly queued prompt on idle RPC session');
      return;
    }
    this.fatal('malformed prompt response (unknown disposition)');
  }

  // ------------------------------------------------------------------ sink

  onMalformed(frame: StdoutLineFrame): void {
    if (this.detachedForPool) {
      return;
    }
    if (this.outcomeResolved && this.terminalRequest === null) {
      this.stats.lateRecords += 1;
      return;
    }
    if (this.terminalRequest !== null) {
      return;
    }
    this.fatal(`malformed RPC record on stdout: ${frame.line.slice(0, 80)}`);
  }

  onParseError(_record: Record<string, unknown>): void {
    if (this.detachedForPool || this.terminalRequest !== null || this.outcomeResolved) {
      return;
    }
    this.fatal('Pi RPC reported a command parse error (daemon wrote an invalid frame)');
  }

  onClosed(exit: PiRpcExit): void {
    // Closure invalidates every UI id and settles every waiter immediately.
    for (const ui of this.ui.values()) {
      ui.status = 'answered';
    }
    this.liveRequests.clear();
    this.opts.broker.expirePendingForRun(this.opts.runId, 'Pi RPC transport closed before permission was resolved.');
    if (this.detachedForPool || this.outcomeResolved || this.terminalRequest !== null) {
      return;
    }
    const message =
      exit.reason === 'write_failed'
        ? 'Pi RPC transport closed (stdin write failed).'
        : `Pi RPC process exited unexpectedly (exit=${String(exit.exitCode)}, signal=${String(exit.signal)}).`;
    this.settle({ kind: 'closed', exit, message });
  }

  onRecord(record: Record<string, unknown>, frame: StdoutLineFrame): void {
    if (this.detachedForPool) {
      return;
    }
    const type = record['type'];
    if (typeof type !== 'string') {
      if (!this.outcomeResolved && this.terminalRequest === null) {
        this.fatal('RPC record without a string type');
      }
      return;
    }
    if (type === 'extension_ui_request') {
      this.handleUiRequest(record);
      return;
    }
    if (this.outcomeResolved && this.terminalRequest === null) {
      if (type === 'agent_settled') {
        this.stats.duplicateSettled += 1;
      } else {
        this.stats.lateRecords += 1;
      }
      return;
    }
    if (this.terminalRequest !== null) {
      // Teardown in progress: nothing is ACTED upon, but result/stream facts (e.g. the error end of
      // the call that was just denied) are still recorded so the event stream stays truthful.
      if (type === 'tool_execution_end' || PARSER_FORWARDED.has(type)) {
        this.forwardToParser(record, frame);
      }
      return;
    }
    switch (type) {
      case 'tool_execution_start':
        this.handleToolStart(record, frame);
        return;
      case 'tool_execution_end':
        this.handleToolEnd(record, frame);
        return;
      case 'agent_settled':
        this.handleSettled(record);
        return;
      default:
        break;
    }
    if (PARSER_FORWARDED.has(type)) {
      this.forwardToParser(record, frame);
      return;
    }
    if (!KNOWN_NON_CRITICAL.has(type)) {
      this.stats.unknownRecords += 1;
    }
  }

  private forwardToParser(record: Record<string, unknown>, frame: StdoutLineFrame): void {
    const events = this.parser.ingestValue(record, toRawLogPointer(frame), {
      runId: this.opts.runId,
      sessionId: this.opts.sessionId,
      timestamp: this.now(),
    });
    for (const ev of events) {
      this.opts.emit(createCanonicalEvent(ev));
    }
  }

  private now(): string {
    return this.opts.now !== undefined ? this.opts.now() : new Date().toISOString();
  }

  // ------------------------------------------------------------------ tools

  private handleToolStart(record: Record<string, unknown>, frame: StdoutLineFrame): void {
    const toolCallId = record['toolCallId'];
    const toolName = record['toolName'];
    if (typeof toolCallId !== 'string' || typeof toolName !== 'string') {
      this.fatal('corrupted tool_execution_start record (toolCallId/toolName)');
      return;
    }
    if (toolCallId.length === 0) {
      // No entry can ever be created for an empty id: it can never be approved, so any execution
      // evidence for it is "ungated".
      return;
    }
    const existing = this.tools.get(toolCallId);
    if (existing !== undefined) {
      existing.poisoned = true;
      this.fatal(PI_AMBIGUOUS_TOOL_CALL_ID_MESSAGE);
      return;
    }
    this.tools.set(toolCallId, {
      toolName,
      args: record['args'],
      state: 'open',
      poisoned: false,
      uiId: null,
      requestId: null,
      allowWritten: false,
    });
    this.forwardToParser(record, frame);
  }

  private handleToolEnd(record: Record<string, unknown>, frame: StdoutLineFrame): void {
    const toolCallId = record['toolCallId'];
    if (typeof toolCallId !== 'string') {
      this.fatal('corrupted tool_execution_end record (toolCallId)');
      return;
    }
    const durationMs = record['durationMs'];
    const executed = typeof durationMs === 'number' && Number.isFinite(durationMs);
    const entry = this.tools.get(toolCallId);
    if (executed && (entry === undefined || entry.poisoned || !entry.allowWritten)) {
      this.fatal(
        `tool "${toolCallId}" executed (durationMs present) without a matching approval for this turn`,
        'ungated_tool_execution',
      );
      return;
    }
    if (entry !== undefined) {
      entry.state = 'ended';
    }
    this.forwardToParser(record, frame);
  }

  private handleSettled(record: Record<string, unknown>): void {
    const aborted = record['aborted'];
    if (aborted !== undefined && typeof aborted !== 'boolean') {
      this.fatal('corrupted agent_settled record (aborted)');
      return;
    }
    if (!this.promptWritten) {
      this.stats.ignoredSettled += 1;
      return;
    }
    if (this.settledSeen) {
      this.stats.duplicateSettled += 1;
      return;
    }
    this.settledSeen = true;
    this.settledAborted = aborted === true;
    if (this.promptAccepted) {
      this.settle({ kind: 'settled', aborted: this.settledAborted });
    }
    // else: remembered (`sawAgentSettled`) until the `started` response arrives.
  }

  // ------------------------------------------------------------------ approvals

  private handleUiRequest(record: Record<string, unknown>): void {
    const cls = classifyUiRequest(record);
    switch (cls.kind) {
      case 'notify':
        return;
      case 'foreign':
      case 'reject':
        this.cancelOnce(cls.uiId);
        return;
      case 'fatal':
        if (cls.uiId !== null) {
          this.cancelOnce(cls.uiId);
        }
        if (!this.outcomeResolved && this.terminalRequest === null) {
          this.fatal(cls.reason);
        }
        return;
      case 'ok':
        break;
    }
    const { uiId, toolCallId, toolName } = cls;
    if (this.ui.has(uiId) || this.opts.process.hasResponded(uiId)) {
      // Replayed UI id: never create a second row and never touch the original dialog.
      this.stats.duplicateUiRequests += 1;
      return;
    }
    if (this.outcomeResolved || this.terminalRequest !== null) {
      this.cancelOnce(uiId);
      return;
    }
    const entry = this.tools.get(toolCallId);
    if (entry === undefined || entry.state === 'ended' || entry.poisoned || entry.toolName !== toolName) {
      this.cancelOnce(uiId);
      return;
    }
    if (entry.uiId !== null) {
      entry.poisoned = true;
      this.cancelOnce(uiId);
      this.fatal(PI_AMBIGUOUS_TOOL_CALL_ID_MESSAGE);
      return;
    }
    entry.uiId = uiId;
    this.ui.set(uiId, { toolCallId, status: 'open' });
    const task = this.approve(entry, toolCallId, uiId).catch((err: unknown) => {
      // Approval pipeline failure (broker/DB): cancel the dialog once, then fail + evict so the
      // model cannot keep retrying against a broken approval path.
      this.cancelOnce(uiId);
      this.fatal(`approval pipeline error: ${err instanceof Error ? err.message : String(err)}`);
    });
    this.approvalTasks.add(task);
    void task.finally(() => this.approvalTasks.delete(task));
  }

  private trackWrite<T>(p: Promise<T>): Promise<T> {
    this.writeTasks.add(p);
    void p.finally(() => this.writeTasks.delete(p)).catch(() => {});
    return p;
  }

  private respond(uiId: string, payload: PiUiResponsePayload): Promise<'written' | 'duplicate' | 'closed' | 'failed'> {
    const ui = this.ui.get(uiId);
    if (ui !== undefined) {
      ui.status = 'answered';
    }
    if ('cancelled' in payload) {
      this.stats.cancelledUi += 1;
    }
    return this.trackWrite(this.opts.process.respondUi(uiId, payload)).then((res) => {
      if (res === 'written' && 'confirmed' in payload) {
        this.stats.confirmedUi += 1;
      }
      return res;
    });
  }

  private cancelOnce(uiId: string): void {
    if (this.opts.process.hasResponded(uiId) || this.opts.process.closed) {
      return;
    }
    void this.respond(uiId, { cancelled: true }).catch(() => {});
  }

  private async approve(entry: ToolEntry, toolCallId: string, uiId: string): Promise<void> {
    const toolName = entry.toolName;
    const category = categorizeTool(toolName);
    const targets = extractToolTargets(toolName, entry.args);
    const policy = evaluatePermissionPolicy({
      toolName,
      category,
      rawInput: entry.args,
      ...(targets.command !== undefined ? { command: targets.command } : {}),
      targetPaths: [...targets.targetPaths],
      context: this.lastPolicyContext,
    });

    if (policy.decision === 'allow') {
      const res = await this.respond(uiId, { confirmed: true });
      if (res === 'written') {
        entry.allowWritten = true;
      } else if (!this.outcomeResolved && this.terminalRequest === null) {
        this.fatal('Pi RPC transport closed while writing an approval response');
      }
      return;
    }
    if (policy.decision === 'deny') {
      await this.respond(uiId, { cancelled: true });
      return;
    }

    // policy ask → PermissionBroker (never awaited inside the stdout callback).
    const description = `${buildToolDescription(toolName, targets)} (${policy.reason})`;
    this.stats.brokerRows += 1;
    const outcome = await this.opts.broker.requestApproval({
      runId: this.opts.runId,
      sessionId: this.opts.sessionId,
      adapterId: 'pi',
      toolName,
      category: policy.category,
      description,
      targetPaths: [...targets.targetPaths],
      cwdPaths: [...targets.cwdPaths],
      ...(targets.command !== undefined ? { command: targets.command } : {}),
      rawInput: entry.args,
      processRunId: this.opts.processRunId,
      workspaceId: this.opts.workspaceId ?? null,
      channelId: this.opts.channelId ?? null,
      subtaskId: this.opts.subtaskId ?? null,
      agentId: this.opts.agentId ?? null,
      signal: this.turnAbort.signal,
      onEvent: (ev) => {
        if (ev.type === 'permission_requested') {
          entry.requestId = ev.requestId;
          this.liveRequests.set(ev.requestId, uiId);
        } else if (ev.type === 'permission_resolved') {
          this.liveRequests.delete(ev.requestId);
        }
        this.opts.emit(createCanonicalEvent(ev));
      },
    });
    if (outcome.requestId !== null) {
      this.liveRequests.delete(outcome.requestId);
    }

    const decision: PermissionDecision = outcome.decision;
    const allowed = !outcome.expired && (decision === 'allow_once' || decision === 'allow_session');
    if (allowed) {
      const res = await this.respond(uiId, { confirmed: true });
      if (res === 'written') {
        entry.allowWritten = true;
        return;
      }
      // Delivery failed: only the grant created BY THIS request (cache miss) is revoked.
      if (
        decision === 'allow_session' &&
        outcome.grantCreated === true &&
        outcome.grantKey !== undefined &&
        !outcome.fromSessionCache
      ) {
        this.opts.broker.revokeSessionGrant(this.opts.sessionId, outcome.grantKey);
      }
      if (!this.outcomeResolved && this.terminalRequest === null) {
        this.fatal('Pi RPC transport closed while delivering an approval response');
      }
      return;
    }
    // deny / expired
    await this.respond(uiId, { cancelled: true });
    if (!outcome.expired && decision === 'deny' && this.terminalRequest === null && !this.outcomeResolved) {
      // R2: an explicit user deny ends the run in bounded time instead of letting the model retry.
      this.requestTermination(
        { cause: 'permission_denied', message: 'Permission denied by the user; turn aborted.', policyFailureKind: 'permission_denied' },
      );
    }
    void toolCallId;
  }

  // ------------------------------------------------------------------ termination

  private fatal(message: string, policyFailureKind?: PiRpcFailureKind): void {
    this.requestTermination({
      cause: 'fatal',
      message,
      ...(policyFailureKind !== undefined ? { policyFailureKind } : {}),
    });
  }

  private requestTermination(req: {
    cause: 'user' | 'timeout' | 'fatal' | 'permission_denied';
    message: string;
    policyFailureKind?: PiRpcFailureKind;
  }): void {
    if (this.terminalRequest !== null || this.outcomeResolved) {
      return;
    }
    void this.beginTermination(req, {});
  }

  /** User/daemon abort (`user`) or turn timeout (`timeout`). Resolves when teardown completed. */
  async abort(cause: 'user' | 'timeout'): Promise<void> {
    if (this.detachedForPool) {
      return;
    }
    if (this.terminalRequest === null && !this.outcomeResolved) {
      this.terminalRequest = {
        cause,
        message: cause === 'timeout' ? 'Pi turn timed out.' : 'Turn aborted by user.',
      };
      void this.beginTermination(this.terminalRequest, { alreadyMarked: true });
    }
    await this.finalize();
  }

  /** Bounded graceful shutdown after a normal outcome (close stdin → bounded exit → stop). */
  async finalize(): Promise<void> {
    if (this.detachedForPool) {
      return;
    }
    if (this.terminationPromise === null) {
      this.terminationPromise = this.teardown({ graceful: true });
    }
    await this.terminationPromise;
  }

  private beginTermination(
    req: {
      cause: 'user' | 'timeout' | 'fatal' | 'permission_denied';
      message: string;
      policyFailureKind?: PiRpcFailureKind;
    },
    flags: { handshakeFailed?: boolean; alreadyMarked?: boolean },
  ): Promise<void> {
    if (flags.alreadyMarked !== true) {
      if (this.terminalRequest !== null) {
        return this.terminationPromise ?? Promise.resolve();
      }
      this.terminalRequest = req;
    }
    if (this.terminationPromise === null) {
      this.terminationPromise = this.teardown({ graceful: false });
    }
    const done = this.terminationPromise.then(() => {
      if (flags.handshakeFailed === true) {
        this.settle({ kind: 'handshake_failed', message: req.message });
        return;
      }
      this.settle({
        kind: 'terminated',
        cause: req.cause,
        message: req.message,
        ...(req.policyFailureKind !== undefined ? { policyFailureKind: req.policyFailureKind } : {}),
      });
    });
    return done;
  }

  private async cancelAllLiveDialogs(): Promise<void> {
    const open = [...this.ui.entries()].filter(([, e]) => e.status === 'open').map(([id]) => id);
    await Promise.allSettled(open.map((id) => this.respond(id, { cancelled: true })));
  }

  private async teardown(opts: { graceful: boolean }): Promise<void> {
    const p = this.opts.process;
    const t = this.timeouts;
    // 1. mark + expire the broker (and abort the shared signal so in-flight waiters settle)
    if (!opts.graceful) {
      this.turnAbort.abort(new Error('Pi turn terminated.'));
    }
    this.opts.broker.expirePendingForRun(this.opts.runId, 'Turn terminated before permission was resolved.');
    if (!p.closed) {
      if (!opts.graceful) {
        // 2. clear_queue (only meaningful once a prompt was written)
        if (this.promptWritten) {
          p.sendCommand('clear_queue', {}, t.abortWaitMs).catch(() => {});
        }
        // 3. cancel every live dialog
        await this.cancelAllLiveDialogs();
        // 4. abort with id, bounded wait
        if (this.promptWritten) {
          try {
            await p.sendCommand('abort', {}, t.abortWaitMs);
          } catch {
            // bounded: no response / closed
          }
        }
      }
      // 5. close stdin, 6. bounded wait for exit
      await p.closeStdin();
      await raceTimeout(p.waitForClose(), t.exitWaitMs);
    }
    // 7. supervisor stop
    if (!p.closed) {
      try {
        await p.transportHandle?.stop(t.graceMs);
      } catch {
        // best effort
      }
      await raceTimeout(p.waitForClose(), t.graceMs + 2_000);
    }
    // Approval continuations (including targeted grant rollback) finish before the turn is released.
    await Promise.allSettled([...this.approvalTasks]);
    await Promise.allSettled([...this.writeTasks]);
    for (const ui of this.ui.values()) {
      ui.status = 'answered';
    }
    this.liveRequests.clear();
    this.opts.broker.expirePendingForRun(this.opts.runId, 'Turn finished before permission was resolved.');
  }

  private settle(outcome: PiRpcTurnOutcome): void {
    if (this.outcomeResolved) {
      return;
    }
    this.outcomeResolved = true;
    this.resolveOutcome(outcome);
  }
}

/** Validates a `get_state` response payload against the planned session and optional idle invariants. */
export function validatePiRpcStateData(
  data: Record<string, unknown>,
  plannedSessionPath: string,
  opts?: { readonly requireIdle?: boolean; readonly expectedNativeSessionId?: string },
): { readonly ok: true; readonly state: PiRpcState } | { readonly ok: false; readonly message: string } {
  if (opts?.requireIdle === true) {
    if (data['isStreaming'] !== false) {
      return { ok: false, message: `Pi RPC get_state reported busy session (isStreaming=${String(data['isStreaming'])}).` };
    }
    if (data['isCompacting'] !== false) {
      return { ok: false, message: `Pi RPC get_state reported busy session (isCompacting=${String(data['isCompacting'])}).` };
    }
    const pending = data['pendingMessageCount'];
    if (typeof pending !== 'number' || !Number.isFinite(pending) || pending > 0) {
      return { ok: false, message: `Pi RPC get_state reported pending messages (${String(pending)}).` };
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
  if (opts?.expectedNativeSessionId !== undefined && nativeSessionId !== opts.expectedNativeSessionId) {
    return {
      ok: false,
      message: `Pi RPC get_state.sessionId mismatch (expected ${opts.expectedNativeSessionId}, got ${nativeSessionId}).`,
    };
  }
  return { ok: true, state: { sessionFile, nativeSessionId, modelId } };
}
