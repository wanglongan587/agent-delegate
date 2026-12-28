import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import type { EventEnvelope, Message, ToolCallFullOutputResponse } from '@agent-delegate/contracts';
import { ApiClient } from '../../shared/api/api-client.js';
import { isClickableBacktickPath, isLocalFileHref } from '../../shared/lib/path-linkifier.js';
import {
  detectLanguageFromPathOrHint,
  type LanguageFamily,
  MAX_HIGHLIGHT_LINE_LENGTH,
  MAX_HIGHLIGHT_TOTAL_LINES,
  renderHighlightedLine,
  tokenizeCodeLine,
} from '../../shared/lib/syntax-highlight.js';
import { KEYWORDS_BY_LANG } from '../../shared/lib/syntax-keywords.js';
import { createChatStore } from './model.js';

function makeMockResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeEnvelope(
  seqId: number,
  eventType: string,
  payload: unknown,
  extra?: { workspaceId?: string | null; channelId?: string | null; runId?: string | null },
): EventEnvelope {
  return {
    seq_id: seqId,
    event_type: eventType,
    workspace_id: extra?.workspaceId ?? 'ws_1',
    channel_id: extra?.channelId ?? 'ch_1',
    run_id: extra?.runId ?? null,
    created_at: '2026-12-09T00:00:00.000Z',
    payload,
  };
}

function makeAgentMessage(id: number, channelId: string, runId: string): Message {
  return {
    id,
    channelId,
    senderType: 'agent',
    senderAgentId: 'agent_1',
    content: 'Persisted reply',
    metadata: { runId },
    createdAt: '2026-12-09T00:00:05.000Z',
  };
}

describe('Phase 6 syntax-highlight.ts (15 languages + lowlight + line-length guard)', () => {
  it('supports all 15 LanguageFamily members + plain and exhaustively maps KEYWORDS_BY_LANG', () => {
    const allFamilies: LanguageFamily[] = [
      'typescript',
      'javascript',
      'xml',
      'css',
      'json',
      'bash',
      'python',
      'rust',
      'go',
      'sql',
      'yaml',
      'ini',
      'markdown',
      'diff',
      'powershell',
      'plain',
    ];
    for (const fam of allFamilies) {
      assert.ok(KEYWORDS_BY_LANG[fam] instanceof Set, `Missing KEYWORDS_BY_LANG.${fam}`);
    }

    assert.equal(detectLanguageFromPathOrHint('src/app.tsx'), 'typescript');
    assert.equal(detectLanguageFromPathOrHint('index.mjs'), 'javascript');
    assert.equal(detectLanguageFromPathOrHint('index.html'), 'xml');
    assert.equal(detectLanguageFromPathOrHint('styles.scss'), 'css');
    assert.equal(detectLanguageFromPathOrHint('package.json'), 'json');
    assert.equal(detectLanguageFromPathOrHint('run.sh'), 'bash');
    assert.equal(detectLanguageFromPathOrHint('train.py'), 'python');
    assert.equal(detectLanguageFromPathOrHint('main.rs'), 'rust');
    assert.equal(detectLanguageFromPathOrHint('server.go'), 'go');
    assert.equal(detectLanguageFromPathOrHint('schema.sql'), 'sql');
    assert.equal(detectLanguageFromPathOrHint('config.yaml'), 'yaml');
    assert.equal(detectLanguageFromPathOrHint('Cargo.toml'), 'ini');
    assert.equal(detectLanguageFromPathOrHint('README.md'), 'markdown');
    assert.equal(detectLanguageFromPathOrHint('changes.diff'), 'diff');
    assert.equal(detectLanguageFromPathOrHint('deploy.ps1'), 'powershell');
    assert.equal(detectLanguageFromPathOrHint('powershell'), 'powershell');
    assert.equal(detectLanguageFromPathOrHint('unknown.xyz'), 'plain');
  });

  it('highlights PowerShell, Go, Diff, TypeScript, and degrades >1000-char lines cleanly', () => {
    assert.equal(MAX_HIGHLIGHT_LINE_LENGTH, 1_000);
    assert.equal(MAX_HIGHLIGHT_TOTAL_LINES, 5_000);

    const psTokens = tokenizeCodeLine('if ($true) { Write-Host "hello" }', 'script.ps1');
    assert.ok(psTokens.some((t) => t.kind === 'kw' && t.text === 'if'));
    assert.ok(psTokens.some((t) => t.kind === 'str' && t.text.includes('hello')));

    const goTokens = tokenizeCodeLine('func main() { return }', 'main.go');
    assert.ok(goTokens.some((t) => t.kind === 'kw' && t.text === 'func'));
    assert.ok(goTokens.some((t) => t.kind === 'kw' && t.text === 'return'));

    const diffTokens = tokenizeCodeLine('+const added = 1;', 'patch.diff');
    assert.ok(diffTokens.some((t) => t.kind === 'str'));

    const rendered = renderHighlightedLine('const x = 1;', 'ts', 'k');
    assert.ok(Array.isArray(rendered));

    const longLine = 'const a = "' + 'x'.repeat(1_000) + '";';
    assert.deepEqual(tokenizeCodeLine(longLine, 'index.ts'), [{ kind: 'plain', text: longLine }]);
    assert.equal(renderHighlightedLine(longLine, 'index.ts', 'long'), longLine);
  });
});

