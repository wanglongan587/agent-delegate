// M3 圆桌需求卡 · 数据层（07 §4 S5；M3-WORKNOTES §4 C4-A）。
// 只做三件事：① 按频道角色（source=圆桌 / target=转交后的新频道）拉真实卡片；
// ② 创建（服务端从 transcript 真实派生，客户端不传内容）；③ 转交（新建干净规划频道）。
// 不缓存假数据：拉取失败就显示错误态，不写「未生成」之外的假状态。
import type { Channel, RequirementCard, RequirementCardListRole } from '@agent-delegate/shared';
import { create } from 'zustand';
import { getSharedApiClient } from './app-store.js';

export interface RoomCardsState {
  readonly cardsByChannelId: Readonly<Record<string, readonly RequirementCard[]>>;
  readonly loadingByChannelId: Readonly<Record<string, boolean>>;
  readonly errorByChannelId: Readonly<Record<string, string | null>>;
  readonly creatingByChannelId: Readonly<Record<string, boolean>>;
  readonly handingOffCardId: string | null;
}

export interface RoomCardsActions {
  loadCards(channelId: string, role: RequirementCardListRole): Promise<void>;
  createCard(channelId: string): Promise<RequirementCard | null>;
  handoffCard(cardId: string): Promise<{ card: RequirementCard; channel: Channel } | null>;
  clearChannel(channelId: string): void;
  /** Test/teardown helper: drop every cached card so modules never leak state across tests. */
  reset(): void;
}

export type RoomCardsStore = RoomCardsState & RoomCardsActions;

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim().length > 0 ? err.message : fallback;
}

export const useRoomCardsStore = create<RoomCardsStore>((set, get) => ({
  cardsByChannelId: {},
  loadingByChannelId: {},
  errorByChannelId: {},
  creatingByChannelId: {},
  handingOffCardId: null,

  async loadCards(channelId, role) {
    set((state) => ({
      loadingByChannelId: { ...state.loadingByChannelId, [channelId]: true },
      errorByChannelId: { ...state.errorByChannelId, [channelId]: null },
    }));
    try {
      const res = await getSharedApiClient().listRequirementCards(channelId, role);
      const cards = (res as { cards?: unknown }).cards;
      if (!Array.isArray(cards)) {
        throw new Error('需求卡响应格式不正确。');
      }
      set((state) => ({
        cardsByChannelId: { ...state.cardsByChannelId, [channelId]: cards as readonly RequirementCard[] },
        loadingByChannelId: { ...state.loadingByChannelId, [channelId]: false },
      }));
    } catch (err) {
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
    set((state) => ({
      creatingByChannelId: { ...state.creatingByChannelId, [channelId]: true },
      errorByChannelId: { ...state.errorByChannelId, [channelId]: null },
    }));
    try {
      const res = await getSharedApiClient().createRequirementCard(channelId);
      if (res?.card === undefined || res.card === null) {
        throw new Error('需求卡响应格式不正确。');
      }
      set((state) => ({
        cardsByChannelId: {
          ...state.cardsByChannelId,
          [channelId]: [...(state.cardsByChannelId[channelId] ?? []), res.card],
        },
        creatingByChannelId: { ...state.creatingByChannelId, [channelId]: false },
      }));
      return res.card;
    } catch (err) {
      set((state) => ({
        creatingByChannelId: { ...state.creatingByChannelId, [channelId]: false },
        errorByChannelId: {
          ...state.errorByChannelId,
          [channelId]: errorMessage(err, '提炼需求卡失败。'),
        },
      }));
      return null;
    }
  },

  async handoffCard(cardId) {
    set({ handingOffCardId: cardId });
    const sourceChannelId =
      Object.entries(get().cardsByChannelId).find(([, cards]) =>
        cards.some((c) => c.id === cardId),
      )?.[0] ?? null;
    try {
      const res = await getSharedApiClient().handoffRequirementCard(cardId);
      if (res?.card === undefined || res?.channel === undefined) {
        throw new Error('转交响应格式不正确。');
      }
      set((state) => {
        const next: Record<string, readonly RequirementCard[]> = { ...state.cardsByChannelId };
        for (const [channelId, cards] of Object.entries(next)) {
          if (cards.some((c) => c.id === cardId)) {
            next[channelId] = cards.map((c) => (c.id === cardId ? res.card : c));
          }
        }
        next[res.channel.id] = [res.card];
        return { cardsByChannelId: next, handingOffCardId: null };
      });
      return { card: res.card, channel: res.channel };
    } catch (err) {
      set((state) => ({
        handingOffCardId: null,
        ...(sourceChannelId !== null
          ? {
              errorByChannelId: {
                ...state.errorByChannelId,
                [sourceChannelId]: errorMessage(err, '转交失败。'),
              },
            }
          : {}),
      }));
      return null;
    }
  },

  clearChannel(channelId) {
    set((state) => {
      const nextCards = { ...state.cardsByChannelId };
      delete nextCards[channelId];
      return { cardsByChannelId: nextCards };
    });
  },

  reset() {
    set({
      cardsByChannelId: {},
      loadingByChannelId: {},
      errorByChannelId: {},
      creatingByChannelId: {},
      handingOffCardId: null,
    });
  },
}));

/** 测试/SSR 辅助：读取当前状态（不触发订阅）。 */
export function getRoomCardsState(): RoomCardsState {
  return useRoomCardsStore.getState();
}
