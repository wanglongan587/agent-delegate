// 圆桌需求卡 · 数据层（按频道角色 source=圆桌 / target=转交后的新频道 拉取、服务端真实派生创建与转交）。
import type { Channel, RequirementCard, RequirementCardListRole } from '@agent-delegate/contracts';
import { create } from 'zustand';
import {
  getSharedApiClient,
  registerDomainEventListener,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';

interface RoomCardsState {
  readonly cardsByChannelId: Readonly<Record<string, readonly RequirementCard[]>>;
  readonly loadingByChannelId: Readonly<Record<string, boolean>>;
  readonly errorByChannelId: Readonly<Record<string, string | null>>;
  readonly creatingByChannelId: Readonly<Record<string, boolean>>;
  readonly handingOffCardId: string | null;
}

interface RoomCardsActions {
  loadCards(channelId: string, role: RequirementCardListRole): Promise<void>;
  createCard(channelId: string): Promise<RequirementCard | null>;
  handoffCard(cardId: string): Promise<{ card: RequirementCard; channel: Channel } | null>;
  clearError(channelId: string): void;
  clearChannel(channelId: string): void;
  /** Test/teardown helper: drop every cached card so modules never leak state across tests. */
  reset(): void;
}

type RoomCardsStore = RoomCardsState & RoomCardsActions;

let storeGeneration = 0;
const loadTokenByChannel = new Map<string, number>();
let nextLoadToken = 1;

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim().length > 0 ? err.message : fallback;
}

export function formatHandoffChannelTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (trimmed.length === 0) {
    return '需求：未命名规划';
  }
  return /^需求[:：]/.test(trimmed) ? trimmed : `需求：${trimmed}`;
}

