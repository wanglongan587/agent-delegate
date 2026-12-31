import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canMobileRejectPlan,
  computeMobileGlobalCounts,
  HIGH_RISK_FUSE_TOOL_NAME,
  isHighRiskFusePermission,
  redactMobileSafeText,
} from './mobile-triage-policy.js';

describe('mobile-triage-policy', () => {
  it('detects high_risk_diff_fuse permissions strictly', () => {
    assert.equal(HIGH_RISK_FUSE_TOOL_NAME, 'high_risk_diff_fuse');
    assert.equal(isHighRiskFusePermission(HIGH_RISK_FUSE_TOOL_NAME), true);
    assert.equal(isHighRiskFusePermission(`  ${HIGH_RISK_FUSE_TOOL_NAME}  `), true);
    assert.equal(isHighRiskFusePermission('Bash'), false);
    assert.equal(isHighRiskFusePermission('Edit'), false);
  });

  it('redacts forbidden diff/content/stdout keywords and leading fingerprint prefixes', () => {
    assert.equal(
      redactMobileSafeText(
        '[deadbeef1234]   high_risk_diff_fuse unifiedDiff DIFF fileContent Content stdout',
      ),
      'high_risk_supply_chain patch patch body body output',
    );
    assert.equal(redactMobileSafeText('[deadbeef1234]msg'), 'msg');
    assert.equal(redactMobileSafeText('[fp:deadbeef1234]   msg'), 'msg');
    assert.equal(redactMobileSafeText('[other:deadbeef1234] msg'), '[other:deadbeef1234] msg');
    assert.equal(redactMobileSafeText('[fp:1234] msg'), '[fp:1234] msg');
    assert.equal(redactMobileSafeText('[fp:xyz12345] msg'), '[fp:xyz12345] msg');
    assert.equal(redactMobileSafeText('keep [deadbeef1234] inside'), 'keep [deadbeef1234] inside');
    assert.equal(redactMobileSafeText('  normal summary  '), 'normal summary');
  });

  it('computes non-negative global counts with clamped inputs', () => {
    assert.deepEqual(
      computeMobileGlobalCounts({
        activeRunCount: 2.9,
        pendingPermissionsCount: 1,
        awaitingApprovalPlansCount: 3,
        highRiskAssetCount: 2,
        mergedPlansCount: 5,
      }),
      { working: 2, done: 5, needsYou: 6 },
    );

    assert.deepEqual(
      computeMobileGlobalCounts({
        activeRunCount: -3,
        pendingPermissionsCount: Number.NaN,
        awaitingApprovalPlansCount: 0,
        highRiskAssetCount: -1,
        mergedPlansCount: Number.POSITIVE_INFINITY,
      }),
      { working: 0, done: 0, needsYou: 0 },
    );
  });

  it('allows rejecting only awaiting_approval, paused, or ready_to_merge plans', () => {
    assert.equal(canMobileRejectPlan('awaiting_approval'), true);
    assert.equal(canMobileRejectPlan('paused'), true);
    assert.equal(canMobileRejectPlan('ready_to_merge'), true);
    assert.equal(canMobileRejectPlan('draft'), false);
    assert.equal(canMobileRejectPlan('running'), false);
    assert.equal(canMobileRejectPlan('merged'), false);
    assert.equal(canMobileRejectPlan('cancelled'), false);
  });
});
