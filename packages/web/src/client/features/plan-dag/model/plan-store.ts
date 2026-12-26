import { create } from 'zustand';
import {
  getSharedApiClient,
  registerDomainEventListener,
  registerReplayTruncatedListener,
  registerWorkspaceAppliedListener,
} from '../../../shared/state/app-store.js';
import { registerPlanBridgeReader } from '../../../shared/state/plan-bridge.js';
import { handlePlanDomainEvent } from './plan-event-handler.js';
import { createPlanLifecycleActions } from './plan-lifecycle-actions.js';
import {
  findPlanById,
  toInitialPlanSnapshot,
  type PlanStore,
  type PlanStoreDeps,
} from './plan-store-types.js';
import { createPlanSubtaskActions } from './plan-subtask-actions.js';

export function createPlanStore(deps: PlanStoreDeps) {
  return create<PlanStore>()((set, get) => ({
    ...toInitialPlanSnapshot(),
    selectSubtask(selectedSubtaskId) {
      set({ selectedSubtaskId });
    },
    clearDirtyTreeConflict() {
      set({ dirtyTreeConflictPlanId: null });
    },
    ...createPlanLifecycleActions(set, get, deps),
    ...createPlanSubtaskActions(set, get, deps),
    handleDomainEvent(event) {
      handlePlanDomainEvent(event, set, get);
    },
    reset() {
      set(toInitialPlanSnapshot());
    },
  }));
}

export const usePlanStore = createPlanStore({
  getApiClient: getSharedApiClient,
});

registerDomainEventListener((event) => {
  usePlanStore.getState().handleDomainEvent(event);
});

registerWorkspaceAppliedListener((res, req) => {
  usePlanStore.getState().syncAfterWorkspaceApply(res, req);
});

registerReplayTruncatedListener((workspaceId) =>
  usePlanStore.getState().resyncAfterReplayTruncated(workspaceId),
);

registerPlanBridgeReader({
  findPlanById(planId) {
    const s = usePlanStore.getState();
    return findPlanById(s.plansByWorkspace, s.planDetailsById, planId);
  },
  getReceipt(planId) {
    return usePlanStore.getState().deliveryReceiptsByPlanId[planId];
  },
  getDiff(planId, subtaskId) {
    const s = usePlanStore.getState();
    const diffKey = subtaskId !== undefined ? `${planId}:${subtaskId}` : planId;
    return s.planDiffsByKey[diffKey] ?? s.planDiffStatsByKey[diffKey];
  },
});