export const useRoomCardsStore = create<RoomCardsStore>((set, get) => ({
  cardsByChannelId: {},
  loadingByChannelId: {},
  errorByChannelId: {},
  creatingByChannelId: {},
  handingOffCardId: null,

  async loadCards(channelId, role) {
    const gen = storeGeneration;
    const reqToken = nextLoadToken++;
    loadTokenByChannel.set(channelId, reqToken);

    set((state) => ({
      loadingByChannelId: { ...state.loadingByChannelId, [channelId]: true },
      errorByChannelId: { ...state.errorByChannelId, [channelId]: null },
    }));
    try {
      const res = await getSharedApiClient().listRequirementCards(channelId, role);
      if (gen !== storeGeneration || loadTokenByChannel.get(channelId) !== reqToken) {
        return;
      }
      const cards = (res as { cards?: unknown }).cards;
      if (!Array.isArray(cards)) {
        throw new Error('需求卡响应格式不正确。');
      }
      set((state) => ({
        cardsByChannelId: {
          ...state.cardsByChannelId,
          [channelId]: cards as readonly RequirementCard[],
        },
        loadingByChannelId: { ...state.loadingByChannelId, [channelId]: false },
      }));
    } catch (err) {
      if (gen !== storeGeneration || loadTokenByChannel.get(channelId) !== reqToken) {
        return;
      }
      set((state) => ({
        loadingByChannelId: { ...state.loadingByChannelId, [channelId]: false },
        errorByChannelId: {
          ...state.errorByChannelId,
          [channelId]: errorMessage(err, '读取需求卡失败。'),
        },
      }));
    }
  },

  async createCard(channelId) {
    if (get().creatingByChannelId[channelId] === true) {
      return null;
    }
    const gen = storeGeneration;
    set((state) => ({
      creatingByChannelId: { ...state.creatingByChannelId, [channelId]: true },
      errorByChannelId: { ...state.errorByChannelId, [channelId]: null },
    }));
    try {
      const res = await getSharedApiClient().createRequirementCard(channelId);
      if (gen !== storeGeneration) {
        return null;
      }
      if (res?.card === undefined || res.card === null) {
        throw new Error('需求卡响应格式不正确。');
      }
      loadTokenByChannel.set(channelId, nextLoadToken++);
      set((state) => {
        const existing = state.cardsByChannelId[channelId] ?? [];
        const deduped = existing.some((c) => c.id === res.card.id)
          ? existing.map((c) => (c.id === res.card.id ? res.card : c))
          : [...existing, res.card];
        return {
          cardsByChannelId: {
            ...state.cardsByChannelId,
            [channelId]: deduped,
          },
          loadingByChannelId: { ...state.loadingByChannelId, [channelId]: false },
          creatingByChannelId: { ...state.creatingByChannelId, [channelId]: false },
        };
      });
      return res.card;
    } catch (err) {
      if (gen !== storeGeneration) {
        return null;
      }
      const msg = errorMessage(err, '提炼需求卡失败。');
      set((state) => ({
        creatingByChannelId: { ...state.creatingByChannelId, [channelId]: false },
        errorByChannelId: {
          ...state.errorByChannelId,
          [channelId]: msg,
        },
      }));
      useAppStore.getState().pushNotification('error', '提炼需求卡失败', msg);
      return null;
    }
  },

  async handoffCard(cardId) {
    if (get().handingOffCardId !== null) {
      return null;
    }
    const existingCard = Object.values(get().cardsByChannelId)
      .flat()
      .find((c) => c.id === cardId);
    if (existingCard?.status === 'handed_off' && existingCard.targetPlannerChannelId !== null) {
      return null;
    }
    const gen = storeGeneration;
    const sourceChannelId =
      Object.entries(get().cardsByChannelId).find(([, cards]) =>
        cards.some((c) => c.id === cardId),
      )?.[0] ?? null;
    set((state) => ({
      handingOffCardId: cardId,
      ...(sourceChannelId !== null
        ? { errorByChannelId: { ...state.errorByChannelId, [sourceChannelId]: null } }
        : {}),
    }));
    try {
      const res = await getSharedApiClient().handoffRequirementCard(cardId);
      if (gen !== storeGeneration) {
        return null;
      }
      if (res?.card === undefined || res?.channel === undefined) {
        throw new Error('转交响应格式不正确。');
      }
      const targetTitle = formatHandoffChannelTitle(res.card.title || res.channel.title);
      let finalChannel: Channel = res.channel;
      if (res.channel.title !== targetTitle) {
        try {
          const renamed = await getSharedApiClient().updateChannel(res.channel.id, {
            title: targetTitle,
          });
          if (gen !== storeGeneration) {
            return null;
          }
          finalChannel =
            renamed?.channel?.id !== undefined
              ? renamed.channel
              : { ...res.channel, title: targetTitle };
        } catch {
          if (gen !== storeGeneration) {
            return null;
          }
          finalChannel = { ...res.channel, title: targetTitle };
        }
      }
      useChatStore.getState().upsertChannelRecord(finalChannel);
      set((state) => {
        const next: Record<string, readonly RequirementCard[]> = { ...state.cardsByChannelId };
        for (const [channelId, cards] of Object.entries(next)) {
          if (cards.some((c) => c.id === cardId)) {
            next[channelId] = cards.map((c) => (c.id === cardId ? res.card : c));
          }
        }
        next[finalChannel.id] = [res.card];
        const nextErrors = { ...state.errorByChannelId, [finalChannel.id]: null };
        if (sourceChannelId !== null) {
          nextErrors[sourceChannelId] = null;
        }
        return { cardsByChannelId: next, errorByChannelId: nextErrors, handingOffCardId: null };
      });
      return { card: res.card, channel: finalChannel };
    } catch (err) {
      if (gen !== storeGeneration) {
        return null;
      }
      const msg = errorMessage(err, '转交失败。');
      set((state) => ({
        handingOffCardId: null,
        ...(sourceChannelId !== null
          ? {
              errorByChannelId: {
                ...state.errorByChannelId,
                [sourceChannelId]: msg,
              },
            }
          : {}),
      }));
      useAppStore.getState().pushNotification('error', '转交规划失败', msg);
      return null;
    }
  },

  clearError(channelId) {
    set((state) => {
      if ((state.errorByChannelId[channelId] ?? null) === null) {
        return state;
      }
      return {
        errorByChannelId: {
          ...state.errorByChannelId,
          [channelId]: null,
        },
      };
    });
  },

  clearChannel(channelId) {
    loadTokenByChannel.delete(channelId);
    set((state) => {
      const nextCards = { ...state.cardsByChannelId };
      delete nextCards[channelId];
      const nextLoading = { ...state.loadingByChannelId };
      delete nextLoading[channelId];
      const nextError = { ...state.errorByChannelId };
      delete nextError[channelId];
      const nextCreating = { ...state.creatingByChannelId };
      delete nextCreating[channelId];
      return {
        cardsByChannelId: nextCards,
        loadingByChannelId: nextLoading,
        errorByChannelId: nextError,
        creatingByChannelId: nextCreating,
      };
    });
  },

  reset() {
    storeGeneration += 1;
    loadTokenByChannel.clear();
    set({
      cardsByChannelId: {},
      loadingByChannelId: {},
      errorByChannelId: {},
      creatingByChannelId: {},
      handingOffCardId: null,
    });
  },
}));

registerDomainEventListener((event) => {
  if (event.event_type !== 'workspace.deleted') {
    return;
  }
  const payload = event.payload;
  const workspaceId =
    typeof payload === 'object' &&
    payload !== null &&
    'workspaceId' in payload &&
    typeof (payload as { workspaceId?: unknown }).workspaceId === 'string'
      ? (payload as { workspaceId: string }).workspaceId
      : event.workspace_id;
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    return;
  }
  const state = useRoomCardsStore.getState();
  for (const [channelId, cards] of Object.entries(state.cardsByChannelId)) {
    if (cards.some((c) => c.workspaceId === workspaceId)) {
      state.clearChannel(channelId);
    }
  }
});
