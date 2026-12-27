import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  adapterDisplayName,
  defaultModelForEngine,
  engineAvailabilityLabel,
  getAgentAvailability,
  presentExecutionFailure,
} from './engine-availability.js';

describe('engine recovery presentation', () => {
  it('turns provider quota jargon into an actionable recovery path', () => {
    const result = presentExecutionFailure(
      '[system] Planner (Main Planner / codex) failed: You’ve hit your usage limit. Try again later.',
      'codex',
    );
    assert.equal(result.isQuotaFailure, true);
    assert.equal(result.title, 'Codex 额度已用完或触发限流');
    assert.match(result.guidance, /其他可用引擎重试/);
    assert.doesNotMatch(result.guidance, /Upgrade to Pro/);
  });

  it('preserves non-quota failures as retryable with an engine alternative', () => {
    const result = presentExecutionFailure('Process exited unexpectedly', 'pi');
    assert.equal(result.isQuotaFailure, false);
    assert.equal(result.category, 'unknown');
    assert.equal(result.action, 'retry_with_other_engine');
    assert.equal(result.icon, 'alert');
    assert.equal(result.title, 'Pi 执行失败');
    assert.match(result.guidance, /失败现场/);
  });

  it('classifies authentication, model access, permission, timeout and network failures with distinct actions and icons', () => {
    const auth = presentExecutionFailure(
      'HTTP 401 Unauthorized: not logged in. Please run login.',
      'claude-code',
    );
    assert.equal(auth.category, 'auth');
    assert.equal(auth.action, 'relogin');
    assert.equal(auth.icon, 'key');
    assert.equal(auth.title, 'Claude Code 登录已失效或未登录');
    assert.match(auth.guidance, /重新登录/);
    assert.match(auth.guidance, /其他可用引擎/);

    const modelAccess = presentExecutionFailure(
      '403 Forbidden: model gpt-5 is not available for this account',
      'codex',
    );
    assert.equal(modelAccess.category, 'model_access');
    assert.equal(modelAccess.action, 'switch_model');
    assert.equal(modelAccess.icon, 'lock');
    assert.equal(modelAccess.title, 'Codex 无权使用当前模型');
    assert.match(modelAccess.guidance, /更换模型/);

    const permission = presentExecutionFailure(
      'Permission denied: write outside allowPaths',
      'opencode',
    );
    assert.equal(permission.category, 'permission');
    assert.equal(permission.action, 'check_permission');
    assert.equal(permission.icon, 'shield');
    assert.equal(permission.title, 'OpenCode 权限被拒绝');
    assert.match(permission.guidance, /权限策略/);

    const mixedQuota = presentExecutionFailure(
      '429 rate limit: credentials rejected by upstream',
      'codex',
    );
    assert.equal(mixedQuota.category, 'quota');
    assert.equal(mixedQuota.action, 'retry_with_other_engine');
    const forbiddenQuota = presentExecutionFailure(
      '403 Forbidden: You exceeded your current quota',
      'codex',
    );
    assert.equal(forbiddenQuota.category, 'quota');
    const notAuthenticated = presentExecutionFailure('Not authenticated', 'opencode');
    assert.equal(notAuthenticated.category, 'auth');
    for (const credentialOnly of [
      '401 Unauthorized: credentials expired, please login again',
      '401 Unauthorized: invalid credentials',
      'Invalid credentials',
      'credential rejected',
      'credentials expired',
    ]) {
      const authOnly = presentExecutionFailure(credentialOnly, 'claude-code');
      assert.equal(authOnly.category, 'auth', credentialOnly);
      assert.equal(authOnly.action, 'relogin', credentialOnly);
      assert.equal(authOnly.icon, 'key', credentialOnly);
    }
    const timedOutput = presentExecutionFailure(
      'failed to flush timed output buffer',
      'pi',
    );
    assert.equal(timedOutput.category, 'unknown');

    const defaultEngine = presentExecutionFailure('boom', undefined);
    assert.equal(defaultEngine.title, '当前引擎 执行失败');
    const customEngine = presentExecutionFailure('boom', 'custom-engine');
    assert.equal(customEngine.title, 'custom-engine 执行失败');

    const authOverModel = presentExecutionFailure(
      '401 Unauthorized: invalid API key for model anthropic/claude-opus-4',
      'claude-code',
    );
    assert.equal(authOverModel.category, 'auth');
    const authOverModelNotAllowed = presentExecutionFailure(
      '401 Unauthorized: model anthropic/claude-opus-4 not allowed',
      'claude-code',
    );
    assert.equal(authOverModelNotAllowed.category, 'auth');

    const permissionBeatsCredentials = presentExecutionFailure(
      'EACCES: permission denied, cannot read credentials file',
      'claude-code',
    );
    assert.equal(permissionBeatsCredentials.category, 'permission');
    const timeoutBeatsAuth = presentExecutionFailure(
      'authentication handshake timed out',
      'claude-code',
    );
    assert.equal(timeoutBeatsAuth.category, 'timeout');

    const timeout = presentExecutionFailure('Driver run timed out after 120000ms.', 'pi');
    assert.equal(timeout.category, 'timeout');
    assert.equal(timeout.action, 'retry');
    assert.equal(timeout.icon, 'timer');
    assert.equal(timeout.title, 'Pi 执行超时');
    assert.match(timeout.guidance, /重试/);

    const network = presentExecutionFailure(
      'fetch failed: ECONNREFUSED 127.0.0.1:9999',
      'claude-code',
    );
    assert.equal(network.category, 'network');
    assert.equal(network.action, 'check_network');
    assert.equal(network.icon, 'wifi');
    assert.equal(network.title, 'Claude Code 网络连接异常');
    assert.match(network.guidance, /网络/);
  });

  it('honors explicit failureReason before text heuristics', () => {
    const quota = presentExecutionFailure('generic upstream error', 'codex', 'rate_limited');
    assert.equal(quota.category, 'quota');
    assert.equal(quota.isQuotaFailure, true);
    assert.equal(quota.icon, 'gauge');
    const timeout = presentExecutionFailure('process crashed', 'codex', 'timed_out');
    assert.equal(timeout.category, 'timeout');
  });

  it('marks disabled or unusable-engine roster agents unavailable with a reason while treating unknown probes conservatively', () => {
    const disabled = getAgentAvailability(
      { enabled: false, adapterId: 'codex' },
      null,
    );
    assert.equal(disabled.available, false);
    assert.equal(disabled.reason, 'disabled');
    assert.equal(disabled.label, '未启用');

    const noProbe = getAgentAvailability({ enabled: true, adapterId: 'codex' }, null);
    assert.equal(noProbe.available, true);

    const blocked = getAgentAvailability(
      { enabled: true, adapterId: 'codex' },
      {
        probedAt: '2026-12-16T00:00:00.000Z',
        cached: false,
        engines: [
          {
            adapterId: 'claude-code',
            installed: true,
            authStatus: 'authenticated',
            quota: null,
            error: null,
          },
          {
            adapterId: 'codex',
            installed: true,
            authStatus: 'authenticated',
            quota: { blocked: true },
            error: null,
          },
        ],
      } as never,
    );
    assert.equal(blocked.available, false);
    assert.equal(blocked.reason, 'quota_blocked');
    assert.equal(blocked.label, '额度耗尽');
    assert.match(blocked.detail, /额度/);

    const notLoggedIn = getAgentAvailability(
      { enabled: true, adapterId: 'claude-code' },
      {
        probedAt: '2026-12-16T00:00:00.000Z',
        cached: false,
        engines: [
          {
            adapterId: 'pi',
            installed: true,
            authStatus: 'authenticated',
            quota: null,
            error: null,
          },
          {
            adapterId: 'claude-code',
            installed: true,
            authStatus: 'unauthenticated',
            quota: null,
            error: null,
          },
        ],
      } as never,
    );
    assert.equal(notLoggedIn.available, false);
    assert.equal(notLoggedIn.reason, 'unauthenticated');
    assert.equal(notLoggedIn.label, '未登录');

    const unknownAuth = getAgentAvailability(
      { enabled: true, adapterId: 'opencode' },
      {
        probedAt: '2026-12-16T00:00:00.000Z',
        cached: false,
        engines: [
          {
            adapterId: 'claude-code',
            installed: true,
            authStatus: 'authenticated',
            quota: null,
            error: null,
          },
          {
            adapterId: 'opencode',
            installed: true,
            authStatus: 'unknown',
            quota: null,
            error: null,
          },
        ],
      } as never,
    );
    assert.equal(unknownAuth.available, true);
    assert.equal(unknownAuth.reason, 'auth_unknown');
    assert.equal(unknownAuth.label, '待验证');

    const notInstalled = getAgentAvailability(
      { enabled: true, adapterId: 'codex' },
      {
        probedAt: '2026-12-16T00:00:00.000Z',
        cached: false,
        engines: [
          {
            adapterId: 'claude-code',
            installed: true,
            authStatus: 'authenticated',
            quota: null,
            error: null,
          },
          {
            adapterId: 'codex',
            installed: false,
            authStatus: 'unknown',
            quota: null,
            error: null,
          },
        ],
      } as never,
    );
    assert.equal(notInstalled.available, false);
    assert.equal(notInstalled.reason, 'not_installed');

    const probeError = getAgentAvailability(
      { enabled: true, adapterId: 'codex' },
      {
        probedAt: '2026-12-16T00:00:00.000Z',
        cached: false,
        engines: [
          {
            adapterId: 'claude-code',
            installed: true,
            authStatus: 'authenticated',
            quota: null,
            error: null,
          },
          {
            adapterId: 'codex',
            installed: true,
            authStatus: 'authenticated',
            quota: null,
            error: 'probe crashed',
          },
        ],
      } as never,
    );
    assert.equal(probeError.available, false);
    assert.equal(probeError.reason, 'probe_error');

    const zeroUsable = getAgentAvailability(
      { enabled: true, adapterId: 'codex' },
      {
        probedAt: '2026-12-16T00:00:00.000Z',
        cached: false,
        engines: [
          {
            adapterId: 'claude-code',
            installed: true,
            authStatus: 'unauthenticated',
            quota: null,
            error: null,
          },
          {
            adapterId: 'codex',
            installed: true,
            authStatus: 'authenticated',
            quota: { blocked: true },
            error: null,
          },
        ],
      } as never,
    );
    assert.equal(zeroUsable.available, true);
    assert.equal(zeroUsable.label, '待验证');
  });

  it('uses concise product names and explicit health labels', () => {
    assert.equal(adapterDisplayName('pi'), 'Pi');
    assert.equal(engineAvailabilityLabel('quota_blocked'), '额度耗尽');
    assert.equal(engineAvailabilityLabel('auth_unknown'), '待验证');
  });

  it('prefers an auto-routing model over a provider default that may be account-restricted', () => {
    const model = defaultModelForEngine({
      models: ['bluezone/deepseek-v4-flash', 'magpie/auto/deepseek-v4.1-flash-1017'],
      defaultModel: 'blue/MiniMax-M4',
    } as never);
    assert.equal(model, 'magpie/auto/deepseek-v4.1-flash-1017');
  });

  it('keeps native Codex defaultModel instead of jumping to an auto/* gateway alias rejected by ChatGPT OAuth', () => {
    const model = defaultModelForEngine({
      adapterId: 'codex',
      models: ['gpt-6.3-astra', 'auto/qwen4-max', 'group/dynamic'],
      defaultModel: 'gpt-6.3-astra',
    } as never);
    assert.equal(model, 'gpt-6.3-astra');
  });
});
