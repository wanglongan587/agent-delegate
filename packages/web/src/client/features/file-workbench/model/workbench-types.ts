import type {
  AllChangesWorkbenchTab,
  FileTabMode,
  FileWorkbenchTab,
  WorkbenchTab,
} from '../../../shared/lib/diff-adapter.js';
import type { EventEnvelope } from '@agent-delegate/contracts';
import {
  isImageFilePath,
  isMarkdownFilePath,
  toPosixSlashes,
} from '../../../shared/lib/path-linkifier.js';

export type { AllChangesWorkbenchTab, FileTabMode, FileWorkbenchTab, WorkbenchTab };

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
export const MIN_EXPLORER_WIDTH = 190;
export const MAX_EXPLORER_WIDTH = 400;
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

export function writeExplorerOpenPreference(open: boolean): void {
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

export function makeFileTabId(normalizedPath: string, scope?: FileTabIdentityScope): string {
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

export function toInitialWorkbenchSnapshot(): WorkbenchStoreSnapshot {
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

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
