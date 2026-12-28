import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PLANNER_MCP_TOOL_NAMES } from '@agent-delegate/contracts';
import {
  categorizeTool,
  COMMAND_INPUT_KEYS,
  CWD_INPUT_KEYS,
  extractCwdPathsFromRawInput,
  extractPathsFromDiffText,
  extractToolTargets,
  PATH_INPUT_KEYS,
} from './tool-categorizer.js';

describe('domain/tools/tool-categorizer', () => {
  it('classifies the full canonical catalog across all 6 categories, MCP prefixes, camelCase, and anti-false-positives', () => {
    for (const blank of [
      '',
      '   ',
      null as unknown as string,
      123 as unknown as string,
      'unknown_custom_xyz',
    ]) {
      assert.equal(categorizeTool(blank), 'other');
    }

    for (const mcpName of [
      ...PLANNER_MCP_TOOL_NAMES,
      'approve_tool',
      'mcp',
      'mcp_tool_call',
      'mcptoolcall',
      'use_mcp_tool',
      'call_mcp_tool',
      'access_mcp_resource',
      'list_mcp_resources',
      'read_mcp_resource',
      'mcp__srv__tool',
      'mcp_srv_tool',
      'mcp:srv:tool',
      'mcp/srv/tool',
      'mcp.srv.tool',
      'mcp-srv-tool',
      'CallMcpTool',
      'MCPToolCall',
    ]) {
      assert.equal(categorizeTool(mcpName), 'mcp', mcpName);
    }

    for (const otherName of [
      'task',
      'agent',
      'subagent',
      'todo_write',
      'todowrite',
      'todo_read',
      'todoread',
      'ask_user_question',
      'question',
      'enter_plan_mode',
      'exit_plan_mode',
      'web_fetch',
      'webfetch',
      'skill',
      'view_image',
      'update_plan',
      'reasoning',
      'agent_message',
      'lsp',
      'TodoWrite',
      'WebFetch',
    ]) {
      assert.equal(categorizeTool(otherName), 'other', otherName);
    }

    for (const readName of [
      'read',
      'read_file',
      'read_resource',
      'list_resources',
      'view',
      'view_file',
      'cat',
      'notebook_read',
      'ls',
      'list',
      'list_dir',
      'list_directory',
      'stat',
      'tree',
      'read_many_files',
      'HTTPRead',
      '_Read__File_',
    ]) {
      if (readName === 'HTTPRead') {
        // Exercises ([A-Z]+)([A-Z][a-z]) -> http_read ('other') vs ReadFile ('read')
        assert.equal(categorizeTool(readName), 'other');
      } else {
        assert.equal(categorizeTool(readName), 'read', readName);
      }
    }
    assert.equal(categorizeTool('FSFileEdit'), 'other');
    assert.equal(categorizeTool('ReadFile'), 'read');

    for (const editName of [
      'edit',
      'multi_edit',
      'multiedit',
      'write',
      'write_to_file',
      'replace_file_content',
      'multi_replace_file_content',
      'notebook_edit',
      'file_change',
      'file_edit',
      'file_write',
      'patch',
      'apply_patch',
      'patch_file',
      'write_file',
      'edit_file',
      'create_file',
      'delete',
      'delete_file',
      'remove_file',
      'move_file',
      'rename_file',
      'str_replace',
      'replace_in_file',
      'insert_file',
    ]) {
      assert.equal(categorizeTool(editName), 'edit', editName);
    }

    for (const bashName of [
      'bash',
      'bash_output',
      'kill_bash',
      'kill_shell',
      'shell',
      'shell_command',
      'local_shell',
      'local_shell_call',
      'exec',
      'exec_command',
      'execute',
      'run',
      'run_command',
      'run_shell_command',
      'command_execution',
      'command_status',
      'send_command_input',
      'read_terminal',
      'container_exec',
      'terminal',
      'write_stdin',
    ]) {
      assert.equal(categorizeTool(bashName), 'bash', bashName);
    }

    for (const searchName of [
      'grep',
      'grep_files',
      'grep_search',
      'glob',
      'find',
      'find_files',
      'find_by_name',
      'search',
      'search_files',
      'search_code',
      'code_search',
      'codesearch',
      'codebase_search',
      'file_search',
      'list_files',
      'ripgrep',
      'rg',
      'fd',
      'web_search',
      'websearch',
      'web_search_call',
      'symbol_search',
      'semantic_search',
    ]) {
      assert.equal(categorizeTool(searchName), 'search', searchName);
    }
  });

  it('extracts every PATH_INPUT_KEY, CWD_INPUT_KEY, COMMAND_INPUT_KEY, and DIFF_INPUT_KEY variant accurately', () => {
    assert.deepEqual(extractCwdPathsFromRawInput(null), []);
    assert.deepEqual(extractCwdPathsFromRawInput('str'), []);
    assert.deepEqual(extractCwdPathsFromRawInput(['a']), []);

    for (const cwdKey of CWD_INPUT_KEYS) {
      assert.deepEqual(
        extractCwdPathsFromRawInput({ [cwdKey]: ' /repo/dir ' }),
        ['/repo/dir'],
        cwdKey,
      );
      assert.deepEqual(extractCwdPathsFromRawInput({ [cwdKey]: '   ' }), [], cwdKey);
      assert.deepEqual(
        extractToolTargets('Bash', { [cwdKey]: ' /repo/dir ' }).cwdPaths,
        ['/repo/dir'],
        cwdKey,
      );
      assert.deepEqual(extractToolTargets('Bash', { [cwdKey]: '   ' }).cwdPaths, [], cwdKey);
    }

    for (const pathKey of PATH_INPUT_KEYS) {
      assert.deepEqual(
        extractToolTargets('Read', { [pathKey]: ' src/a.ts ' }).targetPaths,
        ['src/a.ts'],
        pathKey,
      );
      assert.deepEqual(extractToolTargets('Read', { [pathKey]: '   ' }).targetPaths, [], pathKey);
      assert.deepEqual(
        extractToolTargets('Read', { [pathKey]: [' src/b.ts ', '   ', 42] }).targetPaths,
        ['src/b.ts'],
        pathKey,
      );
    }

    for (const cmdKey of COMMAND_INPUT_KEYS) {
      assert.equal(extractToolTargets('Bash', { [cmdKey]: ' ls -la ' }).command, 'ls -la', cmdKey);
      assert.equal(extractToolTargets('Bash', { [cmdKey]: '   ' }).command, undefined, cmdKey);
      assert.equal(
        extractToolTargets('Bash', { [cmdKey]: ['git', 'status'] }).command,
        'git status',
        cmdKey,
      );
      assert.equal(extractToolTargets('Bash', { [cmdKey]: ['  '] }).command, undefined, cmdKey);
      assert.equal(
        extractToolTargets('Bash', { [cmdKey]: ['git', 99] }).command,
        undefined,
        cmdKey,
      );
    }

    for (const diffKey of ['patch', 'diff', 'input', 'changes']) {
      assert.deepEqual(
        extractToolTargets('Edit', { [diffKey]: '*** Update File: src/p.ts\n' }).targetPaths,
        ['src/p.ts'],
        diffKey,
      );
      for (const subKey of ['path', 'file_path', 'filePath', 'old_path', 'new_path']) {
        assert.deepEqual(
          extractToolTargets('Edit', {
            [diffKey]: [{ [subKey]: ' src/sub.ts ' }, { [subKey]: '  ' }, null, 'str'],
          }).targetPaths,
          ['src/sub.ts'],
          `${diffKey}.${subKey}`,
        );
      }
    }
  });

  it('extracts paths from Codex patch headers and unified git diff headers while skipping /dev/null and blanks', () => {
    assert.deepEqual(extractToolTargets('Edit', null), { targetPaths: [], cwdPaths: [] });
    assert.deepEqual(extractToolTargets('Edit', [1, 2]), { targetPaths: [], cwdPaths: [] });
    assert.deepEqual(extractToolTargets('apply_patch', '*** Update File: src/direct.ts'), {
      targetPaths: ['src/direct.ts'],
      cwdPaths: [],
    });

    const set = new Set<string>();
    extractPathsFromDiffText(
      [
        '*** Update File: src/a.ts',
        'not-a-header *** Update File: src/ignored.ts',
        '*** Add File: src/b.ts',
        '*** Delete File: src/c.ts',
        '*** Move to: src/d.ts',
        '*** Update File: /dev/null',
        '---  a/src/old.ts\t2026-01-01',
        'not-a-header +++ b/src/ignored2.ts',
        '+++   b/src/new.ts',
        '--- /dev/null',
        '+++ /dev/null',
      ].join('\r\n'),
      set,
    );
    assert.deepEqual(
      [...set],
      ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/old.ts', 'src/new.ts'],
    );
  });
});
