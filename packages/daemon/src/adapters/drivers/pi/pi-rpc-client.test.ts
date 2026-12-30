import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent, TrustMode } from '@agent-delegate/contracts';
import { SqliteStore } from '../../sqlite/index.js';
import type { StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';
import { computeSessionGrantKey, PermissionBroker } from '../core/index.js';
import { PiRpcProcess, type PiRpcExit, type PiRpcTransport } from './pi-rpc-process.js';
import {
  PI_ENVELOPE_MAX_BYTES,
  PI_PERMISSION_TITLE,
  PI_READY_MESSAGE,
  PI_RPC_ALLOWED_COMMANDS,
} from './pi-rpc-protocol.js';
import {
  PI_AMBIGUOUS_TOOL_CALL_ID_MESSAGE,
  PiRpcTurnRuntime,
  type PiRpcTimeouts,
  type PiRpcTurnOutcome,
} from './pi-rpc-turn.js';

const SESSION = path.join(os.tmpdir(), 'pi-rpc-client-test', 'pi-agent', 'session.jsonl');
const T = { timeout: 20_000 };

async function settleWithin<TValue>(
  p: Promise<TValue>,
  ms: number,
  label: string,
): Promise<TValue> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`settleWithin(${String(ms)}ms) exceeded: ${label}`)),
      ms,
    );
  });
  try {
    return await Promise.race([p, guard]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

const macrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await macrotask();
  }
}

let frameOffset = 0;
function frame(line: string): StdoutLineFrame {
  frameOffset += line.length + 1;
  return {
    filePath: 'mem.jsonl',
    byteOffset: frameOffset,
    byteLength: Buffer.byteLength(line, 'utf8'),
    line,
    terminatedBy: 'lf',
  } as StdoutLineFrame;
}

class MemTransport implements PiRpcTransport {
  readonly processRunId = 'run_mem';
  readonly pid = 4242;
  readonly logPath = 'mem.log';
  readonly stderrPath = 'mem.err';
  readonly lines: string[] = [];
  writeAttempts = 0;
  failWrites = false;
  stdinClosed = false;
  stopCalls = 0;
  private exitResolve!: (e: PiRpcExit) => void;
  private readonly exitPromise: Promise<PiRpcExit>;
  private exited = false;

  constructor(private readonly exitOnEof: boolean) {
    this.exitPromise = new Promise<PiRpcExit>((resolve) => {
      this.exitResolve = resolve;
    });
  }

  get isExited(): boolean {
    return this.exited;
  }

  async writeLine(line: string): Promise<void> {
    this.writeAttempts += 1;
    if (this.failWrites || this.exited) {
      throw new Error('EPIPE (injected)');
    }
    this.lines.push(line);
  }

  async closeStdin(): Promise<void> {
    this.stdinClosed = true;
    if (this.exitOnEof) {
      this.exit({ exitCode: 0, signal: null });
    }
  }

  async stop(_graceMs: number): Promise<void> {
    this.stopCalls += 1;
    this.exit({ exitCode: null, signal: 'SIGTERM', stopRequested: true });
  }

  wait(): Promise<PiRpcExit> {
    return this.exitPromise;
  }

  exit(e: PiRpcExit): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.exitResolve(e);
  }
}

interface RigOptions {
  readonly trustMode?: TrustMode;
  readonly exitOnEof?: boolean;
  readonly timeouts?: Partial<PiRpcTimeouts>;
}

const STATE_OK = {
  success: true,
  data: { sessionFile: SESSION, sessionId: 'native_sess_1', model: { id: 'm1' } },
};

function makeRig(o: RigOptions = {}) {
  const store = new SqliteStore({ dbPath: ':memory:' });
  const events: CanonicalAgentEvent[] = [];
  const requestIds: string[] = [];
  const broker = new PermissionBroker({
    repository: store.repos.permissionRequests,
    onEvent: (ev) => {
      if (ev.type === 'permission_requested') {
        requestIds.push(ev.requestId);
      }
    },
  });
  const t = new MemTransport(o.exitOnEof ?? true);
  const proc = new PiRpcProcess();
  proc.attach(t);
  const rt = new PiRpcTurnRuntime({
    process: proc,
    broker,
    runId: 'run_rpc_t1',
    sessionId: 'sess_rpc_t1',
    processRunId: null,
    policyContext: {
      cwd: os.tmpdir(),
      trustMode: o.trustMode ?? 'strict',
      readOnly: false,
      workspaceBound: true,
      disableAllTools: false,
      interactiveApproval: true,
    },
    plannedSessionPath: SESSION,
    timeouts: {
      handshakeMs: 600,
      commandMs: 300,
      abortWaitMs: 100,
      exitWaitMs: 100,
      graceMs: 100,
      ...(o.timeouts ?? {}),
    },
    emit: (ev) => events.push(ev),
  });
  const written = (): Array<Record<string, unknown>> =>
    t.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const uiResponses = (): Array<Record<string, unknown>> =>
    written().filter((w) => w['type'] === 'extension_ui_response');
  const commandsOf = (type: string): Array<Record<string, unknown>> =>
    written().filter((w) => w['type'] === type);
  const feed = (record: Record<string, unknown>): void =>
    proc.ingestFrame(frame(JSON.stringify(record)));
  const feedRaw = (line: string): void => proc.ingestFrame(frame(line));
  const reply = async (type: string, body: Record<string, unknown>, nth = 0): Promise<void> => {
    for (let i = 0; i < 50 && commandsOf(type).length <= nth; i += 1) {
      await macrotask();
    }
    const cmd = commandsOf(type)[nth];
    assert.ok(cmd, `no "${type}" command was written`);
    feed({ type: 'response', command: type, id: cmd['id'], ...body });
  };
  const handshake = async (): Promise<void> => {
    const hs = rt.handshake();
    feed({
      type: 'extension_ui_request',
      id: 'ready-1',
      method: 'notify',
      message: PI_READY_MESSAGE,
    });
    await reply('get_state', STATE_OK);
    const res = await settleWithin(hs, 2_000, 'handshake');
    assert.equal(res.ok, true, res.ok ? '' : res.message);
  };
  const startPrompt = async (disposition = 'started'): Promise<void> => {
    rt.submitPrompt('do the work');
    await reply('prompt', { success: true, data: { disposition } });
    await flush();
  };
  const toolStart = (id: string, name = 'bash', args: unknown = { command: `echo ${id}` }): void =>
    feed({ type: 'tool_execution_start', toolCallId: id, toolName: name, args });
  const confirm = (uiId: string, toolCallId: string, toolName = 'bash'): void =>
    feed({
      type: 'extension_ui_request',
      id: uiId,
      method: 'confirm',
      title: PI_PERMISSION_TITLE,
      message: JSON.stringify({ v: 1, toolCallId, toolName }),
    });
  const rows = () => store.repos.permissionRequests.list({});
  const dispose = async (): Promise<void> => {
    await settleWithin(rt.abort('user'), 5_000, 'dispose abort');
    store.close();
  };
  return {
    store,
    broker,
    t,
    proc,
    rt,
    events,
    requestIds,
    written,
    uiResponses,
    commandsOf,
    feed,
    feedRaw,
    reply,
    handshake,
    startPrompt,
    toolStart,
    confirm,
    rows,
    dispose,
  };
}

