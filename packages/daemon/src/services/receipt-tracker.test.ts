import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  type CanonicalAgentEvent,
  type ContextDeliveryReceipt,
  type EventEnvelope,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths, type StatePaths } from '../config/index.js';
import { SqliteStore } from '../db/index.js';
import { ReceiptTracker } from './receipt-tracker.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('ReceiptTracker (event-driven context verification)', () => {
  let tmpRoot: string;
  let statePaths: StatePaths;
  let store: SqliteStore;
  let eventBus: EventBus;
  let tracker: ReceiptTracker;
  let publishedEvents: EventEnvelope[];
  let unsubscribe: () => void;

  beforeEach(() => {
    tmpRoot = makeTempDir('ad-receipt-tracker-');
    statePaths = resolveStatePaths(path.join(tmpRoot, 'state'));
    ensureStateDirectories(statePaths);
    store = new SqliteStore({ dbPath: statePaths.dbPath });
    eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    publishedEvents = [];
    unsubscribe = eventBus.addListener((ev) => {
      publishedEvents.push(ev);
    });
    tracker = new ReceiptTracker({
      processRunsRepo: store.repos.processRuns,
      eventBus,
      isStoreOpen: () => store.isOpen,
    });
  });

  afterEach(async () => {
    unsubscribe();
    await eventBus.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeInitialReceipt(runId = 'run_1'): ContextDeliveryReceipt {
    const overlayDir = path.join(statePaths.sandboxesDir, 'sess_1');
    return {
      runId,
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      roleId: 'role_1',
      adapterId: 'claude-code',
      model: 'claude-sonnet',
      effort: 'medium',
      isolationMode: 'worktree',
      overlayDir,
      claudeConfigDir: path.join(overlayDir, 'claude-config'),
      scenarioProfileId: 'scen_1',
      memoryBlocks: [
        {
          blockId: 'mem_1',
          name: 'coding-rules',
          title: 'Coding Rules',
          bytes: 42,
          status: 'injected',
        },
      ],
      skills: [
        { skillId: 'sk_tdd', name: 'tdd', status: 'mounted', verifiedAt: null },
        { skillId: 'sk_grill', name: 'grilling', status: 'mounted', verifiedAt: null },
      ],
      mcps: [
        {
          mcpServerId: 'mcp_docs',
          name: 'docs',
          enabledTools: ['search_docs'],
          status: 'mounted',
          verifiedAt: null,
        },
      ],
      worktreePath: '/tmp/worktree',
      snapshotId: null,
      generatedAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };
  }

  it('buffers receipt in memory until attachProcessRun, then flushes and promotes on real events only', () => {
    const initial = makeInitialReceipt('run_live_1');
    const overlaySkillsDir = path.join(initial.overlayDir, 'skills');

    const registered = tracker.registerRun(initial, { overlaySkillsDir });
    assert.equal(registered.skills[0]?.status, 'mounted');
    assert.equal(registered.mcps[0]?.status, 'mounted');
    assert.equal(publishedEvents.filter((e) => e.event_type === 'context.receipt_updated').length, 1);

    // Unrelated file reads or non-SKILL.md files must NOT promote skills
    const unrelatedEv: CanonicalAgentEvent = {
      type: 'tool_call_started',
      runId: 'run_live_1',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:00:01.000Z',
      toolCallId: 'tc_unrelated',
      toolName: 'Read',
      category: 'read',
      input: { file_path: path.join(tmpRoot, 'workspace', 'README.md') },
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 0, byteLength: 10 },
    };
    assert.equal(tracker.observeDriverEvent('run_live_1', unrelatedEv), false);
    assert.equal(tracker.getActiveReceipt('run_live_1')?.skills[0]?.status, 'mounted');

    // Create process_runs row (simulating handleProcessSpawned) and attach
    store.repos.processRuns.create({
      id: 'run_live_1_appsrv',
      backend: 'process_group',
      command: ['claude'],
      cwd: tmpRoot,
      logPath: path.join(tmpRoot, 'out.log'),
      stderrPath: path.join(tmpRoot, 'err.log'),
    });
    assert.equal(tracker.attachProcessRun('run_live_1', 'run_live_1_appsrv'), true);
    const persistedAfterAttach = store.repos.processRuns.findById('run_live_1_appsrv')?.contextReceipt;
    assert.ok(persistedAfterAttach !== undefined && persistedAfterAttach !== null);
    assert.equal(persistedAfterAttach.skills[0]?.status, 'mounted');

    // Authentic Read of <overlaySkillsDir>/tdd/SKILL.md stays mounted on started, promotes on finished (isError: false)
    const skillReadStarted: CanonicalAgentEvent = {
      type: 'tool_call_started',
      runId: 'run_live_1',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:00:02.000Z',
      toolCallId: 'tc_skill_read',
      toolName: 'Read',
      category: 'read',
      input: { file_path: path.join(overlaySkillsDir, 'tdd', 'SKILL.md') },
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 10, byteLength: 20 },
    };
    assert.equal(tracker.observeDriverEvent('run_live_1', skillReadStarted), false);
    assert.equal(tracker.getActiveReceipt('run_live_1')?.skills[0]?.status, 'mounted');

    const skillReadFinished: CanonicalAgentEvent = {
      type: 'tool_call_finished',
      runId: 'run_live_1',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:00:02.500Z',
      toolCallId: 'tc_skill_read',
      category: 'read',
      output: '# TDD skill',
      isError: false,
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 20, byteLength: 30 },
    };
    assert.equal(tracker.observeDriverEvent('run_live_1', skillReadFinished), true);
    const afterSkill = tracker.getActiveReceipt('run_live_1')!;
    assert.equal(afterSkill.skills[0]?.status, 'verified_used');
    assert.equal(afterSkill.skills[0]?.verifiedAt, '2026-12-06T00:00:02.500Z');
    assert.equal(afterSkill.skills[1]?.status, 'mounted');
    assert.equal(afterSkill.summary?.skillsVerified, 1);

    // Explicit `skill` tool stays mounted on started, promotes grilling -> verified_used on finished
    const skillToolCall: CanonicalAgentEvent = {
      type: 'tool_call_started',
      runId: 'run_live_1',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:00:03.000Z',
      toolCallId: 'tc_skill_tool',
      toolName: 'skill',
      category: 'other',
      input: { skill: 'grilling' },
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 30, byteLength: 15 },
    };
    assert.equal(tracker.observeDriverEvent('run_live_1', skillToolCall), false);
    assert.equal(tracker.getActiveReceipt('run_live_1')?.skills[1]?.status, 'mounted');

    const skillToolFinished: CanonicalAgentEvent = {
      type: 'tool_call_finished',
      runId: 'run_live_1',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:00:03.200Z',
      toolCallId: 'tc_skill_tool',
      toolName: 'skill',
      category: 'other',
      output: 'Loaded skill grilling',
      isError: false,
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 45, byteLength: 15 },
    };
    assert.equal(tracker.observeDriverEvent('run_live_1', skillToolFinished), true);
    assert.equal(tracker.getActiveReceipt('run_live_1')?.skills[1]?.status, 'verified_used');

    // Real /api/mcp/hub tools/call promotes MCP -> verified_used
    assert.equal(
      tracker.observeMcpHubInvocation({
        runId: 'run_live_1',
        mcpServerId: 'mcp_docs',
        serverName: 'docs',
        toolName: 'search_docs',
        invokedAt: '2026-12-06T00:00:04.000Z',
      }),
      true,
    );
    const afterMcp = tracker.getActiveReceipt('run_live_1')!;
    assert.equal(afterMcp.mcps[0]?.status, 'verified_used');
    assert.equal(afterMcp.mcps[0]?.verifiedAt, '2026-12-06T00:00:04.000Z');
    assert.equal(afterMcp.summary?.mcpsVerified, 1);

    // Persisted in SQLite process_runs.context_receipt_json
    const persisted = store.repos.processRuns.findById('run_live_1_appsrv')?.contextReceipt;
    assert.equal(persisted?.skills[0]?.status, 'verified_used');
    assert.equal(persisted?.mcps[0]?.status, 'verified_used');
    assert.equal(publishedEvents.filter((e) => e.event_type === 'context.receipt_updated').length, 4);

    // finalizeRun flushes and clears active memory map
    const finalized = tracker.finalizeRun('run_live_1');
    assert.equal(finalized?.mcps[0]?.status, 'verified_used');
    assert.equal(tracker.getActiveReceipt('run_live_1'), null);
  });

  it('promotes MCP via CanonicalAgentEvent only on non-error tool_call_finished and skips errored calls', () => {
    const initial = makeInitialReceipt('run_mcp_ev');
    tracker.registerRun(initial);

    // Errored tool_call_started + tool_call_finished does not promote
    const errStart: CanonicalAgentEvent = {
      type: 'tool_call_started',
      runId: 'run_mcp_ev',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:00:59.000Z',
      toolCallId: 'tc_err',
      toolName: 'mcp__delegate_mcp_hub__docs__search_docs',
      category: 'mcp',
      input: { q: 'fail' },
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 0, byteLength: 5 },
    };
    assert.equal(tracker.observeDriverEvent('run_mcp_ev', errStart), false);
    assert.equal(tracker.getActiveReceipt('run_mcp_ev')?.mcps[0]?.status, 'mounted');

    const errFinish: CanonicalAgentEvent = {
      type: 'tool_call_finished',
      runId: 'run_mcp_ev',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:01:00.000Z',
      toolCallId: 'tc_err',
      toolName: 'mcp__delegate_mcp_hub__docs__search_docs',
      category: 'mcp',
      isError: true,
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 0, byteLength: 5 },
    };
    assert.equal(tracker.observeDriverEvent('run_mcp_ev', errFinish), false);
    assert.equal(tracker.getActiveReceipt('run_mcp_ev')?.mcps[0]?.status, 'mounted');

    const okMcpStart: CanonicalAgentEvent = {
      type: 'tool_call_started',
      runId: 'run_mcp_ev',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:01:05.000Z',
      toolCallId: 'tc_ok',
      toolName: 'mcp__delegate_mcp_hub__docs__search_docs',
      category: 'mcp',
      input: { q: 'auth' },
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 5, byteLength: 10 },
    };
    assert.equal(tracker.observeDriverEvent('run_mcp_ev', okMcpStart), false);
    assert.equal(tracker.getActiveReceipt('run_mcp_ev')?.mcps[0]?.status, 'mounted');

    const okMcpFinish: CanonicalAgentEvent = {
      type: 'tool_call_finished',
      runId: 'run_mcp_ev',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T00:01:06.000Z',
      toolCallId: 'tc_ok',
      toolName: 'mcp__delegate_mcp_hub__docs__search_docs',
      category: 'mcp',
      output: 'ok',
      isError: false,
      rawPointer: { filePath: '/tmp/run.log', byteOffset: 15, byteLength: 10 },
    };
    assert.equal(tracker.observeDriverEvent('run_mcp_ev', okMcpFinish), true);
    assert.equal(tracker.getActiveReceipt('run_mcp_ev')?.mcps[0]?.status, 'verified_used');
    assert.equal(
      tracker.getActiveReceipt('run_mcp_ev')?.mcps[0]?.verifiedAt,
      '2026-12-06T00:01:06.000Z',
    );
  });

  it('AD-01: keeps ENOENT (isError: true) skill reads and unrelated same-suffix/traversal paths as mounted', () => {
    const initial = makeInitialReceipt('run_ad01_skills');
    const overlaySkillsDir = path.join(initial.overlayDir, 'skills');
    tracker.registerRun(initial, { overlaySkillsDir });

    // 1. Exact mounted path failing with ENOENT (isError: true) must remain 'mounted'
    assert.equal(
      tracker.observeDriverEvent('run_ad01_skills', {
        type: 'tool_call_started',
        runId: 'run_ad01_skills',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:02:00.000Z',
        toolCallId: 'tc_enoent',
        toolName: 'read',
        category: 'read',
        input: { path: path.join(overlaySkillsDir, 'tdd', 'SKILL.md') },
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 0, byteLength: 10 },
      }),
      false,
    );
    assert.equal(
      tracker.observeDriverEvent('run_ad01_skills', {
        type: 'tool_call_finished',
        runId: 'run_ad01_skills',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:02:00.050Z',
        toolCallId: 'tc_enoent',
        category: 'read',
        output: 'ENOENT: no such file or directory',
        isError: true,
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 10, byteLength: 10 },
      }),
      false,
    );
    assert.equal(tracker.getActiveReceipt('run_ad01_skills')?.skills[0]?.status, 'mounted');
    assert.equal(tracker.getActiveReceipt('run_ad01_skills')?.skills[0]?.verifiedAt, null);

    // 2. Unrelated archive/skills/<name>/SKILL.md with isError: false must remain 'mounted'
    const archiveSkillPath = path.join(tmpRoot, 'workspace', 'archive', 'skills', 'tdd', 'SKILL.md');
    assert.equal(
      tracker.observeDriverEvent('run_ad01_skills', {
        type: 'tool_call_started',
        runId: 'run_ad01_skills',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:02:01.000Z',
        toolCallId: 'tc_archive',
        toolName: 'read',
        category: 'read',
        input: { path: archiveSkillPath },
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 20, byteLength: 10 },
      }),
      false,
    );
    assert.equal(
      tracker.observeDriverEvent('run_ad01_skills', {
        type: 'tool_call_finished',
        runId: 'run_ad01_skills',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:02:01.020Z',
        toolCallId: 'tc_archive',
        category: 'read',
        output: 'unrelated archive skill',
        isError: false,
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 30, byteLength: 10 },
      }),
      false,
    );
    assert.equal(tracker.getActiveReceipt('run_ad01_skills')?.skills[0]?.status, 'mounted');

    // 3. Relative skills/<name>/SKILL.md and traversal out of overlaySkillsDir must remain 'mounted'
    for (const [idx, badPath] of [
      'skills/tdd/SKILL.md',
      path.join(overlaySkillsDir, '..', '..', 'archive', 'skills', 'tdd', 'SKILL.md'),
      path.join(overlaySkillsDir, 'tdd', '..', 'other', 'SKILL.md'),
    ].entries()) {
      const id = `tc_bad_${idx}`;
      assert.equal(
        tracker.observeDriverEvent('run_ad01_skills', {
          type: 'tool_call_started',
          runId: 'run_ad01_skills',
          sessionId: 'sess_1',
          timestamp: '2026-12-06T00:02:02.000Z',
          toolCallId: id,
          toolName: 'read',
          category: 'read',
          input: { file_path: badPath },
          rawPointer: { filePath: '/tmp/run.log', byteOffset: 40, byteLength: 10 },
        }),
        false,
      );
      assert.equal(
        tracker.observeDriverEvent('run_ad01_skills', {
          type: 'tool_call_finished',
          runId: 'run_ad01_skills',
          sessionId: 'sess_1',
          timestamp: '2026-12-06T00:02:02.020Z',
          toolCallId: id,
          category: 'read',
          output: 'bad path bytes',
          isError: false,
          rawPointer: { filePath: '/tmp/run.log', byteOffset: 50, byteLength: 10 },
        }),
        false,
      );
      assert.equal(tracker.getActiveReceipt('run_ad01_skills')?.skills[0]?.status, 'mounted');
    }

    // 4. Adapter-mirrored overlay skill dir (<overlayDir>/pi-agent/skills/<name>/SKILL.md) promotes ONLY on finish
    //    and clamps verifiedAt >= startedAt even if finished timestamp is skewed earlier
    const piSkillPath = path.join(initial.overlayDir, 'pi-agent', 'skills', 'tdd', 'SKILL.md');
    assert.equal(
      tracker.observeDriverEvent('run_ad01_skills', {
        type: 'tool_call_started',
        runId: 'run_ad01_skills',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:02:10.000Z',
        toolCallId: 'tc_pi_valid',
        toolName: 'read',
        category: 'read',
        input: { path: piSkillPath },
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 60, byteLength: 10 },
      }),
      false,
    );
    assert.equal(tracker.getActiveReceipt('run_ad01_skills')?.skills[0]?.status, 'mounted');

    assert.equal(
      tracker.observeDriverEvent('run_ad01_skills', {
        type: 'tool_call_finished',
        runId: 'run_ad01_skills',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:02:09.500Z',
        toolCallId: 'tc_pi_valid',
        category: 'read',
        output: '# TDD',
        isError: false,
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 70, byteLength: 10 },
      }),
      true,
    );
    const finalSkill = tracker.getActiveReceipt('run_ad01_skills')?.skills[0];
    assert.equal(finalSkill?.status, 'verified_used');
    assert.equal(finalSkill?.verifiedAt, '2026-12-06T00:02:10.000Z');
  });

  it('AD-01: ignores isError MCP hub invocations and clamps MCP verifiedAt >= tool_call_started across arrival orders', () => {
    const initialA = makeInitialReceipt('run_ad01_mcp_a');
    tracker.registerRun(initialA);

    // 1. Direct observeMcpHubInvocation with isError: true does not promote
    assert.equal(
      tracker.observeMcpHubInvocation({
        runId: 'run_ad01_mcp_a',
        mcpServerId: 'mcp_docs',
        serverName: 'docs',
        toolName: 'search_docs',
        invokedAt: '2026-12-06T00:03:00.000Z',
        isError: true,
      }),
      false,
    );
    assert.equal(tracker.getActiveReceipt('run_ad01_mcp_a')?.mcps[0]?.status, 'mounted');

    // 2. Codex-style embedded output.result.isError: true does not promote even if event.isError === false
    assert.equal(
      tracker.observeDriverEvent('run_ad01_mcp_a', {
        type: 'tool_call_started',
        runId: 'run_ad01_mcp_a',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:03:01.000Z',
        toolCallId: 'tc_codex_err',
        toolName: 'mcp__delegate_mcp_hub__docs__search_docs',
        category: 'mcp',
        input: { q: 'fail' },
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 0, byteLength: 5 },
      }),
      false,
    );
    assert.equal(
      tracker.observeDriverEvent('run_ad01_mcp_a', {
        type: 'tool_call_finished',
        runId: 'run_ad01_mcp_a',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:03:01.050Z',
        toolCallId: 'tc_codex_err',
        toolName: 'mcp__delegate_mcp_hub__docs__search_docs',
        category: 'mcp',
        output: { status: 'completed', result: { isError: true, content: [{ type: 'text', text: 'upstream boom' }] } },
        isError: false,
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 5, byteLength: 5 },
      }),
      false,
    );
    assert.equal(tracker.getActiveReceipt('run_ad01_mcp_a')?.mcps[0]?.status, 'mounted');

    // 3. Skewed observeMcpHubInvocation after tool_call_started clamps verifiedAt >= startedAt
    assert.equal(
      tracker.observeMcpHubInvocation({
        runId: 'run_ad01_mcp_a',
        mcpServerId: 'mcp_docs',
        serverName: 'docs',
        toolName: 'search_docs',
        invokedAt: '2026-12-06T00:03:00.900Z',
      }),
      true,
    );
    assert.equal(tracker.getActiveReceipt('run_ad01_mcp_a')?.mcps[0]?.status, 'verified_used');
    assert.equal(
      tracker.getActiveReceipt('run_ad01_mcp_a')?.mcps[0]?.verifiedAt,
      '2026-12-06T00:03:01.000Z',
    );

    // 4. Early observeMcpHubInvocation before tool_call_started gets clamped to >= tool_call_started
    const initialB = makeInitialReceipt('run_ad01_mcp_b');
    tracker.registerRun(initialB);
    assert.equal(
      tracker.observeMcpHubInvocation({
        runId: 'run_ad01_mcp_b',
        mcpServerId: 'mcp_docs',
        serverName: 'docs',
        toolName: 'search_docs',
        invokedAt: '2026-12-06T00:04:00.000Z',
      }),
      true,
    );
    assert.equal(
      tracker.observeDriverEvent('run_ad01_mcp_b', {
        type: 'tool_call_started',
        runId: 'run_ad01_mcp_b',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T00:04:00.010Z',
        toolCallId: 'tc_early_hub',
        toolName: 'mcp__delegate_mcp_hub__docs__search_docs',
        category: 'mcp',
        input: { q: 'ok' },
        rawPointer: { filePath: '/tmp/run.log', byteOffset: 10, byteLength: 5 },
      }),
      true,
    );
    assert.equal(
      tracker.getActiveReceipt('run_ad01_mcp_b')?.mcps[0]?.verifiedAt,
      '2026-12-06T00:04:00.010Z',
    );
  });
});
