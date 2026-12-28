export type ExecLine = Record<string, unknown>;
export type RunLine = Record<string, unknown>;

function jsonLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

/**
 * 1. Claude Code (`claude -p --output-format stream-json --verbose`) sanitized wire transcripts.
 */
export function buildClaudeStreamJsonLines(
  scenario: 'happy-tools' | 'rate-limit' | 'malformed-jsonl',
): string[] {
  const sessionId = 'claude_sess_replay_1';
  const initFrame = jsonLine({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model: 'claude-sonnet-4-6',
  });

  switch (scenario) {
    case 'happy-tools':
      return [
        initFrame,
        jsonLine({
          type: 'stream_event',
          session_id: sessionId,
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'Inspecting workspace files...' },
          },
        }),
        jsonLine({
          type: 'assistant',
          session_id: sessionId,
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_read_1',
                name: 'Read',
                input: { file_path: 'README.md' },
              },
            ],
          },
        }),
        jsonLine({
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_read_1',
                content: '# Agent Delegate\nSanitized README content.',
                is_error: false,
              },
            ],
          },
        }),
        jsonLine({
          type: 'stream_event',
          session_id: sessionId,
          event: {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: 'Completed README inspection.' },
          },
        }),
        jsonLine({
          type: 'result',
          subtype: 'success',
          is_error: false,
          duration_ms: 420,
          result: 'Completed README inspection.',
          session_id: sessionId,
          total_cost_usd: 0.0042,
          usage: {
            input_tokens: 180,
            output_tokens: 45,
            cache_read_input_tokens: 60,
          },
        }),
      ];
    case 'rate-limit':
      return [
        initFrame,
        jsonLine({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          duration_ms: 95,
          result: '429 Too Many Requests: Claude usage limit exceeded',
          errors: ['rate_limit_error: 429 Too Many Requests'],
          session_id: sessionId,
        }),
      ];
    case 'malformed-jsonl':
      return [
        'stray diagnostic banner before init',
        initFrame,
        '{"type":"broken_frame"',
        jsonLine({
          type: 'stream_event',
          session_id: sessionId,
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Recovered after malformed frame.' },
          },
        }),
        jsonLine({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Recovered after malformed frame.',
          session_id: sessionId,
          usage: { input_tokens: 50, output_tokens: 12 },
        }),
      ];
  }
}

/**
 * 2. OpenAI Codex (`codex exec --json`) sanitized wire transcripts.
 */
export function buildCodexExecLines(
  scenario:
    | 'happy-chat'
    | 'happy-tools'
    | 'exit0-error'
    | 'rate-limit'
    | 'malformed-jsonl'
    | 'resume-memory',
  giantPayload = 'x'.repeat(96 * 1024),
): string[] {
  const threadId = scenario === 'resume-memory' ? 'codex_thr_resume' : 'codex_thr_exec1';
  const head = [
    jsonLine({ type: 'thread.started', thread_id: threadId }),
    jsonLine({ type: 'turn.started' }),
  ];
  switch (scenario) {
    case 'happy-chat':
      return [
        ...head,
        jsonLine({
          type: 'item.completed',
          item: { id: 'item_1', type: 'reasoning', text: 'Analyzing prompt...' },
        }),
        jsonLine({
          type: 'item.completed',
          item: { id: 'item_2', type: 'agent_message', text: 'Hello from fake-codex! Echo: hi' },
        }),
        jsonLine({
          type: 'turn.completed',
          usage: { input_tokens: 110, cached_input_tokens: 15, output_tokens: 42 },
        }),
      ];
    case 'happy-tools':
      return [
        ...head,
        jsonLine({ type: 'item.started', item: { id: 'item_1', type: 'reasoning', text: '' } }),
        jsonLine({
          type: 'item.completed',
          item: { id: 'item_1', type: 'reasoning', text: 'Analyzing prompt...' },
        }),
        jsonLine({
          type: 'item.started',
          item: {
            id: 'item_2',
            type: 'command_execution',
            command: 'ls -la',
            status: 'in_progress',
          },
        }),
        jsonLine({
          type: 'item.completed',
          item: {
            id: 'item_2',
            type: 'command_execution',
            command: 'ls -la',
            aggregated_output: 'README.md\n',
            exit_code: 0,
            status: 'completed',
          },
        }),
        jsonLine({
          type: 'item.completed',
          item: {
            id: 'item_3',
            type: 'agent_message',
            text: 'Listed files and completed tool execution.',
          },
        }),
        jsonLine({
          type: 'turn.completed',
          usage: { input_tokens: 110, cached_input_tokens: 15, output_tokens: 42 },
        }),
      ];
    case 'exit0-error':
      return [
        ...head,
        jsonLine({
          type: 'turn.failed',
          error: { message: 'Simulated Codex exit-0 logical error' },
        }),
      ];
    case 'rate-limit':
      return [
        ...head,
        jsonLine({
          type: 'error',
          message: '429 Too Many Requests: usage limit reached (rate_limit_exceeded)',
        }),
        jsonLine({
          type: 'turn.failed',
          error: { message: '429 Too Many Requests: usage limit reached (rate_limit_exceeded)' },
        }),
      ];
    case 'malformed-jsonl':
      return [
        ...head,
        'not-valid-json stray diagnostic banner',
        '{"type":"broken","unterminated":',
        '',
        jsonLine({
          type: 'item.completed',
          item: { id: 'item_giant', type: 'agent_message', text: giantPayload },
        }),
        jsonLine({
          type: 'turn.completed',
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 500 },
        }),
      ];
    case 'resume-memory':
      return [
        ...head,
        jsonLine({
          type: 'item.completed',
          item: {
            id: 'item_r',
            type: 'agent_message',
            text: 'Recalled from session codex_thr_resume: CODEX-777',
          },
        }),
        jsonLine({
          type: 'turn.completed',
          usage: { input_tokens: 140, cached_input_tokens: 80, output_tokens: 20 },
        }),
      ];
  }
}

