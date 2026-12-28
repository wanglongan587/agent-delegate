import type { ExecutionPlan, Workspace } from '@agent-delegate/contracts';
import {
  ChevronLeft,
  FileCode,
  FileDiff,
  FileText,
  Layers,
  Maximize2,
  PanelRight,
  Plus,
  X,
} from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import type { EvidenceTabId } from '../features/file-workbench/index.js';
import { QuickFilePickerPopover } from '../features/file-workbench/index.js';
import { isMarkdownFilePath } from '../shared/lib/path-linkifier.js';
import { planStatusWord } from '../shared/lib/status-dict.js';
import { isNarrowViewportNow, restoreFocusToVisibleTarget } from '../shared/lib/viewport-focus.js';
import { useAppStore } from '../shared/state/app-store.js';
import { Popover } from '../shared/ui/Popover.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useWorkbenchStore, type WorkbenchTab } from '../features/file-workbench/model.js';

interface RightWorkbenchHeaderAndTopbarProps {
  readonly workbenchMaximized: boolean;
  readonly activePlan: ExecutionPlan | null;
  readonly selectedWorkspace: Workspace | null;
  readonly paneTitle: string;
  readonly isPlanReviewMode: boolean;
  readonly planReviewTotals: { readonly all: number; readonly pending: number } | null;
  readonly activeEvidenceTab: EvidenceTabId;
  readonly hasChannelPlan: boolean;
  readonly effectivePlanId: string | null;
  readonly effectiveChannelId: string | null;
  readonly channelKey: string;
  readonly selectedChannelId: string | null;
  readonly hideChangesSingleTopbar: boolean;
  readonly visibleSubTabs: readonly WorkbenchTab[];
  readonly activeTab: WorkbenchTab | null;
  readonly activeTabBtnRef: RefObject<HTMLButtonElement | null>;
  readonly scopeTabLabel: string;
  readonly scopeTabTitle: string;
  readonly disambiguatedTabLabels: ReadonlyMap<string, string>;
  readonly quickOpenPopoverOpen: boolean;
  readonly recentFiles: readonly string[];
  readonly effectiveRoot: string | null;
  readonly explorerOpen: boolean;
  readonly workingTreeFilesCount: number;
  readonly onSelectEvidenceTab: (nextTab: EvidenceTabId) => void;
  readonly onCollapseWorkbench: () => void;
}

