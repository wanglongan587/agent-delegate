import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ReasoningEffort } from '@agent-delegate/contracts';
import { splitOpenCodeModelVariant } from '../../domain/drivers/model-descriptors.js';
import { resolveCodexSandboxPolicy } from '../../ports/workspace-vcs.js';
import {
  buildAcpMcpServers,
  buildAntigravityChildEnv,
  HOST_ANTIGRAVITY_ENV_KEYS,
  resolveMatchingThoughtLevel,
} from './antigravity/antigravity-config-injector.js';
import {
  buildClaudeProcessFingerprint,
  buildClaudeTurnPlan,
} from './claude-code/claude-config-injector.js';
import { buildCodexExecArgs } from './codex/codex-config-injector.js';
import { computeSessionProcessFingerprint, type DriverTurnRequest } from './core/index.js';
import {
  buildOpenCodeRunArgs,
  buildOpenCodeRunPermissionConfig,
} from './opencode/opencode-config-injector.js';
import {
  buildPiRpcArgs,
  buildPiTurnPlan,
  computePiPoolFingerprint,
  DEFAULT_PI_SUPPORTED_FLAGS,
} from './pi/pi-config-injector.js';

function baseReq(overrides: Partial<DriverTurnRequest> = {}): DriverTurnRequest {
  return {
    runId: 'run_param_1',
    sessionId: 'sess_param_1',
    prompt: 'Inspect inference flags',
    cwd: '/tmp/repo',
    sandboxDir: '/tmp/sandbox',
    trustMode: 'sandbox_smart',
    ...overrides,
  };
}

const flagVal = (args: readonly string[], flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};

