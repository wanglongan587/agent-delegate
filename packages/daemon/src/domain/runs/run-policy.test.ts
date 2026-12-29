import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type CanonicalAgentEvent,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
} from '@agent-delegate/contracts';
import {
  buildProcessRunCandidateIds,
  collectDeltaText,
  extractPathsFromToolInput,
  FILE_CITATION_RULE,
  INTERRUPTED_RUN_ERROR_MESSAGE,
  isFileWritingTool,
  mergeOperatorBinaryOverrides,
  resolveAllowedMcpToolsForRole,
} from './run-policy.js';

describe('domain/runs/run-policy', () => {
  it('exposes non-empty interrupted run message and file citation rule', () => {
    assert.ok(INTERRUPTED_RUN_ERROR_MESSAGE.includes('Daemon restarted'));
    assert.ok(FILE_CITATION_RULE.includes('#L'));
  });

  it('detects file-writing tools by edit category or canonical writing tool names', () => {
    assert.equal(isFileWritingTool('edit', undefined), true);
    assert.equal(isFileWritingTool('read', undefined), false);
    assert.equal(isFileWritingTool('other', '   '), false);
    assert.equal(isFileWritingTool('other', 'Read'), false);

    for (const toolName of [
      'edit',
      'write',
      'write_file',
      'write_to_file',
      'edit_file',
      'multi_edit',
      'multiedit',
      'replace_file_content',
      'multi_replace_file_content',
      'notebook_edit',
      'notebookedit',
      'apply_patch',
      'create_file',
      'delete_file',
      'str_replace_editor',
      'str_replace_based_edit_tool',
      'patch_file',
      '  Write_File  ',
    ]) {
      assert.equal(isFileWritingTool('other', toolName), true, toolName);
    }
  });

  it('extracts deduplicated file paths across single keys, paths arrays, and changes records', () => {
    assert.deepEqual(extractPathsFromToolInput(null), []);
    assert.deepEqual(extractPathsFromToolInput(undefined), []);
    assert.deepEqual(extractPathsFromToolInput('str'), []);

    const singleKeys = [
      'file_path',
      'filePath',
      'FilePath',
      'path',
      'Path',
      'target_file',
      'targetFile',
      'TargetFile',
      'targetPath',
      'absolute_path',
      'absolutePath',
      'AbsolutePath',
      'filename',
      'notebook_path',
    ];
    for (const k of singleKeys) {
      assert.deepEqual(extractPathsFromToolInput({ [k]: ' src/x.ts ' }), ['src/x.ts'], k);
      assert.deepEqual(extractPathsFromToolInput({ [k]: '   ' }), [], k);
    }

    assert.deepEqual(
      extractPathsFromToolInput({
        paths: [' a.ts ', '  ', 123, 'b.ts'],
        changes: [{ path: ' c.ts ', filePath: ' d.ts ' }, null, 'str', { path: '   ' }],
      }),
      ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
    );
  });

  it('merges only documented operator binary overrides without overwriting sandbox env or leaking secrets/NUL', () => {
    const binKeys = [
      'AGENT_DELEGATE_CLAUDE_BIN',
      'AGENT_DELEGATE_CODEX_BIN',
      'AGENT_DELEGATE_OPENCODE_BIN',
      'AGENT_DELEGATE_PI_BIN',
      'AGENT_DELEGATE_ANTIGRAVITY_BIN',
      'AGENT_DELEGATE_AGY_BIN',
    ];
    for (const key of binKeys) {
      const res = mergeOperatorBinaryOverrides({}, { [key]: '/opt/bin/tool' }, []);
      assert.equal(res[key], '/opt/bin/tool', key);
    }

    const merged = mergeOperatorBinaryOverrides(
      { AGENT_DELEGATE_CLAUDE_BIN: '/sandbox/claude' },
      {
        AGENT_DELEGATE_CLAUDE_BIN: '/host/claude',
        AGENT_DELEGATE_CODEX_BIN: '/host/codex_with_SECRET_TOK',
        AGENT_DELEGATE_OPENCODE_BIN: 'bad\0nul',
        AGENT_DELEGATE_PI_BIN: '',
        AGENT_DELEGATE_ANTIGRAVITY_BIN: '/host/agy',
        UNRELATED_ENV: 'must-not-copy',
      },
      ['', 'SECRET_TOK'],
    );
    assert.equal(merged['AGENT_DELEGATE_CLAUDE_BIN'], '/sandbox/claude');
    assert.equal(merged['AGENT_DELEGATE_CODEX_BIN'], undefined);
    assert.equal(merged['AGENT_DELEGATE_OPENCODE_BIN'], undefined);
    assert.equal(merged['AGENT_DELEGATE_PI_BIN'], undefined);
    assert.equal(merged['AGENT_DELEGATE_ANTIGRAVITY_BIN'], '/host/agy');
    assert.equal(merged['UNRELATED_ENV'], undefined);
  });

  it('resolves role-scoped MCP tool allowlists and strips planner-restricted tools from executor sessions', () => {
    const pAllow = resolveAllowedMcpToolsForRole('planner', [
      ' custom_tool ',
      '   ',
      'report_subtask_impediment',
    ])!;
    for (const pName of [...PLANNER_MCP_TOOL_NAMES, PERMISSION_MCP_TOOL_NAME]) {
      assert.ok(pAllow.includes(pName));
      assert.ok(pAllow.includes(`mcp__agent-delegate__${pName}`));
      assert.ok(pAllow.includes(`mcp_agent_delegate_${pName}`));
    }
    assert.ok(pAllow.includes('custom_tool'));
    assert.equal(pAllow.includes('report_subtask_impediment'), false);
    assert.equal(resolveAllowedMcpToolsForRole('executor', undefined), undefined);
    assert.equal(resolveAllowedMcpToolsForRole('executor', ['propose_plan', '   ']), undefined);
    const eIn = ['report_subtask_impediment', 'propose_plan', ' approve_tool '];
    const eEx = resolveAllowedMcpToolsForRole('executor', eIn)!;
    const exp = [
      'report_subtask_impediment',
      'mcp__agent-delegate__report_subtask_impediment',
      'mcp_agent_delegate_report_subtask_impediment',
      'approve_tool',
    ];
    for (const v of exp) assert.ok(eEx.includes(v), v);
    assert.equal(eEx.includes('propose_plan'), false);
    const grp = resolveAllowedMcpToolsForRole('group_member', [
      'propose_plan',
      'report_subtask_impediment',
    ]);
    assert.equal(grp, undefined);
  });

  it('concatenates text_delta events and builds exact adapter process-run candidate IDs', () => {
    const events: CanonicalAgentEvent[] = [
      {
        type: 'turn_started',
        runId: 'r1',
        sessionId: 's1',
        timestamp: '2026-01-01T00:00:00.000Z',
        adapterId: 'codex',
      },
      {
        type: 'text_delta',
        runId: 'r1',
        sessionId: 's1',
        timestamp: '2026-01-01T00:00:01.000Z',
        delta: 'Hello ',
      },
      {
        type: 'thinking_delta',
        runId: 'r1',
        sessionId: 's1',
        timestamp: '2026-01-01T00:00:02.000Z',
        delta: 'ignore',
      },
      {
        type: 'text_delta',
        runId: 'r1',
        sessionId: 's1',
        timestamp: '2026-01-01T00:00:03.000Z',
        delta: 'world!',
      },
    ];
    assert.equal(collectDeltaText(events), 'Hello world!');
    assert.equal(collectDeltaText([]), '');

    assert.deepEqual(buildProcessRunCandidateIds('r1', 'claude-code'), ['r1']);
    assert.deepEqual(buildProcessRunCandidateIds('r1', 'pi'), ['r1']);
    assert.deepEqual(buildProcessRunCandidateIds('r1', 'codex'), ['r1', 'r1_appsrv']);
    assert.deepEqual(buildProcessRunCandidateIds('r1', 'opencode'), ['r1', 'r1_serve']);
    assert.deepEqual(buildProcessRunCandidateIds('r1', 'antigravity'), ['r1', 'r1_acp']);
    assert.deepEqual(buildProcessRunCandidateIds('r1'), ['r1', 'r1_appsrv', 'r1_serve', 'r1_acp']);
  });
});
