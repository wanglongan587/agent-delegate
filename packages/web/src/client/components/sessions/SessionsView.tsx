import {
  type IsolationMode,
  MAX_NATIVE_SESSION_EXTRA_ROOTS,
  NATIVE_AGENT_SOURCES,
} from '@agent-delegate/shared';
import {
  FolderCog,
  History,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { useAppStore } from '../../stores/app-store.js';
import {
  type NativeSessionFilterEndReason,
  type NativeSessionFilterSource,
  useNativeSessionStore,
} from '../../stores/native-session-store.js';
import { Button, EmptyState, Modal } from '../ui/index.js';
import { BriefingHandoffDialog } from './BriefingHandoffDialog.js';
import {
  NATIVE_END_REASON_LABELS,
  NATIVE_SOURCE_LABELS,
  SessionDetailPane,
  endReasonDotClass,
} from './SessionDetailPane.js';

export function SessionsView(): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const authStatus = useAppStore((s) => s.authStatus);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const sessions = useNativeSessionStore((s) => s.sessions);
  const total = useNativeSessionStore((s) => s.total);
  const ftsReady = useNativeSessionStore((s) => s.ftsReady);
  const searchQuery = useNativeSessionStore((s) => s.searchQuery);
  const filterSource = useNativeSessionStore((s) => s.filterSource);
  const filterEndReason = useNativeSessionStore((s) => s.filterEndReason);
  const selectedSessionId = useNativeSessionStore((s) => s.selectedSessionId);
  const selectedBranchBySessionId = useNativeSessionStore(
    (s) => s.selectedBranchBySessionId,
  );
  const transcriptsByKey = useNativeSessionStore((s) => s.transcriptsByKey);
  const scanRootsConfig = useNativeSessionStore((s) => s.scanRootsConfig);
  const scanRootsErrorStore = useNativeSessionStore((s) => s.scanRootsError);
  const diagnostics = useNativeSessionStore((s) => s.diagnostics);
  const loadingList = useNativeSessionStore((s) => s.loadingList);
  const scanning = useNativeSessionStore((s) => s.scanning);
  const error = useNativeSessionStore((s) => s.error);

  const loadSessions = useNativeSessionStore((s) => s.loadSessions);
  const setSearchQuery = useNativeSessionStore((s) => s.setSearchQuery);
  const setFilterSource = useNativeSessionStore((s) => s.setFilterSource);
  const setFilterEndReason = useNativeSessionStore((s) => s.setFilterEndReason);
  const selectSession = useNativeSessionStore((s) => s.selectSession);
  const reindex = useNativeSessionStore((s) => s.reindex);
  const loadScanRoots = useNativeSessionStore((s) => s.loadScanRoots);
  const updateScanRoots = useNativeSessionStore((s) => s.updateScanRoots);
  const clearError = useNativeSessionStore((s) => s.clearError);

  const [briefingOpen, setBriefingOpen] = useState(false);
  const [briefingInitWsId, setBriefingInitWsId] = useState<string | null>(null);
  const [briefingInitIso, setBriefingInitIso] = useState<IsolationMode>('worktree');

  const [scanRootsOpen, setScanRootsOpen] = useState(false);
  const [includeDefaultRoots, setIncludeDefaultRoots] = useState(true);
  const [extraRootsDraft, setExtraRootsDraft] = useState<string[]>([]);
  const [newRootInput, setNewRootInput] = useState('');
  const [scanRootsError, setScanRootsError] = useState<string | null>(null);
  const [savingScanRoots, setSavingScanRoots] = useState(false);

  const initialLoadedRef = useRef(false);
  const lastRequestedTranscriptRef = useRef<string | null>(null);

  useEffect(() => {
    if (authStatus === 'unauthenticated' || authStatus === 'invalid_token') {
      initialLoadedRef.current = false;
      lastRequestedTranscriptRef.current = null;
      return;
    }
    if (activeView !== 'sessions' || initialLoadedRef.current) {
      return;
    }
    initialLoadedRef.current = true;
    void loadSessions().catch(() => {});
    void loadScanRoots().catch(() => {});
  }, [activeView, authStatus, loadSessions, loadScanRoots]);

  useEffect(() => {
    if (activeView !== 'sessions' || selectedSessionId === null) {
      return;
    }
    const branchId = selectedBranchBySessionId[selectedSessionId];
    const requestKey = `${selectedSessionId}:${branchId ?? ''}`;
    const hasTranscript =
      branchId !== undefined
        ? transcriptsByKey[`${selectedSessionId}:${branchId}`] !== undefined
        : Object.keys(transcriptsByKey).some((k) => k.startsWith(`${selectedSessionId}:`));

    if (hasTranscript || lastRequestedTranscriptRef.current === requestKey) {
      return;
    }
    lastRequestedTranscriptRef.current = requestKey;
    void selectSession(selectedSessionId, branchId).catch(() => {});
  }, [
    activeView,
    selectedSessionId,
    selectedBranchBySessionId,
    transcriptsByKey,
    selectSession,
  ]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  const selectedActiveBranchId =
    selectedSession !== null ? selectedBranchBySessionId[selectedSession.id] : undefined;

  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    filterSource !== 'all' ||
    filterEndReason !== 'all';

  async function handleReindex(): Promise<void> {
    lastRequestedTranscriptRef.current = null;
    try {
      const res = await reindex();
      pushNotification(
        'success',
        '外部会话扫描完成',
        `新增/更新 ${res.upsertedCount} 条，跳过 ${res.skippedCount} 条，共索引 ${res.totalIndexed} 条。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '扫描失败',
        err instanceof Error ? err.message : '扫描本地外部会话失败。',
      );
    }
  }

  function handleOpenScanRoots(): void {
    setScanRootsError(scanRootsErrorStore);
    setNewRootInput('');
    setIncludeDefaultRoots(scanRootsConfig?.includeDefaultWindowsRoots ?? false);
    setExtraRootsDraft([...(scanRootsConfig?.extraRoots ?? [])]);
    setScanRootsOpen(true);
    void loadScanRoots()
      .then((cfg) => {
        setScanRootsError(null);
        setIncludeDefaultRoots(cfg.includeDefaultWindowsRoots);
        setExtraRootsDraft([...cfg.extraRoots]);
      })
      .catch((err) => {
        setScanRootsError(err instanceof Error ? err.message : '读取扫描根目录配置失败。');
      });
  }

  function handleRetryLoadScanRoots(): void {
    setScanRootsError(null);
    void loadScanRoots()
      .then((cfg) => {
        setScanRootsError(null);
        setIncludeDefaultRoots(cfg.includeDefaultWindowsRoots);
        setExtraRootsDraft([...cfg.extraRoots]);
      })
      .catch((err) => {
        setScanRootsError(err instanceof Error ? err.message : '读取扫描根目录配置失败。');
      });
  }

  function handleAddExtraRoot(): void {
    const trimmed = newRootInput.trim();
    if (trimmed.length === 0) {
      setScanRootsError('请输入有效的本地目录或路径前缀。');
      return;
    }
    if (trimmed.includes('\0')) {
      setScanRootsError('路径包含非法空字符。');
      return;
    }
    if (extraRootsDraft.includes(trimmed)) {
      setScanRootsError('该目录已在自定义扫描列表中。');
      return;
    }
    if (extraRootsDraft.length >= MAX_NATIVE_SESSION_EXTRA_ROOTS) {
      setScanRootsError(`最多支持配置 ${MAX_NATIVE_SESSION_EXTRA_ROOTS} 个自定义扫描目录。`);
      return;
    }
    setScanRootsError(null);
    setExtraRootsDraft((prev) => [...prev, trimmed]);
    setNewRootInput('');
  }

  async function saveScanRootsConfig(andRescan: boolean): Promise<void> {
    setSavingScanRoots(true);
    setScanRootsError(null);
    try {
      await updateScanRoots({
        includeDefaultWindowsRoots: includeDefaultRoots,
        extraRoots: extraRootsDraft,
      });
      setScanRootsOpen(false);
      if (andRescan) {
        await handleReindex();
      } else {
        pushNotification('success', '扫描根目录配置已保存', `自定义目录 ${extraRootsDraft.length} 个。`);
      }
    } catch (err) {
      setScanRootsError(err instanceof Error ? err.message : '保存扫描根目录配置失败。');
    } finally {
      setSavingScanRoots(false);
    }
  }

  function handleClearFilters(): void {
    setSearchQuery('');
    void setFilterSource('all')
      .then(() => setFilterEndReason('all'))
      .catch(() => {});
  }

  const warningDiagnostics = useMemo(() => {
    const combined = [...diagnostics, ...(scanRootsConfig?.diagnostics ?? [])].filter(
      (d) => d.level === 'warning',
    );
    const seen = new Set<string>();
    return combined.filter((d) => {
      const key = `${d.code}\0${d.path ?? ''}\0${d.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [diagnostics, scanRootsConfig]);

  const activeScanRootsError = scanRootsError ?? scanRootsErrorStore;
  const scanRootsConfigUnavailable = scanRootsConfig === null && activeScanRootsError !== null;
  const scanRootsWarnings = (scanRootsConfig?.diagnostics ?? []).filter(
    (d) => d.level === 'warning',
  );

  return (
    <section
      id="view-sessions"
      className={`view-panel${activeView !== 'sessions' ? ' is-inactive' : ''}`}
      aria-label="跨工具外部历史会话"
    >
      <div className="full-view">
        <div className="view-header">
          <div className="min-w-0">
            <h2>跨工具历史会话</h2>
            <div className="view-subtitle">
              严格只读索引本机 6 类编程工具对话，支持 SQLite FTS5 全文检索、原生安全分叉与结构化简报接力
            </div>
          </div>

          <div className="row-wrap">
            <span className="meta-line">
              <span
                className={`status-dot ${ftsReady ? 'status-dot--ok' : 'status-dot--warn'}`}
              />
              <span>
                只读保护 · {ftsReady ? 'FTS5 就绪' : 'FTS5 准备中'} · 共 {total} 条
              </span>
            </span>

            <Button size="sm" onClick={handleOpenScanRoots}>
              <FolderCog size={14} strokeWidth={1.5} />
              <span>扫描根目录</span>
            </Button>

            <Button
              size="sm"
              loading={scanning}
              onClick={() => {
                void handleReindex();
              }}
            >
              <RefreshCw size={14} strokeWidth={1.5} />
              <span>增量扫描</span>
            </Button>
          </div>
        </div>

        {error !== null ? (
          <div className="session-diagnostics-banner text-danger" role="alert">
            <span>{error}</span>
            <Button size="sm" variant="ghost" onClick={clearError}>
              关闭提示
            </Button>
          </div>
        ) : null}

        {warningDiagnostics.length > 0 ? (
          <div className="session-diagnostics-banner secondary">
            <span>
              扫描提示：{warningDiagnostics.map((d) => `${NATIVE_SOURCE_LABELS[d.source]}: ${d.message}`).join('；')}
            </span>
          </div>
        ) : null}

        <div className="split-view">
          <div className="list-column">
            <div className="session-filter-bar">
              <div className="search-box">
                <Search size={14} strokeWidth={1.5} />
                <input
                  id="input-fts-search"
                  className="search-input"
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="全文搜索标题、目录、报错或工具日志…"
                  aria-label="全文搜索外部历史会话"
                />
              </div>

              <div className="session-filter-selects">
                <select
                  className="filter-select"
                  aria-label="按来源工具筛选"
                  value={filterSource}
                  onChange={(e) => {
                    void setFilterSource(e.target.value as NativeSessionFilterSource).catch(
                      () => {},
                    );
                  }}
                >
                  <option value="all">全部 6 类工具</option>
                  {NATIVE_AGENT_SOURCES.map((src) => (
                    <option key={src} value={src}>
                      {NATIVE_SOURCE_LABELS[src]}
                    </option>
                  ))}
                </select>

                <select
                  className="filter-select"
                  aria-label="按结束状态筛选"
                  value={filterEndReason}
                  onChange={(e) => {
                    void setFilterEndReason(e.target.value as NativeSessionFilterEndReason).catch(
                      () => {},
                    );
                  }}
                >
                  <option value="all">全部状态</option>
                  <option value="completed">已完成</option>
                  <option value="interrupted">中断</option>
                  <option value="error_cascade">连续报错</option>
                  <option value="abandoned">搁置</option>
                </select>
              </div>
            </div>

            <div className="scroller" style={{ flex: 1, minHeight: 0 }}>
              {loadingList && sessions.length === 0 ? (
                <div className="muted" style={{ padding: '24px 16px', fontSize: 'var(--fs-ui)' }}>
                  正在加载本机已索引的历史会话…
                </div>
              ) : sessions.length === 0 ? (
                hasActiveFilters ? (
                  <EmptyState
                    icon={<Search size={14} strokeWidth={1.5} />}
                    title="未找到匹配的历史会话"
                    description="请尝试调整关键词、来源工具或结束状态筛选条件。"
                    action={
                      <Button size="sm" onClick={handleClearFilters}>
                        清空筛选条件
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState
                    icon={<History size={14} strokeWidth={1.5} />}
                    title="暂无已索引的外部历史会话"
                    description="以严格只读模式扫描本机 Claude Code、Codex、OpenCode、Pi、Cursor 与 Antigravity 历史记录。"
                    action={
                      <Button
                        size="sm"
                        variant="primary"
                        loading={scanning}
                        onClick={() => {
                          void handleReindex();
                        }}
                      >
                        <RefreshCw size={14} strokeWidth={1.5} />
                        <span>立即扫描本机历史</span>
                      </Button>
                    }
                  />
                )
              ) : (
                sessions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`session-row${selectedSessionId === s.id ? ' is-active' : ''}`}
                    onClick={() => {
                      lastRequestedTranscriptRef.current = `${s.id}:${selectedBranchBySessionId[s.id] ?? ''}`;
                      void selectSession(s.id).catch(() => {});
                    }}
                  >
                    <div className="flex-between">
                      <span
                        className="secondary"
                        style={{ fontSize: 'var(--fs-code)', fontWeight: 500 }}
                      >
                        {NATIVE_SOURCE_LABELS[s.source]}
                      </span>
                      <span
                        className="muted mono"
                        style={{ fontSize: 'var(--fs-code)' }}
                        title={formatFullTimestamp(s.indexedAt)}
                      >
                        {formatRelativeTime(s.indexedAt)}
                      </span>
                    </div>

                    <div className="session-row-title">{s.title || s.nativeSessionId}</div>

                    <div className="session-row-cwd" title={s.cwd ?? undefined}>
                      {s.cwd ?? '无本地工作目录'}
                    </div>

                    <div className="flex-between" style={{ marginTop: '2px' }}>
                      <span
                        className="flex-row"
                        style={{
                          gap: '5px',
                          fontSize: 'var(--fs-code)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <span className={`status-dot ${endReasonDotClass(s.endReason)}`} />
                        <span>{NATIVE_END_REASON_LABELS[s.endReason]}</span>
                      </span>
                      <span className="muted mono" style={{ fontSize: 'var(--fs-code)' }}>
                        {s.turnCount} 轮
                      </span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="detail-column">
            <SessionDetailPane
              onOpenBriefingDialog={(wsId, iso) => {
                setBriefingInitWsId(wsId);
                setBriefingInitIso(iso);
                setBriefingOpen(true);
              }}
            />
          </div>
        </div>
      </div>

      <Modal
        open={scanRootsOpen}
        onClose={() => setScanRootsOpen(false)}
        title="配置只读扫描根目录"
        subtitle="外部工具目录仅以只读方式打开，绝不写入、修改或自动探测未授权 WSL 路径"
        maxWidth={640}
        footer={
          <>
            <Button
              variant="ghost"
              disabled={savingScanRoots}
              onClick={() => setScanRootsOpen(false)}
            >
              取消
            </Button>
            <Button
              loading={savingScanRoots}
              disabled={scanRootsConfigUnavailable}
              onClick={() => {
                void saveScanRootsConfig(false);
              }}
            >
              保存配置
            </Button>
            <Button
              variant="primary"
              loading={savingScanRoots || scanning}
              disabled={scanRootsConfigUnavailable}
              onClick={() => {
                void saveScanRootsConfig(true);
              }}
            >
              <RefreshCw size={14} strokeWidth={1.5} />
              <span>保存并立即扫描</span>
            </Button>
          </>
        }
      >
        {activeScanRootsError !== null ? (
          <div className="session-diagnostics-banner text-danger" role="alert">
            <span>扫描根目录配置异常：{activeScanRootsError}</span>
            <Button size="sm" variant="ghost" onClick={handleRetryLoadScanRoots}>
              重试读取
            </Button>
          </div>
        ) : null}

        {scanRootsWarnings.length > 0 ? (
          <div className="session-diagnostics-banner secondary" role="status">
            <span>
              目录访问提示：{scanRootsWarnings.map((d) => d.message).join('；')}
            </span>
          </div>
        ) : null}

        <label className="checkbox-label">
          <input
            type="checkbox"
            className="matrix-check"
            checked={scanRootsConfigUnavailable ? false : includeDefaultRoots}
            disabled={scanRootsConfigUnavailable}
            onChange={(e) => setIncludeDefaultRoots(e.target.checked)}
          />
          <span>包含本机默认 Windows 工具目录（%USERPROFILE%、%LOCALAPPDATA%、%APPDATA%）</span>
        </label>

        <form
          className="grid-input-action"
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            handleAddExtraRoot();
          }}
        >
          <div className="field">
            <label htmlFor="input-extra-scan-root">添加额外只读扫描目录（支持显式 WSL UNC 路径）</label>
            <input
              id="input-extra-scan-root"
              type="text"
              value={newRootInput}
              disabled={scanRootsConfigUnavailable}
              placeholder="例如 D:\work\.claude 或 \\wsl.localhost\Ubuntu\home\dev\.claude"
              onChange={(e) => setNewRootInput(e.target.value)}
            />
          </div>
          <Button type="submit" disabled={scanRootsConfigUnavailable}>
            <Plus size={14} strokeWidth={1.5} />
            <span>添加</span>
          </Button>
        </form>

        <div className="scan-roots-list">
          {scanRootsConfigUnavailable ? (
            <div className="form-hint">当前无法读取扫描根目录配置文件，请先修复文件权限或路径问题后重试。</div>
          ) : extraRootsDraft.length === 0 ? (
            <div className="form-hint">暂未添加自定义扫描根目录。</div>
          ) : (
            extraRootsDraft.map((root) => (
              <div key={root} className="scan-roots-item">
                <span className="scan-roots-path">{root}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`移除目录 ${root}`}
                  onClick={() =>
                    setExtraRootsDraft((prev) => prev.filter((item) => item !== root))
                  }
                >
                  <Trash2 size={14} strokeWidth={1.5} />
                </Button>
              </div>
            ))
          )}
        </div>
      </Modal>

      <BriefingHandoffDialog
        open={briefingOpen}
        onClose={() => setBriefingOpen(false)}
        session={selectedSession}
        activeBranchId={selectedActiveBranchId}
        initialTargetWorkspaceId={briefingInitWsId}
        initialIsolationMode={briefingInitIso}
      />
    </section>
  );
}
