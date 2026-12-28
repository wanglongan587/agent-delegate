import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RawLogPointer } from '@agent-delegate/contracts';
import { evaluatePermissionPolicy } from '../core/permission-policy.js';
import {
  CODEX_APP_SERVER_MCP_ELICITATION_METHOD,
  parseCodexApprovalParams,
  parseCodexServerApprovalRequest,
  toCodexApprovalDecision,
} from './codex-approval-parser.js';
import { codexItemToolName, mapAppServerNotification } from './codex-notification-mapper.js';

const CTX = {
  runId: 'run_c1',
  sessionId: 'sess_c1',
  isCurrentTurn: (t: unknown, turn: unknown) =>
    t === 'codex_thr_1' && (turn === undefined || turn === 'turn_1'),
};
const F: RawLogPointer = {
  filePath: '/logs/run_c1_appsrv/agent.jsonl',
  byteOffset: 42,
  byteLength: 123,
};

describe('codex-notification-mapper (pure)', () => {
  it('maps deltas, tool lifecycle, usage and terminal notifications with rawPointer round-trip', () => {
    const think = mapAppServerNotification(
      {
        method: 'item/reasoning/summaryTextDelta',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          itemId: 'rsn_1',
          delta: 'Thinking...',
        },
      },
      F,
      CTX,
    );
    assert.equal(think.kind, 'events');
    if (think.kind === 'events') {
      assert.equal(think.events[0]!.type, 'thinking_delta');
      assert.equal((think.events[0] as { delta: string }).delta, 'Thinking...');
      assert.equal(think.events[0]!.runId, 'run_c1');
      assert.equal(think.events[0]!.sessionId, 'sess_c1');
    }

    const text = mapAppServerNotification(
      {
        method: 'item/agentMessage/delta',
        params: { threadId: 'codex_thr_1', turnId: 'turn_1', itemId: 'msg_1', delta: 'Hello' },
      },
      F,
      CTX,
    );
    assert.equal(text.kind, 'events');
    if (text.kind === 'events') {
      assert.equal(text.events[0]!.type, 'text_delta');
    }

    const started = mapAppServerNotification(
      {
        method: 'item/started',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          item: { id: 'cmd_1', type: 'commandExecution', command: 'ls -la', status: 'inProgress' },
        },
      },
      F,
      CTX,
    );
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

    const out = mapAppServerNotification(
      {
        method: 'item/commandExecution/outputDelta',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          itemId: 'cmd_1',
          delta: 'README.md\n',
        },
      },
      F,
      CTX,
    );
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

    const done = mapAppServerNotification(
      {
        method: 'item/completed',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          item: {
            id: 'cmd_1',
            type: 'commandExecution',
            command: 'ls -la',
            aggregatedOutput: 'README.md\n',
            exitCode: 0,
            status: 'completed',
          },
        },
      },
      F,
      CTX,
    );
    if (done.kind === 'events') {
      const ev = done.events[0]!;
      assert.equal(ev.type, 'tool_call_finished');
      if (ev.type === 'tool_call_finished') {
        assert.equal(ev.isError, false);
        assert.deepEqual(ev.output, {
          exitCode: 0,
          status: 'completed',
          aggregatedOutput: 'README.md\n',
          command: 'ls -la',
        });
      } else {
        assert.fail('expected tool_call_finished');
      }
    } else {
      assert.fail('expected events');
    }

    const usage = mapAppServerNotification(
      {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          tokenUsage: {
            last: {
              inputTokens: 90,
              cachedInputTokens: 10,
              outputTokens: 32,
              reasoningOutputTokens: 8,
              totalTokens: 130,
            },
          },
        },
      },
      F,
      CTX,
    );
    if (usage.kind === 'events') {
      const ev = usage.events[0]!;
      assert.equal(ev.type, 'usage_updated');
      if (ev.type === 'usage_updated') {
        assert.deepEqual(
          [ev.inputTokens, ev.outputTokens, ev.cachedInputTokens, ev.reasoningTokens],
          [90, 32, 10, 8],
        );
      }
    } else {
      assert.fail('expected usage events');
    }
  });

  it('declined tool -> isError:true with status declined; non-zero exit -> isError', () => {
    const declined = mapAppServerNotification(
      {
        method: 'item/completed',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          item: {
            id: 'cmd_perm_1',
            type: 'commandExecution',
            command: 'git push',
            aggregatedOutput: 'Permission declined by user.',
            exitCode: 1,
            status: 'declined',
          },
        },
      },
      F,
      CTX,
    );
    if (declined.kind === 'events' && declined.events[0]!.type === 'tool_call_finished') {
      assert.equal(declined.events[0]!.isError, true);
      assert.deepEqual(declined.events[0]!.output, {
        exitCode: 1,
        status: 'declined',
        aggregatedOutput: 'Permission declined by user.',
        command: 'git push',
      });
    } else {
      assert.fail('expected tool_call_finished');
    }
  });

  it('turn/completed maps completed/failed/interrupted with error info', () => {
    const ok = mapAppServerNotification(
      {
        method: 'turn/completed',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          turn: { id: 'turn_1', status: 'completed' },
        },
      },
      F,
      CTX,
    );
    assert.deepEqual(ok, {
      kind: 'terminal',
      status: 'completed',
      errorMessage: null,
      errorCode: null,
    });

    const failed = mapAppServerNotification(
      {
        method: 'turn/completed',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          turn: {
            id: 'turn_1',
            status: 'failed',
            error: { message: '429 Too Many Requests', codexErrorInfo: 'UsageLimitExceeded' },
          },
        },
      },
      F,
      CTX,
    );
    assert.deepEqual(failed, {
      kind: 'terminal',
      status: 'failed',
      errorMessage: '429 Too Many Requests',
      errorCode: 'UsageLimitExceeded',
    });

    const interrupted = mapAppServerNotification(
      {
        method: 'turn/completed',
        params: {
          threadId: 'codex_thr_1',
          turnId: 'turn_1',
          turn: { id: 'turn_1', status: 'interrupted' },
        },
      },
      F,
      CTX,
    );
    assert.equal(interrupted.kind === 'terminal' ? interrupted.status : null, 'interrupted');
  });

  it('ignores unknown methods, other threads/turns, empty deltas and malformed params', () => {
    assert.deepEqual(
      mapAppServerNotification(
        { method: 'thread/started', params: { thread: { id: 'x' } } },
        F,
        CTX,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapAppServerNotification(
        {
          method: 'item/agentMessage/delta',
          params: { threadId: 'codex_thr_OTHER', turnId: 'turn_1', delta: 'x' },
        },
        F,
        CTX,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapAppServerNotification(
        {
          method: 'item/agentMessage/delta',
          params: { threadId: 'codex_thr_1', turnId: 'turn_1', delta: '' },
        },
        F,
        CTX,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapAppServerNotification(
        {
          method: 'item/started',
          params: { threadId: 'codex_thr_1', turnId: 'turn_1', item: 'nope' },
        },
        F,
        CTX,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapAppServerNotification(
        { method: 'turn/started', params: { threadId: 'codex_thr_1', turn: { id: 'turn_1' } } },
        F,
        CTX,
      ),
      { kind: 'ignored' },
    );
    // turn/started has no turnId: accepted by isCurrentTurn when turn is undefined -> still ignored (confirmation only).
  });

  it('codexItemToolName, parseCodexApprovalParams, toCodexApprovalDecision', () => {
    assert.equal(codexItemToolName('commandExecution'), 'commandExecution');
    assert.equal(codexItemToolName('fileChange'), 'apply_patch');
    assert.equal(codexItemToolName('weird'), 'weird');
    assert.deepEqual(
      parseCodexApprovalParams({
        threadId: 't',
        turnId: 'u',
        itemId: 'i',
        command: 'git push origin main',
        reason: 'r',
      }),
      {
        threadId: 't',
        turnId: 'u',
        itemId: 'i',
        command: 'git push origin main',
        reason: 'r',
      },
    );
    assert.equal(parseCodexApprovalParams({ command: '' }), null);
    assert.equal(parseCodexApprovalParams({ command: 42 }), null);
    assert.equal(toCodexApprovalDecision('allow_once'), 'accept');
    assert.equal(toCodexApprovalDecision('allow_session'), 'acceptForSession');
    assert.equal(toCodexApprovalDecision('deny'), 'decline');
  });

  it('AUD-P1-11: filters non-tool item types on item/started and item/completed while preserving tool items', () => {
    for (const nonTool of [
      'userMessage',
      'agentMessage',
      'reasoning',
      'plan',
      'contextCompaction',
    ]) {
      assert.deepEqual(
        mapAppServerNotification(
          {
            method: 'item/started',
            params: {
              threadId: 'codex_thr_1',
              turnId: 'turn_1',
              item: { id: 'it_1', type: nonTool },
            },
          },
          F,
          CTX,
        ),
        { kind: 'ignored' },
      );
      assert.deepEqual(
        mapAppServerNotification(
          {
            method: 'item/completed',
            params: {
              threadId: 'codex_thr_1',
              turnId: 'turn_1',
              item: { id: 'it_1', type: nonTool, status: 'completed' },
            },
          },
          F,
          CTX,
        ),
        { kind: 'ignored' },
      );
    }
    for (const toolType of ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch']) {
      const s = mapAppServerNotification(
        {
          method: 'item/started',
          params: {
            threadId: 'codex_thr_1',
            turnId: 'turn_1',
            item: { id: 'it_2', type: toolType },
          },
        },
        F,
        CTX,
      );
      assert.equal(s.kind, 'events');
      const c = mapAppServerNotification(
        {
          method: 'item/completed',
          params: {
            threadId: 'codex_thr_1',
            turnId: 'turn_1',
            item: { id: 'it_2', type: toolType, status: 'completed' },
          },
        },
        F,
        CTX,
      );
      assert.equal(c.kind, 'events');
    }
  });

  it('AUD-P0-02: parseCodexServerApprovalRequest handles fileChange and permissions approvals preserving raw paths', () => {
    const fc = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc1',
      grantRoot: ' src/a.ts ',
      reason: 'Need write access',
    });
    assert.ok(fc !== null);
    assert.equal(fc.toolName, 'fileChange');
    assert.equal(fc.category, 'edit');
    assert.equal(fc.reason, 'Need write access');
    assert.equal(fc.rawInput['path'], ' src/a.ts ');
    assert.deepEqual(fc.targetPaths, ['src/a.ts']);

    const permWrite = parseCodexServerApprovalRequest('item/permissions/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'p1',
      grantRoot: 'src/edit.ts',
      permissions: { fileSystem: { write: ['src/edit.ts'], read: ['README.md'] } },
      reason: 'Grant FS write',
    });
    assert.ok(permWrite !== null);
    assert.equal(permWrite.toolName, 'permissions');
    assert.equal(permWrite.category, 'edit');
    assert.deepEqual(permWrite.targetPaths, ['src/edit.ts', 'README.md']);

    const permRead = parseCodexServerApprovalRequest('item/permissions/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'p2',
      permissions: { fileSystem: { read: ['README.md'] } },
    });
    assert.equal(permRead?.category, 'read');

    const permNet = parseCodexServerApprovalRequest('item/permissions/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'p3',
      permissions: { network: { enabled: true }, fileSystem: { write: ['src/edit.ts'] } },
    });
    assert.equal(permNet?.category, 'edit');
    assert.deepEqual(permNet?.permissionCategories, ['other', 'edit']);

    const permNetOnly = parseCodexServerApprovalRequest('item/permissions/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'p4',
      permissions: { network: { enabled: true } },
    });
    assert.equal(permNetOnly?.category, 'other');
    assert.deepEqual(permNetOnly?.permissionCategories, ['other']);

    // Regression (BUG 1): combined network + .git fileSystem.write must still deny under full_trust
    const permNetGit = parseCodexServerApprovalRequest('item/permissions/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'p5',
      permissions: { network: { enabled: true }, fileSystem: { write: ['.git/hooks/pre-commit'] } },
    });
    assert.ok(permNetGit !== null);
    assert.equal(permNetGit.category, 'edit');
    const netGitPolicy = evaluatePermissionPolicy({
      toolName: permNetGit.toolName,
      category: permNetGit.category,
      rawInput: permNetGit.rawInput,
      targetPaths: permNetGit.targetPaths,
      context: {
        cwd: '/tmp/workspace',
        trustMode: 'full_trust',
        readOnly: false,
        workspaceBound: true,
        disableAllTools: false,
        interactiveApproval: true,
      },
    });
    assert.equal(netGitPolicy.decision, 'deny');

    // Regression (BUG 2): trimmed `path` must not mask untrimmed `grantRoot` from Layer 0
    const fcMixed = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc2',
      grantRoot: 'src/a.ts ',
      path: 'src/a.ts',
    });
    assert.ok(fcMixed !== null);
    assert.deepEqual(fcMixed.rawInput['paths'], ['src/a.ts ', 'src/a.ts']);
    const fcMixedPolicy = evaluatePermissionPolicy({
      toolName: fcMixed.toolName,
      category: fcMixed.category,
      rawInput: fcMixed.rawInput,
      targetPaths: fcMixed.targetPaths,
      context: {
        cwd: '/tmp/workspace',
        trustMode: 'full_trust',
        readOnly: false,
        workspaceBound: true,
        disableAllTools: false,
        interactiveApproval: true,
      },
    });
    assert.equal(fcMixedPolicy.decision, 'deny');

    // Regression (BUG 3): plain-object `changes` map in item/fileChange/requestApproval
    const fcObjGit = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_obj_git',
      changes: { '.git/config': { type: 'update' } },
    });
    assert.ok(fcObjGit !== null);
    assert.deepEqual(fcObjGit.targetPaths, ['.git/config']);
    assert.deepEqual(fcObjGit.rawInput['paths'], ['.git/config']);
    const fcObjGitPolicy = evaluatePermissionPolicy({
      toolName: fcObjGit.toolName,
      category: fcObjGit.category,
      rawInput: fcObjGit.rawInput,
      targetPaths: fcObjGit.targetPaths,
      context: {
        cwd: '/tmp/workspace',
        trustMode: 'full_trust',
        readOnly: false,
        workspaceBound: true,
        disableAllTools: false,
        interactiveApproval: true,
      },
    });
    assert.equal(fcObjGitPolicy.decision, 'deny');

    const fcObjSpace = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_obj_space',
      changes: { 'src/a.ts ': { type: 'update' } },
    });
    assert.ok(fcObjSpace !== null);
    assert.deepEqual(fcObjSpace.rawInput['paths'], ['src/a.ts ']);
    assert.deepEqual(fcObjSpace.targetPaths, ['src/a.ts']);
    const fcObjSpacePolicy = evaluatePermissionPolicy({
      toolName: fcObjSpace.toolName,
      category: fcObjSpace.category,
      rawInput: fcObjSpace.rawInput,
      targetPaths: fcObjSpace.targetPaths,
      context: {
        cwd: '/tmp/workspace',
        trustMode: 'full_trust',
        readOnly: false,
        workspaceBound: true,
        disableAllTools: false,
        interactiveApproval: true,
      },
    });
    assert.equal(fcObjSpacePolicy.decision, 'deny');

    const fcObjNested = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_obj_nested',
      changes: { 'src/renamed.ts': { type: 'move', movePath: '.git/hooks/pre-commit' } },
    });
    assert.ok(fcObjNested !== null);
    assert.deepEqual(fcObjNested.targetPaths, ['src/renamed.ts', '.git/hooks/pre-commit']);
    assert.equal(
      evaluatePermissionPolicy({
        toolName: fcObjNested.toolName,
        category: fcObjNested.category,
        rawInput: fcObjNested.rawInput,
        targetPaths: fcObjNested.targetPaths,
        context: {
          cwd: '/tmp/workspace',
          trustMode: 'full_trust',
          readOnly: false,
          workspaceBound: true,
          disableAllTools: false,
          interactiveApproval: true,
        },
      }).decision,
      'deny',
    );

    const fcArrRaw = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_arr_raw',
      changes: [{ oldPath: 'src/ok.ts', newPath: 'src/b.ts ' }],
    });
    assert.ok(fcArrRaw !== null);
    assert.deepEqual(fcArrRaw.rawInput['paths'], ['src/ok.ts', 'src/b.ts ']);
    assert.equal(
      evaluatePermissionPolicy({
        toolName: fcArrRaw.toolName,
        category: fcArrRaw.category,
        rawInput: fcArrRaw.rawInput,
        targetPaths: fcArrRaw.targetPaths,
        context: {
          cwd: '/tmp/workspace',
          trustMode: 'full_trust',
          readOnly: false,
          workspaceBound: true,
          disableAllTools: false,
          interactiveApproval: true,
        },
      }).decision,
      'deny',
    );

    assert.equal(parseCodexServerApprovalRequest('unknown/method', {}), null);
  });

  it('AUD-P0-02 BUG 5 regression: recursive changes walk (kind.move_path / kind.movePath) and inline entry diff/patch headers enforce TrustGuard', () => {
    const fullTrustCtx = {
      cwd: '/tmp/workspace',
      trustMode: 'full_trust' as const,
      readOnly: false,
      workspaceBound: true,
      disableAllTools: false,
      interactiveApproval: true,
    };
    const sandboxSmartCtx = {
      ...fullTrustCtx,
      trustMode: 'sandbox_smart' as const,
    };

    // Vector 1: array changes with FileUpdateChange.kind.move_path -> .git/hooks/pre-commit -> deny
    const v1 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b5_v1',
      changes: [
        {
          path: 'src/a.ts',
          kind: { type: 'update', move_path: '.git/hooks/pre-commit' },
          diff: '',
        },
      ],
    });
    assert.ok(v1 !== null);
    assert.deepEqual(v1.targetPaths, ['src/a.ts', '.git/hooks/pre-commit']);
    assert.deepEqual(v1.rawInput['paths'], ['src/a.ts', '.git/hooks/pre-commit']);
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v1.toolName,
        category: v1.category,
        rawInput: v1.rawInput,
        targetPaths: v1.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Vector 2: plain-object changes map with kind.movePath -> ../outside.ts -> ask under sandbox_smart
    const v2 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b5_v2',
      changes: { 'src/a.ts': { kind: { type: 'update', movePath: '../outside.ts' } } },
    });
    assert.ok(v2 !== null);
    assert.deepEqual(v2.targetPaths, ['src/a.ts', '../outside.ts']);
    assert.deepEqual(v2.rawInput['paths'], ['src/a.ts', '../outside.ts']);
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v2.toolName,
        category: v2.category,
        rawInput: v2.rawInput,
        targetPaths: v2.targetPaths,
        context: sandboxSmartCtx,
      }).decision,
      'ask',
    );

    // Vector 3: array changes with kind.movePath trailing space -> Layer 0 deny
    const v3 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b5_v3',
      changes: [{ path: 'src/a.ts', kind: { type: 'update', movePath: 'src/b.ts ' } }],
    });
    assert.ok(v3 !== null);
    assert.deepEqual(v3.rawInput['paths'], ['src/a.ts', 'src/b.ts ']);
    assert.deepEqual(v3.targetPaths, ['src/a.ts', 'src/b.ts']);
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v3.toolName,
        category: v3.category,
        rawInput: v3.rawInput,
        targetPaths: v3.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Vector 4: inline entry.diff with rename to .git/hooks/post-checkout -> deny
    const v4 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b5_v4',
      changes: [
        {
          path: 'src/a.ts',
          diff: 'diff --git a/src/a.ts b/.git/hooks/post-checkout\nrename from src/a.ts\nrename to .git/hooks/post-checkout\n',
        },
      ],
    });
    assert.ok(v4 !== null);
    assert.ok(v4.targetPaths.includes('.git/hooks/post-checkout'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v4.toolName,
        category: v4.category,
        rawInput: v4.rawInput,
        targetPaths: v4.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Inline entry.diff unified header with trailing whitespace -> Layer 0 deny
    const vUnifiedSpace = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b5_uspace',
      changes: [
        {
          path: 'src/a.ts',
          diff: '--- a/src/a.ts\n+++ b/src/b.ts \n@@ -1 +1 @@\n-old\n+new\n',
        },
      ],
    });
    assert.ok(vUnifiedSpace !== null);
    assert.ok((vUnifiedSpace.rawInput['paths'] as string[]).includes('src/b.ts '));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: vUnifiedSpace.toolName,
        category: vUnifiedSpace.category,
        rawInput: vUnifiedSpace.rawInput,
        targetPaths: vUnifiedSpace.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Inline entry.patch with *** Move to: .git/hooks/pre-commit + deeper nested change array
    const vPatchNested = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b5_patch',
      changes: [
        {
          path: 'src/a.ts',
          change: { kind: { type: 'update', move_path: null }, steps: [{ newPath: 'src/c.ts' }] },
          patch: '*** Update File: src/a.ts\n*** Move to: .git/hooks/pre-commit\n',
        },
      ],
    });
    assert.ok(vPatchNested !== null);
    assert.ok(vPatchNested.targetPaths.includes('src/c.ts'));
    assert.ok(vPatchNested.targetPaths.includes('.git/hooks/pre-commit'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: vPatchNested.toolName,
        category: vPatchNested.category,
        rawInput: vPatchNested.rawInput,
        targetPaths: vPatchNested.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );
  });

  it('AUD-P0-02 BUG 6 regression: standalone diff --git and C-quoted diff/rename headers enforce TrustGuard', () => {
    const fullTrustCtx = {
      cwd: '/tmp/workspace',
      trustMode: 'full_trust' as const,
      readOnly: false,
      workspaceBound: true,
      disableAllTools: false,
      interactiveApproval: true,
    };
    const sandboxSmartCtx = {
      ...fullTrustCtx,
      trustMode: 'sandbox_smart' as const,
    };

    // Vector 1a: standalone diff --git in entry.diff -> .git/config -> deny
    const v1Entry = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_v1a',
      changes: [
        { path: 'src/a.ts', diff: 'diff --git a/src/a.ts b/.git/config\nnew mode 100755\n' },
      ],
    });
    assert.ok(v1Entry !== null);
    assert.ok(v1Entry.targetPaths.includes('.git/config'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v1Entry.toolName,
        category: v1Entry.category,
        rawInput: v1Entry.rawInput,
        targetPaths: v1Entry.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Vector 1b: standalone diff --git in top-level params.diff -> .git/config -> deny
    const v1Top = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_v1b',
      diff: 'diff --git a/src/a.ts b/.git/config\nnew mode 100755\n',
    });
    assert.ok(v1Top !== null);
    assert.ok(v1Top.targetPaths.includes('.git/config'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v1Top.toolName,
        category: v1Top.category,
        rawInput: v1Top.rawInput,
        targetPaths: v1Top.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Vector 2: standalone diff --git -> ../outside.ts -> ask under sandbox_smart
    const v2 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_v2',
      changes: [
        { path: 'src/a.ts', diff: 'diff --git a/src/a.ts b/../outside.ts\nnew mode 100755\n' },
      ],
    });
    assert.ok(v2 !== null);
    assert.ok(v2.targetPaths.includes('../outside.ts'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v2.toolName,
        category: v2.category,
        rawInput: v2.rawInput,
        targetPaths: v2.targetPaths,
        context: sandboxSmartCtx,
      }).decision,
      'ask',
    );

    // Vector 3: quoted diff --git -> .git/config -> deny
    const v3 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_v3',
      changes: [
        { path: 'src/a.ts', diff: 'diff --git "a/src/a.ts" "b/.git/config"\nGIT binary patch\n' },
      ],
    });
    assert.ok(v3 !== null);
    assert.ok(v3.targetPaths.includes('.git/config'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v3.toolName,
        category: v3.category,
        rawInput: v3.rawInput,
        targetPaths: v3.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Vector 4: quoted unified header -> .git -> deny
    const v4 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_v4',
      changes: [
        { path: 'src/a.ts', diff: '--- "a/src/a.ts"\n+++ "b/.git"\n@@ -1 +1 @@\n-a\n+b\n' },
      ],
    });
    assert.ok(v4 !== null);
    assert.ok(v4.targetPaths.includes('.git'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v4.toolName,
        category: v4.category,
        rawInput: v4.rawInput,
        targetPaths: v4.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Vector 5: quoted rename to .git/hooks/post-checkout -> deny
    const v5 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_v5',
      changes: [
        {
          path: 'src/a.ts',
          diff: 'rename from "src/a.ts"\nrename to ".git/hooks/post-checkout"\n',
        },
      ],
    });
    assert.ok(v5 !== null);
    assert.ok(v5.targetPaths.includes('.git/hooks/post-checkout'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v5.toolName,
        category: v5.category,
        rawInput: v5.rawInput,
        targetPaths: v5.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Vector 6: quoted rename outside workspace -> ask under sandbox_smart
    const v6 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_v6',
      changes: [{ path: 'src/a.ts', diff: 'rename from "src/a.ts"\nrename to "../outside.ts"\n' }],
    });
    assert.ok(v6 !== null);
    assert.ok(v6.targetPaths.includes('../outside.ts'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v6.toolName,
        category: v6.category,
        rawInput: v6.rawInput,
        targetPaths: v6.targetPaths,
        context: sandboxSmartCtx,
      }).decision,
      'ask',
    );

    // Vector 7: quoted trailing-space unified header -> Layer 0 deny
    const v7 = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_v7',
      changes: [
        { path: 'src/a.ts', diff: '--- "a/src/a.ts"\n+++ "b/src/b.ts "\n@@ -1 +1 @@\n-a\n+b\n' },
      ],
    });
    assert.ok(v7 !== null);
    assert.ok((v7.rawInput['paths'] as string[]).includes('src/b.ts '));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: v7.toolName,
        category: v7.category,
        rawInput: v7.rawInput,
        targetPaths: v7.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    // Extra coverage: mixed quoted/unquoted diff --git with spaces, UTF-8 octal escapes, /dev/null, malformed quote
    const vMixed = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_mixed',
      diff: 'diff --git a/my dir/a.ts "b/\\344\\270\\255/.git/config"\n',
    });
    assert.ok(vMixed !== null);
    assert.ok(vMixed.targetPaths.includes('my dir/a.ts'));
    assert.ok(vMixed.targetPaths.includes('中/.git/config'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: vMixed.toolName,
        category: vMixed.category,
        rawInput: vMixed.rawInput,
        targetPaths: vMixed.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    const vSpaces = parseCodexServerApprovalRequest('item/fileChange/requestApproval', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'fc_b6_spaces',
      diff: 'diff --git a/my dir/a.ts b/my dir/.git/config\n',
    });
    assert.ok(vSpaces !== null);
    assert.ok(vSpaces.targetPaths.includes('my dir/a.ts'));
    assert.ok(vSpaces.targetPaths.includes('my dir/.git/config'));
    assert.equal(
      evaluatePermissionPolicy({
        toolName: vSpaces.toolName,
        category: vSpaces.category,
        rawInput: vSpaces.rawInput,
        targetPaths: vSpaces.targetPaths,
        context: fullTrustCtx,
      }).decision,
      'deny',
    );

    const vDevNullAndMalformed = parseCodexServerApprovalRequest(
      'item/fileChange/requestApproval',
      {
        threadId: 't1',
        turnId: 'u1',
        itemId: 'fc_b6_null_malformed',
        diff: '--- "/dev/null"\n+++ "b/unclosed\n',
      },
    );
    assert.ok(vDevNullAndMalformed !== null);
    assert.equal(vDevNullAndMalformed.targetPaths.includes('/dev/null'), false);
    assert.ok(vDevNullAndMalformed.targetPaths.includes('"b/unclosed'));
  });

  it('AD-08: parseCodexServerApprovalRequest parses Codex 0.174.0 mcpServer/elicitation/request payloads', () => {
    const builtin = parseCodexServerApprovalRequest(CODEX_APP_SERVER_MCP_ELICITATION_METHOD, {
      threadId: 'thr_1',
      turnId: 'turn_1',
      serverName: 'agent-delegate',
      environmentId: null,
      mode: 'form',
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session', 'always'],
        tool_name: 'delegate_subtask',
        tool_params: {
          title: 'T1',
          prompt: 'write file',
          assigneeRosterId: 'agent_1',
          allowPaths: ['worker.txt'],
        },
      },
      message: 'Allow the agent-delegate MCP server to run tool "delegate_subtask"?',
      requestedSchema: { type: 'object', properties: {} },
    });
    assert.ok(builtin !== null);
    assert.equal(builtin.method, CODEX_APP_SERVER_MCP_ELICITATION_METHOD);
    assert.equal(builtin.threadId, 'thr_1');
    assert.equal(builtin.turnId, 'turn_1');
    assert.equal(builtin.category, 'mcp');
    assert.equal(builtin.toolName, 'mcp__agent-delegate__delegate_subtask');
    assert.equal(builtin.mcpServerName, 'agent-delegate');
    assert.equal(builtin.mcpToolName, 'delegate_subtask');
    assert.equal(builtin.mcpElicitationMode, 'form');
    assert.equal(builtin.mcpApprovalKind, 'mcp_tool_call');
    assert.equal(
      builtin.reason,
      'Allow the agent-delegate MCP server to run tool "delegate_subtask"?',
    );
    assert.deepEqual(builtin.rawInput['arguments'], {
      title: 'T1',
      prompt: 'write file',
      assigneeRosterId: 'agent_1',
      allowPaths: ['worker.txt'],
    });

    const externalUrl = parseCodexServerApprovalRequest(CODEX_APP_SERVER_MCP_ELICITATION_METHOD, {
      threadId: 'thr_2',
      turnId: null,
      serverName: 'github-mcp',
      environmentId: null,
      mode: 'url',
      _meta: null,
      message: 'Authenticate with GitHub?',
      url: 'https://example.invalid/oauth',
      elicitationId: 'elicit_1',
    });
    assert.ok(externalUrl !== null);
    assert.equal(externalUrl.turnId, '');
    assert.equal(externalUrl.mcpServerName, 'github-mcp');
    assert.equal(externalUrl.toolName, 'mcp__github-mcp__elicitation');
    assert.equal(externalUrl.mcpElicitationMode, 'url');
    assert.equal(externalUrl.rawInput['url'], 'https://example.invalid/oauth');

    assert.equal(
      parseCodexServerApprovalRequest(CODEX_APP_SERVER_MCP_ELICITATION_METHOD, { threadId: 't' }),
      null,
    );
    assert.equal(
      parseCodexServerApprovalRequest(CODEX_APP_SERVER_MCP_ELICITATION_METHOD, {
        threadId: 't',
        serverName: '   ',
      }),
      null,
    );
  });
});
