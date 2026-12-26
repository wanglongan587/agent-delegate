import type { ExecutionPlan, PlanDiffResponse } from '@agent-delegate/contracts';

interface PlanBridgeReceipt {
  readonly kind: 'merged' | 'dropped' | 'cancelled_pre_approval';
  readonly rawTotals: { readonly add: number; readonly del: number } | null;
  readonly plannedTotals: {
    readonly add: number;
    readonly del: number;
    readonly accepted: number;
    readonly rejected: number;
  } | null;
}

interface PlanBridgeReader {
  findPlanById(planId: string): ExecutionPlan | null;
  getReceipt(planId: string): PlanBridgeReceipt | undefined;
  getDiff(planId: string, subtaskId?: string): PlanDiffResponse | undefined;
}

let activePlanReader: PlanBridgeReader | null = null;

export function registerPlanBridgeReader(reader: PlanBridgeReader): void {
  activePlanReader = reader;
}

export function getPlanBridgeReader(): PlanBridgeReader | null {
  return activePlanReader;
}
