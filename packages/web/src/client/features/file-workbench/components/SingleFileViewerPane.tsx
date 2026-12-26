import type { DiffFileEntry, FileContentFileResponse } from '@agent-delegate/contracts';
import { AlertTriangle, Check, Copy, RotateCcw } from 'lucide-react';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type ExternalEditorId,
  isTauriDesktop,
  openExternalEditor,
  revealInFileExplorer,
} from '../../../shared/api/desktop-bridge.js';
import {
  adaptPlanDiffToScopedDiff,
  isValidPlanDiffPayload,
  isValidScopedDiffPayload,
} from '../../../shared/lib/diff-adapter.js';
import { getScrollBehavior } from '../../../shared/lib/motion.js';
import {
  isImageFilePath,
  isMarkdownFilePath,
  toPosixSlashes,
} from '../../../shared/lib/path-linkifier.js';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  renderTokensForLine,
  tokenizeCodeBlock,
} from '../../../shared/lib/syntax-highlight.js';
import { getSharedApiClient, useAppStore } from '../../../shared/state/app-store.js';
import { Button } from '../../../shared/ui/index.js';
import { MarkdownView } from '../../../shared/ui/MarkdownView.js';
import { WorkspaceMarkdownImage } from '../../../shared/ui/WorkspaceMarkdownImage.js';
import { DiffFileBlock } from '../../diff-review/index.js';
import { type FileTabMode, useWorkbenchStore } from '../model.js';
import {
  copyTextToClipboard,
  formatBytes,
  normalizePath,
  renderWorkspaceMarkdownImage,
} from './file-viewer-helpers.js';
import {
  SingleFileBanners,
  type SingleFileFallbackDiff,
  type SingleFilePaneProps,
  SingleFileToolbar,
} from './SingleFileToolbar.js';

