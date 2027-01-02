import { create } from 'zustand';
import { toPosixSlashes } from '../../../shared/lib/path-linkifier.js';
import {
  getSharedApiClient,
  registerDomainEventListener,
  useAppStore,
} from '../../../shared/state/app-store.js';
import { createWorkbenchTabActions } from './workbench-tab-actions.js';
import {
  defaultContentModeForPath,
  EMPTY_CHANNEL_WORKBENCH,
  isObjectRecord,
  MAX_EXPLORER_WIDTH,
  MIN_EXPLORER_WIDTH,
  toInitialWorkbenchSnapshot,
  writeExplorerOpenPreference,
  type FileWorkbenchTab,
  type WorkbenchStore,
} from './workbench-types.js';

let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;

function createWorkbenchStore() {
  return create<WorkbenchStore>()((set, get) => ({
    ...toInitialWorkbenchSnapshot(),

    getChannelState(channelId) {
      return get().channels[channelId] ?? EMPTY_CHANNEL_WORKBENCH;
    },

    ...createWorkbenchTabActions(set),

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
      const fileTabs = prev.tabs.filter(
        (t): t is FileWorkbenchTab => t.kind === 'file' && !t.isExternal,
      );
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
      if (event.event_type === 'workspace.deleted') {
        const workspaceId =
          isObjectRecord(event.payload) && typeof event.payload['workspaceId'] === 'string'
            ? event.payload['workspaceId']
            : event.workspace_id;
        if (typeof workspaceId === 'string' && workspaceId.length > 0) {
          const scopePrefix = `${workspaceId}:`;
          set((state) => {
            let rootsChanged = false;
            const nextRoots: Record<string, (typeof state.rootEntriesByScope)[string]> = {};
            for (const [k, v] of Object.entries(state.rootEntriesByScope)) {
              if (k.startsWith(scopePrefix)) {
                rootsChanged = true;
                continue;
              }
              nextRoots[k] = v;
            }
            return rootsChanged ? { rootEntriesByScope: nextRoots } : state;
          });
        }
        return;
      }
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
