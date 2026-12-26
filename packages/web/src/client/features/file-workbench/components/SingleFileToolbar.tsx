import type {
  DiffFileEntry,
  DiffScope,
  FileContentFileResponse,
  Workspace,
} from '@agent-delegate/contracts';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  FileCode,
  FileDiff,
  FolderOpen,
  RefreshCw,
} from 'lucide-react';
import type { ReactElement } from 'react';
import type { ExternalEditorId } from '../../../shared/api/desktop-bridge.js';
import type { WorkspaceVocab } from '../../../shared/lib/vocab.js';
import type { DiffViewMode } from '../../../shared/state/types.js';
import { Popover } from '../../../shared/ui/index.js';
import type { FileTabMode, FileWorkbenchTab } from '../model.js';

interface SingleFileToolbarProps {
  readonly tab: FileWorkbenchTab;
  readonly fileData: FileContentFileResponse | null;
  readonly breadcrumbSegments: readonly string[];
  readonly channelId: string | null;
  readonly vocab: WorkspaceVocab;
  readonly diffViewMode: DiffViewMode;
  readonly hasDiff: boolean;
  readonly isMd: boolean;
  readonly isDeleted: boolean;
  readonly defaultContentMode: FileTabMode;
  readonly isTauriEnv: boolean;
  readonly viewMenuOpen: boolean;
  readonly openMenuOpen: boolean;
  readonly setViewMenuOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  readonly setOpenMenuOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  readonly setTabMode: (channelId: string, tabId: string, mode: FileTabMode) => void;
  readonly onChangeDiffViewMode: (mode: DiffViewMode) => void;
  readonly onRefetch: () => void;
  readonly onOpenInEditor: (editor: ExternalEditorId) => void;
  readonly onRevealInOsExplorer: () => void;
  readonly onCopyPath: (absolute: boolean) => void;
}

