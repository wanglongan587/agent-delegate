import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RawLogPointer } from '@agent-delegate/contracts';
import { createCodexExecState, parseCodexExecLine } from './codex-exec-parser.js';
import { buildCodexExecLines, type ExecLine } from '@agent-delegate/test-kit';

const CTX = { runId: 'run_exec', sessionId: 'sess_exec' };
const F: RawLogPointer = { filePath: '/logs/run_exec/agent.jsonl', byteOffset: 0, byteLength: 10 };

describe('codex-exec-parser (pure)', () => {
  it('parses the happy-chat line sequence and accumulates text + usage + nativeSessionId', () => {
    let state = createCodexExecState();
    const events = [];
    for (const line of buildCodexExecLines('happy-chat')) {
      const parsed = parseCodexExecLine(line, state, F, CTX);
      state = parsed.state;
      if (parsed.kind === 'events') {
        events.push(...parsed.events);
      }
    }
    assert.equal(state.nativeSessionId, 'codex_thr_exec1');
    assert.equal(state.text, 'Hello from fake-codex! Echo: hi');
    assert.deepEqual(state.usage, { inputTokens: 110, outputTokens: 42, cachedInputTokens: 15 });
    assert.equal(state.terminal, 'completed');
    assert.deepEqual(
      events.map((e) => e.type),
      ['thinking_delta', 'text_delta', 'usage_updated'],
    );
    assert.ok(events.every((e) => e.runId === 'run_exec' && e.sessionId === 'sess_exec'));
  });

  it('emits tool_call_started/finished for command_execution items with rawPointer and isError', () => {
    let state = createCodexExecState();
    const events = [];
    for (const line of buildCodexExecLines('happy-tools')) {
      const parsed = parseCodexExecLine(line, state, { ...F, byteOffset: 77, byteLength: 99 }, CTX);
      state = parsed.state;
      if (parsed.kind === 'events') {
        events.push(...parsed.events);
      }
    }
    const started = events.find((e) => e.type === 'tool_call_started');
    const finished = events.find((e) => e.type === 'tool_call_finished');
    assert.ok(started && started.type === 'tool_call_started');
    assert.equal(started.toolCallId, 'item_2');
    assert.equal(started.toolName, 'commandExecution');
    assert.equal(started.category, 'bash');
    assert.deepEqual(started.input, { command: 'ls -la' });
    assert.deepEqual(started.rawPointer, { filePath: F.filePath, byteOffset: 77, byteLength: 99 });
    assert.ok(finished && finished.type === 'tool_call_finished');
    assert.equal(finished.isError, false);
    assert.deepEqual(finished.output, {
      exitCode: 0,
      status: 'completed',
      aggregatedOutput: 'README.md\n',
      command: 'ls -la',
    });
    assert.ok(state.finishedTools.has('item_2'));
    assert.equal(state.text, 'Listed files and completed tool execution.');
  });

  it('turn.failed (exit-0 error) sets terminal=failed with the error message', () => {
    let state = createCodexExecState();
    for (const line of buildCodexExecLines('exit0-error')) {
      state = parseCodexExecLine(line, state, F, CTX).state;
    }
    assert.equal(state.terminal, 'failed');
    assert.equal(state.errorMessage, 'Simulated Codex exit-0 logical error');
    assert.equal(state.sawErrorLine, false);
  });

  it('error line (rate limit) sets terminal=error and sawErrorLine', () => {
    let state = createCodexExecState();
    for (const line of buildCodexExecLines('rate-limit')) {
      state = parseCodexExecLine(line, state, F, CTX).state;
    }
    assert.equal(state.terminal, 'error');
    assert.equal(state.sawErrorLine, true);
    assert.match(state.errorMessage ?? '', /429/);
  });

  it('tolerates stray banners, broken JSON, empty lines and a 96 KiB payload (malformed-jsonl)', () => {
    let state = createCodexExecState();
    const giant = 'x'.repeat(96 * 1024);
    const events = [];
    for (const line of buildCodexExecLines('malformed-jsonl', giant)) {
      const parsed = parseCodexExecLine(line, state, F, CTX);
      state = parsed.state;
      if (parsed.kind === 'events') {
        events.push(...parsed.events);
      }
    }
    assert.equal(state.text, giant);
    assert.equal(state.terminal, 'completed');
    const textEv = events.find((e) => e.type === 'text_delta');
    assert.ok(textEv && textEv.type === 'text_delta' && textEv.delta === giant);
  });

  it('resume keeps thread id from the line and recalls memory text', () => {
    let state = createCodexExecState();
    for (const line of buildCodexExecLines('resume-memory')) {
      state = parseCodexExecLine(line, state, F, CTX).state;
    }
    assert.equal(state.nativeSessionId, 'codex_thr_resume');
    assert.match(state.text, /Recalled from session codex_thr_resume: CODEX-777/);
  });

  it('ignores non-object JSON and unknown types', () => {
    let state = createCodexExecState();
    const parsed1 = parseCodexExecLine('[1,2]', state, F, CTX);
    assert.equal(parsed1.kind, 'ignored');
    const parsed2 = parseCodexExecLine(
      JSON.stringify({ type: 'something.else', item: {} }),
      parsed1.state,
      F,
      CTX,
    );
    assert.equal(parsed2.kind, 'ignored');
    state = parsed2.state;
    assert.equal(state.terminal, null);
  });

  it('AD-17: detects permission/sandbox denial on mutating tools while ignoring benign ENOENT failures', () => {
    // 1. Real Codex exec sandbox/approval rejection: command_execution status=failed, exit_code=null, empty output
    let deniedNullExit = createCodexExecState();
    for (const raw of [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_ad17_1' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'cmd_1',
          type: 'command_execution',
          command: 'echo hi > out.txt',
          aggregated_output: '',
          exit_code: null,
          status: 'failed',
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ]) {
      deniedNullExit = parseCodexExecLine(raw, deniedNullExit, F, CTX).state;
    }
    assert.equal(deniedNullExit.terminal, 'completed');
    assert.ok(deniedNullExit.permissionDeniedError !== null);
    assert.match(deniedNullExit.permissionDeniedError!, /permission\/sandbox denial/i);

    // 2. Explicit permission/sandbox error with exit_code=1
    let deniedMsg = createCodexExecState();
    deniedMsg = parseCodexExecLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'cmd_2',
          type: 'command_execution',
          command: 'touch out.txt',
          aggregated_output: 'touch: cannot touch out.txt: Read-only file system',
          exit_code: 1,
          status: 'failed',
        },
      }),
      deniedMsg,
      F,
      CTX,
    ).state;
    assert.ok(deniedMsg.permissionDeniedError !== null);

    // 3. file_change declined
    let fileDeclined = createCodexExecState();
    fileDeclined = parseCodexExecLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'fc_1',
          type: 'file_change',
          changes: [{ path: 'a.txt', kind: 'add' }],
          status: 'declined',
        },
      }),
      fileDeclined,
      F,
      CTX,
    ).state;
    assert.ok(fileDeclined.permissionDeniedError !== null);

    // 4. Benign read probe ENOENT with exit_code=1 -> permissionDeniedError stays null
    let benignEnoent = createCodexExecState();
    benignEnoent = parseCodexExecLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'cmd_read',
          type: 'command_execution',
          command: 'cat missing.txt',
          aggregated_output: 'cat: missing.txt: No such file or directory',
          exit_code: 1,
          status: 'failed',
        },
      }),
      benignEnoent,
      F,
      CTX,
    ).state;
    assert.equal(benignEnoent.permissionDeniedError, null);
  });
});

describe('codex-test-fixtures (exec line builder)', () => {
  it('builds the exact fake-codex exec --json line shapes', () => {
    const lines: ExecLine[] = buildCodexExecLines('happy-chat').map(
      (l) => JSON.parse(l) as ExecLine,
    );
    assert.deepEqual(
      lines.map((l) => l['type']),
      ['thread.started', 'turn.started', 'item.completed', 'item.completed', 'turn.completed'],
    );
  });
});
