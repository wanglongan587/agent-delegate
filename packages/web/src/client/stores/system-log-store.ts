// M0 系统日志停靠面板的数据层（07-FINAL-DESIGN §8.2 #14：浮层 → 停靠；S2：内部事件只在这里出现）。
// 条目由对话流的内部文本分类派生（见 internal-text.ts），按频道持久于会话内存。
import { create } from 'zustand';
import type { InternalTextKind } from '../lib/internal-text.js';

export interface SystemLogEntry {
  readonly id: string;
  readonly channelId: string;
  readonly kind: InternalTextKind;
  readonly text: string;
  readonly createdAt: string;
}

export interface SystemLogStore {
  readonly entriesByChannel: Readonly<Record<string, readonly SystemLogEntry[]>>;
  readonly dockOpen: boolean;
  openDock(): void;
  closeDock(): void;
  toggleDock(): void;
  /** 幂等同步某频道派生条目；内容未变时不触发订阅。 */
  syncEntries(channelId: string, entries: readonly SystemLogEntry[]): void;
  reset(): void;
}

function sameEntries(a: readonly SystemLogEntry[], b: readonly SystemLogEntry[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.kind !== y.kind || x.text !== y.text) {
      return false;
    }
  }
  return true;
}

export const useSystemLogStore = create<SystemLogStore>()((set, get) => ({
  entriesByChannel: {},
  dockOpen: false,
  openDock() {
    set({ dockOpen: true });
  },
  closeDock() {
    set({ dockOpen: false });
  },
  toggleDock() {
    set((s) => ({ dockOpen: !s.dockOpen }));
  },
  syncEntries(channelId, entries) {
    const prev = get().entriesByChannel[channelId] ?? [];
    if (sameEntries(prev, entries)) {
      return;
    }
    set((s) => ({
      entriesByChannel: { ...s.entriesByChannel, [channelId]: entries },
    }));
  },
  reset() {
    set({ entriesByChannel: {}, dockOpen: false });
  },
}));