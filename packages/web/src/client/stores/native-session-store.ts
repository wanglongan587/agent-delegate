import {
  type ContextBriefingPayload,
  type ForkNativeSessionRequestInput,
  type ForkNativeSessionResponse,
  type GetNativeSessionTranscriptResponse,
  type HandoffNativeSessionRequestInput,
  type HandoffNativeSessionResponse,
  type ListNativeSessionsResponse,
  NATIVE_AGENT_SOURCES,
  type NativeAgentSource,
  type NativeSessionEndReason,
  type NativeSessionScanDiagnostic,
  type NativeSessionScanRootsConfig,
  type NativeSessionSummary,
  type ReindexNativeSessionsRequestInput,
  type ReindexNativeSessionsResponse,
  type UpdateNativeSessionScanRootsRequestInput,
} from '@agent-delegate/shared';
import { create } from 'zustand';
import type { ApiClient } from '../lib/api-client.js';
import { getSharedApiClient } from './app-store.js';

export type NativeSessionFilterSource = 'all' | NativeAgentSource;
export type NativeSessionFilterEndReason = 'all' | NativeSessionEndReason;

export interface LoadNativeSessionsOptions {
  readonly q?: string;
  readonly source?: NativeSessionFilterSource;
  readonly endReason?: NativeSessionFilterEndReason;
  readonly limit?: number;
  readonly offset?: number;
}

export interface NativeSessionStoreSnapshot {
  readonly sessions: readonly NativeSessionSummary[];
  readonly total: number;
  readonly bySourceCount: Readonly<Record<NativeAgentSource, number>>;
  readonly ftsReady: boolean;
  readonly lastScannedAt: string | null;
  readonly searchQuery: string;
  readonly filterSource: NativeSessionFilterSource;
  readonly filterEndReason: NativeSessionFilterEndReason;
  readonly selectedSessionId: string | null;
  readonly selectedBranchBySessionId: Readonly<Record<string, string>>;
  readonly transcriptsByKey: Readonly<Record<string, GetNativeSessionTranscriptResponse>>;
  readonly briefingsByKey: Readonly<Record<string, ContextBriefingPayload>>;
  readonly scanRootsConfig: NativeSessionScanRootsConfig | null;
  readonly scanRootsError: string | null;
  readonly diagnostics: readonly NativeSessionScanDiagnostic[];
  readonly loadingList: boolean;
  readonly scanning: boolean;
  readonly loadingTranscript: boolean;
  readonly loadingBriefing: boolean;
  readonly forking: boolean;
  readonly handingOff: boolean;
  readonly error: string | null;
}

export interface NativeSessionStoreActions {
  loadSessions(opts?: LoadNativeSessionsOptions): Promise<ListNativeSessionsResponse | null>;
  setSearchQuery(q: string): void;
  setFilterSource(source: NativeSessionFilterSource): Promise<ListNativeSessionsResponse | null>;
  setFilterEndReason(
    reason: NativeSessionFilterEndReason,
  ): Promise<ListNativeSessionsResponse | null>;
  selectSession(
    sessionId: string | null,
    branchId?: string,
  ): Promise<GetNativeSessionTranscriptResponse | null>;
  reindex(opts?: ReindexNativeSessionsRequestInput): Promise<ReindexNativeSessionsResponse>;
  loadBriefing(
    sessionId: string,
    targetWorkspaceId?: string,
    branchId?: string,
  ): Promise<ContextBriefingPayload>;
  forkSession(
    sessionId: string,
    req: ForkNativeSessionRequestInput,
  ): Promise<ForkNativeSessionResponse>;
  handoffSession(
    sessionId: string,
    req: HandoffNativeSessionRequestInput,
  ): Promise<HandoffNativeSessionResponse>;
  loadScanRoots(): Promise<NativeSessionScanRootsConfig>;
  updateScanRoots(
    cfg: UpdateNativeSessionScanRootsRequestInput,
  ): Promise<NativeSessionScanRootsConfig>;
  clearError(): void;
  reset(): void;
}

export type NativeSessionStore = NativeSessionStoreSnapshot & NativeSessionStoreActions;

export interface NativeSessionStoreDeps {
  getApiClient: () => ApiClient;
  readonly searchDebounceMs?: number;
}

export function makeTranscriptKey(sessionId: string, branchId: string): string {
  return `${sessionId}:${branchId}`;
}

export function makeBriefingKey(
  sessionId: string,
  targetWorkspaceId?: string,
  branchId?: string,
): string {
  return `${sessionId}:${targetWorkspaceId ?? ''}:${branchId ?? ''}`;
}

function createEmptyBySourceCount(): Record<NativeAgentSource, number> {
  const counts = {} as Record<NativeAgentSource, number>;
  for (const src of NATIVE_AGENT_SOURCES) {
    counts[src] = 0;
  }
  return counts;
}

