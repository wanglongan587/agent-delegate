import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type CanonicalAgentEvent, CanonicalAgentEventSchema } from '@agent-delegate/contracts';
import {
  buildAntigravityAcpUpdates,
  buildClaudeStreamJsonLines,
  buildCodexExecLines,
  buildOpenCodeRunLines,
  buildPiStreamLines,
} from '@agent-delegate/test-kit';
import type { StdoutLineFrame } from '../supervisor/byte-offset-streamer.js';
import {
  accumulateAcpUsage,
  createAcpMapperState,
  mapAcpSessionUpdate,
} from './antigravity/antigravity-event-mapper.js';
import {
  claudeFailureMessage,
  ClaudeStreamParser,
  usageFromClaudeResult,
} from './claude-code/claude-stream-parser.js';
import { createCodexExecState, parseCodexExecLine } from './codex/codex-exec-parser.js';
import { createOpenCodeRunState, parseOpenCodeRunLine } from './opencode/opencode-run-parser.js';
import { PiStreamParser } from './pi/pi-stream-parser.js';

function toStdoutFrames(
  lines: readonly string[],
  logFile = '/tmp/transcript.jsonl',
): StdoutLineFrame[] {
  let offset = 0;
  return lines.map((line) => {
    const byteLength = Buffer.byteLength(line, 'utf8');
    const frame: StdoutLineFrame = {
      line,
      filePath: logFile,
      byteOffset: offset,
      byteLength,
      terminatedBy: 'lf',
    };
    offset += byteLength + 1;
    return frame;
  });
}

function assertAllCanonical(events: readonly CanonicalAgentEvent[]): void {
  for (const ev of events) {
    CanonicalAgentEventSchema.parse(ev);
  }
}