export function SingleFileViewerPane({
  tab,
  workspace,
  channelId,
  vocab,
  diffEntry,
  activeDiffScope,
  loadingDiff,
  diffViewMode,
  pendingMarkKey,
  readOnlyDiffActions = false,
  canWriteWorkspaceDiff = true,
  hasActivePlan = false,
  knownFiles,
  knownTopLevelDirs,
  onChangeDiffViewMode,
  onOpenAllChanges,
  onReturnToPlanReview,
  onRevertFile,
  onUndoFile,
  onRevertHunk,
  onUndoHunk,
  onOpenFilePath,
  onNotify,
}: SingleFilePaneProps): ReactElement {
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const refreshNonce = useWorkbenchStore((s) => s.refreshNonce);
  const setTabMode = useWorkbenchStore((s) => s.setTabMode);
  const handleDirectoryTarget = useWorkbenchStore((s) => s.handleDirectoryTarget);

  const [fileData, setFileData] = useState<FileContentFileResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fallbackDiff, setFallbackDiff] = useState<SingleFileFallbackDiff | null>(null);
  const [resolvedFallbackKey, setResolvedFallbackKey] = useState<string | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [openMenuOpen, setOpenMenuOpen] = useState(false);
  const [copiedFull, setCopiedFull] = useState(false);

  useEffect(() => {
    if (diffPaneCollapsed) {
      setViewMenuOpen(false);
      setOpenMenuOpen(false);
    }
  }, [diffPaneCollapsed]);

  useEffect(() => {
    setViewMenuOpen(false);
    setOpenMenuOpen(false);
  }, [workspace.id, channelId, tab.id]);

  const shaRef = useRef<string | null>(null);
  const fetchSeqRef = useRef(0);
  const fallbackFetchSeqRef = useRef(0);
  const tabModeRef = useRef(tab.mode);
  tabModeRef.current = tab.mode;
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lineRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const diffBlockRef = useRef<HTMLDivElement | null>(null);
  const lastRefreshNonceRef = useRef(refreshNonce);
  const isTauriEnv = isTauriDesktop();
  const isMd = isMarkdownFilePath(tab.path);
  const isImg = isImageFilePath(tab.path) || (fileData?.mimeType?.startsWith('image/') ?? false);
  const normTabPath = useMemo(() => normalizePath(tab.path), [tab.path]);
  const canTryFallback =
    workspace.kind !== 'virtual' &&
    (tab.runId !== undefined || tab.subtaskId !== undefined || activeDiffScope !== 'last_turn');
  const fallbackLookupKey =
    tab.mode === 'diff' && diffEntry === undefined && !loadingDiff && canTryFallback
      ? `${workspace.id}:${channelId ?? ''}:${tab.id}:${tab.runId ?? ''}:${tab.subtaskId ?? ''}:${activeDiffScope}:${refreshNonce}`
      : null;
  const isFallbackPending =
    fallbackLookupKey !== null && resolvedFallbackKey !== fallbackLookupKey;

  useEffect(() => {
    if (diffEntry !== undefined) {
      setFallbackDiff(null);
      setResolvedFallbackKey(null);
      return;
    }
    if (fallbackLookupKey === null) {
      return;
    }
    let cancelled = false;
    const seq = ++fallbackFetchSeqRef.current;
    const api = getSharedApiClient();

    void (async () => {
      let found: SingleFileFallbackDiff | null = null;

      if (tab.runId !== undefined) {
        try {
          const turnDiff = await api.getWorkspaceDiff(workspace.id, {
            scope: 'last_turn',
            ...(channelId !== null ? { channelId } : {}),
            runId: tab.runId,
            statOnly: false,
          });
          if (isValidScopedDiffPayload(turnDiff)) {
            const matched = turnDiff.files.find((f) => normalizePath(f.filePath) === normTabPath);
            if (matched !== undefined) {
              found = { entry: matched, source: 'turn_run', scopeLabel: turnDiff.scopeLabel };
            }
          }
        } catch {
          // Best-effort historical turn lookup
        }
      }

      if (found === null && tab.subtaskId !== undefined) {
        try {
          const subtaskPlanDiff = await api.getSubtaskDiff(tab.subtaskId, { statOnly: false });
          if (isValidPlanDiffPayload(subtaskPlanDiff)) {
            const adapted = adaptPlanDiffToScopedDiff(
              workspace.id,
              workspace.kind,
              'all_plan',
              subtaskPlanDiff,
              {
                scopeLabel: `子任务 · ${tab.subtaskId}`,
                targetBranch: workspace.defaultBranch ?? 'main',
              },
            );
            const matched = adapted.files.find((f) => normalizePath(f.filePath) === normTabPath);
            if (matched !== undefined) {
              found = { entry: matched, source: 'subtask', scopeLabel: adapted.scopeLabel };
            }
          }
        } catch {
          // Best-effort subtask diff lookup
        }
      }

      if (found === null && activeDiffScope !== 'last_turn') {
        try {
          const lastTurnDiff = await api.getWorkspaceDiff(workspace.id, {
            scope: 'last_turn',
            ...(channelId !== null ? { channelId } : {}),
            statOnly: false,
          });
          if (isValidScopedDiffPayload(lastTurnDiff)) {
            const matched = lastTurnDiff.files.find(
              (f) => normalizePath(f.filePath) === normTabPath,
            );
            if (matched !== undefined) {
              found = {
                entry: matched,
                source: 'last_turn',
                scopeLabel: lastTurnDiff.scopeLabel,
              };
            }
          }
        } catch {
          // Best-effort last_turn lookup
        }
      }

      if (!cancelled && fallbackFetchSeqRef.current === seq) {
        setFallbackDiff(found);
        setResolvedFallbackKey(fallbackLookupKey);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    diffEntry,
    fallbackLookupKey,
    workspace.id,
    workspace.kind,
    workspace.defaultBranch,
    channelId,
    tab.runId,
    tab.subtaskId,
    activeDiffScope,
    normTabPath,
  ]);

  const effectiveDiffEntry: DiffFileEntry | undefined = diffEntry ?? fallbackDiff?.entry;
  const isUsingFallbackDiff = diffEntry === undefined && fallbackDiff !== null;
  const effectiveReadOnlyDiffActions = readOnlyDiffActions || isUsingFallbackDiff;
  const effectiveCanWriteWorkspaceDiff = canWriteWorkspaceDiff && !isUsingFallbackDiff;

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const fetchFileContent = useCallback(
    async (silent: boolean): Promise<void> => {
      const seq = ++fetchSeqRef.current;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await getSharedApiClient().getWorkspaceFileContent(workspace.id, {
          ...(channelId !== null ? { channelId } : {}),
          ...(tab.subtaskId !== undefined ? { subtaskId: tab.subtaskId } : {}),
          ...(tab.runId !== undefined ? { runId: tab.runId } : {}),
          path: tab.path,
        });
        if (fetchSeqRef.current !== seq) {
          return;
        }
        if (res.kind === 'directory') {
          if (channelId !== null) {
            handleDirectoryTarget(channelId, res.relativePath ?? tab.path, tab.id);
          }
          return;
        }
        if (silent && res.diskSha256 !== null && res.diskSha256 === shaRef.current) {
          return;
        }
        shaRef.current = res.diskSha256;
        setFileData(res);
        setError(null);
        if (res.isDeleted && tabModeRef.current !== 'diff' && channelId !== null) {
          setTabMode(channelId, tab.id, 'diff');
        }
      } catch (err) {
        if (fetchSeqRef.current !== seq) {
          return;
        }
        if (!silent) {
          setError(err instanceof Error ? err.message : '无法读取文件内容。');
        }
      } finally {
        if (!silent && fetchSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [
      workspace.id,
      channelId,
      tab.path,
      tab.id,
      tab.subtaskId,
      tab.runId,
      handleDirectoryTarget,
      setTabMode,
    ],
  );

  useEffect(() => {
    shaRef.current = null;
    setFileData(null);
    setViewMenuOpen(false);
    setOpenMenuOpen(false);
    void fetchFileContent(false);
  }, [fetchFileContent]);

  useEffect(() => {
    if (refreshNonce === lastRefreshNonceRef.current) {
      return;
    }
    lastRefreshNonceRef.current = refreshNonce;
    if (refreshNonce === 0) {
      return;
    }
    void fetchFileContent(true);
  }, [refreshNonce, fetchFileContent]);

  useEffect(() => {
    if (tab.mode !== 'source' || tab.lineStart === undefined || fileData === null) {
      return;
    }
    const rowEl = lineRefs.current.get(tab.lineStart);
    if (rowEl !== undefined && typeof rowEl.scrollIntoView === 'function') {
      rowEl.scrollIntoView({ behavior: getScrollBehavior(), block: 'center' });
    }
  }, [tab.mode, tab.lineStart, tab.lineEnd, fileData]);

  useEffect(() => {
    if (tab.mode !== 'diff' || effectiveDiffEntry === undefined) {
      return;
    }
    const el = diffBlockRef.current;
    if (el !== null && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [tab.mode, tab.path, effectiveDiffEntry]);

  const breadcrumbSegments = useMemo(() => {
    const clean = toPosixSlashes(fileData?.displayPath ?? tab.displayPath);
    const parts = clean.split('/').filter((s) => s.length > 0);
    if (tab.isExternal || fileData?.isExternal) {
      return parts;
    }
    return [workspace.name, ...parts];
  }, [fileData?.displayPath, fileData?.isExternal, tab.displayPath, tab.isExternal, workspace.name]);

  const resolvedDiskPath = useMemo(() => {
    if (fileData?.resolvedPath) {
      return fileData.resolvedPath;
    }
    if (tab.isExternal) {
      return tab.path;
    }
    if (workspace.repoPath) {
      return `${toPosixSlashes(workspace.repoPath).replace(/\/+$/, '')}/${tab.path}`;
    }
    return tab.path;
  }, [fileData?.resolvedPath, tab.isExternal, tab.path, workspace.repoPath]);

  const hasDiff = effectiveDiffEntry !== undefined;
  const isDeleted = fileData?.isDeleted === true || effectiveDiffEntry?.status === 'deleted';
  const defaultContentMode: FileTabMode = isMd ? 'rendered' : isImg ? 'image' : 'source';

  async function handleCopyFullContent(): Promise<void> {
    if (!fileData?.content) {
      return;
    }
    const ok = await copyTextToClipboard(fileData.content);
    if (ok) {
      setCopiedFull(true);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedFull(false);
      }, 1800);
    } else {
      onNotify('warning', '复制失败', '当前环境不支持剪贴板写入。');
    }
  }

  async function handleOpenInEditor(editor: ExternalEditorId): Promise<void> {
    setOpenMenuOpen(false);
    if (!isTauriEnv) {
      onNotify('warning', '仅桌面客户端可用', '浏览器模式不支持直接唤起本地编辑器。');
      return;
    }
    try {
      await openExternalEditor(editor, resolvedDiskPath, {
        ...(tab.lineStart !== undefined ? { line: tab.lineStart } : {}),
        ...(tab.column !== undefined ? { column: tab.column } : {}),
      });
      onNotify('info', '已唤起外部编辑器', `正在用 ${editor} 打开 ${tab.displayPath}`);
    } catch (err) {
      const msg =
        typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
      if (msg.startsWith('TARGET_NOT_FOUND:')) {
        onNotify('warning', '目标文件不存在', '目标文件不存在或已被移动，请刷新工作台后重试。');
      } else {
        onNotify(
          'warning',
          '唤起编辑器失败',
          msg.length > 0 ? msg : '请确认对应编辑器已安装并在 PATH 中。',
        );
      }
    }
  }

  async function handleRevealInOsExplorer(): Promise<void> {
    setOpenMenuOpen(false);
    if (!isTauriEnv) {
      onNotify('warning', '仅桌面客户端可用', '浏览器模式不支持打开系统文件资源管理器。');
      return;
    }
    try {
      await revealInFileExplorer(resolvedDiskPath);
    } catch (err) {
      const msg =
        typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
      onNotify(
        'warning',
        '定位文件失败',
        msg.length > 0 ? msg : '无法在系统文件资源管理器中定位该文件。',
      );
    }
  }

  async function handleCopyPath(absolute: boolean): Promise<void> {
    setOpenMenuOpen(false);
    const val = absolute ? resolvedDiskPath : (fileData?.relativePath ?? tab.path);
    const ok = await copyTextToClipboard(val);
    onNotify(
      ok ? 'success' : 'warning',
      ok ? '已复制路径' : '复制失败',
      ok ? val : '当前环境不支持剪贴板写入。',
    );
  }

  const sourceLines = useMemo(() => {
    if (fileData?.content === null || fileData?.content === undefined) {
      return [];
    }
    return fileData.content.replace(/\r\n/g, '\n').split('\n');
  }, [fileData?.content]);

  const highlightEnabled = sourceLines.length <= MAX_HIGHLIGHT_TOTAL_LINES;
  const sourceTokens = useMemo(
    () => (highlightEnabled ? tokenizeCodeBlock(sourceLines, tab.path) : []),
    [highlightEnabled, sourceLines, tab.path],
  );

  return (
    <div className="wb-file-pane">
      <SingleFileToolbar
        tab={tab}
        fileData={fileData}
        breadcrumbSegments={breadcrumbSegments}
        channelId={channelId}
        vocab={vocab}
        diffViewMode={diffViewMode}
        hasDiff={hasDiff}
        isMd={isMd}
        isDeleted={isDeleted}
        defaultContentMode={defaultContentMode}
        isTauriEnv={isTauriEnv}
        viewMenuOpen={viewMenuOpen}
        openMenuOpen={openMenuOpen}
        setViewMenuOpen={setViewMenuOpen}
        setOpenMenuOpen={setOpenMenuOpen}
        setTabMode={setTabMode}
        onChangeDiffViewMode={onChangeDiffViewMode}
        onRefetch={() => void fetchFileContent(false)}
        onOpenInEditor={(ed) => void handleOpenInEditor(ed)}
        onRevealInOsExplorer={() => void handleRevealInOsExplorer()}
        onCopyPath={(abs) => void handleCopyPath(abs)}
      />

      <SingleFileBanners
        tab={tab}
        fileData={fileData}
        isUsingFallbackDiff={isUsingFallbackDiff}
        fallbackSource={fallbackDiff?.source ?? null}
        readOnlyDiffActions={readOnlyDiffActions}
        hasActivePlan={hasActivePlan}
        isDeleted={isDeleted}
        formatBytesFn={formatBytes}
        onOpenAllChanges={onOpenAllChanges}
        onReturnToPlanReview={onReturnToPlanReview}
      />

      <div className="wb-canvas-wrap">
        {(tab.mode === 'rendered' || tab.mode === 'source') &&
        fileData?.content !== null &&
        fileData?.content !== undefined ? (
          <button
            type="button"
            className="wb-floating-copy-btn"
            title={copiedFull ? '已复制全文' : '复制全文'}
            aria-label={copiedFull ? '已复制全文' : '复制全文'}
            onClick={() => void handleCopyFullContent()}
          >
            {copiedFull ? (
              <Check size={14} strokeWidth={1.8} />
            ) : (
              <Copy size={14} strokeWidth={1.6} />
            )}
            {copiedFull ? <span>已复制</span> : null}
          </button>
        ) : null}

        <div className="wb-canvas-scroll scroller-xy">
          {tab.mode === 'diff' ? (
            effectiveDiffEntry !== undefined ? (
              <DiffFileBlock
                entry={effectiveDiffEntry}
                vocab={vocab}
                viewMode={diffViewMode}
                isFocused={true}
                pendingKey={pendingMarkKey}
                readOnlyActions={effectiveReadOnlyDiffActions}
                canWriteWorkspaceDiff={effectiveCanWriteWorkspaceDiff}
                blockRef={(el) => {
                  diffBlockRef.current = el;
                }}
                onRevertFile={onRevertFile}
                onUndoFile={onUndoFile}
                onRevertHunk={onRevertHunk}
                onUndoHunk={onUndoHunk}
              />
            ) : loadingDiff || isFallbackPending ? (
              <div className="wb-empty-canvas muted">正在加载代码差异…</div>
            ) : (
              <div className="wb-empty-canvas">
                <p className="muted">
                  {tab.runId !== undefined
                    ? '该文件当前无未提交的代码差异，且未找到对应回合的可对比快照。'
                    : '该文件当前无未提交的代码差异。'}
                </p>
                {!isDeleted ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      if (channelId !== null) {
                        setTabMode(channelId, tab.id, defaultContentMode);
                      }
                    }}
                  >
                    <span>切换至文件内容视图</span>
                  </Button>
                ) : null}
              </div>
            )
          ) : loading && fileData === null ? (
            <div className="wb-empty-canvas muted">正在加载文件…</div>
          ) : error !== null ? (
            <div className="wb-empty-canvas">
              <div className="form-error" role="alert">
                <AlertTriangle size={14} strokeWidth={1.6} />
                <span>{error}</span>
              </div>
              <Button size="sm" variant="ghost" onClick={() => void fetchFileContent(false)}>
                <RotateCcw size={13} />
                <span>重试</span>
              </Button>
            </div>
          ) : tab.mode === 'image' || (fileData?.isBinary && isImg) ? (
            <div className="wb-image-stage">
              <WorkspaceMarkdownImage
                workspaceId={workspace.id}
                channelId={channelId}
                subtaskId={tab.subtaskId}
                runId={tab.runId}
                filePath={tab.path}
                alt={tab.displayPath}
              />
              {fileData !== null ? (
                <div className="wb-image-meta mono muted text-xs">
                  {fileData.mimeType} · {formatBytes(fileData.sizeBytes)}
                </div>
              ) : null}
            </div>
          ) : fileData?.isBinary ? (
            <div className="wb-empty-canvas">
              <p className="font-semibold">二进制文件无法直接以文本预览</p>
              <p className="muted mono text-xs">
                {fileData.mimeType} · {formatBytes(fileData.sizeBytes)}
              </p>
            </div>
          ) : tab.mode === 'rendered' && isMd ? (
            <article className="wb-markdown-article">
              <MarkdownView
                content={fileData?.content ?? ''}
                baseFilePath={tab.path}
                workspaceId={workspace.id}
                channelId={channelId}
                subtaskId={tab.subtaskId}
                runId={tab.runId}
                knownFiles={knownFiles}
                knownTopLevelDirs={knownTopLevelDirs}
                renderImage={renderWorkspaceMarkdownImage}
                onOpenFilePath={(raw) => onOpenFilePath(raw, 'markdown_link')}
              />
            </article>
          ) : (
            <div className="wb-source-view" role="region" aria-label={`源代码 ${tab.displayPath}`}>
              <table className="wb-source-table">
                <tbody>
                  {sourceLines.map((line, idx) => {
                    const lineNo = idx + 1;
                    const isHighlighted =
                      tab.lineStart !== undefined &&
                      lineNo >= tab.lineStart &&
                      lineNo <= (tab.lineEnd ?? tab.lineStart);
                    return (
                      <tr
                        key={lineNo}
                        ref={(el) => {
                          if (el !== null) {
                            lineRefs.current.set(lineNo, el);
                          } else {
                            lineRefs.current.delete(lineNo);
                          }
                        }}
                        data-line-number={lineNo}
                        className={`wb-source-line${isHighlighted ? ' is-highlighted' : ''}`}
                      >
                        <td className="wb-source-ln mono">{lineNo}</td>
                        <td className="wb-source-code mono">
                          {highlightEnabled
                            ? renderTokensForLine(sourceTokens[idx], line, `sl-${lineNo}`)
                            : line}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