function toInitialNativeSessionSnapshot(): NativeSessionStoreSnapshot {
  return {
    sessions: [],
    total: 0,
    bySourceCount: createEmptyBySourceCount(),
    ftsReady: true,
    lastScannedAt: null,
    searchQuery: '',
    filterSource: 'all',
    filterEndReason: 'all',
    selectedSessionId: null,
    selectedBranchBySessionId: {},
    transcriptsByKey: {},
    briefingsByKey: {},
    scanRootsConfig: null,
    scanRootsError: null,
    diagnostics: [],
    loadingList: false,
    scanning: false,
    loadingTranscript: false,
    loadingBriefing: false,
    forking: false,
    handingOff: false,
    error: null,
  };
}

export function createNativeSessionStore(deps: NativeSessionStoreDeps) {
  const searchDebounceMs = deps.searchDebounceMs ?? 180;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let listRequestSeq = 0;
  let transcriptRequestSeq = 0;

  function clearSearchTimer(): void {
    if (searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
  }

  return create<NativeSessionStore>()((set, get) => ({
    ...toInitialNativeSessionSnapshot(),

    async loadSessions(opts) {
      const seq = ++listRequestSeq;
      const stateBefore = get();
      const rawQuery = opts?.q !== undefined ? opts.q : stateBefore.searchQuery;
      const trimmedQuery = rawQuery.trim();
      const source = opts?.source !== undefined ? opts.source : stateBefore.filterSource;
      const endReason =
        opts?.endReason !== undefined ? opts.endReason : stateBefore.filterEndReason;

      set({ loadingList: true, error: null });

      try {
        const res = await deps.getApiClient().listNativeSessions({
          ...(trimmedQuery.length > 0 ? { q: trimmedQuery } : {}),
          ...(source !== 'all' ? { source } : {}),
          ...(endReason !== 'all' ? { endReason } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
        });

        if (seq !== listRequestSeq) {
          return null;
        }

        const safeSessions = Array.isArray(res?.sessions) ? res.sessions : [];
        const safeTotal = typeof res?.total === 'number' ? res.total : safeSessions.length;
        const safeFtsReady = typeof res?.ftsReady === 'boolean' ? res.ftsReady : true;
        const safeLastScannedAt = res?.lastScannedAt ?? null;

        set((state) => {
          const currentSelected = state.selectedSessionId;
          const stillExists =
            currentSelected !== null && safeSessions.some((s) => s.id === currentSelected);
          const nextSelectedId = stillExists
            ? currentSelected
            : (safeSessions[0]?.id ?? null);

          return {
            sessions: safeSessions,
            total: safeTotal,
            bySourceCount: {
              ...createEmptyBySourceCount(),
              ...(res?.bySourceCount ?? {}),
            },
            ftsReady: safeFtsReady,
            lastScannedAt: safeLastScannedAt,
            selectedSessionId: nextSelectedId,
            loadingList: false,
          };
        });

        return res;
      } catch (err) {
        if (seq !== listRequestSeq) {
          return null;
        }
        set({
          loadingList: false,
          error: err instanceof Error ? err.message : '加载外部会话列表失败。',
        });
        throw err;
      }
    },

    setSearchQuery(q) {
      set({ searchQuery: q });
      clearSearchTimer();
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        void get()
          .loadSessions({ q })
          .catch(() => {});
      }, searchDebounceMs);
    },

    async setFilterSource(source) {
      clearSearchTimer();
      set({ filterSource: source });
      return get().loadSessions({ source });
    },

    async setFilterEndReason(endReason) {
      clearSearchTimer();
      set({ filterEndReason: endReason });
      return get().loadSessions({ endReason });
    },

    async selectSession(sessionId, branchId) {
      if (sessionId === null) {
        transcriptRequestSeq += 1;
        set({ selectedSessionId: null, loadingTranscript: false });
        return null;
      }

      const seq = ++transcriptRequestSeq;
      const effectiveBranchId = branchId ?? get().selectedBranchBySessionId[sessionId];

      set((state) => ({
        selectedSessionId: sessionId,
        ...(branchId !== undefined
          ? {
              selectedBranchBySessionId: {
                ...state.selectedBranchBySessionId,
                [sessionId]: branchId,
              },
            }
          : {}),
        loadingTranscript: true,
        error: null,
      }));

      try {
        const res = await deps
          .getApiClient()
          .getNativeSessionTranscript(
            sessionId,
            effectiveBranchId !== undefined ? { branchId: effectiveBranchId } : undefined,
          );

        if (seq !== transcriptRequestSeq) {
          return null;
        }

        const safeActiveBranchId =
          typeof res?.activeBranchId === 'string' && res.activeBranchId.length > 0
            ? res.activeBranchId
            : (effectiveBranchId ?? 'main');
        const safeRes: GetNativeSessionTranscriptResponse = {
          ...res,
          activeBranchId: safeActiveBranchId,
          branches: Array.isArray(res?.branches) ? res.branches : [],
          nodes: Array.isArray(res?.nodes) ? res.nodes : [],
          warnings: Array.isArray(res?.warnings) ? res.warnings : [],
          redactedZdrCount: typeof res?.redactedZdrCount === 'number' ? res.redactedZdrCount : 0,
          compactionFilteredCount:
            typeof res?.compactionFilteredCount === 'number' ? res.compactionFilteredCount : 0,
        };

        const key = makeTranscriptKey(sessionId, safeActiveBranchId);
        set((state) => {
          const existingIdx = state.sessions.findIndex((s) => s.id === sessionId);
          const nextSessions =
            existingIdx === -1 || safeRes.session === undefined
              ? state.sessions
              : state.sessions.map((s, idx) => (idx === existingIdx ? safeRes.session : s));

          return {
            sessions: nextSessions,
            selectedBranchBySessionId: {
              ...state.selectedBranchBySessionId,
              [sessionId]: safeActiveBranchId,
            },
            transcriptsByKey: {
              ...state.transcriptsByKey,
              [key]: safeRes,
            },
            loadingTranscript: false,
          };
        });

        return safeRes;
      } catch (err) {
        if (seq !== transcriptRequestSeq) {
          return null;
        }
        set({
          loadingTranscript: false,
          error: err instanceof Error ? err.message : '加载外部会话详情失败。',
        });
        throw err;
      }
    },

    async reindex(opts) {
      set({ scanning: true, error: null });
      try {
        const res = await deps.getApiClient().reindexNativeSessions(opts);
        set({
          scanning: false,
          diagnostics: res.diagnostics,
          lastScannedAt: res.scannedAt,
          transcriptsByKey: {},
          briefingsByKey: {},
        });
        await get().loadSessions();
        return res;
      } catch (err) {
        set({
          scanning: false,
          error: err instanceof Error ? err.message : '扫描本地外部会话失败。',
        });
        throw err;
      }
    },

    async loadBriefing(sessionId, targetWorkspaceId, branchId) {
      set({ loadingBriefing: true, error: null });
      try {
        const res = await deps.getApiClient().getNativeSessionBriefing(sessionId, {
          ...(targetWorkspaceId !== undefined ? { targetWorkspaceId } : {}),
          ...(branchId !== undefined ? { branchId } : {}),
        });
        const key = makeBriefingKey(sessionId, targetWorkspaceId, branchId);
        set((state) => ({
          briefingsByKey: {
            ...state.briefingsByKey,
            [key]: res.briefing,
          },
          loadingBriefing: false,
        }));
        return res.briefing;
      } catch (err) {
        set({
          loadingBriefing: false,
          error: err instanceof Error ? err.message : '提取上下文交接简报失败。',
        });
        throw err;
      }
    },

    async forkSession(sessionId, req) {
      set({ forking: true, error: null });
      try {
        const res = await deps.getApiClient().forkNativeSession(sessionId, req);
        set({ forking: false });
        return res;
      } catch (err) {
        set({
          forking: false,
          error: err instanceof Error ? err.message : '安全分叉恢复会话失败。',
        });
        throw err;
      }
    },

    async handoffSession(sessionId, req) {
      set({ handingOff: true, error: null });
      try {
        const res = await deps.getApiClient().handoffNativeSession(sessionId, req);
        set({ handingOff: false });
        return res;
      } catch (err) {
        set({
          handingOff: false,
          error: err instanceof Error ? err.message : '生成简报并转交失败。',
        });
        throw err;
      }
    },

    async loadScanRoots() {
      set({ scanRootsError: null });
      try {
        const cfg = await deps.getApiClient().getNativeSessionScanRoots();
        const normalized: NativeSessionScanRootsConfig = {
          includeDefaultWindowsRoots: cfg?.includeDefaultWindowsRoots ?? true,
          extraRoots: Array.isArray(cfg?.extraRoots) ? cfg.extraRoots : [],
          ...(Array.isArray(cfg?.diagnostics) ? { diagnostics: cfg.diagnostics } : {}),
        };
        set({ scanRootsConfig: normalized, scanRootsError: null });
        return normalized;
      } catch (err) {
        const message = err instanceof Error ? err.message : '读取扫描根目录配置失败。';
        set({
          scanRootsConfig: null,
          scanRootsError: message,
          error: message,
        });
        throw err;
      }
    },

    async updateScanRoots(cfg) {
      set({ scanRootsError: null });
      try {
        const updated = await deps.getApiClient().updateNativeSessionScanRoots(cfg);
        const normalized: NativeSessionScanRootsConfig = {
          includeDefaultWindowsRoots: updated?.includeDefaultWindowsRoots ?? cfg.includeDefaultWindowsRoots ?? true,
          extraRoots: Array.isArray(updated?.extraRoots)
            ? updated.extraRoots
            : (cfg.extraRoots ?? []),
          ...(Array.isArray(updated?.diagnostics) ? { diagnostics: updated.diagnostics } : {}),
        };
        set({ scanRootsConfig: normalized, scanRootsError: null });
        return normalized;
      } catch (err) {
        const message = err instanceof Error ? err.message : '更新扫描根目录配置失败。';
        set({
          scanRootsError: message,
          error: message,
        });
        throw err;
      }
    },

    clearError() {
      set({ error: null });
    },

    reset() {
      clearSearchTimer();
      listRequestSeq += 1;
      transcriptRequestSeq += 1;
      set(toInitialNativeSessionSnapshot());
    },
  }));
}

export const useNativeSessionStore = createNativeSessionStore({
  getApiClient: getSharedApiClient,
});
