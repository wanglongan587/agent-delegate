import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RawLogPointer } from '@agent-delegate/shared';
import {
  codexItemToolName,
  mapAppServerNotification,
  parseCodexApprovalParams,
  toCodexApprovalDecision,
} from './codex-notification-mapper.js';

const CTX = { runId: 'run_c1', sessionId: 'sess_c1', isCurrentTurn: (t: unknown, turn: unknown) => t === 'codex_thr_1' && (turn === undefined || turn === 'turn_1') };
const F: RawLogPointer = { filePath: '/logs/run_c1_appsrv/agent.jsonl', byteOffset: 42, byteLength: 123 };

describe('codex-notification-mapper (pure)', () => {
  it('maps deltas, tool lifecycle, usage and terminal notifications with rawPointer round-trip', () => {
    const think = mapAppServerNotification({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'codex_thr_1', turnId: 'turn_1', itemId: 'rsn_1', delta: 'Thinking...' } }, F, CTX);
    assert.equal(think.kind, 'events');
    if (think.kind === 'events') {
      assert.equal(think.events[0]!.type, 'thinking_delta');
      assert.equal((think.events[0] as { delta: string }).delta, 'Thinking...');
      assert.equal(think.events[0]!.runId, 'run_c1');
      assert.equal(think.events[0]!.sessionId, 'sess_c1');
    }

    const text = mapAppServerNotification({ method: 'item/agentMessage/delta', params: { threadId: 'codex_thr_1', turnId: 'turn_1', itemId: 'msg_1', delta: 'Hello' } }, F, CTX);
    assert.equal(text.kind, 'events');
    if (text.kind === 'events') {
      assert.equal(text.events[0]!.type, 'text_delta');
    }

    const started = mapAppServerNotification({ method: 'item/started', params: { threadId: 'codex_thr_1', turnId: 'turn_1', item: { id: 'cmd_1', type: 'commandExecution', command: 'ls -la', status: 'inProgress' } } }, F, CTX);
    assert.equal(started.kind, 'events');
    if (started.kind === 'events') {
      const ev = started.events[0]!;
      assert.equal(ev.type, 'tool_call_started');
      if (ev.type === 'tool_call_started') {
        assert.equal(ev.toolCallId, 'cmd_1');
        assert.equal(ev.toolName, 'commandExecution');
        assert.equal(ev.category, 'bash');
        assert.deepEqual(ev.input, { command: 'ls -la' });
        assert.deepEqual(ev.rawPointer, F);
      }
    }

    const out = mapAppServerNotification({ method: 'item/commandExecution/outputDelta', params: { threadId: 'codex_thr_1', turnId: 'turn_1', itemId: 'cmd_1', delta: 'README.md\n' } }, F, CTX);
    if (out.kind === 'events') {
      const ev = out.events[0]!;
      assert.equal(ev.type, 'tool_call_updated');
      if (ev.type === 'tool_call_updated') {
        assert.equal(ev.outputDelta, 'README.md\n');
        assert.equal(ev.category, 'bash');
        assert.deepEqual(ev.rawPointer, F);
      } else {
        assert.fail('expected tool_call_updated');
      }
    } else {
      assert.fail('expected events');
    }

    const done = mapAppServerNotification({ method: 'item/completed', params: { threadId: 'codex_thr_1', turnId: 'turn_1', item: { id: 'cmd_1', type: 'commandExecution', command: 'ls -la', aggregatedOutput: 'README.md\n', exitCode: 0, status: 'completed' } } }, F, CTX);
    if (done.kind === 'events') {
      const ev = done.events[0]!;
      assert.equal(ev.type, 'tool_call_finished');
      if (ev.type === 'tool_call_finished') {
        assert.equal(ev.isError, false);
        assert.deepEqual(ev.output, { exitCode: 0, status: 'completed', aggregatedOutput: 'README.md\n', command: 'ls -la' });
      } else {
        assert.fail('expected tool_call_finished');
      }
    } else {
      assert.fail('expected events');
    }

    const usage = mapAppServerNotification({ method: 'thread/tokenUsage/updated', params: { threadId: 'codex_thr_1', turnId: 'turn_1', tokenUsage: { last: { inputTokens: 90, cachedInputTokens: 10, outputTokens: 32, reasoningOutputTokens: 8, totalTokens: 130 } } } }, F, CTX);
    if (usage.kind === 'events') {
      const ev = usage.events[0]!;
      assert.equal(ev.type, 'usage_updated');
      if (ev.type === 'usage_updated') {
        assert.deepEqual([ev.inputTokens, ev.outputTokens, ev.cachedInputTokens, ev.reasoningTokens], [90, 32, 10, 8]);
      }
    } else {
      assert.fail('expected usage events');
    }
  });

  it('declined tool -> isError:true with status declined; non-zero exit -> isError', () => {
    const declined = mapAppServerNotification({ method: 'item/completed', params: { threadId: 'codex_thr_1', turnId: 'turn_1', item: { id: 'cmd_perm_1', type: 'commandExecution', command: 'git push', aggregatedOutput: 'Permission declined by user.', exitCode: 1, status: 'declined' } } }, F, CTX);
    if (declined.kind === 'events' && declined.events[0]!.type === 'tool_call_finished') {
      assert.equal(declined.events[0]!.isError, true);
      assert.deepEqual(declined.events[0]!.output, { exitCode: 1, status: 'declined', aggregatedOutput: 'Permission declined by user.', command: 'git push' });
    } else {
      assert.fail('expected tool_call_finished');
    }
  });

  it('turn/completed maps completed/failed/interrupted with error info', () => {
    const ok = mapAppServerNotification({ method: 'turn/completed', params: { threadId: 'codex_thr_1', turnId: 'turn_1', turn: { id: 'turn_1', status: 'completed' } } }, F, CTX);
    assert.deepEqual(ok, { kind: 'terminal', status: 'completed', errorMessage: null, errorCode: null });

    const failed = mapAppServerNotification({ method: 'turn/completed', params: { threadId: 'codex_thr_1', turnId: 'turn_1', turn: { id: 'turn_1', status: 'failed', error: { message: '429 Too Many Requests', codexErrorInfo: 'UsageLimitExceeded' } } } }, F, CTX);
    assert.deepEqual(failed, { kind: 'terminal', status: 'failed', errorMessage: '429 Too Many Requests', errorCode: 'UsageLimitExceeded' });

    const interrupted = mapAppServerNotification({ method: 'turn/completed', params: { threadId: 'codex_thr_1', turnId: 'turn_1', turn: { id: 'turn_1', status: 'interrupted' } } }, F, CTX);
    assert.equal(interrupted.kind === 'terminal' ? interrupted.status : null, 'interrupted');
  });

  it('ignores unknown methods, other threads/turns, empty deltas and malformed params', () => {
    assert.deepEqual(mapAppServerNotification({ method: 'thread/started', params: { thread: { id: 'x' } } }, F, CTX), { kind: 'ignored' });
    assert.deepEqual(mapAppServerNotification({ method: 'item/agentMessage/delta', params: { threadId: 'codex_thr_OTHER', turnId: 'turn_1', delta: 'x' } }, F, CTX), { kind: 'ignored' });
    assert.deepEqual(mapAppServerNotification({ method: 'item/agentMessage/delta', params: { threadId: 'codex_thr_1', turnId: 'turn_1', delta: '' } }, F, CTX), { kind: 'ignored' });
    assert.deepEqual(mapAppServerNotification({ method: 'item/started', params: { threadId: 'codex_thr_1', turnId: 'turn_1', item: 'nope' } }, F, CTX), { kind: 'ignored' });
    assert.deepEqual(mapAppServerNotification({ method: 'turn/started', params: { threadId: 'codex_thr_1', turn: { id: 'turn_1' } } }, F, CTX), { kind: 'ignored' });
    // turn/started has no turnId: accepted by isCurrentTurn when turn is undefined -> still ignored (confirmation only).
  });

  it('codexItemToolName, parseCodexApprovalParams, toCodexApprovalDecision', () => {
    assert.equal(codexItemToolName('commandExecution'), 'commandExecution');
    assert.equal(codexItemToolName('fileChange'), 'apply_patch');
    assert.equal(codexItemToolName('weird'), 'weird');
    assert.deepEqual(parseCodexApprovalParams({ threadId: 't', turnId: 'u', itemId: 'i', command: 'git push origin main', reason: 'r' }), {
      threadId: 't',
      turnId: 'u',
      itemId: 'i',
      command: 'git push origin main',
      reason: 'r',
    });
    assert.equal(parseCodexApprovalParams({ command: '' }), null);
    assert.equal(parseCodexApprovalParams({ command: 42 }), null);
    assert.equal(toCodexApprovalDecision('allow_once'), 'accept');
    assert.equal(toCodexApprovalDecision('allow_session'), 'acceptForSession');
    assert.equal(toCodexApprovalDecision('deny'), 'decline');
  });
});