it('sends task images on the Pi RPC prompt without exposing a local path', T, async () => {
  const rig = makeRig({});
  try {
    await rig.handshake();
    const images = [{ type: 'image' as const, mimeType: 'image/png', data: 'aW1hZ2U=' }];
    rig.rt.submitPrompt('核对原图', images);
    await rig.reply('prompt', { success: true, data: { disposition: 'started' } });
    assert.deepEqual(rig.commandsOf('prompt')[0]?.['images'], images);
  } finally {
    await rig.dispose();
  }
});
type Rig = ReturnType<typeof makeRig>;

async function readyRig(o: RigOptions = {}): Promise<Rig> {
  const rig = makeRig(o);
  await rig.handshake();
  await rig.startPrompt();
  return rig;
}

function pendingFor(rig: Rig): Promise<'pending' | PiRpcTurnOutcome> {
  return Promise.race([rig.rt.outcome, macrotask().then(() => 'pending' as const)]);
}

describe('T03 envelope classification: cancelled at most once, no broker row', () => {
  const ours = (message: unknown, id = 'u1') => ({
    type: 'extension_ui_request',
    id,
    method: 'confirm',
    title: PI_PERMISSION_TITLE,
    message,
  });
  const cases: Array<{
    name: string;
    prepare?: (r: Rig) => void;
    request: Record<string, unknown>;
  }> = [
    {
      name: 'foreign confirm title',
      request: {
        type: 'extension_ui_request',
        id: 'u1',
        method: 'confirm',
        title: 'other:thing',
        message: 'x',
      },
    },
    {
      name: 'foreign select dialog',
      request: {
        type: 'extension_ui_request',
        id: 'u1',
        method: 'select',
        title: 'pick',
        options: ['a'],
      },
    },
    {
      name: 'foreign input dialog',
      request: { type: 'extension_ui_request', id: 'u1', method: 'input', title: 'name?' },
    },
    {
      name: 'unknown envelope version',
      prepare: (r) => r.toolStart('c1'),
      request: ours(JSON.stringify({ v: 2, toolCallId: 'c1', toolName: 'bash' })),
    },
    {
      name: 'toolName mismatch with start',
      prepare: (r) => r.toolStart('c1', 'bash'),
      request: ours(JSON.stringify({ v: 1, toolCallId: 'c1', toolName: 'write' })),
    },
    {
      name: 'unknown toolCallId (no start)',
      request: ours(JSON.stringify({ v: 1, toolCallId: 'ghost', toolName: 'bash' })),
    },
    {
      name: 'empty toolCallId',
      prepare: (r) => r.toolStart('c1'),
      request: ours(JSON.stringify({ v: 1, toolCallId: '', toolName: 'bash' })),
    },
    {
      name: 'missing toolName',
      prepare: (r) => r.toolStart('c1'),
      request: ours(JSON.stringify({ v: 1, toolCallId: 'c1' })),
    },
    {
      name: 'stale: tool already ended',
      prepare: (r) => {
        r.toolStart('c1');
        r.feed({
          type: 'tool_execution_end',
          toolCallId: 'c1',
          toolName: 'bash',
          isError: true,
          result: 'x',
        });
      },
      request: ours(JSON.stringify({ v: 1, toolCallId: 'c1', toolName: 'bash' })),
    },
  ];
  for (const c of cases) {
    it(c.name, T, async () => {
      const rig = await readyRig();
      try {
        c.prepare?.(rig);
        rig.feed(c.request);
        await flush();
        const res = rig.uiResponses();
        assert.equal(res.length, 1, 'exactly one UI response');
        assert.equal(res[0]!['cancelled'], true);
        assert.equal(res[0]!['confirmed'], undefined);
        assert.equal(rig.rows().length, 0, 'no broker row');
        assert.equal(rig.rt.stats.brokerRows, 0);
        assert.equal(rig.rt.isTerminating, false, 'rejection is not a protocol error');
        assert.equal(await pendingFor(rig), 'pending');
      } finally {
        await rig.dispose();
      }
    });
  }

  it('notify (non-ready) is never answered; ready notify is not a dialog', T, async () => {
    const rig = await readyRig();
    try {
      rig.feed({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'hello' });
      rig.feed({
        type: 'extension_ui_request',
        id: 'n2',
        method: 'setStatus',
        statusKey: 'k',
        statusText: 's',
      });
      await flush();
      assert.equal(rig.uiResponses().length, 0);
      assert.equal(rig.rt.isTerminating, false);
    } finally {
      await rig.dispose();
    }
  });

  it(
    'confirm in a non-active turn (after settled) is cancelled once and creates no row',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.feed({ type: 'agent_settled', aborted: false });
        assert.deepEqual(await settleWithin(rig.rt.outcome, 1000, 'settled'), {
          kind: 'settled',
          aborted: false,
        });
        rig.confirm('late-ui', 'c1');
        await flush();
        const res = rig.uiResponses();
        assert.equal(res.length, 1);
        assert.equal(res[0]!['cancelled'], true);
        assert.equal(rig.rows().length, 0);
      } finally {
        await rig.dispose();
      }
    },
  );

  const fatalCases: Array<{
    name: string;
    request: Record<string, unknown> | string;
    expectCancelWrite: boolean;
  }> = [
    {
      name: 'oversized envelope (>16 KiB)',
      request: ours('x'.repeat(PI_ENVELOPE_MAX_BYTES + 1)),
      expectCancelWrite: true,
    },
    { name: 'envelope message is not JSON', request: ours('{not json'), expectCancelWrite: true },
    { name: 'envelope message is not an object', request: ours('[1,2]'), expectCancelWrite: true },
    { name: 'envelope message is not a string', request: ours(123), expectCancelWrite: true },
    {
      name: 'dialog without a usable id',
      request: {
        type: 'extension_ui_request',
        method: 'confirm',
        title: PI_PERMISSION_TITLE,
        message: '{}',
      },
      expectCancelWrite: false,
    },
    {
      name: 'dialog with empty id',
      request: {
        type: 'extension_ui_request',
        id: '',
        method: 'confirm',
        title: PI_PERMISSION_TITLE,
        message: '{}',
      },
      expectCancelWrite: false,
    },
    {
      name: 'non-JSON stdout line during the turn',
      request: 'this is not json',
      expectCancelWrite: false,
    },
  ];
  for (const c of fatalCases) {
    it(`R3 protocol error: ${c.name} → abort + fail + evict (no permanent wait)`, T, async () => {
      const rig = await readyRig();
      try {
        if (typeof c.request === 'string') {
          rig.feedRaw(c.request);
        } else {
          rig.feed(c.request);
        }
        const outcome = await settleWithin(rig.rt.outcome, 3_000, 'fatal outcome');
        assert.equal(outcome.kind, 'terminated');
        assert.equal(outcome.kind === 'terminated' && outcome.cause, 'fatal');
        const cancels = rig.uiResponses().filter((r) => r['cancelled'] === true);
        assert.equal(cancels.length, c.expectCancelWrite ? 1 : 0);
        assert.equal(rig.uiResponses().filter((r) => r['confirmed'] === true).length, 0);
        assert.equal(rig.rows().length, 0);
        assert.equal(rig.broker.pendingCount(), 0);
        assert.equal(rig.proc.closed, true, 'process evicted');
      } finally {
        await rig.dispose();
      }
    });
  }
});

