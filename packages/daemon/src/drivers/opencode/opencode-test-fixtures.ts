/**
 * Test fixtures mirroring `packages/daemon/test-harness/fake-opencode` `run --format json`
 * output shapes. Plain module (not a `.test.ts`) so parser and driver tests share
 * the exact wire lines.
 */

export type RunLine = Record<string, unknown>;

function line(obj: RunLine): string {
  return JSON.stringify({ timestamp: 1_700_000_000_000, ...obj });
}

export function buildOpenCodeRunLines(
  scenario: 'happy-chat' | 'happy-tools' | 'opencode-no-step-finish' | 'exit0-error' | 'rate-limit' | 'malformed-jsonl',
  giantPayload = 'z'.repeat(96 * 1024),
): string[] {
  const sessionId = 'ses_run1';
  const head = [line({ type: 'step_start', sessionID: sessionId, part: { type: 'step-start' } })];
  switch (scenario) {
    case 'happy-chat':
      return [
        ...head,
        line({ type: 'text', sessionID: sessionId, part: { type: 'text', text: 'Hello from fake-opencode! Echo: hi' } }),
        line({ type: 'step_finish', sessionID: sessionId, part: { type: 'step-finish', reason: 'stop', cost: 0.0015, tokens: { input: 95, output: 34, reasoning: 8, cache: { read: 10, write: 0 } } } }),
      ];
    case 'happy-tools':
      return [
        ...head,
        line({ type: 'tool_use', sessionID: sessionId, part: { type: 'tool', callID: 'call_1', tool: 'read', state: { status: 'completed', input: { filePath: 'README.md' }, output: '# README\nSimulated read output.' } } }),
        line({ type: 'text', sessionID: sessionId, part: { type: 'text', text: 'Read README.md and completed tool execution.' } }),
        line({ type: 'step_finish', sessionID: sessionId, part: { type: 'step-finish', reason: 'stop', cost: 0.0015, tokens: { input: 95, output: 34, reasoning: 8, cache: { read: 10, write: 0 } } } }),
      ];
    case 'opencode-no-step-finish':
      return [...head, line({ type: 'text', sessionID: sessionId, part: { type: 'text', text: 'Partial output without step_finish.' } })];
    case 'exit0-error':
      return [...head, line({ type: 'error', sessionID: sessionId, error: { name: 'UnknownError', data: { message: 'Simulated OpenCode exit-0 logical error' } } })];
    case 'rate-limit':
      return [...head, line({ type: 'error', sessionID: sessionId, error: { name: 'RateLimitError', data: { message: '429 Too Many Requests: rate limit exceeded', statusCode: 429 } } })];
    case 'malformed-jsonl':
      return [
        ...head,
        'not-valid-json stray diagnostic banner',
        '{"type":"broken","unterminated":',
        '',
        line({ type: 'text', sessionID: sessionId, part: { type: 'text', text: giantPayload } }),
        line({ type: 'step_finish', sessionID: sessionId, part: { type: 'step-finish', reason: 'stop', cost: 0.002, tokens: { input: 95, output: 500, reasoning: 0, cache: { read: 0, write: 0 } } } }),
      ];
  }
}
