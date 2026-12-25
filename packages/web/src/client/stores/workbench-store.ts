import type { EventEnvelope } from '@agent-delegate/contracts';
import { create } from 'zustand';
import {
  foldPathToWorkspaceRelative,
  isAbsoluteFilePath,
  isImageFilePath,
  isMarkdownFilePath,
  parseFileTarget,
  toPosixSlashes,
} from '../lib/path-linkifier.js';
import {
  getSharedApiClient,
  registerDomainEventListener,
  useAppStore,
} from './app-store.js';

export type FileTabMode = 'rendered' | 'source' | 'diff' | 'image';

export interface AllChangesWorkbenchTab {
  readonly id: 'all_changes';
  readonly kind: 'all_changes';
  readonly pinned: true;
}

export interface FileWorkbenchTab {
  readonly id: string;
  readonly kind: 'file';
  readonly path: string;
  readonly displayPath: string;
  readonly pinned: boolean;
  readonly mode: FileTabMode;
  readonly isExternal: boolean;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly column?: number;
  readonly workspaceId?: string;
  readonly channelId?: string;
  readonly subtaskId?: string;
  readonly runId?: string;
  readonly notice?: string | null;
}

export type WorkbenchTab = AllChangesWorkbenchTab | FileWorkbenchTab;

export interface ChannelWorkbenchState {
  readonly open: boolean;
  readonly tabs: readonly WorkbenchTab[];
  readonly activeTabId: string | null;
  readonly previewTabId: string | null;
}

export interface OpenFileTabRequest {
  readonly channelId: string;
  readonly workspaceId?: string;
  readonly path: string;
  readonly intent: 'content' | 'diff';
  readonly source: 'chat' | 'tree' | 'quick_open' | 'markdown_link';
  readonly pin?: boolean;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly column?: number;
  readonly effectiveRoot?: string | null;
  readonly subtaskId?: string;
  readonly runId?: string;
  readonly isDeleted?: boolean;
}

export interface WorkbenchStoreSnapshot {
  readonly channels: Readonly<Record<string, ChannelWorkbenchState>>;
  readonly explorerOpen: boolean;
  readonly explorerWidth: number;
  readonly workbenchMaximized: boolean;
  readonly quickOpenPopoverOpen: boolean;
  readonly revealTargetPath: string | null;
  readonly revealTargetIsDir: boolean;
  readonly revealNonce: number;
  readonly consumedRevealNonce: number;
  readonly refreshNonce: number;
  readonly tabActivationNonce: number;
  readonly lastActivatedChannelId: string | null;
  /** Known root-level filenames & dirs per workspace/channel for backtick chip recognition (Q8). */
  readonly rootEntriesByScope: Readonly<
    Record<string, { readonly files: readonly string[]; readonly dirs: readonly string[] }>
  >;
}

export interface WorkbenchStoreActions {
  getChannelState(channelId: string): ChannelWorkbenchState;
  openFileTab(req: OpenFileTabRequest): string;
  openAllChangesTab(channelId: string): void;
  activateTab(channelId: string, tabId: string): void;
  pinTab(channelId: string, tabId: string): void;
  setTabMode(channelId: string, tabId: string, mode: FileTabMode): void;
  clearTabNotice(channelId: string, tabId: string): void;
  closeTab(channelId: string, tabId: string): void;
  handleDirectoryTarget(channelId: string, dirPath: string, cancelTabId?: string): void;
  toggleWorkbenchForChannel(channelId: string): void;
  setChannelOpen(channelId: string, open: boolean): void;
  setExplorerOpen(open: boolean): void;
  setExplorerWidth(width: number): void;
  setWorkbenchMaximized(maximized: boolean): void;
  setQuickOpenPopoverOpen(open: boolean): void;
  revealPathInExplorer(targetPath: string, isDir?: boolean): void;
  markRevealConsumed(nonce: number): void;
  setRootEntries(
    scopeKey: string,
    entries: { readonly files: readonly string[]; readonly dirs: readonly string[] },
  ): void;
  bumpRefreshNonce(): void;
  migrateTabsAfterWorktreeMerge(channelId: string): void;
  reconcileTabsAfterWorktreeDiscard(channelId: string, workspaceId: string): Promise<void>;
  handleDomainEvent(event: EventEnvelope): void;
  reset(): void;
}