describe('R1/T03/T06 duplicate and empty toolCallId fail closed', () => {
  it(
    'duplicate start while a dialog is pending: waiter expired, dialog cancelled, run fails, nothing is approved',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1', 'bash', { command: 'echo safe' });
        rig.confirm('u1', 'c1');
        await flush();
        assert.equal(rig.broker.pendingCount(), 1, 'first call is awaiting a user decision');
        assert.equal(rig.rows().length, 1);

        // Dangerous second start for the SAME id.
        rig.toolStart('c1', 'bash', { command: 'rm -rf /' });
        const outcome = await settleWithin(rig.rt.outcome, 3_000, 'duplicate start outcome');
        assert.equal(outcome.kind, 'terminated');
        assert.ok(
          outcome.kind === 'terminated' &&
            outcome.message.includes(PI_AMBIGUOUS_TOOL_CALL_ID_MESSAGE),
        );

        // A late dialog for the poisoned id must not be approved either.
        rig.confirm('u2', 'c1');
        await flush();

        assert.equal(rig.broker.pendingCount(), 0, 'waiter expired');
        const all = rig.rows();
        assert.equal(all.length, 1, 'only the first start produced a broker row');
        assert.equal(all[0]!.command, 'echo safe');
        assert.equal(all[0]!.status, 'expired');
        assert.equal(
          rig.uiResponses().filter((r) => r['confirmed'] === true).length,
          0,
          'no confirmed:true was ever written',
        );
        const u1 = rig.uiResponses().filter((r) => r['id'] === 'u1');
        assert.equal(u1.length, 1);
        assert.equal(u1[0]!['cancelled'], true);
        assert.equal(rig.proc.closed, true);
        // The user cannot approve the dead request afterwards.
        const late = rig.broker.resolve(all[0]!.id, 'allow_once');
        assert.notEqual(late.status, 'resolved');
      } finally {
        await rig.dispose();
      }
    },
  );

  it(
    'second confirm for the same toolCallId poisons it: both dialogs cancelled, fail + evict',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        await flush();
        rig.confirm('u2', 'c1');
        const outcome = await settleWithin(rig.rt.outcome, 3_000, 'dup confirm outcome');
        assert.equal(outcome.kind, 'terminated');
        assert.equal(rig.uiResponses().filter((r) => r['confirmed'] === true).length, 0);
        const cancelledIds = rig
          .uiResponses()
          .filter((r) => r['cancelled'] === true)
          .map((r) => r['id'])
          .sort();
        assert.deepEqual(cancelledIds, ['u1', 'u2']);
        assert.equal(rig.broker.pendingCount(), 0);
        assert.equal(rig.rows().length, 1);
      } finally {
        await rig.dispose();
      }
    },
  );

  it('toolCallId reused AFTER the first call ended is also ambiguous', T, async () => {
    const rig = await readyRig();
    try {
      rig.toolStart('c1');
      rig.feed({
        type: 'tool_execution_end',
        toolCallId: 'c1',
        toolName: 'bash',
        isError: true,
        result: 'denied',
      });
      rig.toolStart('c1', 'bash', { command: 'rm -rf /' });
      const outcome = await settleWithin(rig.rt.outcome, 3_000, 'reuse outcome');
      assert.equal(outcome.kind, 'terminated');
      assert.ok(
        outcome.kind === 'terminated' &&
          outcome.message.includes(PI_AMBIGUOUS_TOOL_CALL_ID_MESSAGE),
      );
    } finally {
      await rig.dispose();
    }
  });

  it(
    'empty toolCallId: dialog cancelled without a row; an execution end for it is ungated',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('', 'bash', { command: 'echo x' });
        rig.confirm('u1', '');
        await flush();
        assert.equal(rig.uiResponses().length, 1);
        assert.equal(rig.uiResponses()[0]!['cancelled'], true);
        assert.equal(rig.rows().length, 0);
        rig.feed({
          type: 'tool_execution_end',
          toolCallId: '',
          toolName: 'bash',
          isError: false,
          durationMs: 4,
          result: 'x',
        });
        const outcome = await settleWithin(rig.rt.outcome, 3_000, 'empty id outcome');
        assert.equal(
          outcome.kind === 'terminated' && outcome.policyFailureKind,
          'ungated_tool_execution',
        );
      } finally {
        await rig.dispose();
      }
    },
  );
});