export function RightWorkbenchHeaderAndTopbar({
  workbenchMaximized,
  activePlan,
  selectedWorkspace,
  paneTitle,
  isPlanReviewMode,
  planReviewTotals,
  activeEvidenceTab,
  hasChannelPlan,
  effectivePlanId,
  effectiveChannelId,
  channelKey,
  selectedChannelId,
  hideChangesSingleTopbar,
  visibleSubTabs,
  activeTab,
  activeTabBtnRef,
  scopeTabLabel,
  scopeTabTitle,
  disambiguatedTabLabels,
  quickOpenPopoverOpen,
  recentFiles,
  effectiveRoot,
  explorerOpen,
  workingTreeFilesCount,
  onSelectEvidenceTab,
  onCollapseWorkbench,
}: RightWorkbenchHeaderAndTopbarProps): ReactElement {
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setWorkbenchMaximized = useWorkbenchStore((s) => s.setWorkbenchMaximized);
  const setQuickOpenPopoverOpen = useWorkbenchStore((s) => s.setQuickOpenPopoverOpen);
  const setExplorerOpen = useWorkbenchStore((s) => s.setExplorerOpen);
  const activateTab = useWorkbenchStore((s) => s.activateTab);
  const pinTab = useWorkbenchStore((s) => s.pinTab);
  const closeTab = useWorkbenchStore((s) => s.closeTab);
  const openFileTab = useWorkbenchStore((s) => s.openFileTab);

  const selectedWorkspaceId = selectedWorkspace?.id ?? null;

  function exitMaximized(): void {
    if (useReviewStore.getState().open) {
      useReviewStore.getState().closeReview();
    } else {
      setWorkbenchMaximized(false);
    }
    if (isNarrowViewportNow()) {
      setDiffPaneCollapsed(true, { explicit: false });
      useAppStore.getState().setSplitActivePane('stream');
    }
    restoreFocusToVisibleTarget(
      null,
      '#center-pane textarea, #center-header #btn-toggle-sidebar, #btn-sidebar-search',
    );
  }

  return (
    <>
      <div className={workbenchMaximized ? 'v6-ev-full-head' : 'v6-ev-head'}>
        {workbenchMaximized ? (
          <>
            <strong className="truncate">
              {activePlan?.title ?? selectedWorkspace?.name ?? paneTitle}
            </strong>
            {activePlan !== null ? (
              <span
                className={`chip${
                  activePlan.status === 'ready_to_merge'
                    ? ' chip--attend'
                    : activePlan.status === 'merged'
                      ? ' chip--add'
                      : ''
                }`}
              >
                {planStatusWord(activePlan.status)}
              </span>
            ) : null}
            <span className="v6-ev-head-spacer" />
            {isPlanReviewMode && planReviewTotals !== null ? (
              <span className="v6-ev-full-progress muted">
                <span>
                  全计划已审 {planReviewTotals.all - planReviewTotals.pending} /{' '}
                  {planReviewTotals.all}
                </span>
                <progress
                  aria-label="审阅进度"
                  value={planReviewTotals.all - planReviewTotals.pending}
                  max={Math.max(1, planReviewTotals.all)}
                />
              </span>
            ) : null}
          </>
        ) : (
          <>
            <div className="v6-ev-tabs" role="tablist" aria-label="证据台视图">
              {(
                [
                  ['plan', '计划'],
                  ['changes', '变更'],
                  ['files', '文件'],
                  ['terminal', '终端'],
                  ['artifacts', '产物'],
                ] as const
              ).map(([tabId, label], tabIndex, allTabs) => (
                <button
                  key={tabId}
                  type="button"
                  role="tab"
                  className="v6-ev-tab"
                  aria-selected={activeEvidenceTab === tabId}
                  tabIndex={activeEvidenceTab === tabId ? 0 : -1}
                  data-ev-tab={tabId}
                  onClick={() => onSelectEvidenceTab(tabId)}
                  onKeyDown={(ev: ReactKeyboardEvent<HTMLButtonElement>) => {
                    let nextIdx: number | null = null;
                    if (ev.key === 'ArrowRight') nextIdx = (tabIndex + 1) % allTabs.length;
                    else if (ev.key === 'ArrowLeft')
                      nextIdx = (tabIndex - 1 + allTabs.length) % allTabs.length;
                    else if (ev.key === 'Home') nextIdx = 0;
                    else if (ev.key === 'End') nextIdx = allTabs.length - 1;
                    if (nextIdx === null) return;
                    ev.preventDefault();
                    const nextTab = allTabs[nextIdx]![0];
                    onSelectEvidenceTab(nextTab);
                    const tablist = ev.currentTarget.closest('[role="tablist"]');
                    tablist
                      ?.querySelector<HTMLButtonElement>(`[data-ev-tab="${nextTab}"]`)
                      ?.focus();
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="v6-ev-head-spacer" />
          </>
        )}
        <button
          id="btn-wb-maximize"
          type="button"
          className={
            workbenchMaximized ? 'btn btn--sm v6-ev-back-btn' : 'wb-icon-btn v6-ev-max-quiet'
          }
          title={workbenchMaximized ? '返回对话 (Esc)' : '全宽审阅'}
          aria-label={workbenchMaximized ? '返回对话' : '最大化查看器'}
          aria-pressed={workbenchMaximized}
          onClick={() => {
            if (workbenchMaximized) {
              exitMaximized();
            } else if (hasChannelPlan && effectivePlanId !== null && selectedWorkspaceId !== null) {
              void useReviewStore
                .getState()
                .openReview(effectivePlanId, selectedWorkspaceId, effectiveChannelId, {
                  maximize: true,
                });
            } else {
              setDiffPaneCollapsed(false, { explicit: false });
              if (isNarrowViewportNow()) {
                useAppStore.getState().setSplitActivePane('diff');
              }
              setWorkbenchMaximized(true);
            }
          }}
        >
          {workbenchMaximized ? (
            <>
              <ChevronLeft size={14} strokeWidth={1.7} aria-hidden="true" />
              <span>返回对话</span>
            </>
          ) : (
            <Maximize2 size={14} strokeWidth={1.6} />
          )}
        </button>
        <button
          id="btn-wb-close"
          type="button"
          className={workbenchMaximized ? 'btn btn--sm btn--ghost v6-ev-esc-btn' : 'wb-icon-btn'}
          title={workbenchMaximized ? '退出全宽审阅 (Esc)' : '收起证据台'}
          aria-label={workbenchMaximized ? '退出全宽审阅' : '收起代码变更面板'}
          onClick={() => {
            if (workbenchMaximized) {
              exitMaximized();
            } else {
              onCollapseWorkbench();
            }
          }}
        >
          {workbenchMaximized ? 'Esc' : <X size={14} strokeWidth={1.6} />}
        </button>
      </div>

      {!workbenchMaximized && (activeEvidenceTab === 'changes' || activeEvidenceTab === 'files') ? (
        <div
          className={`wb-topbar wb-topbar--files${
            activeEvidenceTab === 'changes'
              ? hideChangesSingleTopbar
                ? ' wb-topbar--changes wb-topbar--changes-single'
                : ' wb-topbar--changes'
              : ''
          }`}
        >
          <div className="wb-tabs-strip">
            <div className="wb-tablist" role="tablist" aria-label="已打开的工作台标签">
              {visibleSubTabs.map((tab, tabIdx) => {
                const isSelected = activeTab?.id === tab.id;
                const isPreview = tab.kind === 'file' && !tab.pinned;
                const label =
                  tab.kind === 'all_changes'
                    ? scopeTabLabel
                    : (disambiguatedTabLabels.get(tab.id) ?? tab.displayPath);
                const tooltip = tab.kind === 'all_changes' ? scopeTabTitle : tab.displayPath;
                return (
                  <div
                    key={tab.id}
                    className={`wb-tab-shell${isSelected ? ' is-selected' : ''}${isPreview ? ' is-preview' : ''}`}
                  >
                    <button
                      ref={isSelected ? activeTabBtnRef : null}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      tabIndex={isSelected ? 0 : -1}
                      className="wb-tab-btn"
                      title={tooltip}
                      data-tab-id={tab.id}
                      data-tab-path={tab.kind === 'file' ? tab.path : undefined}
                      onClick={() => activateTab(channelKey, tab.id)}
                      onKeyDown={(ev: ReactKeyboardEvent<HTMLButtonElement>) => {
                        if (visibleSubTabs.length === 0) return;
                        let nextIdx: number | null = null;
                        if (ev.key === 'ArrowRight') nextIdx = (tabIdx + 1) % visibleSubTabs.length;
                        else if (ev.key === 'ArrowLeft')
                          nextIdx = (tabIdx - 1 + visibleSubTabs.length) % visibleSubTabs.length;
                        else if (ev.key === 'Home') nextIdx = 0;
                        else if (ev.key === 'End') nextIdx = visibleSubTabs.length - 1;
                        if (nextIdx === null) return;
                        ev.preventDefault();
                        const nextTab = visibleSubTabs[nextIdx]!;
                        activateTab(channelKey, nextTab.id);
                        const tablist = ev.currentTarget.closest('[role="tablist"]');
                        const buttons =
                          tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                        buttons?.[nextIdx]?.focus();
                      }}
                      onDoubleClick={() => {
                        if (tab.kind === 'file' && !tab.pinned) {
                          pinTab(channelKey, tab.id);
                        }
                      }}
                      onAuxClick={(ev: ReactMouseEvent<HTMLButtonElement>) => {
                        if (ev.button === 1) {
                          ev.preventDefault();
                          closeTab(channelKey, tab.id);
                        }
                      }}
                    >
                      {tab.kind === 'all_changes' ? (
                        <Layers
                          size={13}
                          strokeWidth={1.6}
                          className="shrink-0"
                          aria-hidden="true"
                        />
                      ) : tab.mode === 'diff' ? (
                        <FileDiff
                          size={13}
                          strokeWidth={1.6}
                          className="shrink-0"
                          aria-hidden="true"
                        />
                      ) : isMarkdownFilePath(tab.path) ? (
                        <FileText
                          size={13}
                          strokeWidth={1.6}
                          className="shrink-0"
                          aria-hidden="true"
                        />
                      ) : (
                        <FileCode
                          size={13}
                          strokeWidth={1.6}
                          className="shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <span className="wb-tab-label">{label}</span>
                    </button>
                    <button
                      type="button"
                      className="wb-tab-close"
                      aria-label={`关闭标签 ${label}`}
                      title="关闭标签"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        closeTab(channelKey, tab.id);
                      }}
                    >
                      <X size={12} strokeWidth={1.6} />
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="wb-quick-open-anchor">
              <Popover
                open={quickOpenPopoverOpen}
                align="end"
                side="bottom"
                width={380}
                className="quick-open-popover-portal"
                onOpenChange={(open) => setQuickOpenPopoverOpen(open)}
                trigger={
                  <button
                    id="btn-wb-quick-open"
                    type="button"
                    className={`wb-icon-btn${quickOpenPopoverOpen ? ' is-active' : ''}`}
                    title="快速打开文件"
                    aria-label="快速打开文件"
                    aria-expanded={quickOpenPopoverOpen}
                    onClick={() => setQuickOpenPopoverOpen(!quickOpenPopoverOpen)}
                  >
                    <Plus size={14} strokeWidth={1.7} />
                  </button>
                }
              >
                <QuickFilePickerPopover
                  workspaceId={selectedWorkspaceId}
                  channelId={selectedChannelId}
                  workspaceKind={selectedWorkspace?.kind ?? null}
                  recentFiles={recentFiles}
                  onSelectFile={(filePath) => {
                    openFileTab({
                      channelId: channelKey,
                      workspaceId: selectedWorkspaceId ?? undefined,
                      path: filePath,
                      intent: 'content',
                      source: 'quick_open',
                      pin: true,
                      effectiveRoot,
                    });
                  }}
                  onClose={() => {
                    setQuickOpenPopoverOpen(false);
                    globalThis.document.getElementById('btn-wb-quick-open')?.focus();
                  }}
                />
              </Popover>
            </div>
          </div>

          <div className="wb-window-controls">
            <button
              id="btn-wb-toggle-explorer"
              type="button"
              className={`wb-explorer-toggle-btn${explorerOpen ? ' is-active' : ''}`}
              title={explorerOpen ? '收起文件树侧栏' : '按需展开文件树侧栏'}
              aria-label={explorerOpen ? '收起文件树侧栏' : '展开文件树侧栏'}
              aria-pressed={explorerOpen}
              onClick={() => setExplorerOpen(!explorerOpen)}
            >
              <PanelRight size={14} strokeWidth={1.6} />
              {workingTreeFilesCount > 0 ? (
                <span className="wb-explorer-count mono">{workingTreeFilesCount}</span>
              ) : null}
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