/**
 * 3. OpenCode (`opencode run --format json`) sanitized wire transcripts.
 */
export function buildOpenCodeRunLines(
  scenario:
    | 'happy-chat'
    | 'happy-tools'
    | 'opencode-no-step-finish'
    | 'exit0-error'
    | 'rate-limit'
    | 'malformed-jsonl',
  giantPayload = 'z'.repeat(96 * 1024),
): string[] {
  const sessionId = 'ses_run1';
  const tsLine = (obj: RunLine) => JSON.stringify({ timestamp: 1_700_000_000_000, ...obj });
  const head = [tsLine({ type: 'step_start', sessionID: sessionId, part: { type: 'step-start' } })];
  switch (scenario) {
    case 'happy-chat':
      return [
        ...head,
        tsLine({
          type: 'text',
          sessionID: sessionId,
          part: { type: 'text', text: 'Hello from fake-opencode! Echo: hi' },
        }),
        tsLine({
          type: 'step_finish',
          sessionID: sessionId,
          part: {
            type: 'step-finish',
            reason: 'stop',
            cost: 0.0015,
            tokens: { input: 95, output: 34, reasoning: 8, cache: { read: 10, write: 0 } },
          },
        }),
      ];
    case 'happy-tools':
      return [
        ...head,
        tsLine({
          type: 'tool_use',
          sessionID: sessionId,
          part: {
            type: 'tool',
            callID: 'call_1',
            tool: 'read',
            state: {
              status: 'completed',
              input: { filePath: 'README.md' },
              output: '# README\nSimulated read output.',
            },
          },
        }),
        tsLine({
          type: 'text',
          sessionID: sessionId,
          part: { type: 'text', text: 'Read README.md and completed tool execution.' },
        }),
        tsLine({
          type: 'step_finish',
          sessionID: sessionId,
          part: {
            type: 'step-finish',
            reason: 'stop',
            cost: 0.0015,
            tokens: { input: 95, output: 34, reasoning: 8, cache: { read: 10, write: 0 } },
          },
        }),
      ];
    case 'opencode-no-step-finish':
      return [
        ...head,
        tsLine({
          type: 'text',
          sessionID: sessionId,
          part: { type: 'text', text: 'Partial output without step_finish.' },
        }),
      ];
    case 'exit0-error':
      return [
        ...head,
        tsLine({
          type: 'error',
          sessionID: sessionId,
          error: {
            name: 'UnknownError',
            data: { message: 'Simulated OpenCode exit-0 logical error' },
          },
        }),
      ];
    case 'rate-limit':
      return [
        ...head,
        tsLine({
          type: 'error',
          sessionID: sessionId,
          error: {
            name: 'RateLimitError',
            data: { message: '429 Too Many Requests: rate limit exceeded', statusCode: 429 },
          },
        }),
      ];
    case 'malformed-jsonl':
      return [
        ...head,
        'not-valid-json stray diagnostic banner',
        '{"type":"broken","unterminated":',
        '',
        tsLine({
          type: 'text',
          sessionID: sessionId,
          part: { type: 'text', text: giantPayload },
        }),
        tsLine({
          type: 'step_finish',
          sessionID: sessionId,
          part: {
            type: 'step-finish',
            reason: 'stop',
            cost: 0.002,
            tokens: { input: 95, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        }),
      ];
  }
}

/**
 * 4. Pi (`pi --mode json` / RPC) sanitized wire transcripts.
 */
export function buildPiStreamLines(
  scenario: 'happy-tools' | 'error-stop' | 'malformed-jsonl',
): string[] {
  const sessionId = 'pi_sess_replay_1';
  const sessionHeader = jsonLine({ type: 'session', id: sessionId });
  switch (scenario) {
    case 'happy-tools':
      return [
        sessionHeader,
        jsonLine({ type: 'agent_start' }),
        jsonLine({ type: 'turn_start' }),
        jsonLine({
          type: 'message_update',
          assistantMessageEvent: {
            type: 'thinking_delta',
            contentIndex: 0,
            delta: 'Checking package manifest...',
          },
        }),
        jsonLine({
          type: 'tool_execution_start',
          toolCallId: 'pi_call_1',
          toolName: 'read',
          args: { path: 'package.json' },
        }),
        jsonLine({
          type: 'tool_execution_end',
          toolCallId: 'pi_call_1',
          toolName: 'read',
          isError: false,
          result: { content: [{ type: 'text', text: '{"name":"agent-delegate"}' }] },
        }),
        jsonLine({
          type: 'message_update',
          assistantMessageEvent: {
            type: 'text_delta',
            contentIndex: 1,
            delta: 'Verified package.json.',
          },
        }),
        jsonLine({
          type: 'turn_end',
          message: {
            role: 'assistant',
            stopReason: 'stop',
            usage: { input: 120, output: 28, cacheRead: 40, cost: { total: 0.0011 } },
          },
        }),
        jsonLine({
          type: 'agent_end',
          messages: [
            {
              role: 'assistant',
              stopReason: 'stop',
              usage: { input: 120, output: 28, cacheRead: 40, cost: { total: 0.0011 } },
            },
          ],
        }),
      ];
    case 'error-stop':
      return [
        sessionHeader,
        jsonLine({
          type: 'agent_end',
          messages: [
            {
              role: 'assistant',
              stopReason: 'error',
              errorMessage: '429 Too Many Requests: Pi provider rate limit',
            },
          ],
        }),
      ];
    case 'malformed-jsonl':
      return [
        'non-json diagnostic preamble',
        sessionHeader,
        '{broken_pi_line',
        jsonLine({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'Pi recovered cleanly.' },
        }),
        jsonLine({
          type: 'agent_end',
          messages: [
            {
              role: 'assistant',
              stopReason: 'stop',
              usage: { input: 30, output: 10 },
            },
          ],
        }),
      ];
  }
}

/**
 * 5. Google Antigravity (`agy` ACP JSON-RPC `session/update`) sanitized wire transcripts.
 */
export function buildAntigravityAcpUpdates(
  scenario: 'happy-mcp-unwrap' | 'diff-and-usage',
): Array<Record<string, unknown>> {
  const sessionId = 'agy_sess_replay_1';
  switch (scenario) {
    case 'happy-mcp-unwrap':
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Planning DAG subtasks via Planner MCP...' },
          },
        },
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'agy_tc_1',
            name: 'call_mcp_tool',
            title: 'Invoke list_roster_agents',
            kind: 'other',
            status: 'in_progress',
            rawInput: {
              ServerName: 'agent_delegate',
              ToolName: 'list_roster_agents',
              Arguments: {},
            },
          },
        },
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agy_tc_1',
            status: 'completed',
            rawOutput: { agents: [], activeTotalRuns: 0, globalMaxParallel: 4 },
          },
        },
        {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Roster inspected and ready to delegate.' },
          },
        },
      ];
    case 'diff-and-usage':
      return [
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'agy_tc_edit_1',
            name: 'edit_file',
            kind: 'edit',
            status: 'in_progress',
            rawInput: { Path: 'src/index.ts' },
          },
        },
        {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agy_tc_edit_1',
            status: 'completed',
            content: [{ type: 'diff', path: 'src/index.ts', newText: 'export const ok = true;' }],
          },
        },
        {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Applied edit.' },
          },
        },
      ];
  }
}