describe('D2 ungated execution detection', () => {
  it('durationMs without an approval response → terminated ungated_tool_execution', T, async () => {
    const rig = await readyRig();
    try {
      rig.toolStart('c1');
      rig.feed({
        type: 'tool_execution_end',
        toolCallId: 'c1',
        toolName: 'bash',
        isError: false,
        durationMs: 12,
        result: 'ran',
      });
      const outcome = await settleWithin(rig.rt.outcome, 3_000, 'ungated outcome');
      assert.equal(outcome.kind, 'terminated');
      assert.equal(
        outcome.kind === 'terminated' && outcome.policyFailureKind,
        'ungated_tool_execution',
      );
      assert.equal(rig.proc.closed, true);
    } finally {
      await rig.dispose();
    }
  });

  it(
    'control: an approved call with durationMs is NOT ungated; a denied call without durationMs is fine',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        await flush();
        assert.equal(rig.requestIds.length, 1);
        rig.broker.resolve(rig.requestIds[0]!, 'allow_once');
        await flush();
        assert.equal(rig.uiResponses().filter((r) => r['confirmed'] === true).length, 1);
        rig.feed({
          type: 'tool_execution_end',
          toolCallId: 'c1',
          toolName: 'bash',
          isError: false,
          durationMs: 9,
          result: 'ok',
        });
        rig.toolStart('c2');
        rig.feed({
          type: 'tool_execution_end',
          toolCallId: 'c2',
          toolName: 'bash',
          isError: true,
          result: 'denied',
        });
        await flush();
        assert.equal(rig.rt.isTerminating, false);
      } finally {
        await rig.dispose();
      }
    },
  );
});

describe('T04/E lifecycle', () => {
  it(
    'agent_end is not completion: retry/follow-up events are consumed; one settled completes; duplicates ignored',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.feed({ type: 'agent_start' });
        rig.feed({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'first ' },
        });
        rig.feed({
          type: 'turn_end',
          message: {
            role: 'assistant',
            stopReason: 'error',
            errorMessage: 'transient',
            usage: { input: 1, output: 1 },
          },
        });
        rig.feed({
          type: 'agent_end',
          messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'transient' }],
        });
        assert.equal(
          await pendingFor(rig),
          'pending',
          'result still pending after agent_end + macrotask barrier',
        );
        rig.feed({ type: 'auto_retry_start' });
        rig.feed({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'second' },
        });
        rig.feed({
          type: 'turn_end',
          message: { role: 'assistant', stopReason: 'stop', usage: { input: 10, output: 5 } },
        });
        rig.feed({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop' }] });
        assert.equal(await pendingFor(rig), 'pending');
        rig.feed({ type: 'agent_settled', aborted: false });
        rig.feed({ type: 'agent_settled', aborted: false });
        assert.deepEqual(await settleWithin(rig.rt.outcome, 1000, 'settled'), {
          kind: 'settled',
          aborted: false,
        });
        assert.equal(rig.rt.stats.duplicateSettled, 1);
        assert.equal(rig.rt.parser.snapshot().text, 'first second');
        assert.equal(rig.rt.parser.stopReason(), 'stop');
        assert.deepEqual(rig.rt.parser.usage(), { inputTokens: 10, outputTokens: 5 });
        assert.equal(rig.events.filter((e) => e.type === 'text_delta').length, 2);
      } finally {
        await rig.dispose();
      }
    },
  );

  it('settled before the prompt is written is ignored (not a terminal)', T, async () => {
    const rig = makeRig();
    try {
      await rig.handshake();
      rig.feed({ type: 'agent_settled', aborted: false });
      assert.equal(rig.rt.stats.ignoredSettled, 1);
      assert.equal(await pendingFor(rig), 'pending');
      await rig.startPrompt();
      assert.equal(
        await pendingFor(rig),
        'pending',
        'the stale settled must not complete the new prompt',
      );
      rig.feed({ type: 'agent_settled', aborted: false });
      assert.equal((await settleWithin(rig.rt.outcome, 1000, 'real settled')).kind, 'settled');
    } finally {
      await rig.dispose();
    }
  });

  it(
    'settled arriving before the prompt response is remembered and completes after `started`',
    T,
    async () => {
      const rig = makeRig();
      try {
        await rig.handshake();
        rig.rt.submitPrompt('p');
        for (let i = 0; i < 20 && rig.commandsOf('prompt').length === 0; i += 1) {
          await macrotask();
        }
        rig.feed({ type: 'agent_settled', aborted: false });
        assert.equal(await pendingFor(rig), 'pending', 'not completed before the started response');
        await rig.reply('prompt', { success: true, data: { disposition: 'started' } });
        assert.deepEqual(await settleWithin(rig.rt.outcome, 1000, 'late started'), {
          kind: 'settled',
          aborted: false,
        });
        assert.equal(rig.rt.stats.ignoredSettled, 0);
      } finally {
        await rig.dispose();
      }
    },
  );

  it(
    'agent_settled{aborted:true} is reported as aborted settle (driver classifies)',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.feed({ type: 'agent_settled', aborted: true });
        assert.deepEqual(await settleWithin(rig.rt.outcome, 1000, 'aborted settle'), {
          kind: 'settled',
          aborted: true,
        });
      } finally {
        await rig.dispose();
      }
    },
  );

  it('corrupted agent_settled (aborted is not a boolean) → fail + evict', T, async () => {
    const rig = await readyRig();
    try {
      rig.feed({ type: 'agent_settled', aborted: 'yes' });
      const outcome = await settleWithin(rig.rt.outcome, 3000, 'corrupt settled');
      assert.equal(outcome.kind, 'terminated');
      assert.equal(rig.proc.closed, true);
    } finally {
      await rig.dispose();
    }
  });

  it('legal-but-unknown non-critical events are only counted', T, async () => {
    const rig = await readyRig();
    try {
      rig.feed({ type: 'brand_new_event_v9', payload: 1 });
      rig.feed({ type: 'another_unknown' });
      assert.equal(rig.rt.stats.unknownRecords, 2);
      assert.equal(await pendingFor(rig), 'pending');
      assert.equal(rig.rt.isTerminating, false);
    } finally {
      await rig.dispose();
    }
  });
});