describe('5 CLI Drivers — Sanitized Transcript Replay Black-Box Contracts', () => {
  it('1. claude-code: replays happy-tools, malformed-jsonl, and rate-limit stream-json transcripts into valid CanonicalAgentEvents', () => {
    const ctx = {
      runId: 'run_claude_replay',
      sessionId: 'sess_claude_replay',
      timestamp: '2026-04-01T00:00:00.000Z',
    };

    const parser = new ClaudeStreamParser();
    const events: CanonicalAgentEvent[] = [];
    for (const frame of toStdoutFrames(buildClaudeStreamJsonLines('happy-tools'))) {
      events.push(...parser.ingest(frame, ctx));
    }
    assertAllCanonical(events);

    const eventTypes = events.map((e) => e.type);
    assert.equal(eventTypes.includes('thinking_delta'), true);
    assert.equal(eventTypes.includes('tool_call_started'), true);
    assert.equal(eventTypes.includes('tool_call_finished'), true);
    assert.equal(eventTypes.includes('text_delta'), true);

    const snap = parser.snapshot();
    assert.equal(snap.initSessionId, 'claude_sess_replay_1');
    assert.equal(snap.malformedLines, 0);
    assert.equal(snap.text, 'Completed README inspection.');
    assert.ok(snap.result !== null);
    const usage = usageFromClaudeResult(snap.result);
    assert.deepEqual(usage, {
      inputTokens: 180,
      outputTokens: 45,
      cachedInputTokens: 60,
      costUsd: 0.0042,
    });

    // Malformed lines resilience
    const malformedParser = new ClaudeStreamParser();
    const malformedEvents: CanonicalAgentEvent[] = [];
    for (const frame of toStdoutFrames(buildClaudeStreamJsonLines('malformed-jsonl'))) {
      malformedEvents.push(...malformedParser.ingest(frame, ctx));
    }
    assertAllCanonical(malformedEvents);
    assert.equal(malformedParser.snapshot().malformedLines, 2);
    assert.equal(malformedParser.snapshot().text, 'Recovered after malformed frame.');

    // Rate-limit failure classification
    const rlParser = new ClaudeStreamParser();
    for (const frame of toStdoutFrames(buildClaudeStreamJsonLines('rate-limit'))) {
      rlParser.ingest(frame, ctx);
    }
    const rlSnap = rlParser.snapshot();
    assert.equal(rlSnap.result?.isError, true);
    assert.match(claudeFailureMessage(rlSnap.result, ''), /429|rate_limit/i);
  });

  it('2. codex: replays happy-tools, malformed-jsonl, and rate-limit exec JSONL transcripts into valid CanonicalAgentEvents', () => {
    const ctx = { runId: 'run_codex_replay', sessionId: 'sess_codex_replay' };
    let state = createCodexExecState();
    const events: CanonicalAgentEvent[] = [];

    for (const frame of toStdoutFrames(buildCodexExecLines('happy-tools'))) {
      const parsed = parseCodexExecLine(frame.line, state, frame, ctx);
      state = parsed.state;
      if (parsed.kind === 'events') {
        events.push(...parsed.events);
      }
    }
    assertAllCanonical(events);
    assert.equal(state.nativeSessionId, 'codex_thr_exec1');
    assert.equal(state.terminal, 'completed');
    assert.equal(
      events.some((e) => e.type === 'thinking_delta'),
      true,
    );
    assert.equal(
      events.some((e) => e.type === 'tool_call_started' && e.category === 'bash'),
      true,
    );
    assert.equal(
      events.some((e) => e.type === 'tool_call_finished'),
      true,
    );
    assert.deepEqual(state.usage, {
      inputTokens: 110,
      outputTokens: 42,
      cachedInputTokens: 15,
    });

    // Rate-limit classification
    let rlState = createCodexExecState();
    for (const frame of toStdoutFrames(buildCodexExecLines('rate-limit'))) {
      rlState = parseCodexExecLine(frame.line, rlState, frame, ctx).state;
    }
    assert.equal(rlState.terminal, 'error');
    assert.equal(rlState.sawErrorLine, true);
    assert.match(rlState.errorMessage ?? '', /429/);

    // Malformed lines resilience
    let mfState = createCodexExecState();
    const mfEvents: CanonicalAgentEvent[] = [];
    for (const frame of toStdoutFrames(buildCodexExecLines('malformed-jsonl', 'ok-payload'))) {
      const parsed = parseCodexExecLine(frame.line, mfState, frame, ctx);
      mfState = parsed.state;
      if (parsed.kind === 'events') mfEvents.push(...parsed.events);
    }
    assertAllCanonical(mfEvents);
    assert.equal(mfState.terminal, 'completed');
    assert.equal(mfState.text, 'ok-payload');
  });

  it('3. opencode: replays happy-tools, malformed-jsonl, and rate-limit JSON transcripts into valid CanonicalAgentEvents', () => {
    const ctx = { runId: 'run_oc_replay', sessionId: 'sess_oc_replay' };
    let state = createOpenCodeRunState();
    const events: CanonicalAgentEvent[] = [];

    for (const frame of toStdoutFrames(buildOpenCodeRunLines('happy-tools'))) {
      const parsed = parseOpenCodeRunLine(frame.line, state, frame, ctx);
      state = parsed.state;
      if (parsed.kind === 'events') {
        events.push(...parsed.events);
      }
    }
    assertAllCanonical(events);
    assert.equal(state.nativeSessionId, 'ses_run1');
    assert.equal(state.terminal, 'completed');
    assert.equal(
      events.some((e) => e.type === 'tool_call_started' && e.category === 'read'),
      true,
    );
    assert.equal(
      events.some((e) => e.type === 'tool_call_finished'),
      true,
    );
    assert.equal(
      events.some((e) => e.type === 'text_delta'),
      true,
    );
    assert.equal(state.usage?.inputTokens, 95);
    assert.equal(state.usage?.outputTokens, 34);

    // Rate-limit status code extraction
    let rlState = createOpenCodeRunState();
    for (const frame of toStdoutFrames(buildOpenCodeRunLines('rate-limit'))) {
      rlState = parseOpenCodeRunLine(frame.line, rlState, frame, ctx).state;
    }
    assert.equal(rlState.terminal, 'failed');
    assert.equal(rlState.statusCode, 429);

    // Malformed lines resilience
    let mfState = createOpenCodeRunState();
    for (const frame of toStdoutFrames(buildOpenCodeRunLines('malformed-jsonl', 'oc-recovered'))) {
      mfState = parseOpenCodeRunLine(frame.line, mfState, frame, ctx).state;
    }
    assert.equal(mfState.terminal, 'completed');
    assert.equal(mfState.text, 'oc-recovered');
  });

  it('4. pi: replays happy-tools, malformed-jsonl, and error-stop JSONL transcripts into valid CanonicalAgentEvents', () => {
    const ctx = {
      runId: 'run_pi_replay',
      sessionId: 'sess_pi_replay',
      timestamp: '2026-04-01T00:00:00.000Z',
    };
    const parser = new PiStreamParser();
    const events: CanonicalAgentEvent[] = [];

    for (const frame of toStdoutFrames(buildPiStreamLines('happy-tools'))) {
      events.push(...parser.ingest(frame, ctx));
    }
    assertAllCanonical(events);

    const snap = parser.snapshot();
    assert.equal(snap.headerSessionId, 'pi_sess_replay_1');
    assert.equal(snap.sawAgentEnd, true);
    assert.equal(snap.agentEndStopReason, 'stop');
    assert.equal(snap.text, 'Verified package.json.');
    assert.equal(
      events.some((e) => e.type === 'thinking_delta'),
      true,
    );
    assert.equal(
      events.some((e) => e.type === 'tool_call_started' && e.category === 'read'),
      true,
    );
    assert.equal(
      events.some((e) => e.type === 'tool_call_finished'),
      true,
    );
    assert.deepEqual(snap.turnEnd?.usage, {
      inputTokens: 120,
      outputTokens: 28,
      cachedInputTokens: 40,
      costUsd: 0.0011,
    });

    // Malformed lines resilience
    const mfParser = new PiStreamParser();
    const mfEvents: CanonicalAgentEvent[] = [];
    for (const frame of toStdoutFrames(buildPiStreamLines('malformed-jsonl'))) {
      mfEvents.push(...mfParser.ingest(frame, ctx));
    }
    assertAllCanonical(mfEvents);
    assert.equal(mfParser.snapshot().malformedLines, 2);
    assert.equal(mfParser.snapshot().text, 'Pi recovered cleanly.');

    // Error stop classification
    const errParser = new PiStreamParser();
    for (const frame of toStdoutFrames(buildPiStreamLines('error-stop'))) {
      errParser.ingest(frame, ctx);
    }
    assert.equal(errParser.snapshot().agentEndStopReason, 'error');
    assert.match(errParser.snapshot().agentEndErrorMessage ?? '', /429/);
  });

  it('5. antigravity: replays ACP session/update frames (including unwrapped lazy call_mcp_tool & diff blocks) into valid CanonicalAgentEvents', () => {
    const state = createAcpMapperState({
      runId: 'run_agy_replay',
      sessionId: 'sess_agy_replay',
      now: () => '2026-04-01T00:00:00.000Z',
    });

    const events: CanonicalAgentEvent[] = [];
    for (const update of buildAntigravityAcpUpdates('happy-mcp-unwrap')) {
      events.push(...mapAcpSessionUpdate(update, state));
    }
    assertAllCanonical(events);

    assert.equal(
      events.some((e) => e.type === 'thinking_delta'),
      true,
    );
    const mcpToolStart = events.find(
      (e): e is Extract<CanonicalAgentEvent, { type: 'tool_call_started' }> =>
        e.type === 'tool_call_started',
    );
    assert.ok(mcpToolStart !== undefined);
    assert.equal(mcpToolStart.toolName, 'mcp__agent_delegate__list_roster_agents');
    assert.equal(mcpToolStart.category, 'mcp');
    assert.equal(
      events.some((e) => e.type === 'tool_call_finished'),
      true,
    );
    assert.equal(state.accumulatedText, 'Roster inspected and ready to delegate.');

    // Diff content block + usage accumulation
    const editState = createAcpMapperState({
      runId: 'run_agy_edit_replay',
      sessionId: 'sess_agy_replay',
      now: () => '2026-04-01T00:00:01.000Z',
    });
    const editEvents: CanonicalAgentEvent[] = [];
    for (const update of buildAntigravityAcpUpdates('diff-and-usage')) {
      editEvents.push(...mapAcpSessionUpdate(update, editState));
    }
    accumulateAcpUsage(editState, {
      inputTokens: 210,
      outputTokens: 64,
      cachedReadTokens: 90,
      thoughtTokens: 32,
    });
    assertAllCanonical(editEvents);
    const editToolFinish = editEvents.find(
      (e): e is Extract<CanonicalAgentEvent, { type: 'tool_call_finished' }> =>
        e.type === 'tool_call_finished',
    );
    assert.ok(editToolFinish !== undefined);
    assert.match(String(editToolFinish.output ?? ''), /\[diff src\/index\.ts\]/);
    assert.equal(editState.inputTokens, 210);
    assert.equal(editState.outputTokens, 64);
    assert.equal(editState.cachedInputTokens, 90);
    assert.equal(editState.reasoningTokens, 32);
  });
});