export function SingleFileToolbar({
  tab,
  fileData,
  breadcrumbSegments,
  channelId,
  vocab,
  diffViewMode,
  hasDiff,
  isMd,
  isDeleted,
  defaultContentMode,
  isTauriEnv,
  viewMenuOpen,
  openMenuOpen,
  setViewMenuOpen,
  setOpenMenuOpen,
  setTabMode,
  onChangeDiffViewMode,
  onRefetch,
  onOpenInEditor,
  onRevealInOsExplorer,
  onCopyPath,
}: SingleFileToolbarProps): ReactElement {
  return (
    <div className="wb-file-toolbar">
      <div className="wb-breadcrumb" title={fileData?.displayPath ?? tab.displayPath}>
        {tab.isExternal || fileData?.isExternal ? (
          <span className="badge wb-ext-badge">外部只读</span>
        ) : null}
        {breadcrumbSegments.map((seg, idx) => {
          const isLast = idx === breadcrumbSegments.length - 1;
          return (
            <span key={`${seg}-${idx}`} className="wb-crumb-item">
              {idx > 0 ? <span className="wb-crumb-sep">/</span> : null}
              <span className={isLast ? 'wb-crumb-leaf' : 'wb-crumb-dir'}>{seg}</span>
            </span>
          );
        })}
      </div>

      <div className="wb-file-controls">
        {tab.mode === 'diff' ? (
          <div className="segmented" role="group" aria-label="对比视图模式">
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={diffViewMode === 'unified'}
              onClick={() => onChangeDiffViewMode('unified')}
            >
              {vocab.viewUnified}
            </button>
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={diffViewMode === 'split'}
              onClick={() => onChangeDiffViewMode('split')}
            >
              {vocab.viewSplit}
            </button>
          </div>
        ) : hasDiff ? (
          <button
            type="button"
            className="wb-pill-btn wb-pill-btn--accent"
            onClick={() => {
              if (channelId !== null) {
                setTabMode(channelId, tab.id, 'diff');
              }
            }}
          >
            <FileDiff size={13} strokeWidth={1.6} />
            <span>显示更改</span>
          </button>
        ) : null}

        {isMd && !isDeleted ? (
          <Popover
            open={viewMenuOpen}
            align="end"
            side="bottom"
            width={200}
            onOpenChange={(next) => {
              setViewMenuOpen(next);
              if (next) setOpenMenuOpen(false);
            }}
            trigger={
              <button
                type="button"
                className="wb-pill-btn"
                aria-haspopup="menu"
                aria-expanded={viewMenuOpen}
                onClick={() => {
                  setViewMenuOpen((v) => !v);
                  setOpenMenuOpen(false);
                }}
              >
                <span>
                  {tab.mode === 'diff'
                    ? '预览渲染'
                    : tab.mode === 'source'
                      ? '查看渲染'
                      : '查看源代码'}
                </span>
                <ChevronDown size={13} strokeWidth={1.6} />
              </button>
            }
          >
            <div className="wb-dropdown-menu" role="menu" aria-label="视图模式">
              <button
                type="button"
                role="menuitem"
                className="pop-item"
                onClick={() => {
                  setViewMenuOpen(false);
                  if (channelId !== null) setTabMode(channelId, tab.id, 'rendered');
                }}
              >
                <span>渲染视图</span>
                {tab.mode === 'rendered' ? <Check size={13} /> : null}
              </button>
              <button
                type="button"
                role="menuitem"
                className="pop-item"
                onClick={() => {
                  setViewMenuOpen(false);
                  if (channelId !== null) setTabMode(channelId, tab.id, 'source');
                }}
              >
                <span>源代码视图</span>
                {tab.mode === 'source' ? <Check size={13} /> : null}
              </button>
              {hasDiff ? (
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={() => {
                    setViewMenuOpen(false);
                    if (channelId !== null) setTabMode(channelId, tab.id, 'diff');
                  }}
                >
                  <span>更改对比</span>
                  {tab.mode === 'diff' ? <Check size={13} /> : null}
                </button>
              ) : null}
              <hr className="wb-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="pop-item"
                onClick={() => {
                  setViewMenuOpen(false);
                  onRefetch();
                }}
              >
                <span>重新加载文件</span>
                <RefreshCw size={12} />
              </button>
            </div>
          </Popover>
        ) : tab.mode === 'diff' && !isDeleted ? (
          <button
            type="button"
            className="wb-pill-btn"
            onClick={() => {
              if (channelId !== null) {
                setTabMode(channelId, tab.id, defaultContentMode);
              }
            }}
          >
            <FileCode size={13} strokeWidth={1.6} />
            <span>查看文件</span>
          </button>
        ) : null}

        <Popover
          open={openMenuOpen}
          align="end"
          side="bottom"
          width={240}
          onOpenChange={(next) => {
            setOpenMenuOpen(next);
            if (next) setViewMenuOpen(false);
          }}
          trigger={
            <button
              type="button"
              className="wb-pill-btn"
              aria-haspopup="menu"
              aria-expanded={openMenuOpen}
              aria-label="在外部编辑器中打开"
              title="在外部编辑器中打开或复制路径"
              onClick={() => {
                setOpenMenuOpen((v) => !v);
                setViewMenuOpen(false);
              }}
            >
              <ExternalLink size={13} strokeWidth={1.6} />
              <span>打开</span>
              <ChevronDown size={13} strokeWidth={1.6} />
            </button>
          }
        >
          <div className="wb-dropdown-menu" role="menu" aria-label="外部打开菜单">
            {isTauriEnv ? (
              <>
                <div className="pop-section-title">在本地编辑器中打开</div>
                {(
                  [
                    { id: 'agy', label: '在 Antigravity 中打开文件', supportsLineJump: false },
                    { id: 'cursor', label: 'Cursor IDE', supportsLineJump: true },
                    { id: 'code', label: 'Visual Studio Code', supportsLineJump: true },
                  ] as const
                ).map((ed) => (
                  <button
                    key={ed.id}
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => onOpenInEditor(ed.id)}
                  >
                    <span>{ed.label}</span>
                    {ed.supportsLineJump ? (
                      <span className="muted mono text-xs">
                        {tab.lineStart !== undefined ? `跳转 L${tab.lineStart}` : ed.id}
                      </span>
                    ) : (
                      <span className="muted mono text-xs">{ed.id}</span>
                    )}
                  </button>
                ))}
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={onRevealInOsExplorer}
                >
                  <span>在文件资源管理器中定位</span>
                  <FolderOpen size={13} />
                </button>
                <hr className="wb-menu-sep" />
              </>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className="pop-item"
              onClick={() => onCopyPath(false)}
            >
              <span>复制相对路径</span>
              <Copy size={12} />
            </button>
            <button
              type="button"
              role="menuitem"
              className="pop-item"
              onClick={() => onCopyPath(true)}
            >
              <span>复制绝对路径</span>
              <Copy size={12} />
            </button>
          </div>
        </Popover>
      </div>
    </div>
  );
}

interface SingleFileBannersProps {
  readonly tab: FileWorkbenchTab;
  readonly fileData: FileContentFileResponse | null;
  readonly isUsingFallbackDiff: boolean;
  readonly fallbackSource: 'turn_run' | 'last_turn' | 'subtask' | null;
  readonly readOnlyDiffActions: boolean;
  readonly hasActivePlan: boolean;
  readonly isDeleted: boolean;
  readonly formatBytesFn: (bytes: number) => string;
  readonly onOpenAllChanges?: () => void;
  readonly onReturnToPlanReview?: (focusFilePath?: string) => void;
}

export function SingleFileBanners({
  tab,
  fileData,
  isUsingFallbackDiff,
  fallbackSource,
  readOnlyDiffActions,
  hasActivePlan,
  isDeleted,
  formatBytesFn,
  onOpenAllChanges,
  onReturnToPlanReview,
}: SingleFileBannersProps): ReactElement {
  return (
    <>
      {tab.mode === 'diff' && isUsingFallbackDiff && fallbackSource !== null ? (
        <div
          className="wb-inline-banner wb-inline-banner--info wb-inline-banner--between"
          role="status"
        >
          <span>
            {fallbackSource === 'subtask'
              ? '当前展示子任务历史差异（只读）。'
              : '该文件改动已提交或不在当前未提交工作区中，当前展示本轮历史快照差异（只读）。'}
          </span>
          {onOpenAllChanges !== undefined ? (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenAllChanges}>
              查看全部变更
            </button>
          ) : null}
        </div>
      ) : null}

      {tab.mode === 'diff' && readOnlyDiffActions && hasActivePlan ? (
        <div
          className="wb-inline-banner wb-inline-banner--info wb-inline-banner--between"
          role="status"
        >
          <span>当前为单文件只读对比视图；hunk 接受/拒绝与评论请在「计划总计」进行。</span>
          {onReturnToPlanReview !== undefined ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => onReturnToPlanReview(tab.path)}
            >
              返回计划总计
            </button>
          ) : null}
        </div>
      ) : null}

      {fileData?.degraded === true ? (
        <div className="wb-inline-banner wb-inline-banner--info" role="status">
          <span>原隔离工作树已清理，当前展示主工作区文件</span>
        </div>
      ) : null}

      {tab.notice ? (
        <div className="wb-inline-banner wb-inline-banner--info" role="status">
          <span>{tab.notice}</span>
        </div>
      ) : null}

      {isDeleted ? (
        <div className="wb-inline-banner wb-inline-banner--warn" role="status">
          <AlertTriangle size={14} strokeWidth={1.6} />
          <span>该文件已在当前工作区中被删除，以下显示删除差异。</span>
        </div>
      ) : null}

      {fileData?.truncated ? (
        <div className="wb-inline-banner wb-inline-banner--warn" role="status">
          <AlertTriangle size={14} strokeWidth={1.6} />
          <span>
            文件较大（{formatBytesFn(fileData.sizeBytes)}），已安全截断预览前 256 KiB 内容。
          </span>
        </div>
      ) : null}
    </>
  );
}