describe('T05 prompt dispositions', () => {
  it('handled → outcome handled; prompt written exactly once', T, async () => {
    const rig = makeRig();
    try {
      await rig.handshake();
      await rig.startPrompt('handled');
      assert.deepEqual(await settleWithin(rig.rt.outcome, 1000, 'handled'), { kind: 'handled' });
      assert.equal(rig.commandsOf('prompt').length, 1);
      assert.equal(rig.rt.nativeState?.nativeSessionId, 'native_sess_1');
    } finally {
      await rig.dispose();
    }
  });

  it('queued → terminated fatal (unexpectedly queued), prompt written once', T, async () => {
    const rig = makeRig();
    try {
      await rig.handshake();
      await rig.startPrompt('queued');
      const outcome = await settleWithin(rig.rt.outcome, 3000, 'queued');
      assert.equal(outcome.kind, 'terminated');
      assert.ok(outcome.kind === 'terminated' && outcome.message.includes('unexpectedly queued'));
      assert.equal(rig.commandsOf('prompt').length, 1);
      assert.equal(rig.proc.closed, true);
    } finally {
      await rig.dispose();
    }
  });

  it(
    'success:false → prompt_rejected with the response error, prompt written once',
    T,
    async () => {
      const rig = makeRig();
      try {
        await rig.handshake();
        rig.rt.submitPrompt('p');
        await rig.reply('prompt', { success: false, error: 'model not available' });
        const outcome = await settleWithin(rig.rt.outcome, 1000, 'rejected');
        assert.deepEqual(outcome, { kind: 'prompt_rejected', message: 'model not available' });
        assert.equal(rig.commandsOf('prompt').length, 1);
      } finally {
        await rig.dispose();
      }
    },
  );

  it(
    'no response → bounded fatal within commandMs (+ teardown), never an infinite wait',
    T,
    async () => {
      const rig = makeRig();
      try {
        await rig.handshake();
        const started = Date.now();
        rig.rt.submitPrompt('p');
        const outcome = await settleWithin(rig.rt.outcome, 3000, 'prompt no response');
        assert.equal(outcome.kind, 'terminated');
        assert.ok(outcome.kind === 'terminated' && outcome.message.includes('no response'));
        assert.ok(Date.now() - started < 2000);
        assert.equal(rig.commandsOf('prompt').length, 1);
        assert.equal(rig.proc.closed, true);
      } finally {
        await rig.dispose();
      }
    },
  );

  it('unknown disposition → fatal', T, async () => {
    const rig = makeRig();
    try {
      await rig.handshake();
      await rig.startPrompt('banana');
      assert.equal(
        (await settleWithin(rig.rt.outcome, 3000, 'unknown disposition')).kind,
        'terminated',
      );
    } finally {
      await rig.dispose();
    }
  });
});

describe('handshake gate (D1/D3)', () => {
  it('no ready notify → bounded failure and the prompt is never written', T, async () => {
    const rig = makeRig({ timeouts: { handshakeMs: 150 } });
    try {
      const hs = rig.rt.handshake();
      await rig.reply('get_state', STATE_OK);
      const res = await settleWithin(hs, 2000, 'handshake without ready');
      assert.equal(res.ok, false);
      rig.rt.submitPrompt('p');
      await flush();
      assert.equal(rig.commandsOf('prompt').length, 0, 'user prompt write count must be 0');
      assert.equal(
        (await settleWithin(rig.rt.outcome, 3000, 'hs outcome')).kind,
        'handshake_failed',
      );
    } finally {
      await rig.dispose();
    }
  });

  it('sessionFile mismatch → handshake fails, prompt count 0', T, async () => {
    const rig = makeRig();
    try {
      const hs = rig.rt.handshake();
      rig.feed({
        type: 'extension_ui_request',
        id: 'r',
        method: 'notify',
        message: PI_READY_MESSAGE,
      });
      await rig.reply('get_state', {
        success: true,
        data: {
          sessionFile: path.join(os.tmpdir(), 'elsewhere', 'session.jsonl'),
          sessionId: 's1',
          model: { id: 'm' },
        },
      });
      assert.equal((await settleWithin(hs, 2000, 'mismatch')).ok, false);
      rig.rt.submitPrompt('p');
      await flush();
      assert.equal(rig.commandsOf('prompt').length, 0);
    } finally {
      await rig.dispose();
    }
  });

  it('invalid model state → handshake fails', T, async () => {
    const rig = makeRig();
    try {
      const hs = rig.rt.handshake();
      rig.feed({
        type: 'extension_ui_request',
        id: 'r',
        method: 'notify',
        message: PI_READY_MESSAGE,
      });
      await rig.reply('get_state', {
        success: true,
        data: { sessionFile: SESSION, sessionId: 's1' },
      });
      const res = await settleWithin(hs, 2000, 'no model');
      assert.equal(res.ok, false);
      assert.equal(rig.commandsOf('prompt').length, 0);
    } finally {
      await rig.dispose();
    }
  });

  it('ready notify with a different message does not count as ready', T, async () => {
    const rig = makeRig({ timeouts: { handshakeMs: 150 } });
    try {
      const hs = rig.rt.handshake();
      rig.feed({
        type: 'extension_ui_request',
        id: 'r',
        method: 'notify',
        message: 'agent-delegate:ready:v2',
      });
      await rig.reply('get_state', STATE_OK);
      assert.equal((await settleWithin(hs, 2000, 'wrong ready')).ok, false);
    } finally {
      await rig.dispose();
    }
  });
});