describe('Phase 6 path-linkifier.ts (spaces, HTTP route rejection, shell operators, Unicode)', () => {
  it('allows decoded spaces in isLocalFileHref while rejecting ASCII control chars', () => {
    assert.equal(isLocalFileHref('docs/my file.md#L3'), true);
    assert.equal(isLocalFileHref('docs/设计方案.md#L12'), true);
    assert.equal(isLocalFileHref('docs/bad\nfile.md'), false);
    assert.equal(isLocalFileHref('docs/bad\x00file.md'), false);
    assert.equal(isLocalFileHref('docs/bad\x7Ffile.md'), false);
  });

  it('rejects shell operators, quotes, and leading / HTTP routes unless in knownFiles, while allowing Unicode & parens', () => {
    const known = new Set(['AGENTS.md', '/opt/app/config.json']);

    // Allowed paths
    assert.equal(isClickableBacktickPath('docs/设计方案.md#L12', known), true);
    assert.equal(isClickableBacktickPath('D:/repo/oauth(1).html#L426', known), true);
    assert.equal(isClickableBacktickPath('src/oauth(1).html', known), true);
    assert.equal(isClickableBacktickPath('file:///D:/a.ts#L10', known), true);
    assert.equal(isClickableBacktickPath('AGENTS.md', known), true);
    assert.equal(isClickableBacktickPath('/opt/app/config.json#L4', known), true);

    // Rejected HTTP routes starting with /
    assert.equal(isClickableBacktickPath('/api/workspaces', known), false);
    assert.equal(isClickableBacktickPath('/api/workspaces/foo.json', known), false);
    assert.equal(isClickableBacktickPath('/saaslogin/oauth2/v1/token', known), false);
    assert.equal(isClickableBacktickPath('/token', known), false);

    // Rejected shell operators & quotes
    assert.equal(isClickableBacktickPath('"src/app.ts"', known), false);
    assert.equal(isClickableBacktickPath("'src/app.ts'", known), false);
    assert.equal(isClickableBacktickPath('src/app.ts|cat', known), false);
    assert.equal(isClickableBacktickPath('src/app.ts;rm', known), false);
    assert.equal(isClickableBacktickPath('src/app.ts&bg', known), false);
    assert.equal(isClickableBacktickPath('$HOME/app.ts', known), false);
    assert.equal(isClickableBacktickPath('src/<app>.ts', known), false);
  });
});

describe('Phase 6 api-client.ts extensions', () => {
  it('passes includeTimelineOutput, subtaskId, runId, and calls getToolCallFullOutput', async () => {
    const requestedUrls: string[] = [];
    const expectedOutput: ToolCallFullOutputResponse = {
      runId: 'run_1',
      toolCallId: 'tc_1',
      output: 'full output',
      outputBytes: 11,
      truncated: false,
      toolName: 'bash',
      command: 'echo hi',
      isError: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_api',
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.includes('/tool-calls/')) {
          return makeMockResponse(200, expectedOutput);
        }
        if (url.includes('/files/raw')) {
          return new Response(new Blob(['png']), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        return makeMockResponse(200, { messages: [] });
      },
    });

    await api.listMessages('ch_1', { afterId: 5, limit: 50, includeTimelineOutput: true });
    await api.getWorkspaceFileContent('ws_1', {
      channelId: 'ch_1',
      subtaskId: 'sub_1',
      runId: 'run_1',
      path: 'src/a.ts',
    });
    await api.getWorkspaceFileBlob('ws_1', {
      channelId: 'ch_1',
      subtaskId: 'sub_2',
      runId: 'run_2',
      path: 'img/a.png',
    });
    const full = await api.getToolCallFullOutput('run_1', 'tc_1', { messageId: 42 });

    assert.equal(
      requestedUrls[0],
      'http://127.0.0.1:4123/api/channels/ch_1/messages?afterId=5&limit=50&includeTimelineOutput=true',
    );
    assert.match(
      requestedUrls[1]!,
      /\/api\/workspaces\/ws_1\/files\/content\?channelId=ch_1&subtaskId=sub_1&runId=run_1&path=src%2Fa\.ts/,
    );
    assert.match(
      requestedUrls[2]!,
      /\/api\/workspaces\/ws_1\/files\/raw\?channelId=ch_1&subtaskId=sub_2&runId=run_2&path=img%2Fa\.png/,
    );
    assert.equal(
      requestedUrls[3],
      'http://127.0.0.1:4123/api/driver-runs/run_1/tool-calls/tc_1/output?messageId=42',
    );
    assert.deepEqual(full, expectedOutput);
  });
});