export type WorkbenchStore = WorkbenchStoreSnapshot & WorkbenchStoreActions;

export const EMPTY_CHANNEL_WORKBENCH: ChannelWorkbenchState = {
  open: false,
  tabs: [],
  activeTabId: null,
  previewTabId: null,
};

const EXPLORER_OPEN_STORAGE_KEY = 'ad_workbench_explorer_open';
const MIN_EXPLORER_WIDTH = 190;
const MAX_EXPLORER_WIDTH = 400;
const DEFAULT_EXPLORER_WIDTH = 244;

function readInitialExplorerOpen(): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(EXPLORER_OPEN_STORAGE_KEY);
    if (raw === '1' || raw === 'true') {
      return true;
    }
  } catch {
    // Ignore storage read errors in test/sandbox environments.
  }
  return false;
}

function writeExplorerOpenPreference(open: boolean): void {
  try {
    globalThis.localStorage?.setItem(EXPLORER_OPEN_STORAGE_KEY, open ? '1' : '0');
  } catch {
    // Ignore storage write errors.
  }
}

export function defaultContentModeForPath(filePath: string, isDeleted?: boolean): FileTabMode {
  if (isDeleted === true) {
    return 'diff';
  }
  if (isMarkdownFilePath(filePath)) {
    return 'rendered';
  }
  if (isImageFilePath(filePath)) {
    return 'image';
  }
  return 'source';
}

export interface FileTabIdentityScope {
  readonly workspaceId?: string;
  readonly channelId?: string;
  readonly subtaskId?: string;
  readonly runId?: string;
}