describe('T06 correlation, replay, parse errors', () => {
  it('responses may arrive out of order; duplicate responses are accepted once', T, async () => {
    const rig = makeRig();
    try {
      const a = rig.proc.sendCommand('get_state', {}, 500);
      const b = rig.proc.sendCommand('clear_queue', {}, 500);
      await flush();
      const cmdA = rig.commandsOf('get_state')[0]!;
      const cmdB = rig.commandsOf('clear_queue')[0]!;
      rig.feed({
        type: 'response',
        command: 'clear_queue',
        id: cmdB['id'],
        success: true,
        data: { steering: [] },
      });
      rig.feed({
        type: 'response',
        command: 'get_state',
        id: cmdA['id'],
        success: true,
        data: { marker: 'A' },
      });
      rig.feed({
        type: 'response',
        command: 'get_state',
        id: cmdA['id'],
        success: true,
        data: { marker: 'DUP' },
      });
      rig.feed({ type: 'response', command: 'get_state', id: 'never-sent', success: true });
      const [ra, rb] = await Promise.all([a, b]);
      assert.equal(ra.data?.['marker'], 'A');
      assert.equal(rb.command, 'clear_queue');
      assert.equal(rig.proc.stats.duplicateResponses, 1);
      assert.equal(rig.proc.stats.unknownResponses, 1);
    } finally {
      await rig.dispose();
    }
  });

  it(
    'only whitelisted commands can be written (RPC bash is rejected synchronously)',
    T,
    async () => {
      const rig = makeRig();
      try {
        for (const forbidden of ['bash', 'new_session', 'steer', 'follow_up', 'set_model']) {
          assert.throws(
            () => rig.proc.sendCommand(forbidden, { command: 'rm -rf /' }, 100),
            /not allowed/,
          );
        }
        await flush();
        assert.equal(rig.t.lines.length, 0);
        assert.deepEqual([...PI_RPC_ALLOWED_COMMANDS].sort(), [
          'abort',
          'clear_queue',
          'get_state',
          'prompt',
        ]);
      } finally {
        await rig.dispose();
      }
    },
  );

  it('a replayed UI id never creates a second broker row nor a second write', T, async () => {
    const rig = await readyRig();
    try {
      rig.toolStart('c1');
      rig.confirm('u1', 'c1');
      rig.confirm('u1', 'c1');
      rig.confirm('u1', 'c1');
      await flush();
      assert.equal(rig.rows().length, 1);
      assert.equal(rig.rt.stats.duplicateUiRequests, 2);
      assert.equal(rig.broker.pendingCount(), 1);
      assert.equal(
        rig.uiResponses().length,
        0,
        'the pending dialog was not touched by the replays',
      );
      rig.broker.resolve(rig.requestIds[0]!, 'allow_once');
      await flush();
      assert.equal(rig.uiResponses().filter((r) => r['id'] === 'u1').length, 1);
    } finally {
      await rig.dispose();
    }
  });

  it('active-turn command:"parse" error → expire + fail + evict immediately', T, async () => {
    const rig = await readyRig();
    try {
      rig.toolStart('c1');
      rig.confirm('u1', 'c1');
      await flush();
      assert.equal(rig.broker.pendingCount(), 1);
      rig.feed({
        type: 'response',
        command: 'parse',
        success: false,
        error: 'Failed to parse command: Unexpected token',
      });
      const outcome = await settleWithin(rig.rt.outcome, 3000, 'parse error');
      assert.equal(outcome.kind, 'terminated');
      assert.equal(rig.broker.pendingCount(), 0);
      assert.equal(rig.proc.closed, true);
      assert.equal(rig.uiResponses().filter((r) => r['confirmed'] === true).length, 0);
    } finally {
      await rig.dispose();
    }
  });

  it('every tool call has at most one broker row even with many repeated dialogs', T, async () => {
    const rig = await readyRig();
    try {
      for (const id of ['a', 'b', 'c']) {
        rig.toolStart(id);
        rig.confirm(`ui-${id}`, id);
      }
      await flush();
      assert.equal(rig.rows().length, 3);
      assert.equal(rig.rt.stats.brokerRows, 3);
    } finally {
      await rig.dispose();
    }
  });
});

describe('T07 stdout callback stays O(1) while an approval is pending', () => {
  it(
    '10k ordinary events are all processed synchronously while a broker waiter is pending',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        await flush();
        assert.equal(rig.broker.pendingCount(), 1);
        const before = rig.events.length;
        for (let i = 0; i < 10_000; i += 1) {
          rig.feed({
            type: 'message_update',
            assistantMessageEvent: { type: 'thinking_delta', delta: 't' },
          });
        }
        // No await happened: every record was ingested inline, and the approval was not resolved by it.
        assert.equal(rig.events.length - before, 10_000);
        assert.equal(rig.broker.pendingCount(), 1);
      } finally {
        await rig.dispose();
      }
    },
  );
});