describe('Phase 6 chat-store.ts 4-state stream machine, markers, timers & pruning', () => {
  it('handles completed_pending_persist -> message.created settlement and closes running tool calls', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let loadCalls = 0;
      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async (url) => {
          if (url.includes('/messages')) {
            loadCalls += 1;
            return makeMockResponse(200, { messages: [] });
          }
          return makeMockResponse(200, { ok: true, aborted: true });
        },
      });
      const store = createChatStore({ getApiClient: () => api });

      store.getState().handleDomainEvent(
        makeEnvelope(1, 'agent.turn_started', {
          runId: 'r_settle',
          sessionId: 's_1',
          adapterId: 'codex',
        }),
      );
      store.getState().handleDomainEvent(
        makeEnvelope(2, 'agent.text_delta', {
          runId: 'r_settle',
          sessionId: 's_1',
          delta: 'Hello ',
        }),
      );
      store.getState().handleDomainEvent(
        makeEnvelope(3, 'agent.tool_call_started', {
          runId: 'r_settle',
          sessionId: 's_1',
          toolCallId: 'tc_1',
          toolName: 'bash',
          category: 'bash',
          input: { command: 'ls' },
          inputTruncated: true,
        }),
      );
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(4, 'agent.turn_completed', { runId: 'r_settle', sessionId: 's_1' }),
        );

      const pending = store.getState().liveStreamsByRunId['r_settle'];
      assert.equal(pending?.status, 'completed_pending_persist');
      assert.equal(pending?.toolCalls[0]?.status, 'finished');
      assert.equal(pending?.toolCalls[0]?.inputTruncated, true);
      assert.deepEqual(pending?.markers, [{ kind: 'tool', atTextOffset: 6, toolCallId: 'tc_1' }]);

      // pruneTerminalStreams must NOT delete completed_pending_persist
      store.getState().pruneTerminalStreams('ch_1');
      assert.equal(
        store.getState().liveStreamsByRunId['r_settle']?.status,
        'completed_pending_persist',
      );

      // message.created settles and clears timer
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(5, 'message.created', { message: makeAgentMessage(10, 'ch_1', 'r_settle') }),
        );
      assert.equal(store.getState().liveStreamsByRunId['r_settle'], undefined);

      mock.timers.tick(6_000);
      assert.equal(loadCalls, 0);
      store.getState().reset();
    } finally {
      mock.timers.reset();
    }
  });

  it('removes completed_pending_persist when 5000ms fallback loadMessages finds the persisted message', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async () =>
          makeMockResponse(200, { messages: [makeAgentMessage(15, 'ch_1', 'r_resync')] }),
      });
      const store = createChatStore({ getApiClient: () => api });

      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(1, 'agent.text_delta', { runId: 'r_resync', sessionId: 's_1', delta: 'ok' }),
        );
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(2, 'agent.turn_completed', { runId: 'r_resync', sessionId: 's_1' }),
        );
      assert.equal(
        store.getState().liveStreamsByRunId['r_resync']?.status,
        'completed_pending_persist',
      );

      mock.timers.tick(5_000);
      await new Promise((r) => setImmediate(r));

      assert.equal(store.getState().liveStreamsByRunId['r_resync'], undefined);
      assert.equal(store.getState().messagesByChannel['ch_1']?.length, 1);
      store.getState().reset();
    } finally {
      mock.timers.reset();
    }
  });

  it('transitions completed_pending_persist to failed(not_persisted) after 5000ms if missing, preserving output', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async () => makeMockResponse(200, { messages: [] }),
      });
      const store = createChatStore({ getApiClient: () => api });

      store.getState().handleDomainEvent(
        makeEnvelope(1, 'agent.text_delta', {
          runId: 'r_lost',
          sessionId: 's_1',
          delta: 'Streamed markdown',
        }),
      );
      store.getState().handleDomainEvent(
        makeEnvelope(2, 'agent.tool_call_started', {
          runId: 'r_lost',
          sessionId: 's_1',
          toolCallId: 'tc_lost',
          toolName: 'read_file',
          category: 'read',
          input: { path: 'src/index.ts' },
        }),
      );
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(3, 'agent.turn_completed', { runId: 'r_lost', sessionId: 's_1' }),
        );

      assert.equal(
        store.getState().liveStreamsByRunId['r_lost']?.status,
        'completed_pending_persist',
      );

      mock.timers.tick(5_000);
      await new Promise((r) => setImmediate(r));

      const failed = store.getState().liveStreamsByRunId['r_lost'];
      assert.equal(failed?.status, 'failed');
      assert.equal(failed?.failureReason, 'not_persisted');
      assert.equal(failed?.text, 'Streamed markdown');
      assert.equal(failed?.toolCalls.length, 1);
      store.getState().reset();
    } finally {
      mock.timers.reset();
    }
  });

  it('prevents drain-grace turn_completed -> turn_failed race from overwriting failureReason', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let loadCalls = 0;
      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async (url) => {
          if (url.includes('/messages')) {
            loadCalls += 1;
            return makeMockResponse(200, { messages: [] });
          }
          return makeMockResponse(200, { ok: true, aborted: true });
        },
      });
      const store = createChatStore({ getApiClient: () => api });

      store.getState().handleDomainEvent(
        makeEnvelope(1, 'agent.text_delta', {
          runId: 'r_race',
          sessionId: 's_1',
          delta: 'partial',
        }),
      );
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(2, 'agent.turn_completed', { runId: 'r_race', sessionId: 's_1' }),
        );
      assert.equal(
        store.getState().liveStreamsByRunId['r_race']?.status,
        'completed_pending_persist',
      );

      // Drain-grace turn_failed arrives shortly after turn_completed
      store.getState().handleDomainEvent(
        makeEnvelope(3, 'agent.turn_failed', {
          runId: 'r_race',
          sessionId: 's_1',
          reason: 'rate_limit',
          message: 'Upstream 429',
        }),
      );

      mock.timers.tick(6_000);
      assert.equal(loadCalls, 0);
      const buf = store.getState().liveStreamsByRunId['r_race'];
      assert.equal(buf?.status, 'failed');
      assert.equal(buf?.failureReason, 'rate_limit');
      assert.equal(buf?.errorMessage, 'Upstream 429');
      store.getState().reset();
    } finally {
      mock.timers.reset();
    }
  });

  it('exempts subtask streams from completed_pending_persist and prunes them on subtask_run.finished', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let loadCalls = 0;
      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async (url) => {
          if (url.includes('/messages')) {
            loadCalls += 1;
            return makeMockResponse(200, { messages: [] });
          }
          return makeMockResponse(200, { ok: true, aborted: true });
        },
      });
      const store = createChatStore({ getApiClient: () => api });

      // Main failed error card should survive subtask_run.finished
      store.getState().handleDomainEvent(
        makeEnvelope(1, 'agent.turn_failed', {
          runId: 'r_main_err',
          sessionId: 's_main',
          reason: 'error',
          message: 'Main failed',
        }),
      );

      store.getState().handleDomainEvent(
        makeEnvelope(
          2,
          'subtask_run.output',
          {
            planId: 'plan_1',
            subtaskId: 'st_1',
            runId: 'sr_1',
            event: {
              type: 'turn_started',
              runId: 'r_sub',
              sessionId: 'sub_1',
              timestamp: '2026-12-09T00:00:00.000Z',
            },
          },
          { runId: 'r_sub' },
        ),
      );
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(3, 'agent.turn_completed', { runId: 'r_sub', sessionId: 'sub_1' }),
        );

      assert.equal(store.getState().liveStreamsByRunId['r_sub']?.status, 'completed');
      mock.timers.tick(6_000);
      assert.equal(loadCalls, 0);
      assert.equal(store.getState().liveStreamsByRunId['r_sub']?.status, 'completed');

      store.getState().handleDomainEvent(
        makeEnvelope(4, 'subtask_run.finished', {
          planId: 'plan_1',
          subtaskId: 'st_1',
          run: { id: 'sr_1' },
        }),
      );
      assert.equal(store.getState().liveStreamsByRunId['r_sub'], undefined);
      assert.equal(store.getState().liveStreamsByRunId['r_main_err']?.status, 'failed');
      store.getState().reset();
    } finally {
      mock.timers.reset();
    }
  });

  it('synthesizes orphan tool events, attaches steer markers, and clears timers on abort/reconnect/reset', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let loadCalls = 0;
      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async (url) => {
          if (url.includes('/messages')) {
            loadCalls += 1;
            return makeMockResponse(200, { messages: [] });
          }
          return makeMockResponse(200, { ok: true, aborted: true });
        },
      });
      const store = createChatStore({ getApiClient: () => api });

      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(1, 'agent.text_delta', { runId: 'r_orphan', sessionId: 's_1', delta: 'A' }),
        );
      // Orphan updated (no prior started)
      store.getState().handleDomainEvent(
        makeEnvelope(2, 'agent.tool_call_updated', {
          runId: 'r_orphan',
          sessionId: 's_1',
          toolCallId: 'tc_u',
          toolName: 'read_file',
          category: 'read',
          input: { path: 'src/a.ts' },
          inputTruncated: true,
          outputDelta: 'part1',
        }),
      );
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(3, 'agent.text_delta', { runId: 'r_orphan', sessionId: 's_1', delta: 'BC' }),
        );
      // Steer message arrives mid-stream
      store.getState().handleDomainEvent(
        makeEnvelope(4, 'message.created', {
          message: {
            id: 77,
            channelId: 'ch_1',
            senderType: 'user',
            senderAgentId: null,
            content: 'Please focus on tests',
            metadata: { steered: true },
            createdAt: '2026-12-09T00:00:02.000Z',
          },
        }),
      );
      // Orphan finished (no prior started)
      store.getState().handleDomainEvent(
        makeEnvelope(5, 'agent.tool_call_finished', {
          runId: 'r_orphan',
          sessionId: 's_1',
          toolCallId: 'tc_f',
          toolName: 'bash',
          category: 'bash',
          output: 'done',
          isError: false,
        }),
      );

      const stream = store.getState().liveStreamsByRunId['r_orphan'];
      assert.equal(stream?.toolCalls.length, 2);
      assert.equal(stream?.toolCalls[0]?.inputTruncated, true);
      assert.equal(stream?.toolCalls[0]?.outputDelta, 'part1');
      assert.equal(stream?.toolCalls[1]?.status, 'finished');
      assert.deepEqual(stream?.inspectedFiles, ['src/a.ts']);
      assert.deepEqual(stream?.markers, [
        { kind: 'tool', atTextOffset: 1, toolCallId: 'tc_u' },
        { kind: 'steer', atTextOffset: 3, messageId: 77 },
        { kind: 'tool', atTextOffset: 3, toolCallId: 'tc_f' },
      ]);

      // Transition to completed_pending_persist then reset() must clear timer
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(6, 'agent.turn_completed', { runId: 'r_orphan', sessionId: 's_1' }),
        );
      assert.equal(
        store.getState().liveStreamsByRunId['r_orphan']?.status,
        'completed_pending_persist',
      );
      store.getState().reset();
      mock.timers.tick(6_000);
      assert.equal(loadCalls, 0);

      // abortChannel & reconcileAfterDaemonReconnect also handle completed_pending_persist
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(7, 'agent.text_delta', { runId: 'r_abort', sessionId: 's_1', delta: 'x' }),
        );
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(8, 'agent.turn_completed', { runId: 'r_abort', sessionId: 's_1' }),
        );
      await store.getState().abortChannel('ch_1');
      assert.equal(store.getState().liveStreamsByRunId['r_abort']?.status, 'failed');
      assert.equal(store.getState().liveStreamsByRunId['r_abort']?.failureReason, 'aborted');
      mock.timers.tick(6_000);
      assert.equal(loadCalls, 0);

      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(9, 'agent.text_delta', { runId: 'r_rec', sessionId: 's_1', delta: 'y' }),
        );
      store
        .getState()
        .handleDomainEvent(
          makeEnvelope(10, 'agent.turn_completed', { runId: 'r_rec', sessionId: 's_1' }),
        );
      await store.getState().reconcileAfterDaemonReconnect({
        daemonRestarted: true,
        serverActiveRunCount: 0,
        workspaceId: 'ws_1',
      });
      assert.equal(store.getState().liveStreamsByRunId['r_rec']?.status, 'failed');
      assert.equal(store.getState().liveStreamsByRunId['r_rec']?.failureReason, 'daemon_restarted');
      store.getState().reset();
    } finally {
      mock.timers.reset();
    }
  });
});
