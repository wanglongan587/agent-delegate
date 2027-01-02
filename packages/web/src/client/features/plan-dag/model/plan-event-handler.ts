import type {
  EventEnvelope,
  ExecutionPlan,
  IntegrationWorktree,
  PlanCreatedPayload,
  PlanMergedPayload,
  PlanPrCreatedPayload,
  PlanStatusChangedPayload,
  PlanUpdatedPayload,
  SubtaskReviewRecordedPayload,
  SubtaskRunFinishedPayload,
  SubtaskRunOutputPayload,
  SubtaskRunStartedPayload,
  SubtaskStatusChangedPayload,
  SubtaskWorktree,
  WorktreeCleanedPayload,
  WorktreeIntegrationCreatedPayload,
  WorktreeMergeConflictPayload,
  WorktreeSubtaskCreatedPayload,
} from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import {
  findPlanById,
  isObjectRecord,
  markPlanWorktreeCleaned,
  stabilizeCleanedPlan,
  upsertPlan,
  upsertSubtask,
  upsertSubtaskRun,
  upsertSubtaskWorktree,
  type PlanDeliveryReceipt,
  type PlanStore,
} from './plan-store-types.js';

type SetPlan = StoreApi<PlanStore>['setState'];
type GetPlan = StoreApi<PlanStore>['getState'];