describe('approvals decide the response (B5/R2)', () => {
  it('allow_once → exactly one confirmed:true', T, async () => {
    const rig = await readyRig();
    try {
      rig.toolStart('c1');
      rig.confirm('u1', 'c1');
      await flush();
      rig.broker.resolve(rig.requestIds[0]!, 'allow_once');
      await flush();
      const res = rig.uiResponses();
      assert.equal(res.length, 1);
      assert.equal(res[0]!['confirmed'], true);
      assert.equal(await pendingFor(rig), 'pending');
    } finally {
      await rig.dispose();
    }
  });

  it(
    'policy deny (hard invariant) → cancelled once, NO broker row, turn continues (sibling still approvable)',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1', 'edit', { path: '.git/config', oldText: 'a', newText: 'b' });
        rig.confirm('u1', 'c1', 'edit');
        rig.toolStart('c2');
        rig.confirm('u2', 'c2');
        await flush();
        const first = rig.uiResponses().filter((r) => r['id'] === 'u1');
        assert.equal(first.length, 1);
        assert.equal(first[0]!['cancelled'], true);
        assert.equal(rig.rows().length, 1, 'only the sibling asked the broker');
        assert.equal(rig.rt.isTerminating, false, 'policy deny does not end the turn');
        rig.broker.resolve(rig.requestIds[0]!, 'allow_once');
        await flush();
        assert.equal(
          rig.uiResponses().filter((r) => r['id'] === 'u2' && r['confirmed'] === true).length,
          1,
        );
      } finally {
        await rig.dispose();
      }
    },
  );

  it(
    'policy allow (sandbox_smart, workspace-local) → confirmed:true without a broker row',
    T,
    async () => {
      const rig = await readyRig({ trustMode: 'sandbox_smart' });
      try {
        rig.toolStart('c1', 'read', { path: path.join(os.tmpdir(), 'x.txt') });
        rig.confirm('u1', 'c1', 'read');
        await flush();
        const res = rig.uiResponses();
        assert.equal(res.length, 1);
        assert.equal(res[0]!['confirmed'], true);
        assert.equal(rig.rows().length, 0);
      } finally {
        await rig.dispose();
      }
    },
  );

  it(
    'R2 user deny → cancelled written, then bounded abort; outcome permission_denied',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        await flush();
        rig.broker.resolve(rig.requestIds[0]!, 'deny');
        const outcome = await settleWithin(rig.rt.outcome, 3000, 'user deny');
        assert.equal(outcome.kind, 'terminated');
        assert.equal(outcome.kind === 'terminated' && outcome.cause, 'permission_denied');
        assert.equal(
          outcome.kind === 'terminated' && outcome.policyFailureKind,
          'permission_denied',
        );
        assert.equal(rig.uiResponses().filter((r) => r['cancelled'] === true).length, 1);
        assert.ok(rig.commandsOf('abort').length >= 1, 'abort was sent so the model cannot retry');
        assert.equal(rig.proc.closed, true);
      } finally {
        await rig.dispose();
      }
    },
  );
});

describe('T20/F abort, crash, EPIPE are bounded', () => {
  it(
    'abort order: clear_queue → dialog cancel → abort → close stdin; settles, no pending waiter',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        await flush();
        assert.equal(rig.broker.pendingCount(), 1);
        const started = Date.now();
        await settleWithin(rig.rt.abort('user'), 3000, 'user abort');
        const outcome = await settleWithin(rig.rt.outcome, 1000, 'abort outcome');
        assert.equal(outcome.kind === 'terminated' && outcome.cause, 'user');
        assert.ok(Date.now() - started < 2000);
        assert.equal(rig.broker.pendingCount(), 0, 'no pending waiter');
        assert.equal(rig.proc.closed, true, 'process stopped');
        const types = rig.written().map((w) => String(w['type']));
        const iClear = types.indexOf('clear_queue');
        const iCancel = types.indexOf('extension_ui_response');
        const iAbort = types.indexOf('abort');
        assert.ok(
          iClear >= 0 && iCancel > iClear && iAbort > iCancel,
          `order was ${types.join(',')}`,
        );
        assert.equal(rig.t.stdinClosed, true);
      } finally {
        await rig.dispose();
      }
    },
  );

  it('Pi ignores abort AND EOF → supervisor stop within the configured bounds', T, async () => {
    const rig = await readyRig({ exitOnEof: false });
    try {
      rig.toolStart('c1');
      rig.confirm('u1', 'c1');
      await flush();
      const started = Date.now();
      await settleWithin(rig.rt.abort('timeout'), 3000, 'ignored abort');
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1500, `elapsed ${String(elapsed)}`);
      assert.equal(rig.t.stopCalls, 1, 'supervisor stop was the last resort');
      assert.equal(rig.broker.pendingCount(), 0);
      assert.equal(rig.proc.closed, true);
      const outcome = await settleWithin(rig.rt.outcome, 1000, 'timeout outcome');
      assert.equal(outcome.kind === 'terminated' && outcome.cause, 'timeout');
    } finally {
      await rig.dispose();
    }
  });

  it(
    'process exit mid-turn expires waiters immediately and reports closed (no replay)',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        await flush();
        assert.equal(rig.broker.pendingCount(), 1);
        rig.t.exit({ exitCode: 1, signal: null });
        const outcome = await settleWithin(rig.rt.outcome, 1000, 'crash outcome');
        assert.equal(outcome.kind, 'closed');
        assert.equal(rig.broker.pendingCount(), 0);
        assert.equal(rig.commandsOf('prompt').length, 1, 'prompt was written exactly once');
        assert.equal(rig.rt.isPermissionRequestLive(rig.requestIds[0]!), false);
      } finally {
        await rig.dispose();
      }
    },
  );

  it(
    'stdin write failure on the approval response = transport closed: fatal, no second write, no pending',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        await flush();
        const attemptsBefore = rig.t.writeAttempts;
        rig.t.failWrites = true;
        rig.broker.resolve(rig.requestIds[0]!, 'allow_once');
        const outcome = await settleWithin(rig.rt.outcome, 3000, 'write failure');
        assert.equal(outcome.kind === 'closed' || outcome.kind === 'terminated', true);
        assert.equal(rig.broker.pendingCount(), 0);
        assert.equal(rig.uiResponses().filter((r) => r['confirmed'] === true).length, 0);
        assert.ok(rig.t.writeAttempts - attemptsBefore <= 2, 'no write storm after the failure');
      } finally {
        await rig.dispose();
      }
    },
  );

  it('old UI ids are never written after the process closed', T, async () => {
    const rig = await readyRig();
    try {
      rig.toolStart('c1');
      rig.confirm('u1', 'c1');
      await flush();
      rig.t.exit({ exitCode: 0, signal: null });
      await settleWithin(rig.rt.outcome, 1000, 'closed');
      const writesAfter = rig.t.lines.length;
      assert.equal(await rig.proc.respondUi('u1', { confirmed: true }), 'closed');
      assert.equal(rig.t.lines.length, writesAfter);
    } finally {
      await rig.dispose();
    }
  });
});

