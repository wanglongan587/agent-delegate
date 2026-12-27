import type { PermissionDecision } from '@agent-delegate/contracts';
import { create } from 'zustand';
import {
  deriveBrief,
  type BriefFact,
  type ConflictInboxCard,
  type DeliveryInboxCard,
  type InboxCard,
  type InboxModel,
  type PlanInboxCard,
} from '../../shared/lib/inbox-model.js';
import {
  getSharedApiClient,
  registerDomainEventListener,
  useAppStore,
} from '../../shared/state/app-store.js';
import {
  isExpiredOrStaleError,
  type PermissionLifecycleEntry,
  registerInboxBridgeHandlers,
  type StreamCardTarget,
  syncInboxBridgeSnapshot,
} from '../../shared/state/inbox-bridge.js';
import type { ApprovePlanOutcome } from '../../shared/state/types.js';
import { useChatStore } from '../../features/thread-stream/model.js';
import {
  executeInboxApprovePlan,
  executeInboxAskAgentResolveConflict,
  executeInboxCancelPlan,
  executeInboxOpenDropDialog,
  executeInboxOpenReview,
  executeInboxOpenSubtask,
  executeInboxOpenThread,
  executeInboxRequestPlanAdjust,
  executeInboxSteer,
  executeInboxStop,
  type InboxDelegatorDeps,
} from './inbox-action-delegators.js';
import {
  type ActiveRunsCoverage,
  createInitialSourceStatuses,
  type InboxSourceKey,
  type InboxSourceStatus,
  loadRawInputs,
  MAX_EVENT_PAGES,
  MAX_EXPANDED_EVENT_PAGES,
  MAX_EXPANDED_RUN_PROBES,
  MAX_RUN_PROBES,
  type RawInputs,
} from './inbox-active-runs-loader.js';
import {
  AWAY_MINUTES_FOR_LANDING,
  computeDismissState,
  computeRestoreSnoozedState,
  deriveFromRaw,
  EMPTY_MODEL,
  extractTerminalRunIdFromEvent,
  filterResolvedPermissions,
  LAST_ACTIVE_KEY,
  NON_REFRESH_EVENT_TYPES,
  pruneFinishedRunFromModel,
  pruneResolvedPermissionFromModel,
  readDismissed,
  readSnoozed,
  readStorage,
  reconcileSnoozedAndDismissed,
  REFRESH_DEBOUNCE_MS,
  TICK_INTERVAL_MS,
  writeStorage,
} from './inbox-storage-and-derivation.js';

export { isExpiredOrStaleError, type ActiveRunsCoverage, type PermissionLifecycleEntry };

export interface ResolvedInboxEntry {
  readonly card: InboxCard;
  readonly outcome: string;
  readonly resolvedAt: string;
}

