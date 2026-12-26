import type { StoreApi } from 'zustand';
import {
  foldPathToWorkspaceRelative,
  isAbsoluteFilePath,
  parseFileTarget,
  toPosixSlashes,
} from '../../../shared/lib/path-linkifier.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import {
  defaultContentModeForPath,
  EMPTY_CHANNEL_WORKBENCH,
  makeFileTabId,
  writeExplorerOpenPreference,
  type FileTabMode,
  type FileWorkbenchTab,
  type OpenFileTabRequest,
  type WorkbenchStore,
  type WorkbenchStoreActions,
  type WorkbenchTab,
} from './workbench-types.js';

type SetWorkbench = StoreApi<WorkbenchStore>['setState'];

export function createWorkbenchTabActions(
  set: SetWorkbench,
): Pick<
  WorkbenchStoreActions,
  | 'openFileTab'
  | 'openAllChangesTab'
  | 'activateTab'
  | 'pinTab'
  | 'setTabMode'
  | 'clearTabNotice'
  | 'closeTab'
  | 'handleDirectoryTarget'
> {
  return {
    openFileTab(req: OpenFileTabRequest) {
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
  };
}