describe('G allow_session crash window (targeted revoke only)', () => {
  const seedGrant = async (rig: Rig, command: string): Promise<void> => {
    const before = rig.requestIds.length;
    const p = rig.broker.requestApproval({
      runId: 'run_seed',
      sessionId: 'sess_rpc_t1',
      adapterId: 'pi',
      toolName: 'bash',
      category: 'bash',
      description: 'seed',
      command,
      rawInput: { command },
      targetPaths: [],
      cwdPaths: [],
    });
    rig.broker.resolve(rig.requestIds[before]!, 'allow_session');
    await p;
  };
  const keyFor = (command: string): string =>
    computeSessionGrantKey({
      toolName: 'bash',
      category: 'bash',
      targetPaths: [],
      command,
      rawInput: { command },
    });

  it(
    'control: delivered allow_session creates the grant; a later tool error does NOT roll it back',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1', 'bash', { command: 'echo B' });
        rig.confirm('u1', 'c1');
        await flush();
        rig.broker.resolve(rig.requestIds[0]!, 'allow_session');
        await flush();
        assert.equal(rig.uiResponses().filter((r) => r['confirmed'] === true).length, 1);
        assert.equal(
          rig.broker.hasSessionGrant('sess_rpc_t1', keyFor('echo B')),
          true,
          'grant key calculation matches the runtime',
        );
        rig.feed({
          type: 'tool_execution_end',
          toolCallId: 'c1',
          toolName: 'bash',
          isError: true,
          durationMs: 3,
          result: 'boom',
        });
        await flush();
        assert.equal(
          rig.broker.hasSessionGrant('sess_rpc_t1', keyFor('echo B')),
          true,
          'tool failure after delivery keeps the grant',
        );
      } finally {
        await rig.dispose();
      }
    },
  );

  it(
    'cache miss + response write fails → only THIS new grant is revoked; an older grant survives',
    T,
    async () => {
      const rig = await readyRig();
      try {
        await seedGrant(rig, 'echo A');
        assert.equal(rig.broker.hasSessionGrant('sess_rpc_t1', keyFor('echo A')), true);
        rig.toolStart('c1', 'bash', { command: 'echo B' });
        rig.confirm('u1', 'c1');
        await flush();
        const idB = rig.requestIds[rig.requestIds.length - 1]!;
        rig.t.failWrites = true;
        rig.broker.resolve(idB, 'allow_session');
        const outcome = await settleWithin(rig.rt.outcome, 3000, 'revoke outcome');
        assert.equal(outcome.kind === 'closed' || outcome.kind === 'terminated', true);
        await settleWithin(rig.rt.finalize(), 3000, 'finalize (approval continuations done)');
        assert.equal(
          rig.broker.hasSessionGrant('sess_rpc_t1', keyFor('echo B')),
          false,
          'the new grant was revoked',
        );
        assert.equal(
          rig.broker.hasSessionGrant('sess_rpc_t1', keyFor('echo A')),
          true,
          'the previous grant is untouched',
        );
      } finally {
        await rig.dispose();
      }
    },
  );

  it('cache HIT + write fails → the pre-existing grant is NOT revoked', T, async () => {
    const rig = await readyRig();
    try {
      await seedGrant(rig, 'echo C');
      rig.t.failWrites = true;
      rig.toolStart('c1', 'bash', { command: 'echo C' });
      rig.confirm('u1', 'c1');
      const outcome = await settleWithin(rig.rt.outcome, 3000, 'cache hit failure');
      assert.equal(outcome.kind === 'closed' || outcome.kind === 'terminated', true);
      assert.equal(rig.broker.hasSessionGrant('sess_rpc_t1', keyFor('echo C')), true);
      assert.equal(
        rig.rows().filter((r) => r.command === 'echo C').length,
        1,
        'only the seed row exists (cache hit has no row)',
      );
    } finally {
      await rig.dispose();
    }
  });

  it('isPermissionRequestLive is true only while the dialog is open', T, async () => {
    const rig = await readyRig();
    try {
      rig.toolStart('c1');
      rig.confirm('u1', 'c1');
      await flush();
      const id = rig.requestIds[0]!;
      assert.equal(rig.rt.isPermissionRequestLive(id), true);
      assert.equal(rig.rt.isPermissionRequestLive('does-not-exist'), false);
      rig.broker.resolve(id, 'allow_once');
      await flush();
      assert.equal(rig.rt.isPermissionRequestLive(id), false);
      assert.equal(rig.broker.hasPending(id), false);
    } finally {
      await rig.dispose();
    }
  });
});

describe('approval pipeline failure is fatal (no unbounded retry)', () => {
  it(
    'requestApproval throwing → dialog cancelled once, run terminated, nothing confirmed, no pending',
    T,
    async () => {
      const rig = await readyRig();
      try {
        (rig.broker as unknown as { requestApproval: () => never }).requestApproval = () => {
          throw new Error('db down');
        };
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        const outcome = await settleWithin(rig.rt.outcome, 3000, 'pipeline error');
        assert.equal(outcome.kind, 'terminated');
        assert.ok(
          outcome.kind === 'terminated' && outcome.message.startsWith('approval pipeline error:'),
        );
        assert.equal(rig.uiResponses().filter((r) => r['confirmed'] === true).length, 0);
        assert.equal(
          rig.uiResponses().filter((r) => r['id'] === 'u1' && r['cancelled'] === true).length,
          1,
        );
        assert.equal(rig.broker.pendingCount(), 0);
        assert.equal(rig.proc.closed, true);
      } finally {
        await rig.dispose();
      }
    },
  );
});
describe('records during teardown never change the settled failure cause', () => {
  it(
    'an executed tool end arriving after a user deny does not turn permission_denied into ungated',
    T,
    async () => {
      const rig = await readyRig();
      try {
        rig.toolStart('c1');
        rig.confirm('u1', 'c1');
        await flush();
        rig.broker.resolve(rig.requestIds[0]!, 'deny');
        await flush(3);
        assert.equal(rig.rt.isTerminating, true);
        rig.feed({
          type: 'tool_execution_end',
          toolCallId: 'c1',
          toolName: 'bash',
          isError: false,
          durationMs: 7,
          result: 'ran?!',
        });
        const outcome = await settleWithin(rig.rt.outcome, 3000, 'deny outcome');
        assert.equal(outcome.kind === 'terminated' && outcome.cause, 'permission_denied');
        assert.equal(
          outcome.kind === 'terminated' && outcome.policyFailureKind,
          'permission_denied',
        );
      } finally {
        await rig.dispose();
      }
    },
  );
});
