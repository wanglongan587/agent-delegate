import { create } from 'zustand';
import { pushRecent } from '../lib/palette-model.js';

const RECENTS_KEY = 'ad:palette-recents';
const RECENTS_LIMIT = 5;

function loadRecents(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENTS_KEY);
    if (typeof raw !== 'string' || raw.length === 0) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((x): x is string => typeof x === 'string').slice(0, RECENTS_LIMIT);
  } catch {
    return [];
  }
}

function saveRecents(ids: readonly string[]): void {
  try {
    globalThis.localStorage?.setItem(RECENTS_KEY, JSON.stringify(ids));
  } catch {
    // Fallback to in-memory recents when storage is disabled or full.
  }
}

interface PaletteStore {
  readonly open: boolean;
  readonly query: string;
  readonly activeIndex: number;
  readonly recentIds: readonly string[];
  openPalette(): void;
  closePalette(): void;
  togglePalette(): void;
  setQuery(query: string): void;
  setActiveIndex(index: number): void;
  clampActiveIndex(itemCount: number): void;
  pushRecent(id: string): void;
}

export const usePaletteStore = create<PaletteStore>()((set, get) => ({
  open: false,
  query: '',
  activeIndex: 0,
  recentIds: loadRecents(),
  openPalette() {
    set({ open: true, query: '', activeIndex: 0 });
  },
  closePalette() {
    set({ open: false, query: '', activeIndex: 0 });
  },
  togglePalette() {
    if (get().open) {
      get().closePalette();
    } else {
      get().openPalette();
    }
  },
  setQuery(query) {
    set({ query, activeIndex: 0 });
  },
  setActiveIndex(index) {
    const normalized = Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0;
    set({ activeIndex: normalized });
  },
  clampActiveIndex(itemCount) {
    const maxIndex = itemCount > 0 ? itemCount - 1 : 0;
    const current = get().activeIndex;
    const clamped = Math.max(0, Math.min(maxIndex, current));
    if (clamped !== current) {
      set({ activeIndex: clamped });
    }
  },
  pushRecent(id) {
    const next = pushRecent(get().recentIds, id, RECENTS_LIMIT);
    saveRecents(next);
    set({ recentIds: next });
  },
}));