interface InboxStore {
  readonly model: InboxModel;
  readonly resolvedHistory: readonly ResolvedInboxEntry[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly sourceStatusByKey: Readonly<Record<InboxSourceKey, InboxSourceStatus>>;
  readonly activeRunsCoverage: ActiveRunsCoverage | null;
  readonly scanPageBudget: number;
  readonly probeLimit: number;
  readonly loadingMoreCoverage: boolean;
  readonly hasStaleData: boolean;
  readonly brief: BriefFact | null;
  readonly dismissed: readonly string[];
  readonly snoozedUntilByCardId: Readonly<Record<string, number>>;
  readonly activeSnoozedCardIds: readonly string[];
  readonly awaySince: string | null;
  readonly dismissedBriefAwaySince: string | null;
  readonly lastRefreshedAt: string | null;
  readonly drawerOpen: boolean;
  readonly focusedCardId: string | null;
  readonly targetStreamCard: StreamCardTarget | null;
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
  readonly awayBannerOpen: boolean;
  readonly firstRunActive: boolean;
  enterFirstRun(): void;
  exitFirstRun(): void;
  openTodoDrawer(focusCardId?: string | null): void;
  closeTodoDrawer(): void;
  suspendDrawerForGuard(): void;
  focusStreamCard(
    target: {
      readonly cardId: string;
      readonly requestId: string | null;
      readonly channelId: string;
    } | null,
  ): void;
  dismissAwayBanner(): void;
  hasKnownChannel(channelId: string): boolean;
  refresh(): Promise<void>;
  loadMoreCoverage(): Promise<void>;
  tick(): void;
  dismiss(cardId: string): void;
  restoreSnoozed(cardId?: string): void;
  recordResolved(card: InboxCard, outcome: string): void;
  dismissBrief(): void;
  markActive(): void;
  noteHidden(): void;
  noteReturnFromAway(): void;
  markPermissionExpired(requestId: string, message?: string): void;
  resolvePermission(requestId: string, decision: PermissionDecision): Promise<void>;
  approvePlan(
    planId: string,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ): Promise<ApprovePlanOutcome>;
  cancelPlan(planId: string): Promise<void>;
  requestPlanAdjust(card: PlanInboxCard): void;
  askAgentResolveConflict(card: ConflictInboxCard): Promise<void>;
  openReview(card: DeliveryInboxCard | ConflictInboxCard): Promise<void>;
  openDropDialog(card: DeliveryInboxCard | ConflictInboxCard): Promise<void>;
  steer(channelId: string, prompt: string): Promise<void>;
  stop(channelId: string): Promise<void>;
  openThread(channelId: string | null, workspaceId?: string | null): void;
  openSubtask(subtaskId: string | null, planId?: string | null): void;
  reset(): void;
}

let rawInputs: RawInputs | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let backgroundTickTimer: ReturnType<typeof setInterval> | null = null;
let refreshing: Promise<void> | null = null;
let refreshQueued = false;
let landingApplied = false;
let bootAwayEvaluated = false;
let sessionHiddenAt: string | null = null;
let nextStreamCardTargetNonce = 1;
let suspendedDrawerSnapshot: { readonly focusedCardId: string | null } | null = null;
let customClockSnapshot: { readonly clockMs: number; readonly wallMsAtSet: number } | null = null;

function getEffectiveNowMs(): number {
  if (
    customClockSnapshot !== null &&
    Math.abs(customClockSnapshot.clockMs - customClockSnapshot.wallMsAtSet) > 5000
  ) {
    return customClockSnapshot.clockMs;
  }
  return Date.now();
}

function syncBackgroundTickTimer(model: InboxModel, activeSnoozedCount: number): void {
  const needsTick = model.running.length > 0 || activeSnoozedCount > 0;
  if (!needsTick) {
    if (backgroundTickTimer !== null) {
      clearInterval(backgroundTickTimer);
      backgroundTickTimer = null;
    }
    return;
  }
  if (backgroundTickTimer !== null) return;
  backgroundTickTimer = setInterval(() => {
    if (
      typeof globalThis.document !== 'undefined' &&
      globalThis.document.visibilityState === 'hidden'
    ) {
      return;
    }
    useInboxStore.getState().tick();
  }, TICK_INTERVAL_MS);
  if (typeof (backgroundTickTimer as unknown as { unref?: () => void }).unref === 'function') {
    (backgroundTickTimer as unknown as { unref: () => void }).unref();
  }
}

function maybeApplyLanding(
  model: InboxModel,
  awaySince: string | null,
  onTriggerAwayBanner: () => void,
): void {
  if (landingApplied || awaySince === null) return;
  landingApplied = true;
  const awayMs = getEffectiveNowMs() - Date.parse(awaySince);
  if (!Number.isNaN(awayMs) && awayMs >= AWAY_MINUTES_FOR_LANDING * 60_000 && model.attentionCount > 0) {
    onTriggerAwayBanner();
  }
}

export const useInboxStore = create<InboxStore>()((set, get) => {
  const delegatorDeps = (): InboxDelegatorDeps => ({
    getCards: () => get().model.cards,
    getRawChannels: () => rawInputs?.channels ?? [],
    recordResolved: (c, o) => get().recordResolved(c, o),
    refresh: () => get().refresh(),
    closeTodoDrawerState: () => set({ drawerOpen: false, focusedCardId: null }),
  });

  return {
  model: EMPTY_MODEL,
  resolvedHistory: [],
  loading: false,
  error: null,
  sourceStatusByKey: createInitialSourceStatuses(),
  activeRunsCoverage: null,
  scanPageBudget: MAX_EVENT_PAGES,
  probeLimit: MAX_RUN_PROBES,
  loadingMoreCoverage: false,
  hasStaleData: false,
  brief: null,
  dismissed: readDismissed(),
  snoozedUntilByCardId: readSnoozed(),
  activeSnoozedCardIds: [],
  awaySince: null,
  dismissedBriefAwaySince: null,
  lastRefreshedAt: null,
  drawerOpen: false,
  focusedCardId: null,
  targetStreamCard: null,
  permissionLifecycleById: {},
  awayBannerOpen: false,
  firstRunActive: false,

  enterFirstRun() {
    set({ firstRunActive: true });
  },
  exitFirstRun() {
    set({ firstRunActive: false });
  },
  openTodoDrawer(focusCardId = null) {
    suspendedDrawerSnapshot = null;
    set({ drawerOpen: true, focusedCardId: focusCardId });
  },
  closeTodoDrawer() {
    suspendedDrawerSnapshot = null;
    set({ drawerOpen: false, focusedCardId: null });
  },
  suspendDrawerForGuard() {
    const state = get();
    if (!state.drawerOpen) return;
    suspendedDrawerSnapshot = { focusedCardId: state.focusedCardId };
    set({ drawerOpen: false, focusedCardId: null });
  },
  focusStreamCard(target) {
    set({
      targetStreamCard: target === null ? null : { ...target, nonce: nextStreamCardTargetNonce++ },
    });
  },
  dismissAwayBanner() {
    set({ awayBannerOpen: false });
  },
  hasKnownChannel(channelId) {
    const chat = useChatStore.getState();
    const inChat = Object.values(chat.channelsByWorkspace)
      .flat()
      .some((c) => c.id === channelId);
    return inChat || (rawInputs?.channels.some((c) => c.id === channelId) ?? false);
  },

  async refresh() {
    if (refreshing !== null) {
      refreshQueued = true;
      await refreshing;
      if (refreshQueued) {
        refreshQueued = false;
        await get().refresh();
      }
      return;
    }
    const run = (async () => {
      set((state) => ({
        loading: true,
        error: null,
        sourceStatusByKey: Object.fromEntries(
          (
            Object.entries(state.sourceStatusByKey) as Array<[InboxSourceKey, InboxSourceStatus]>
          ).map(([k, v]) => [k, { ...v, loading: true }]),
        ) as Record<InboxSourceKey, InboxSourceStatus>,
      }));
      try {
        const nowMs = getEffectiveNowMs();
        const nowIso = new Date(nowMs).toISOString();
        const curState = get();
        const { raw, partialError, sourceStatuses, activeRunsCoverage, activeRunsFresh } =
          await loadRawInputs({
            api: getSharedApiClient(),
            previous: rawInputs,
            prevStatuses: curState.sourceStatusByKey,
            prevCoverage: curState.activeRunsCoverage,
            nowIso,
            scanPageBudget: curState.scanPageBudget,
            probeLimit: curState.probeLimit,
            hasSeededUnrefreshedCards:
              curState.lastRefreshedAt === null && curState.model.cards.length > 0,
          });
        const lifecycleById = get().permissionLifecycleById;
        const filteredRaw: RawInputs = {
          ...raw,
          permissions: filterResolvedPermissions(raw.permissions, lifecycleById),
        };
        rawInputs = filteredRaw;

        const reconciled = reconcileSnoozedAndDismissed({
          raw: filteredRaw,
          dismissed: get().dismissed,
          snoozedUntilByCardId: get().snoozedUntilByCardId,
          nowMs,
          activeRunsFresh,
        });
        const model = deriveFromRaw(
          filteredRaw,
          reconciled.dismissed,
          reconciled.snoozedUntilByCardId,
          lifecycleById,
          nowMs,
        );
        const hasStaleData = Object.values(sourceStatuses).some((s) => s.stale);
        set({
          model,
          dismissed: reconciled.dismissed,
          snoozedUntilByCardId: reconciled.snoozedUntilByCardId,
          activeSnoozedCardIds: reconciled.activeSnoozedCardIds,
          loading: false,
          error: partialError,
          sourceStatusByKey: sourceStatuses,
          activeRunsCoverage,
          hasStaleData,
          lastRefreshedAt: filteredRaw.now,
        });
        syncBackgroundTickTimer(model, reconciled.activeSnoozedCardIds.length);

        const { awaySince, dismissedBriefAwaySince } = get();
        if (awaySince !== null) {
          if (dismissedBriefAwaySince === awaySince) {
            set({ brief: null, awayBannerOpen: false });
          } else {
            set({ brief: deriveBrief({ now: nowIso, awaySince, model }) });
            maybeApplyLanding(model, awaySince, () => set({ awayBannerOpen: true }));
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '无法加载待办列表。';
        const fullError = msg.startsWith('加载待办失败：') ? msg : `加载待办失败：${msg}`;
        set((state) => ({
          loading: false,
          error: fullError,
          hasStaleData: rawInputs !== null,
          sourceStatusByKey: Object.fromEntries(
            (
              Object.entries(state.sourceStatusByKey) as Array<[InboxSourceKey, InboxSourceStatus]>
            ).map(([k, v]) => [k, { ...v, loading: false, error: msg, stale: rawInputs !== null }]),
          ) as Record<InboxSourceKey, InboxSourceStatus>,
        }));
      }
    })();
    refreshing = run;
    try {
      await run;
    } finally {
      refreshing = null;
    }
  },

  async loadMoreCoverage() {
    const state = get();
    if (state.loadingMoreCoverage) return;
    const cov = state.activeRunsCoverage;
    const nextScanPageBudget = cov?.truncatedByWindow
      ? Math.min(MAX_EXPANDED_EVENT_PAGES, state.scanPageBudget + MAX_EVENT_PAGES)
      : state.scanPageBudget;
    const nextProbeLimit = cov?.truncatedByProbeCap
      ? Math.min(MAX_EXPANDED_RUN_PROBES, state.probeLimit + MAX_RUN_PROBES)
      : state.probeLimit;
    if (nextScanPageBudget === state.scanPageBudget && nextProbeLimit === state.probeLimit) {
      await state.refresh();
      return;
    }
    set({
      scanPageBudget: nextScanPageBudget,
      probeLimit: nextProbeLimit,
      loadingMoreCoverage: true,
    });
    try {
      await get().refresh();
    } finally {
      set({ loadingMoreCoverage: false });
    }
  },

  tick() {
    const raw = rawInputs;
    if (raw === null) return;
    const nowMs = getEffectiveNowMs();
    const reconciled = reconcileSnoozedAndDismissed({
      raw,
      dismissed: get().dismissed,
      snoozedUntilByCardId: get().snoozedUntilByCardId,
      nowMs,
      activeRunsFresh: false,
    });
    const model = deriveFromRaw(
      raw,
      reconciled.dismissed,
      reconciled.snoozedUntilByCardId,
      get().permissionLifecycleById,
      nowMs,
    );
    set({
      model,
      dismissed: reconciled.dismissed,
      snoozedUntilByCardId: reconciled.snoozedUntilByCardId,
      activeSnoozedCardIds: reconciled.activeSnoozedCardIds,
    });
    syncBackgroundTickTimer(model, reconciled.activeSnoozedCardIds.length);
  },

  dismiss(cardId) {
    const state = get();
    const update = computeDismissState({
      cardId,
      nowMs: getEffectiveNowMs(),
      rawInputs,
      model: state.model,
      dismissed: state.dismissed,
      snoozedUntilByCardId: state.snoozedUntilByCardId,
      permissionLifecycleById: state.permissionLifecycleById,
      resolvedHistory: state.resolvedHistory,
    });
    set(update);
    if (update.model !== undefined && update.activeSnoozedCardIds !== undefined) {
      syncBackgroundTickTimer(update.model, update.activeSnoozedCardIds.length);
    }
  },

  restoreSnoozed(cardId) {
    const state = get();
    const update = computeRestoreSnoozedState({
      ...(cardId !== undefined ? { cardId } : {}),
      nowMs: getEffectiveNowMs(),
      rawInputs,
      dismissed: state.dismissed,
      snoozedUntilByCardId: state.snoozedUntilByCardId,
      permissionLifecycleById: state.permissionLifecycleById,
    });
    set(update);
    if (update.model !== undefined) {
      syncBackgroundTickTimer(update.model, update.activeSnoozedCardIds.length);
    }
  },

  recordResolved(card, outcome) {
    const nowIso = new Date(getEffectiveNowMs()).toISOString();
    set((state) => ({
      resolvedHistory: [
        { card, outcome, resolvedAt: nowIso },
        ...state.resolvedHistory.filter((entry) => entry.card.id !== card.id),
      ].slice(0, 50),
    }));
  },

  dismissBrief() {
    set((state) => ({
      brief: null,
      awayBannerOpen: false,
      dismissedBriefAwaySince: state.awaySince ?? '__dismissed__',
    }));
  },

  markActive() {
    writeStorage(LAST_ACTIVE_KEY, new Date(getEffectiveNowMs()).toISOString());
  },

  noteHidden() {
    sessionHiddenAt = new Date(getEffectiveNowMs()).toISOString();
    get().markActive();
  },

  noteReturnFromAway() {
    const now = getEffectiveNowMs();
    const prev = get().awaySince;
    let candidateAwaySince: string | null = null;
    let hasNewSource = false;
    if (sessionHiddenAt !== null) {
      bootAwayEvaluated = true;
      candidateAwaySince = sessionHiddenAt;
      hasNewSource = true;
    } else if (!bootAwayEvaluated) {
      bootAwayEvaluated = true;
      const stored = readStorage(LAST_ACTIVE_KEY);
      if (stored !== null && !Number.isNaN(Date.parse(stored)) && Date.parse(stored) < now) {
        candidateAwaySince = stored;
        hasNewSource = true;
      }
    }
    sessionHiddenAt = null;
    if (!hasNewSource) {
      get().markActive();
      return;
    }
    const awayMs = candidateAwaySince !== null ? now - Date.parse(candidateAwaySince) : NaN;
    const qualifiesAsAway = !Number.isNaN(awayMs) && awayMs >= AWAY_MINUTES_FOR_LANDING * 60_000;
    const awaySince = qualifiesAsAway ? candidateAwaySince : null;
    if (awaySince === prev && !qualifiesAsAway) {
      get().markActive();
      return;
    }
    const isNewAwayPeriod = awaySince !== null && awaySince !== get().dismissedBriefAwaySince;
    if (isNewAwayPeriod) landingApplied = false;
    set({
      awaySince,
      ...(isNewAwayPeriod ? { dismissedBriefAwaySince: null } : {}),
      ...(!qualifiesAsAway ? { brief: null, awayBannerOpen: false } : {}),
    });
    get().markActive();
    if (rawInputs !== null) {
      const model = deriveFromRaw(
        rawInputs,
        get().dismissed,
        get().snoozedUntilByCardId,
        get().permissionLifecycleById,
        now,
      );
      set({ model });
      if (awaySince !== null && get().dismissedBriefAwaySince !== awaySince) {
        set({ brief: deriveBrief({ now: new Date(now).toISOString(), awaySince, model }) });
        maybeApplyLanding(model, awaySince, () => set({ awayBannerOpen: true }));
      } else {
        set({ brief: null, awayBannerOpen: false });
      }
    }
  },

  markPermissionExpired(
    requestId,
    message = '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。',
  ) {
    set((state) =>
      state.permissionLifecycleById[requestId]?.status === 'resolved'
        ? state
        : {
            permissionLifecycleById: {
              ...state.permissionLifecycleById,
              [requestId]: { status: 'expired', message },
            },
          },
    );
  },

  async resolvePermission(requestId, decision) {
    const existing = get().permissionLifecycleById[requestId];
    if (
      existing?.status === 'pending_submit' ||
      existing?.status === 'resolved' ||
      existing?.status === 'expired'
    ) {
      return;
    }
    set((state) => ({
      permissionLifecycleById: {
        ...state.permissionLifecycleById,
        [requestId]: { status: 'pending_submit', decision },
      },
    }));
    try {
      await useAppStore.getState().resolvePermission(requestId, decision);
    } catch (err) {
      if (isExpiredOrStaleError(err)) {
        set((state) => ({
          permissionLifecycleById: {
            ...state.permissionLifecycleById,
            [requestId]: {
              status: 'expired',
              message: '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。',
            },
          },
        }));
      } else {
        set((state) => {
          const next = { ...state.permissionLifecycleById };
          delete next[requestId];
          return { permissionLifecycleById: next };
        });
      }
      throw err;
    }

    const resolvedAt = new Date(getEffectiveNowMs()).toISOString();
    set((state) => {
      const resolvedCard = state.model.cards.find((c) => c.id === `permission:${requestId}`);
      const outcomeLabel =
        decision === 'allow_once'
          ? '已允许本次'
          : decision === 'allow_session'
            ? '已在本会话内允许'
            : '已拒绝';
      if (rawInputs !== null) {
        rawInputs = {
          ...rawInputs,
          permissions: rawInputs.permissions.filter((p) => p.requestId !== requestId),
        };
      }
      return {
        permissionLifecycleById: {
          ...state.permissionLifecycleById,
          [requestId]: { status: 'resolved', decision },
        },
        model: pruneResolvedPermissionFromModel(state.model, requestId),
        ...(resolvedCard !== undefined
          ? {
              resolvedHistory: [
                { card: resolvedCard, outcome: outcomeLabel, resolvedAt },
                ...state.resolvedHistory.filter((entry) => entry.card.id !== resolvedCard.id),
              ].slice(0, 50),
            }
          : {}),
      };
    });
    await get().refresh();
  },

  async approvePlan(planId, baselineMode) {
    return executeInboxApprovePlan(delegatorDeps(), planId, baselineMode);
  },

  async cancelPlan(planId) {
    await executeInboxCancelPlan(delegatorDeps(), planId);
  },

  requestPlanAdjust(card) {
    executeInboxRequestPlanAdjust(
      delegatorDeps(),
      (chId, wsId) => get().openThread(chId, wsId),
      card,
    );
  },

  async askAgentResolveConflict(card) {
    await executeInboxAskAgentResolveConflict(delegatorDeps(), card);
  },

  async openReview(card) {
    await executeInboxOpenReview(card);
  },

  async openDropDialog(card) {
    await executeInboxOpenDropDialog(card);
  },

  async steer(channelId, prompt) {
    await executeInboxSteer(delegatorDeps(), channelId, prompt);
  },

  async stop(channelId) {
    await executeInboxStop(delegatorDeps(), channelId);
  },

  openThread(channelId, workspaceId) {
    executeInboxOpenThread(delegatorDeps(), channelId, workspaceId);
  },

  openSubtask(subtaskId, planId) {
    executeInboxOpenSubtask(subtaskId, planId);
  },

  reset() {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (backgroundTickTimer !== null) {
      clearInterval(backgroundTickTimer);
      backgroundTickTimer = null;
    }
    refreshQueued = false;
    rawInputs = null;
    landingApplied = false;
    bootAwayEvaluated = false;
    sessionHiddenAt = null;
    suspendedDrawerSnapshot = null;
    customClockSnapshot = null;
    set({
      model: EMPTY_MODEL,
      resolvedHistory: [],
      loading: false,
      error: null,
      sourceStatusByKey: createInitialSourceStatuses(),
      activeRunsCoverage: null,
      scanPageBudget: MAX_EVENT_PAGES,
      probeLimit: MAX_RUN_PROBES,
      loadingMoreCoverage: false,
      hasStaleData: false,
      brief: null,
      dismissed: readDismissed(),
      snoozedUntilByCardId: readSnoozed(),
      activeSnoozedCardIds: [],
      awaySince: null,
      dismissedBriefAwaySince: null,
      lastRefreshedAt: null,
      drawerOpen: false,
      focusedCardId: null,
      targetStreamCard: null,
      permissionLifecycleById: {},
      awayBannerOpen: false,
      firstRunActive: false,
    });
  },
  };
});

function scheduleRefresh(): void {
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void useInboxStore.getState().refresh().catch(() => {});
  }, REFRESH_DEBOUNCE_MS);
}

registerDomainEventListener((event) => {
  const finishedRunId = extractTerminalRunIdFromEvent(event);
  if (finishedRunId !== null) {
    if (rawInputs !== null) rawInputs = { ...rawInputs, activeRuns: rawInputs.activeRuns.filter((r) => r.runId !== finishedRunId) };
    useInboxStore.setState((s) => { const m = pruneFinishedRunFromModel(s.model, finishedRunId); return m === s.model ? {} : { model: m }; });
  }
  if (!NON_REFRESH_EVENT_TYPES.has(event.event_type)) scheduleRefresh();
});

registerInboxBridgeHandlers({
  refresh: () => useInboxStore.getState().refresh(),
  openTodoDrawer: (focusCardId) => useInboxStore.getState().openTodoDrawer(focusCardId),
  focusStreamCard: (target) => useInboxStore.getState().focusStreamCard(target),
  resolvePermission: (requestId, decision) =>
    useInboxStore.getState().resolvePermission(requestId, decision),
  onPlanDeliveryResolved: (planId, _kind, outcomeSummary, preMatchedCard) => {
    const inbox = useInboxStore.getState();
    const card =
      preMatchedCard ??
      inbox.model.cards.find(
        (c) => (c.kind === 'delivery' || c.kind === 'conflict') && c.planId === planId,
      );
    if (card !== undefined) inbox.recordResolved(card, outcomeSummary);
    void inbox.refresh().catch(() => {});
  },
});

useInboxStore.subscribe((state) => {
  syncInboxBridgeSnapshot({
    model: state.model,
    brief: state.brief,
    targetStreamCard: state.targetStreamCard,
    permissionLifecycleById: state.permissionLifecycleById,
  });
});

useAppStore.subscribe((state, prevState) => {
  if (state.clockNowMs !== prevState.clockNowMs) {
    customClockSnapshot = { clockMs: state.clockNowMs, wallMsAtSet: Date.now() };
    if (rawInputs !== null && state.authStatus === 'authenticated') {
      useInboxStore.getState().tick();
    }
  }
  if (
    state.doctorReport !== prevState.doctorReport &&
    rawInputs !== null &&
    state.authStatus === 'authenticated'
  ) {
    useInboxStore.getState().tick();
  }
  if (prevState.pendingGuardAction !== null && state.pendingGuardAction === null) {
    const snap = suspendedDrawerSnapshot;
    suspendedDrawerSnapshot = null;
    if (snap !== null && state.unsavedDraftSource !== null) {
      useInboxStore.setState({ drawerOpen: true, focusedCardId: snap.focusedCardId });
    }
  }
});
