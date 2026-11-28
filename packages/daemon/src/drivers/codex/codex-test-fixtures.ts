/**
 * Test fixtures mirroring `packages/daemon/test-harness/fake-codex` `exec --json`
 * output shapes. Kept as a plain module (not a `.test.ts`) so both the parser
 * unit tests and the driver tests can reuse the exact wire lines.
 */

export type ExecLine = Record<string, unknown>;

function line(obj: ExecLine): string {
  return JSON.stringify(obj);
}

export function buildCodexExecLines(
  scenario: 'happy-chat' | 'happy-tools' | 'exit0-error' | 'rate-limit' | 'malformed-jsonl' | 'resume-memory',
  giantPayload = 'x'.repeat(96 * 1024),
): string[] {
  const threadId = scenario === 'resume-memory' ? 'codex_thr_resume' : 'codex_thr_exec1';
  const head = [
    line({ type: 'thread.started', thread_id: threadId }),
    line({ type: 'turn.started' }),
  ];
  switch (scenario) {
    case 'happy-chat':
      return [
        ...head,
        line({ type: 'item.completed', item: { id: 'item_1', type: 'reasoning', text: 'Analyzing prompt...' } }),
        line({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'Hello from fake-codex! Echo: hi' } }),
        line({ type: 'turn.completed', usage: { input_tokens: 110, cached_input_tokens: 15, output_tokens: 42 } }),
      ];
    case 'happy-tools':
      return [
        ...head,
        line({ type: 'item.started', item: { id: 'item_1', type: 'reasoning', text: '' } }),
        line({ type: 'item.completed', item: { id: 'item_1', type: 'reasoning', text: 'Analyzing prompt...' } }),
        line({ type: 'item.started', item: { id: 'item_2', type: 'command_execution', command: 'ls -la', status: 'in_progress' } }),
        line({
          type: 'item.completed',
          item: { id: 'item_2', type: 'command_execution', command: 'ls -la', aggregated_output: 'README.md\n', exit_code: 0, status: 'completed' },
        }),
        line({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'Listed files and completed tool execution.' } }),
        line({ type: 'turn.completed', usage: { input_tokens: 110, cached_input_tokens: 15, output_tokens: 42 } }),
      ];
    case 'exit0-error':
      return [...head, line({ type: 'turn.failed', error: { message: 'Simulated Codex exit-0 logical error' } })];
    case 'rate-limit':
      return [
        ...head,
        line({ type: 'error', message: '429 Too Many Requests: usage limit reached (rate_limit_exceeded)' }),
        line({ type: 'turn.failed', error: { message: '429 Too Many Requests: usage limit reached (rate_limit_exceeded)' } }),
      ];
    case 'malformed-jsonl':
      return [
        ...head,
        'not-valid-json stray diagnostic banner',
        '{"type":"broken","unterminated":',
        '',
        line({ type: 'item.completed', item: { id: 'item_giant', type: 'agent_message', text: giantPayload } }),
        line({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 500 } }),
      ];
    case 'resume-memory':
      return [
        ...head,
        line({ type: 'item.completed', item: { id: 'item_mem', type: 'agent_message', text: 'Recalled from session codex_thr_resume: CODEX-777 | prior: Remember token is CODEX-777' } }),
        line({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 35 } }),
      ];
  }
}
