import type { StoreApi } from 'zustand';
import {
  computeDecisionSetFingerprint,
  type HunkDecisionFingerprintEntry,
} from '../../../shared/lib/merge-gate.js';
import { getSharedApiClient } from '../../../shared/state/app-store.js';
import {
  buildDecisionEntriesFromServer,
  compareUtf16,
  effectiveDecisionEntries,
  type ReviewRuntimeContext,
  type ReviewStore,
} from './review-types.js';

type SetReview = StoreApi<ReviewStore>['setState'];
type GetReview = StoreApi<ReviewStore>['getState'];

export function createReviewDecisionActions(
  set: SetReview,
  get: GetReview,
  ctx: ReviewRuntimeContext,
  matchesContext: (
    gen: number,
    planId: string | null,
    workspaceId: string | null,
    channelId: string | null,
  ) => boolean,
): Pick<ReviewStore, 'setHunkDecision' | 'acceptAllPending' | 'addComment'> {
  return {
    async setHunkDecision(hunkKey, decision, viaBulk = false) {
      const snap = get();
      const {
        openGeneration: gen,
        planId,
        workspaceId,
        channelId,
        delivery,
        applying,
        pendingHunkKeys,
      } = snap;
      if (planId === null || delivery !== 'pending' || applying || pendingHunkKeys[hunkKey]) {
        return;
      }
      const hadPrev = Object.prototype.hasOwnProperty.call(snap.decisions, hunkKey);
      const prevDecision = snap.decisions[hunkKey];
      const prevEntry = effectiveDecisionEntries(snap).find((e) => e.hunkKey === hunkKey);
      set((s) => {
        if (!matchesContext(gen, planId, workspaceId, channelId)) {
          return s;
        }
        const nextDecisions: Record<string, 'accepted' | 'rejected'> = { ...s.decisions };
        const entryMap = new Map<string, HunkDecisionFingerprintEntry>();
        for (const entry of effectiveDecisionEntries(s)) {
          entryMap.set(entry.hunkKey, entry);
        }
        if (decision === null) {
          delete nextDecisions[hunkKey];
          entryMap.delete(hunkKey);
        } else {
          nextDecisions[hunkKey] = decision;
          entryMap.set(hunkKey, { hunkKey, decision, viaBulk, updatedAt: null });
        }
        const nextEntries = [...entryMap.values()].sort((a, b) =>
          compareUtf16(a.hunkKey, b.hunkKey),
        );
        ctx.hunkDecisionRevision += 1;
        return {
          decisions: nextDecisions,
          decisionEntries: nextEntries,
          decisionFingerprint: computeDecisionSetFingerprint({
            planId,
            bulkAccepted: s.bulkAccepted,
            decisions: nextEntries,
          }),
          bulkAck: false,
          bulkAckFingerprint: null,
          pendingHunkKeys: { ...s.pendingHunkKeys, [hunkKey]: true },
          error: null,
        };
      });
      try {
        const res = await getSharedApiClient().setHunkDecision(planId, hunkKey, {
          decision,
          viaBulk,
        });
        if (!matchesContext(gen, planId, workspaceId, channelId)) return;
        set((s) => {
          if (!matchesContext(gen, planId, workspaceId, channelId)) {
            return s;
          }
          const serverList = Array.isArray(res.decisions) ? res.decisions : [];
          const { decisions: next, decisionEntries: nextEntries } = buildDecisionEntriesFromServer(
            serverList,
            s.decisionEntries,
            {
              pendingHunkKeys: s.pendingHunkKeys,
              optimisticDecisions: s.decisions,
              completedWrite: { hunkKey, decision, viaBulk },
            },
          );
          const nextBulkAccepted = s.bulkAccepted || (decision === 'accepted' && viaBulk);
          ctx.hunkDecisionRevision += 1;
          return {
            decisions: next,
            decisionEntries: nextEntries,
            bulkAccepted: nextBulkAccepted,
            decisionFingerprint: computeDecisionSetFingerprint({
              planId,
              bulkAccepted: nextBulkAccepted,
              decisions: nextEntries,
            }),
            bulkAck: false,
            bulkAckFingerprint: null,
          };
        });
        if (!viaBulk) {
          await get().refreshReadiness(gen);
        }
      } catch (err) {
        if (matchesContext(gen, planId, workspaceId, channelId)) {
          set((s) => {
            if (!matchesContext(gen, planId, workspaceId, channelId)) {
              return s;
            }
            const rolledBack: Record<string, 'accepted' | 'rejected'> = { ...s.decisions };
            const entryMap = new Map<string, HunkDecisionFingerprintEntry>();
            for (const entry of effectiveDecisionEntries(s)) {
              entryMap.set(entry.hunkKey, entry);
            }
            if (hadPrev && prevDecision !== undefined) {
              rolledBack[hunkKey] = prevDecision;
              entryMap.set(
                hunkKey,
                prevEntry ?? { hunkKey, decision: prevDecision, viaBulk: null, updatedAt: null },
              );
            } else {
              delete rolledBack[hunkKey];
              entryMap.delete(hunkKey);
            }
            const rolledBackEntries = [...entryMap.values()].sort((a, b) =>
              compareUtf16(a.hunkKey, b.hunkKey),
            );
            ctx.hunkDecisionRevision += 1;
            return {
              decisions: rolledBack,
              decisionEntries: rolledBackEntries,
              decisionFingerprint: computeDecisionSetFingerprint({
                planId,
                bulkAccepted: s.bulkAccepted,
                decisions: rolledBackEntries,
              }),
              bulkAck: false,
              bulkAckFingerprint: null,
              error: err instanceof Error ? err.message : '保存审阅决定失败，请重试。',
            };
          });
        }
        throw err;
      } finally {
        if (matchesContext(gen, planId, workspaceId, channelId)) {
          set((s) => {
            if (!matchesContext(gen, planId, workspaceId, channelId)) {
              return s;
            }
            const nextPending = { ...s.pendingHunkKeys };
            delete nextPending[hunkKey];
            return { pendingHunkKeys: nextPending };
          });
        }
      }
    },

    async acceptAllPending() {
      const snap = get();
      const {
        openGeneration: gen,
        planId,
        workspaceId,
        channelId,
        diff,
        decisions,
        delivery,
        applying,
        bulkAccepting,
        pendingHunkKeys,
      } = snap;
      if (diff === null || planId === null || delivery !== 'pending' || applying || bulkAccepting) {
        return;
      }
      const pendingKeys: string[] = [];
      for (const f of diff.files) {
        for (const h of f.hunks) {
          if (decisions[h.hunkKey] === undefined && !pendingHunkKeys[h.hunkKey]) {
            pendingKeys.push(h.hunkKey);
          }
        }
      }
      if (pendingKeys.length === 0) return;
      set({ bulkAccepting: true, bulkAck: false, bulkAckFingerprint: null, error: null });
      let succeeded = 0;
      const failedKeys: string[] = [];
      try {
        for (const key of pendingKeys) {
          if (
            !matchesContext(gen, planId, workspaceId, channelId) ||
            get().delivery !== 'pending' ||
            get().applying
          ) {
            break;
          }
          if (get().pendingHunkKeys[key]) {
            continue;
          }
          try {
            await get().setHunkDecision(key, 'accepted', true);
            succeeded += 1;
          } catch {
            failedKeys.push(key);
          }
        }
        if (failedKeys.length > 0 && matchesContext(gen, planId, workspaceId, channelId)) {
          set({
            error: `批量接受部分完成：${succeeded} 项已保存，${failedKeys.length} 项失败待重试。`,
          });
        }
      } finally {
        if (matchesContext(gen, planId, workspaceId, channelId)) {
          try {
            if (pendingKeys.length > 0) {
              await get().refreshReadiness(gen);
            }
          } finally {
            if (matchesContext(gen, planId, workspaceId, channelId)) {
              set({ bulkAccepting: false });
            }
          }
        }
      }
    },

    async addComment(filePath, text) {
      const { openGeneration: gen, planId, workspaceId, channelId } = get();
      const trimmed = text.trim();
      if (trimmed.length === 0) return;
      if (channelId === null) {
        const msg = '当前审阅未绑定频道，无法发送审阅意见。';
        set({ error: msg });
        throw new Error(msg);
      }
      try {
        await getSharedApiClient().postMessage(channelId, {
          content: `【审阅意见】${filePath}：${trimmed}`,
        });
        if (!matchesContext(gen, planId, workspaceId, channelId)) {
          return;
        }
        set((s) => {
          if (!matchesContext(gen, planId, workspaceId, channelId)) {
            return s;
          }
          const existing = s.commentsByFile[filePath] ?? [];
          return {
            commentsByFile: { ...s.commentsByFile, [filePath]: [...existing, trimmed] },
            error: null,
          };
        });
      } catch (err) {
        if (matchesContext(gen, planId, workspaceId, channelId)) {
          set({
            error: err instanceof Error ? err.message : '发送审阅意见失败。',
          });
        }
        throw err;
      }
    },
  };
}