export function handlePlanDomainEvent(event: EventEnvelope, set: SetPlan, get: GetPlan): void {
  const payload = event.payload;
  switch (event.event_type) {
    case 'workspace.deleted': {
      const workspaceId =
        isObjectRecord(payload) && typeof payload['workspaceId'] === 'string'
          ? payload['workspaceId']
          : event.workspace_id;
      if (typeof workspaceId === 'string' && workspaceId.length > 0) {
        set((state) => {
          const removedPlanIds = new Set<string>(
            (state.plansByWorkspace[workspaceId] ?? []).map((p) => p.id),
          );
          for (const [planId, detail] of Object.entries(state.planDetailsById)) {
            if (detail.plan.workspaceId === workspaceId) {
              removedPlanIds.add(planId);
            }
          }
          const removedSubtaskIds = new Set<string>();
          for (const planId of removedPlanIds) {
            for (const st of state.planDetailsById[planId]?.subtasks ?? []) {
              removedSubtaskIds.add(st.id);
            }
          }
          const nextPlansByWs: Record<string, readonly ExecutionPlan[]> = {};
          for (const [wsId, list] of Object.entries(state.plansByWorkspace)) {
            if (wsId !== workspaceId) {
              nextPlansByWs[wsId] = list;
            }
          }
          const omitBySet = <T>(
            map: Readonly<Record<string, T>>,
            ids: ReadonlySet<string>,
          ): Readonly<Record<string, T>> => {
            let changed = false;
            const next: Record<string, T> = {};
            for (const [k, v] of Object.entries(map)) {
              if (ids.has(k)) {
                changed = true;
                continue;
              }
              next[k] = v;
            }
            return changed ? next : map;
          };
          const omitDiffKeys = <T>(
            map: Readonly<Record<string, T>>,
          ): Readonly<Record<string, T>> => {
            let changed = false;
            const next: Record<string, T> = {};
            for (const [k, v] of Object.entries(map)) {
              const matchesPlan = Array.from(removedPlanIds).some(
                (id) => k === id || k.startsWith(`${id}:`),
              );
              const matchesSubtask = Array.from(removedSubtaskIds).some(
                (id) => k === `subtask:${id}` || k.startsWith(`subtask:${id}:`),
              );
              if (matchesPlan || matchesSubtask) {
                changed = true;
                continue;
              }
              next[k] = v;
            }
            return changed ? next : map;
          };
          const selectedPlanRemoved =
            state.selectedPlanId !== null && removedPlanIds.has(state.selectedPlanId);
          const selectedSubtaskRemoved =
            state.selectedSubtaskId !== null && removedSubtaskIds.has(state.selectedSubtaskId);
          return {
            plansByWorkspace: nextPlansByWs,
            planDetailsById: omitBySet(state.planDetailsById, removedPlanIds),
            subtaskLogsById: omitBySet(state.subtaskLogsById, removedSubtaskIds),
            planDiffsByKey: omitDiffKeys(state.planDiffsByKey),
            planDiffStatsByKey: omitDiffKeys(state.planDiffStatsByKey),
            pendingSubtaskActionById: omitBySet(state.pendingSubtaskActionById, removedSubtaskIds),
            subtaskActionErrorById: omitBySet(state.subtaskActionErrorById, removedSubtaskIds),
            worktreeCleanedByPlanId: omitBySet(state.worktreeCleanedByPlanId, removedPlanIds),
            deliveryReceiptsByPlanId: omitBySet(state.deliveryReceiptsByPlanId, removedPlanIds),
            mergeConflictsByPlanId: omitBySet(state.mergeConflictsByPlanId, removedPlanIds),
            selectedPlanId: selectedPlanRemoved ? null : state.selectedPlanId,
            selectedSubtaskId:
              selectedPlanRemoved || selectedSubtaskRemoved ? null : state.selectedSubtaskId,
            dirtyTreeConflictPlanId:
              state.dirtyTreeConflictPlanId !== null &&
              removedPlanIds.has(state.dirtyTreeConflictPlanId)
                ? null
                : state.dirtyTreeConflictPlanId,
          };
        });
      }
      break;
    }
    case 'plan.created': {
      if (isObjectRecord(payload) && isObjectRecord(payload['plan'])) {
        const created = payload as PlanCreatedPayload;
        set((state) => ({
          plansByWorkspace: {
            ...state.plansByWorkspace,
            [created.plan.workspaceId]: upsertPlan(
              state.plansByWorkspace[created.plan.workspaceId] ?? [],
              created.plan,
            ),
          },
          planDetailsById: {
            ...state.planDetailsById,
            [created.plan.id]: {
              plan: created.plan,
              subtasks: created.subtasks,
              runs: state.planDetailsById[created.plan.id]?.runs ?? [],
              integrationWorktree:
                state.planDetailsById[created.plan.id]?.integrationWorktree ?? null,
              subtaskWorktrees: state.planDetailsById[created.plan.id]?.subtaskWorktrees ?? [],
            },
          },
          selectedPlanId: state.selectedPlanId ?? created.plan.id,
        }));
      }
      break;
    }
    case 'plan.updated': {
      if (isObjectRecord(payload) && isObjectRecord(payload['plan'])) {
        const updated = payload as PlanUpdatedPayload;
        const plan = updated.plan;
        set((state) => {
          const prevPlan = findPlanById(state.plansByWorkspace, state.planDetailsById, plan.id);
          const stabilizedPlan = stabilizeCleanedPlan(
            plan,
            state.worktreeCleanedByPlanId,
            prevPlan,
          );
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [stabilizedPlan.workspaceId]: upsertPlan(
                state.plansByWorkspace[stabilizedPlan.workspaceId] ?? [],
                stabilizedPlan,
              ),
            },
          };
        });
        if (get().planDetailsById[plan.id] !== undefined) {
          void get()
            .selectPlan(plan.id)
            .catch(() => {});
        }
      }
      break;
    }
    case 'plan.status_changed': {
      if (
        isObjectRecord(payload) &&
        typeof payload['planId'] === 'string' &&
        typeof payload['workspaceId'] === 'string'
      ) {
        const changed = payload as PlanStatusChangedPayload;
        set((state) => {
          const wsPlans = (state.plansByWorkspace[changed.workspaceId] ?? []).map((p) =>
            p.id === changed.planId ? { ...p, status: changed.status } : p,
          );
          const prevDetail = state.planDetailsById[changed.planId];
          return {
            plansByWorkspace: { ...state.plansByWorkspace, [changed.workspaceId]: wsPlans },
            ...(prevDetail !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [changed.planId]: {
                      ...prevDetail,
                      plan: { ...prevDetail.plan, status: changed.status },
                    },
                  },
                }
              : {}),
          };
        });
      }
      break;
    }
    case 'plan.merged': {
      if (isObjectRecord(payload) && isObjectRecord(payload['plan'])) {
        const merged = payload as PlanMergedPayload;
        set((state) => {
          const prevDetail = state.planDetailsById[merged.plan.id];
          const prevReceipt = state.deliveryReceiptsByPlanId[merged.plan.id];
          const nextPlan = stabilizeCleanedPlan(
            merged.plan,
            state.worktreeCleanedByPlanId,
            prevDetail?.plan,
          );
          const nextReceipt: PlanDeliveryReceipt = {
            planId: nextPlan.id,
            kind: 'merged',
            targetBranch: merged.targetBranch ?? prevReceipt?.targetBranch ?? nextPlan.targetBranch,
            integrationBranch: nextPlan.integrationBranch ?? prevReceipt?.integrationBranch ?? null,
            rawTotals: prevReceipt?.rawTotals ?? null,
            plannedTotals: prevReceipt?.plannedTotals ?? null,
            mergedCommit: merged.mergedCommit ?? prevReceipt?.mergedCommit ?? null,
            skippedHunkCount: prevReceipt?.skippedHunkCount ?? 0,
            retainedIntegrationWorktreePath: prevReceipt?.retainedIntegrationWorktreePath ?? null,
            cleanedWorktreePaths: prevReceipt?.cleanedWorktreePaths ?? null,
            subtaskCount: prevReceipt?.subtaskCount ?? prevDetail?.subtasks.length ?? null,
            worktreeCleanedAt:
              prevReceipt?.worktreeCleanedAt ?? state.worktreeCleanedByPlanId[nextPlan.id] ?? null,
          };
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [nextPlan.workspaceId]: upsertPlan(
                state.plansByWorkspace[nextPlan.workspaceId] ?? [],
                nextPlan,
              ),
            },
            ...(prevDetail !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [nextPlan.id]: { ...prevDetail, plan: nextPlan },
                  },
                }
              : {}),
            deliveryReceiptsByPlanId: {
              ...state.deliveryReceiptsByPlanId,
              [nextPlan.id]: nextReceipt,
            },
          };
        });
      }
      break;
    }
    case 'plan.pr_created': {
      if (
        isObjectRecord(payload) &&
        typeof payload['planId'] === 'string' &&
        typeof payload['workspaceId'] === 'string'
      ) {
        const prCreated = payload as PlanPrCreatedPayload;
        set((state) => {
          const existingPlan = findPlanById(
            state.plansByWorkspace,
            state.planDetailsById,
            prCreated.planId,
          );
          if (existingPlan === null) return state;
          const nextPlan: ExecutionPlan = {
            ...existingPlan,
            prUrl: prCreated.prUrl,
            prNumber: prCreated.prNumber,
            updatedAt: event.created_at,
          };
          const prevDetail = state.planDetailsById[prCreated.planId];
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [prCreated.workspaceId]: upsertPlan(
                state.plansByWorkspace[prCreated.workspaceId] ?? [],
                nextPlan,
              ),
            },
            ...(prevDetail !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [prCreated.planId]: { ...prevDetail, plan: nextPlan },
                  },
                }
              : {}),
          };
        });
      }
      break;
    }
    case 'subtask.status_changed':
    case 'subtask.review_recorded': {
      if (
        isObjectRecord(payload) &&
        typeof payload['planId'] === 'string' &&
        isObjectRecord(payload['subtask'])
      ) {
        const typed = payload as SubtaskStatusChangedPayload | SubtaskReviewRecordedPayload;
        set((state) => {
          const prev = state.planDetailsById[typed.planId];
          if (prev === undefined) return state;
          return {
            planDetailsById: {
              ...state.planDetailsById,
              [typed.planId]: {
                ...prev,
                subtasks: upsertSubtask(prev.subtasks, typed.subtask),
              },
            },
          };
        });
      }
      break;
    }
    case 'subtask_run.started':
    case 'subtask_run.finished': {
      if (
        isObjectRecord(payload) &&
        typeof payload['planId'] === 'string' &&
        isObjectRecord(payload['run'])
      ) {
        const typed = payload as SubtaskRunStartedPayload | SubtaskRunFinishedPayload;
        set((state) => {
          const prev = state.planDetailsById[typed.planId];
          if (prev === undefined) return state;
          return {
            planDetailsById: {
              ...state.planDetailsById,
              [typed.planId]: {
                ...prev,
                runs: upsertSubtaskRun(prev.runs, typed.run),
              },
            },
          };
        });
      }
      break;
    }
    case 'subtask_run.output': {
      if (
        isObjectRecord(payload) &&
        typeof payload['runId'] === 'string' &&
        isObjectRecord(payload['event'])
      ) {
        const typed = payload as SubtaskRunOutputPayload;
        set((state) => {
          const prevEvents = state.liveSubtaskEventsByRunId[typed.runId] ?? [];
          return {
            liveSubtaskEventsByRunId: {
              ...state.liveSubtaskEventsByRunId,
              [typed.runId]: [...prevEvents.slice(-199), typed.event],
            },
          };
        });
      }
      break;
    }
    case 'worktree.integration_created': {
      if (isObjectRecord(payload) && isObjectRecord(payload['integrationWorktree'])) {
        const typed = payload as WorktreeIntegrationCreatedPayload;
        const wt: IntegrationWorktree = typed.integrationWorktree;
        set((state) => {
          if (state.worktreeCleanedByPlanId[wt.planId] !== undefined) return state;
          const prev = state.planDetailsById[wt.planId];
          if (prev === undefined) return state;
          return {
            planDetailsById: {
              ...state.planDetailsById,
              [wt.planId]: { ...prev, integrationWorktree: wt },
            },
          };
        });
      }
      break;
    }
    case 'worktree.subtask_created': {
      if (isObjectRecord(payload) && isObjectRecord(payload['subtaskWorktree'])) {
        const typed = payload as WorktreeSubtaskCreatedPayload;
        const wt: SubtaskWorktree = typed.subtaskWorktree;
        set((state) => {
          const prev = state.planDetailsById[wt.planId];
          if (prev === undefined) return state;
          return {
            planDetailsById: {
              ...state.planDetailsById,
              [wt.planId]: {
                ...prev,
                subtaskWorktrees: upsertSubtaskWorktree(prev.subtaskWorktrees, wt),
              },
            },
          };
        });
      }
      break;
    }
    case 'worktree.merge_conflict': {
      if (isObjectRecord(payload) && typeof payload['planId'] === 'string') {
        const typed = payload as WorktreeMergeConflictPayload;
        set((state) => {
          const existing = state.mergeConflictsByPlanId[typed.planId] ?? [];
          return {
            mergeConflictsByPlanId: {
              ...state.mergeConflictsByPlanId,
              [typed.planId]: [...existing, typed],
            },
          };
        });
      }
      break;
    }
    case 'worktree.cleaned': {
      if (isObjectRecord(payload) && typeof payload['planId'] === 'string') {
        const typed = payload as WorktreeCleanedPayload;
        const cleanedPath =
          typeof typed.worktreePath === 'string' && typed.worktreePath.length > 0
            ? typed.worktreePath
            : null;
        set((state) => {
          if (typed.subtaskId === null) {
            const existingPlan = findPlanById(
              state.plansByWorkspace,
              state.planDetailsById,
              typed.planId,
            );
            const prevReceipt = state.deliveryReceiptsByPlanId[typed.planId];
            const prevDetail = state.planDetailsById[typed.planId];
            const knownIntPath =
              prevReceipt?.retainedIntegrationWorktreePath ??
              existingPlan?.integrationWorktreePath ??
              prevDetail?.integrationWorktree?.worktreePath ??
              null;
            const isForeignSubtaskCleanup =
              (prevReceipt?.retainedIntegrationWorktreePath != null &&
                cleanedPath !== prevReceipt.retainedIntegrationWorktreePath) ||
              (knownIntPath !== null && cleanedPath !== null && cleanedPath !== knownIntPath);
            if (isForeignSubtaskCleanup) {
              if (prevDetail === undefined || cleanedPath === null) return state;
              return {
                planDetailsById: {
                  ...state.planDetailsById,
                  [typed.planId]: {
                    ...prevDetail,
                    subtaskWorktrees: prevDetail.subtaskWorktrees.map((wt) =>
                      wt.worktreePath === cleanedPath
                        ? {
                            ...wt,
                            status: 'cleaned' as const,
                            cleanedAt: wt.cleanedAt ?? event.created_at,
                          }
                        : wt,
                    ),
                  },
                },
              };
            }
            return markPlanWorktreeCleaned(state, typed.planId, event.created_at);
          }
          const prev = state.planDetailsById[typed.planId];
          if (prev === undefined) return state;
          return {
            planDetailsById: {
              ...state.planDetailsById,
              [typed.planId]: {
                ...prev,
                subtaskWorktrees: prev.subtaskWorktrees.map((wt) =>
                  wt.subtaskId === typed.subtaskId
                    ? { ...wt, status: 'cleaned', cleanedAt: wt.cleanedAt ?? event.created_at }
                    : wt,
                ),
              },
            },
          };
        });
      }
      break;
    }
    default:
      break;
  }
}
