import type { ExecutionPlanStatus } from '@agent-delegate/contracts';

export const HIGH_RISK_FUSE_TOOL_NAME = 'high_risk_diff_fuse';

export interface MobileGlobalCounts {
  readonly working: number;
  readonly done: number;
  readonly needsYou: number;
}

function clampNonNegInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.trunc(value);
}

export function isHighRiskFusePermission(toolName: string): boolean {
  return toolName.trim() === HIGH_RISK_FUSE_TOOL_NAME;
}

export function redactMobileSafeText(text: string): string {
  return text
    .replace(/^\[(?:fp:)?[0-9a-f]{8,}\]\s*/i, '')
    .replace(/high_risk_diff_fuse/gi, 'high_risk_supply_chain')
    .replace(/unifiedDiff/gi, 'patch')
    .replace(/fileContent/gi, 'body')
    .replace(/diff/gi, 'patch')
    .replace(/content/gi, 'body')
    .replace(/stdout/gi, 'output')
    .trim();
}

export function computeMobileGlobalCounts(input: {
  readonly activeRunCount: number;
  readonly pendingPermissionsCount: number;
  readonly awaitingApprovalPlansCount: number;
  readonly highRiskAssetCount: number;
  readonly mergedPlansCount: number;
}): MobileGlobalCounts {
  return {
    working: clampNonNegInt(input.activeRunCount),
    done: clampNonNegInt(input.mergedPlansCount),
    needsYou:
      clampNonNegInt(input.pendingPermissionsCount) +
      clampNonNegInt(input.awaitingApprovalPlansCount) +
      clampNonNegInt(input.highRiskAssetCount),
  };
}

export function canMobileRejectPlan(status: ExecutionPlanStatus): boolean {
  return status === 'awaiting_approval' || status === 'paused' || status === 'ready_to_merge';
}
