import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  adapterDisplayName,
  defaultModelForEngine,
  engineAvailabilityLabel,
  presentExecutionFailure,
} from './client/lib/engine-availability.js';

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
    assert.equal(result.title, 'Pi 执行失败');
    assert.match(result.guidance, /失败现场/);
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
});