describe('5-Driver inference parameter & session pool fingerprint snapshots', () => {
  it('claude-code: clamps --effort, enforces --setting-sources user & --strict-mcp-config, and stabilizes fingerprint', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-claude-params-'));
    try {
      const mcpConfigPath = path.join(tmpDir, 'mcp.json');
      fs.writeFileSync(mcpConfigPath, '{"mcpServers":{}}\n', 'utf8');
      const efforts: ReadonlyArray<readonly [ReasoningEffort, string]> = [
        ['low', 'low'],
        ['medium', 'medium'],
        ['high', 'high'],
        ['xhigh', 'high'],
        ['max', 'max'],
        ['ultra', 'max'],
      ];
      for (const [inputEffort, expected] of efforts) {
        const plan = buildClaudeTurnPlan(
          baseReq({
            binaryPath: 'claude',
            model: 'claude-opus-4-1',
            reasoningEffort: inputEffort,
            mcpConfigPath,
            sessionMcpToken: 'tok_123',
          }),
          { env: {}, hasMcpServer: true },
        );
        assert.equal(flagVal(plan.args, '--setting-sources'), 'user');
        assert.equal(plan.args.includes('--strict-mcp-config'), true);
        assert.equal(flagVal(plan.args, '--effort'), expected);
        assert.equal(flagVal(plan.args, '--mcp-config'), mcpConfigPath);
        assert.equal(
          flagVal(plan.args, '--permission-prompt-tool'),
          'mcp__agent-delegate__approve_tool',
        );
      }

      const planNone = buildClaudeTurnPlan(
        baseReq({
          binaryPath: 'claude',
          disableAllTools: true,
          readOnly: true,
          mcpConfigPath,
          sessionMcpToken: 'tok_123',
        }),
        { env: {}, hasMcpServer: true },
      );
      assert.equal(planNone.policyMode, 'none');
      assert.equal(planNone.mcpEnabled, false);
      assert.equal(planNone.args.includes('--strict-mcp-config'), true);
      assert.equal(flagVal(planNone.args, '--tools'), '');

      const reqA = baseReq({
        binaryPath: 'claude',
        model: 'claude-sonnet-4-5',
        reasoningEffort: 'high',
        mcpConfigPath,
        sessionMcpToken: 'tok_123',
      });
      const planA = buildClaudeTurnPlan(reqA, { env: {}, hasMcpServer: true });
      const fp1 = buildClaudeProcessFingerprint(reqA, planA, {});
      assert.equal(fp1, buildClaudeProcessFingerprint(reqA, planA, {}));
      const planLow = buildClaudeTurnPlan(
        { ...reqA, reasoningEffort: 'low' },
        { env: {}, hasMcpServer: true },
      );
      assert.notEqual(
        buildClaudeProcessFingerprint({ ...reqA, reasoningEffort: 'low' }, planLow, {}),
        fp1,
      );
      fs.writeFileSync(
        mcpConfigPath,
        '{"mcpServers":{"agent-delegate":{"url":"http://127.0.0.1"}}}\n',
      );
      assert.notEqual(buildClaudeProcessFingerprint(reqA, planA, {}), fp1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('codex: produces deterministic exec/resume sandbox, reasoning effort, and app-server policy snapshots', () => {
    assert.equal(
      buildCodexExecArgs(undefined, 'gpt-5.3-codex', '/repo', 'xhigh', {
        trustMode: 'sandbox_smart',
        platform: 'linux',
      }).join(' '),
      'exec --sandbox workspace-write -c approval_policy="never" -c model_reasoning_effort=xhigh --json -m gpt-5.3-codex -C /repo -',
    );
    assert.equal(
      buildCodexExecArgs('thr_01', 'gpt-5.3-codex', '/repo', 'high', {
        trustMode: 'sandbox_smart',
        platform: 'win32',
        imagePaths: ['/tmp/shot.png'],
      }).join(' '),
      'exec resume thr_01 -c sandbox_mode="danger-full-access" -c approval_policy="never" -c model_reasoning_effort=high --json -m gpt-5.3-codex -i /tmp/shot.png -',
    );
    assert.equal(
      buildCodexExecArgs(undefined, undefined, '/repo', undefined, { trustMode: 'strict' }).join(
        ' ',
      ),
      'exec -s read-only --json -C /repo -',
    );
    assert.equal(
      buildCodexExecArgs('thr_01', undefined, '/repo', undefined, { readOnly: true }).join(' '),
      'exec resume thr_01 -c sandbox_mode="read-only" --json -',
    );
    assert.deepEqual(
      resolveCodexSandboxPolicy({ trustMode: 'sandbox_smart', workspaceBound: false }),
      { approvalPolicy: 'on-request', sandboxMode: 'read-only' },
    );
    assert.deepEqual(resolveCodexSandboxPolicy({ trustMode: 'sandbox_smart' }), {
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
    });
  });

  it('opencode: clamps #variant and reasoningEffort, builds run args and OPENCODE_PERMISSION config', () => {
    assert.deepEqual(splitOpenCodeModelVariant('openai/gpt-5-codex', 'xhigh'), {
      baseModel: 'openai/gpt-5-codex',
      variant: 'high',
    });
    assert.deepEqual(splitOpenCodeModelVariant('openai/gpt-5-codex', 'ultra'), {
      baseModel: 'openai/gpt-5-codex',
      variant: 'max',
    });
    assert.deepEqual(splitOpenCodeModelVariant('anthropic/claude-sonnet-4-5#thinking', 'low'), {
      baseModel: 'anthropic/claude-sonnet-4-5',
      variant: 'thinking',
    });
    assert.deepEqual(
      buildOpenCodeRunArgs('oc_sess_1', 'openai/gpt-5-codex#high', undefined, true, ['/tmp/a.png']),
      [
        'run',
        '--format',
        'json',
        '--session',
        'oc_sess_1',
        '--fork',
        '-m',
        'openai/gpt-5-codex',
        '--variant',
        'high',
        '-f',
        '/tmp/a.png',
      ],
    );
    assert.deepEqual(buildOpenCodeRunPermissionConfig({ disableAllTools: true }), { '*': 'deny' });
    assert.equal(buildOpenCodeRunPermissionConfig({ trustMode: 'strict' })['edit'], 'ask');
    assert.equal(buildOpenCodeRunPermissionConfig({ readOnly: true })['read'], 'allow');
    assert.equal(buildOpenCodeRunPermissionConfig({ readOnly: true })['bash'], 'deny');
  });

  it('pi: clamps --thinking, sets isolation flags, and invalidates pool fingerprint on config or prompt drift', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-pi-params-'));
    try {
      const req = baseReq({
        binaryPath: 'pi',
        cwd: tmpDir,
        sandboxDir: tmpDir,
        model: 'anthropic/claude-sonnet-4-5',
        reasoningEffort: 'ultra',
        systemPrompt: 'Stay strictly scoped.',
      });
      const plan = buildPiTurnPlan(req, { env: {}, supportedFlags: DEFAULT_PI_SUPPORTED_FLAGS });
      assert.equal(flagVal(plan.args, '--thinking'), 'max');
      assert.equal(plan.args.includes('-nc'), true);
      assert.equal(plan.args.includes('-ne'), true);
      assert.equal(plan.args.includes('--no-mcp'), true);
      assert.equal(plan.env['PI_CODING_AGENT_DIR'], plan.agentDir);

      const flags = { noContextFiles: true, noApprove: true, builtinMcp: true } as const;
      const rpcArgs = buildPiRpcArgs(
        { ...req, reasoningEffort: 'xhigh', skillPaths: [path.join(tmpDir, 'tdd')] },
        plan,
        flags,
        '/tmp/approval-hook.mjs',
        { enableMcp: true },
      );
      assert.equal(flagVal(rpcArgs, '--thinking'), 'xhigh');
      assert.equal(rpcArgs.includes('-na'), true);
      assert.equal(flagVal(rpcArgs, '--skill'), path.join(tmpDir, 'tdd', 'SKILL.md'));

      const baseOpts = {
        certKey: null,
        binary: 'pi',
        plan,
        slotKey: plan.sessionPath,
        sessionId: req.sessionId,
        env: {},
        flags,
        enableMcp: false,
      };
      const fp1 = computePiPoolFingerprint({ ...baseOpts, req });
      assert.equal(fp1, computePiPoolFingerprint({ ...baseOpts, req }));
      assert.notEqual(
        computePiPoolFingerprint({ ...baseOpts, req: { ...req, model: 'openai/gpt-5-codex' } }),
        fp1,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('antigravity: resolves ACP thought_level fallbacks, scrubs host env, filters MCP servers, and stabilizes fingerprint', () => {
    const limited = [
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ];
    assert.equal(resolveMatchingThoughtLevel('low', limited), 'low');
    assert.equal(resolveMatchingThoughtLevel('xhigh', limited), 'high');
    assert.equal(resolveMatchingThoughtLevel('max', limited), 'high');
    assert.equal(resolveMatchingThoughtLevel('ultra', limited), 'high');
    assert.equal(resolveMatchingThoughtLevel('ultra', []), 'max');
    assert.equal(resolveMatchingThoughtLevel('xhigh', []), 'xhigh');

    const dirtyEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', NO_PROXY: 'corp.internal' };
    for (const key of HOST_ANTIGRAVITY_ENV_KEYS) dirtyEnv[key] = 'leaked';
    const cleanEnv = buildAntigravityChildEnv(dirtyEnv, {
      platform: 'linux',
      userHomeDir: '/tmp/agy-home',
    });
    for (const key of HOST_ANTIGRAVITY_ENV_KEYS) assert.equal(key in cleanEnv, false, key);
    assert.equal(cleanEnv['NO_PROXY'], 'corp.internal,127.0.0.1,localhost,::1');

    assert.deepEqual(
      buildAcpMcpServers(
        baseReq({
          disableAllTools: true,
          mcpEndpointUrl: 'http://127.0.0.1:9999/mcp',
          sessionMcpToken: 'tok',
        }),
      ),
      [],
    );
    assert.deepEqual(
      buildAcpMcpServers(
        baseReq({ mcpEndpointUrl: 'http://127.0.0.1:9999/mcp', sessionMcpToken: 'tok_abc' }),
      ),
      [
        {
          type: 'http',
          name: 'agent-delegate',
          url: 'http://127.0.0.1:9999/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer tok_abc' }],
        },
      ],
    );

    const fpA = computeSessionProcessFingerprint({
      parts: {
        binary: 'agy',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        trustMode: 'strict',
      },
    });
    const fpB = computeSessionProcessFingerprint({
      parts: {
        trustMode: 'strict',
        reasoningEffort: 'high',
        model: 'gemini-4-neon',
        binary: 'agy',
      },
    });
    assert.equal(fpA, fpB);
  });
});