export function makeFileTabId(
  normalizedPath: string,
  scope?: FileTabIdentityScope,
): string {
  const key = toPosixSlashes(normalizedPath.trim()).replace(/^\.\//, '');
  if (
    scope === undefined ||
    (!scope.workspaceId && !scope.channelId && !scope.subtaskId && !scope.runId)
  ) {
    return `file:${key}`;
  }
  const wsPart = scope.workspaceId ?? '';
  const chPart = scope.channelId ?? '';
  const subPart = scope.subtaskId ?? '';
  const runPart = scope.runId ?? '';
  return `file:${wsPart}:${chPart}:${subPart}:${runPart}:${key}`;
}

function toInitialWorkbenchSnapshot(): WorkbenchStoreSnapshot {
  return {
    channels: {},
    explorerOpen: readInitialExplorerOpen(),
    explorerWidth: DEFAULT_EXPLORER_WIDTH,
    workbenchMaximized: false,
    quickOpenPopoverOpen: false,
    revealTargetPath: null,
    revealTargetIsDir: false,
    revealNonce: 0,
    consumedRevealNonce: 0,
    refreshNonce: 0,
    tabActivationNonce: 0,
    lastActivatedChannelId: null,
    rootEntriesByScope: {},
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;

export function createWorkbenchStore() {
  return create<WorkbenchStore>()((set, get) => ({
    ...toInitialWorkbenchSnapshot(),

    getChannelState(channelId) {
      return get().channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH;
    },

    openFileTab(req) {
      const parsed = parseFileTarget(req.path);
      const folded = foldPathToWorkspaceRelative(parsed.path, req.effectiveRoot);
      const cleanPath = folded.length > 0 ? folded : parsed.path;
      const lineStart = req.lineStart ?? parsed.lineStart;
      const lineEnd = req.lineEnd ?? parsed.lineEnd;
      const column = req.column ?? parsed.column;
      const hasLineAnchor = lineStart !== undefined;
      const isExternal = isAbsoluteFilePath(cleanPath);
      const tabId = makeFileTabId(cleanPath, {
        ...(req.workspaceId !== undefined ? { workspaceId: req.workspaceId } : {}),
        channelId: req.channelId,
        ...(req.subtaskId !== undefined ? { subtaskId: req.subtaskId } : {}),
        ...(req.runId !== undefined ? { runId: req.runId } : {}),
      });
      const shouldPin = req.pin ?? req.source !== 'tree';

      set((state) => {
        const prev = state.channels[req.channelId] ?? EMPTY_CHANNEL_WORKBENCH;
        const existingIdx = prev.tabs.findIndex((t) => t.id === tabId);

        if (existingIdx !== -1) {
          const existing = prev.tabs[existingIdx] as FileWorkbenchTab;
          let nextMode: FileTabMode = existing.mode;
          let nextLineStart = existing.lineStart;
          let nextLineEnd = existing.lineEnd;
          let nextColumn = existing.column;

          // Deterministic secondary-click transition table (Section 3.3)
          if (req.intent === 'diff') {
            nextMode = 'diff';
          } else if (hasLineAnchor) {
            nextMode = 'source';
            nextLineStart = lineStart;
            nextLineEnd = lineEnd;
            nextColumn = column;
          } else if (existing.mode === 'diff') {
            nextMode = defaultContentModeForPath(cleanPath, req.isDeleted);
          } else if (existing.mode === 'source') {
            // Preserve user's manual source view on repeated anchorless content clicks
            nextMode = 'source';
          }

          const nextPinned = existing.pinned || shouldPin;
          const nextWorkspaceId = req.workspaceId ?? existing.workspaceId;
          const nextSubtaskId = req.subtaskId ?? existing.subtaskId;
          const nextRunId = req.runId ?? existing.runId;
          const updatedTab: FileWorkbenchTab = {
            ...existing,
            mode: nextMode,
            pinned: nextPinned,
            lineStart: nextLineStart,
            lineEnd: nextLineEnd,
            column: nextColumn,
            channelId: req.channelId,
            ...(nextWorkspaceId !== undefined ? { workspaceId: nextWorkspaceId } : {}),
            ...(nextSubtaskId !== undefined ? { subtaskId: nextSubtaskId } : {}),
            ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
            notice: null,
          };
          const nextTabs = [...prev.tabs];
          nextTabs[existingIdx] = updatedTab;

          return {
            channels: {
              ...state.channels,
              [req.channelId]: {
                open: true,
                tabs: nextTabs,
                activeTabId: tabId,
                previewTabId: nextPinned && prev.previewTabId === tabId ? null : prev.previewTabId,
              },
            },
            quickOpenPopoverOpen: false,
            revealTargetPath: isExternal ? state.revealTargetPath : cleanPath,
            revealTargetIsDir: false,
            revealNonce: isExternal ? state.revealNonce : state.revealNonce + 1,
            tabActivationNonce: state.tabActivationNonce + 1,
            lastActivatedChannelId: req.channelId,
          };
        }

        // Create new file tab
        let initialMode: FileTabMode;
        if (req.intent === 'diff') {
          initialMode = 'diff';
        } else if (hasLineAnchor) {
          initialMode = 'source';
        } else {
          initialMode = defaultContentModeForPath(cleanPath, req.isDeleted);
        }

        const newTab: FileWorkbenchTab = {
          id: tabId,
          kind: 'file',
          path: cleanPath,
          displayPath: cleanPath,
          pinned: shouldPin,
          mode: initialMode,
          isExternal,
          channelId: req.channelId,
          ...(lineStart !== undefined ? { lineStart } : {}),
          ...(lineEnd !== undefined ? { lineEnd } : {}),
          ...(column !== undefined ? { column } : {}),
          ...(req.workspaceId !== undefined ? { workspaceId: req.workspaceId } : {}),
          ...(req.subtaskId !== undefined ? { subtaskId: req.subtaskId } : {}),
          ...(req.runId !== undefined ? { runId: req.runId } : {}),
          notice: null,
        };

        let nextTabs: WorkbenchTab[];
        let nextPreviewId = prev.previewTabId;

        if (!shouldPin && prev.previewTabId !== null) {
          const previewIdx = prev.tabs.findIndex((t) => t.id === prev.previewTabId && !t.pinned);
          if (previewIdx !== -1) {
            nextTabs = [...prev.tabs];
            nextTabs[previewIdx] = newTab;
            nextPreviewId = tabId;
          } else {
            nextTabs = [...prev.tabs, newTab];
            nextPreviewId = tabId;
          }
        } else {
          nextTabs = [...prev.tabs, newTab];
          if (!shouldPin) {
            nextPreviewId = tabId;
          }
        }

        return {
          channels: {
            ...state.channels,
            [req.channelId]: {
              open: true,
              tabs: nextTabs,
              activeTabId: tabId,
              previewTabId: nextPreviewId,
            },
          },
          quickOpenPopoverOpen: false,
          revealTargetPath: isExternal ? state.revealTargetPath : cleanPath,
          revealTargetIsDir: false,
          revealNonce: isExternal ? state.revealNonce : state.revealNonce + 1,
          tabActivationNonce: state.tabActivationNonce + 1,
          lastActivatedChannelId: req.channelId,
        };
      });

      const appState = useAppStore.getState();
      if (req.intent === 'diff') {
        appState.setFocusedDiffFilePath(cleanPath);
      }
      if (appState.diffPaneCollapsed) {
        appState.setDiffPaneCollapsed(false);
      }
      appState.setSplitActivePane('diff');
      return tabId;
    },

    openAllChangesTab(channelId) {
      set((state) => {
        const prev = state.channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH;
        const exists = prev.tabs.some((t) => t.id === 'all_changes');
        const nextTabs: readonly WorkbenchTab[] = exists
          ? prev.tabs
          : [{ id: 'all_changes', kind: 'all_changes', pinned: true }, ...prev.tabs];
        return {
          channels: {
            ...state.channels,
            [channelId]: {
              ...prev,
              open: true,
              tabs: nextTabs,
              activeTabId: 'all_changes',
            },
          },
          quickOpenPopoverOpen: false,
          tabActivationNonce: state.tabActivationNonce + 1,
          lastActivatedChannelId: channelId,
        };
      });
      const appState = useAppStore.getState();
      if (appState.diffPaneCollapsed) {
        appState.setDiffPaneCollapsed(false);
      }
      appState.setSplitActivePane('diff');
    },

    activateTab(channelId, tabId) {
      set((state) => {
        const prev = state.channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH;
        const target = prev.tabs.find((t) => t.id === tabId);
        if (target === undefined) {
          return state;
        }
        return {
          channels: {
            ...state.channels,
            [channelId]: {
              ...prev,
              open: true,
              activeTabId: tabId,
            },
          },
          tabActivationNonce: state.tabActivationNonce + 1,
          lastActivatedChannelId: channelId,
          ...(target.kind === 'file' && !target.isExternal
            ? {
                revealTargetPath: target.path,
                revealTargetIsDir: false,
                revealNonce: state.revealNonce + 1,
              }
            : {}),
        };
      });
    },

    pinTab(channelId, tabId) {
      set((state) => {
        const prev = state.channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH;
        const nextTabs = prev.tabs.map((t) =>
          t.id === tabId && t.kind === 'file' ? { ...t, pinned: true } : t,
        );
        return {
          channels: {
            ...state.channels,
            [channelId]: {
              ...prev,
              tabs: nextTabs,
              previewTabId: prev.previewTabId === tabId ? null : prev.previewTabId,
            },
          },
        };
      });
    },

    setTabMode(channelId, tabId, mode) {
      set((state) => {
        const prev = state.channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH;
        const nextTabs = prev.tabs.map((t) =>
          t.id === tabId && t.kind === 'file'
            ? { ...t, mode, pinned: true, notice: null }
            : t,
        );
        return {
          channels: {
            ...state.channels,
            [channelId]: {
              ...prev,
              tabs: nextTabs,
              previewTabId: prev.previewTabId === tabId ? null : prev.previewTabId,
            },
          },
          tabActivationNonce: state.tabActivationNonce + 1,
          lastActivatedChannelId: channelId,
        };
      });
    },

    clearTabNotice(channelId, tabId) {
      set((state) => {
        const prev = state.channels[channelId];
        if (prev === undefined) {
          return state;
        }
        return {
          channels: {
            ...state.channels,
            [channelId]: {
              ...prev,
              tabs: prev.tabs.map((t) =>
                t.id === tabId && t.kind === 'file' ? { ...t, notice: null } : t,
              ),
            },
          },
        };
      });
    },

    closeTab(channelId, tabId) {
      let collapsedWholeWorkbench = false;
      set((state) => {
        const prev = state.channels[channelId];
        if (prev === undefined) {
          return state;
        }
        const idx = prev.tabs.findIndex((t) => t.id === tabId);
        if (idx === -1) {
          return state;
        }
        const nextTabs = prev.tabs.filter((t) => t.id !== tabId);
        if (nextTabs.length === 0) {
          collapsedWholeWorkbench = true;
          return {
            channels: {
              ...state.channels,
              [channelId]: {
                open: false,
                tabs: [],
                activeTabId: null,
                previewTabId: null,
              },
            },
            workbenchMaximized: false,
            quickOpenPopoverOpen: false,
          };
        }
        const closedTab = prev.tabs[idx]!;
        const closedIsDiff = closedTab.kind === 'all_changes' || closedTab.mode === 'diff';
        const isSameGroup = (t: WorkbenchTab): boolean =>
          closedIsDiff
            ? t.kind === 'all_changes' || t.mode === 'diff'
            : t.kind === 'file' && t.mode !== 'diff';
        let nextActiveId = prev.activeTabId;
        const activeTabChanged = prev.activeTabId === tabId;
        if (activeTabChanged) {
          const fallbackIdx = Math.min(idx, nextTabs.length - 1);
          let sameGroupMatch: WorkbenchTab | undefined;
          for (let i = fallbackIdx; i < nextTabs.length; i += 1) {
            if (isSameGroup(nextTabs[i]!)) {
              sameGroupMatch = nextTabs[i];
              break;
            }
          }
          if (sameGroupMatch === undefined) {
            for (let i = fallbackIdx - 1; i >= 0; i -= 1) {
              if (isSameGroup(nextTabs[i]!)) {
                sameGroupMatch = nextTabs[i];
                break;
              }
            }
          }
          nextActiveId = sameGroupMatch?.id ?? nextTabs[fallbackIdx]?.id ?? nextTabs[0]?.id ?? null;
        }
        return {
          channels: {
            ...state.channels,
            [channelId]: {
              ...prev,
              tabs: nextTabs,
              activeTabId: nextActiveId,
              previewTabId: prev.previewTabId === tabId ? null : prev.previewTabId,
            },
          },
          ...(activeTabChanged
            ? {
                tabActivationNonce: state.tabActivationNonce + 1,
                lastActivatedChannelId: channelId,
              }
            : {}),
        };
      });
      if (collapsedWholeWorkbench) {
        useAppStore.getState().setDiffPaneCollapsed(true);
      }
    },

    handleDirectoryTarget(channelId, dirPath, cancelTabId) {
      const cleanDir = toPosixSlashes(dirPath).replace(/^\/+/, '').replace(/\/+$/, '');
      set((state) => {
        const prev = state.channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH;
        let nextTabs = prev.tabs;
        let nextActiveId = prev.activeTabId;
        let nextPreviewId = prev.previewTabId;
        if (cancelTabId !== undefined) {
          const idx = prev.tabs.findIndex((t) => t.id === cancelTabId);
          if (idx !== -1) {
            nextTabs = prev.tabs.filter((t) => t.id !== cancelTabId);
            if (nextActiveId === cancelTabId) {
              nextActiveId = nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? null;
            }
            if (nextPreviewId === cancelTabId) {
              nextPreviewId = null;
            }
          }
        }
        writeExplorerOpenPreference(true);
        return {
          explorerOpen: true,
          revealTargetPath: cleanDir,
          revealTargetIsDir: true,
          revealNonce: state.revealNonce + 1,
          channels: {
            ...state.channels,
            [channelId]: {
              open: true,
              tabs: nextTabs,
              activeTabId: nextActiveId,
              previewTabId: nextPreviewId,
            },
          },
        };
      });
      const appState = useAppStore.getState();
      if (appState.diffPaneCollapsed) {
        appState.setDiffPaneCollapsed(false);
      }
      appState.setSplitActivePane('diff');
    },

    toggleWorkbenchForChannel(channelId) {
      const appState = useAppStore.getState();
      const isCurrentlyOpen = !appState.diffPaneCollapsed;
      if (isCurrentlyOpen) {
        set((state) => ({
          workbenchMaximized: false,
          quickOpenPopoverOpen: false,
          channels: {
            ...state.channels,
            [channelId]: {
              ...(state.channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH),
              open: false,
            },
          },
        }));
        appState.setDiffPaneCollapsed(true);
        appState.setSplitActivePane('stream');
      } else {
        set((state) => {
          const prev = state.channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH;
          return {
            channels: {
              ...state.channels,
              [channelId]: {
                ...prev,
                open: true,
              },
            },
          };
        });
        appState.setDiffPaneCollapsed(false);
        appState.setSplitActivePane('diff');
      }
    },

    setChannelOpen(channelId, open) {
      set((state) => ({
        ...(open ? {} : { workbenchMaximized: false, quickOpenPopoverOpen: false }),
        channels: {
          ...state.channels,
          [channelId]: {
            ...(state.channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH),
            open,
          },
        },
      }));
    },

    setExplorerOpen(open) {
      writeExplorerOpenPreference(open);
      set({ explorerOpen: open });
    },

    setExplorerWidth(width) {
      const clamped = Math.max(MIN_EXPLORER_WIDTH, Math.min(MAX_EXPLORER_WIDTH, Math.round(width)));
      set({ explorerWidth: clamped });
    },

    setWorkbenchMaximized(maximized) {
      set({ workbenchMaximized: maximized });
    },

    setQuickOpenPopoverOpen(open) {
      set({ quickOpenPopoverOpen: open });
    },

    revealPathInExplorer(targetPath, isDir = false) {
      writeExplorerOpenPreference(true);
      set((state) => ({
        explorerOpen: true,
        revealTargetPath: toPosixSlashes(targetPath).replace(/^\.\//, '').replace(/\/+$/, ''),
        revealTargetIsDir: isDir,
        revealNonce: state.revealNonce + 1,
      }));
    },

    markRevealConsumed(nonce) {
      set((state) => (nonce > state.consumedRevealNonce ? { consumedRevealNonce: nonce } : state));
    },

    setRootEntries(scopeKey, entries) {
      set((state) => ({
        rootEntriesByScope: {
          ...state.rootEntriesByScope,
          [scopeKey]: entries,
        },
      }));
    },

    bumpRefreshNonce() {
      set((state) => ({ refreshNonce: state.refreshNonce + 1 }));
    },

    migrateTabsAfterWorktreeMerge(channelId) {
      set((state) => {
        const prev = state.channels[channelId];
        if (prev === undefined) {
          return { refreshNonce: state.refreshNonce + 1 };
        }
        let anyModeChanged = false;
        const nextTabs = prev.tabs.map((tab) => {
          if (tab.kind !== 'file' || tab.isExternal) {
            return tab;
          }
          if (tab.mode === 'diff') {
            anyModeChanged = true;
            return {
              ...tab,
              mode: defaultContentModeForPath(tab.path),
              notice: '变更已合入主分支，已自动切换至主仓库内容视图。',
            };
          }
          return tab;
        });
        return {
          channels: {
            ...state.channels,
            [channelId]: {
              ...prev,
              tabs: nextTabs,
            },
          },
          refreshNonce: state.refreshNonce + 1,
          ...(anyModeChanged
            ? {
                tabActivationNonce: state.tabActivationNonce + 1,
                lastActivatedChannelId: channelId,
              }
            : {}),
        };
      });
    },

    async reconcileTabsAfterWorktreeDiscard(channelId, workspaceId) {
      const prev = get().channels[channelId];
      if (prev === undefined) {
        get().bumpRefreshNonce();
        return;
      }
      const api = getSharedApiClient();
      const survivingIds = new Set<string>();
      const fileTabs = prev.tabs.filter((t): t is FileWorkbenchTab => t.kind === 'file' && !t.isExternal);
      await Promise.all(
        fileTabs.map(async (tab) => {
          try {
            const res = await api.getWorkspaceFileContent(workspaceId, {
              channelId,
              ...(tab.subtaskId !== undefined ? { subtaskId: tab.subtaskId } : {}),
              ...(tab.runId !== undefined ? { runId: tab.runId } : {}),
              path: tab.path,
            });
            if (res.kind === 'file' && res.exists) {
              survivingIds.add(tab.id);
            }
          } catch {
            // File no longer exists (e.g. discarded untracked file) -> auto-close tab
          }
        }),
      );

      let collapsedWholeWorkbench = false;
      set((state) => {
        const cur = state.channels[channelId];
        if (cur === undefined) {
          return { refreshNonce: state.refreshNonce + 1 };
        }
        let anyModeChanged = false;
        const nextTabs = cur.tabs
          .filter((tab) => tab.kind !== 'file' || tab.isExternal || survivingIds.has(tab.id))
          .map((tab) => {
            if (tab.kind === 'file' && !tab.isExternal && tab.mode === 'diff') {
              anyModeChanged = true;
              return {
                ...tab,
                mode: defaultContentModeForPath(tab.path),
                notice: '工作树变更已丢弃，已恢复基线内容。',
              };
            }
            return tab;
          });

        if (nextTabs.length === 0 && cur.tabs.length > 0) {
          collapsedWholeWorkbench = true;
          return {
            channels: {
              ...state.channels,
              [channelId]: {
                open: false,
                tabs: [],
                activeTabId: null,
                previewTabId: null,
              },
            },
            workbenchMaximized: false,
            refreshNonce: state.refreshNonce + 1,
          };
        }

        const nextActive =
          cur.activeTabId !== null && nextTabs.some((t) => t.id === cur.activeTabId)
            ? cur.activeTabId
            : (nextTabs[0]?.id ?? null);
        const activeChanged = nextActive !== cur.activeTabId;

        return {
          channels: {
            ...state.channels,
            [channelId]: {
              ...cur,
              tabs: nextTabs,
              activeTabId: nextActive,
              previewTabId:
                cur.previewTabId !== null && nextTabs.some((t) => t.id === cur.previewTabId)
                  ? cur.previewTabId
                  : null,
            },
          },
          refreshNonce: state.refreshNonce + 1,
          ...(anyModeChanged || activeChanged
            ? {
                tabActivationNonce: state.tabActivationNonce + 1,
                lastActivatedChannelId: channelId,
              }
            : {}),
        };
      });

      if (collapsedWholeWorkbench) {
        useAppStore.getState().setDiffPaneCollapsed(true);
      }
    },

    handleDomainEvent(event) {
      let shouldRefresh = false;
      switch (event.event_type) {
        case 'workspace.files_changed':
        case 'agent.turn_completed':
        case 'run.completed':
        case 'driver_run.completed':
        case 'worktree.snapshot_updated':
          shouldRefresh = true;
          break;
        case 'agent.tool_call_finished': {
          const payload = event.payload;
          if (isObjectRecord(payload)) {
            const cat = typeof payload['category'] === 'string' ? payload['category'] : '';
            if (cat === 'edit' || cat === 'write' || cat === 'bash') {
              shouldRefresh = true;
            }
          }
          break;
        }
        default:
          break;
      }

      if (!shouldRefresh) {
        return;
      }
      if (refreshDebounceTimer !== null) {
        clearTimeout(refreshDebounceTimer);
      }
      refreshDebounceTimer = setTimeout(() => {
        refreshDebounceTimer = null;
        get().bumpRefreshNonce();
      }, 250);
    },

    reset() {
      if (refreshDebounceTimer !== null) {
        clearTimeout(refreshDebounceTimer);
        refreshDebounceTimer = null;
      }
      set(toInitialWorkbenchSnapshot());
    },
  }));
}

export const useWorkbenchStore = createWorkbenchStore();

registerDomainEventListener((event) => {
  useWorkbenchStore.getState().handleDomainEvent(event);
});