export type SingleFileFallbackDiff = {
  readonly entry: DiffFileEntry;
  readonly source: 'turn_run' | 'last_turn' | 'subtask';
  readonly scopeLabel: string;
};

export interface SingleFilePaneProps {
  readonly tab: FileWorkbenchTab;
  readonly workspace: Workspace;
  readonly channelId: string | null;
  readonly vocab: WorkspaceVocab;
  readonly diffEntry: DiffFileEntry | undefined;
  readonly activeDiffScope: DiffScope;
  readonly loadingDiff: boolean;
  readonly diffViewMode: DiffViewMode;
  readonly pendingMarkKey: string | null;
  readonly readOnlyDiffActions?: boolean;
  readonly canWriteWorkspaceDiff?: boolean;
  readonly hasActivePlan?: boolean;
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly onChangeDiffViewMode: (mode: DiffViewMode) => void;
  readonly onOpenAllChanges?: () => void;
  readonly onReturnToPlanReview?: (focusFilePath?: string) => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
  readonly onRevertHunk?: (filePath: string, hunkKey: string) => void;
  readonly onUndoHunk?: (filePath: string, hunkKey: string) => void;
  readonly onOpenFilePath: (rawPath: string, source: 'markdown_link') => void;
  readonly onNotify: (
    level: 'info' | 'warning' | 'error' | 'success',
    title: string,
    message: string,
  ) => void;
}
