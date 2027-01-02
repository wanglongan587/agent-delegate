import type { WorkspaceLesson, WorkspaceLessonStatus } from '@agent-delegate/contracts';
import { Check, Copy, RefreshCw, RotateCcw, ShieldCheck, Sparkles, X } from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { requestInboxRefresh } from '../../shared/state/inbox-bridge.js';
import { Badge, Button, EmptyState } from '../../shared/ui/index.js';

type LessonFilter = 'all' | WorkspaceLessonStatus;

const STATUS_ORDER: Record<WorkspaceLessonStatus, number> = {
  promotion_ready: 0,
  observed: 1,
  hardened: 2,
  dismissed: 3,
};

function statusLabel(status: WorkspaceLessonStatus): string {
  switch (status) {
    case 'promotion_ready':
      return 'Seen 3x 待晋升';
    case 'hardened':
      return '已硬化';
    case 'observed':
      return '观察中';
    case 'dismissed':
      return '已忽略';
  }
}

function statusBadgeVariant(
  status: WorkspaceLessonStatus,
): 'default' | 'success' | 'warning' | 'danger' | 'info' {
  switch (status) {
    case 'promotion_ready':
      return 'warning';
    case 'hardened':
      return 'success';
    case 'observed':
      return 'info';
    case 'dismissed':
      return 'default';
  }
}

export function WorkspaceLessonsSection({
  workspaceId,
}: {
  readonly workspaceId: string | null;
}): ReactElement | null {
  const pushNotification = useAppStore((s) => s.pushNotification);
  const [lessons, setLessons] = useState<readonly WorkspaceLesson[]>([]);
  const [counts, setCounts] = useState({
    observed: 0,
    promotionReady: 0,
    hardened: 0,
    dismissed: 0,
  });
  const [filter, setFilter] = useState<LessonFilter>('all');
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [busyLessonId, setBusyLessonId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchLessons = useCallback(async (targetWorkspaceId: string): Promise<void> => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await getSharedApiClient().listWorkspaceLessons(targetWorkspaceId);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const nextLessons = Array.isArray(res?.lessons) ? res.lessons : [];
      const nextCounts =
        res?.counts !== undefined && res.counts !== null
          ? res.counts
          : {
              observed: nextLessons.filter((l) => l.status === 'observed').length,
              promotionReady: nextLessons.filter((l) => l.status === 'promotion_ready').length,
              hardened: nextLessons.filter((l) => l.status === 'hardened').length,
              dismissed: nextLessons.filter((l) => l.status === 'dismissed').length,
            };
      setLessons(nextLessons);
      setCounts(nextCounts);
      setLoadError(null);
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setLessons([]);
      setCounts({ observed: 0, promotionReady: 0, hardened: 0, dismissed: 0 });
      setLoadError(err instanceof Error ? err.message : '读取工作区错题本失败。');
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    setFilter('all');
    if (workspaceId === null) {
      setLessons([]);
      setCounts({ observed: 0, promotionReady: 0, hardened: 0, dismissed: 0 });
      setLoadError(null);
      return;
    }
    void fetchLessons(workspaceId);
  }, [workspaceId, fetchLessons]);

  const handleAnalyze = async (): Promise<void> => {
    if (workspaceId === null || scanning) return;
    setScanning(true);
    try {
      const res = await getSharedApiClient().analyzeWorkspaceLessons(workspaceId);
      if (!mountedRef.current) return;
      await fetchLessons(workspaceId);
      void requestInboxRefresh().catch(() => {});
      pushNotification(
        'success',
        '错题扫描完成',
        `已分析 ${res.analyzedSignalCount} 条失败/回退信号，新增 ${res.newlyPromotionReadyIds.length} 条 Seen 3x 待晋升错题。`,
      );
    } catch (err) {
      if (!mountedRef.current) return;
      pushNotification(
        'error',
        '错题扫描失败',
        err instanceof Error ? err.message : '无法执行错题分析。',
      );
    } finally {
      if (mountedRef.current) {
        setScanning(false);
      }
    }
  };

  const handleUpdateStatus = async (
    lesson: WorkspaceLesson,
    nextStatus: WorkspaceLessonStatus,
  ): Promise<void> => {
    if (workspaceId === null || busyLessonId !== null) return;
    setBusyLessonId(lesson.id);
    try {
      await getSharedApiClient().updateWorkspaceLessonStatus(workspaceId, lesson.id, {
        status: nextStatus,
      });
      if (!mountedRef.current) return;
      await fetchLessons(workspaceId);
      void requestInboxRefresh().catch(() => {});
      const label =
        nextStatus === 'hardened'
          ? '已晋升并硬化为规则'
          : nextStatus === 'dismissed'
            ? '已忽略该条错题'
            : '已重新打开为待晋升';
      pushNotification('success', label, `「${lesson.title}」状态已更新。`);
    } catch (err) {
      if (!mountedRef.current) return;
      pushNotification(
        'error',
        '更新错题状态失败',
        err instanceof Error ? err.message : '请稍后重试。',
      );
    } finally {
      if (mountedRef.current) {
        setBusyLessonId(null);
      }
    }
  };

  const handleCopyScript = async (lessonId: string, script: string): Promise<void> => {
    try {
      await globalThis.navigator?.clipboard?.writeText(script);
      setCopiedId(lessonId);
      setTimeout(() => {
        if (mountedRef.current) {
          setCopiedId((prev) => (prev === lessonId ? null : prev));
        }
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted/test environments.
    }
  };

  const visibleLessons = useMemo(() => {
    const filtered =
      filter === 'all' ? [...lessons] : lessons.filter((lesson) => lesson.status === filter);
    return filtered.sort((a, b) => {
      const orderDiff = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
      if (orderDiff !== 0) return orderDiff;
      return b.observationCount - a.observationCount || a.title.localeCompare(b.title);
    });
  }, [lessons, filter]);

  if (workspaceId === null) {
    return null;
  }

  const filterItems: ReadonlyArray<{
    readonly value: LessonFilter;
    readonly label: string;
    readonly count: number;
  }> = [
    { value: 'all', label: '全部', count: lessons.length },
    { value: 'promotion_ready', label: '待晋升', count: counts.promotionReady },
    { value: 'hardened', label: '已硬化', count: counts.hardened },
    { value: 'observed', label: '观察中', count: counts.observed },
    { value: 'dismissed', label: '已忽略', count: counts.dismissed },
  ];

  return (
    <section
      className="assets-lessons"
      id="assets-lessons-section"
      data-testid="workspace-lessons-section"
      aria-label="错题本与规则晋升"
    >
      <div className="assets-lessons__toolbar">
        <div>
          <h2 className="assets-lessons__title">错题本与规则晋升（Seen 3x）</h2>
          <p className="assets-doc__note">
            跨日重复出现 ≥3
            次的驳回、回退或验证失败会自动提炼为待晋升错题，可在此直接硬化为门禁规则或忽略。
          </p>
        </div>
        <div className="assets-doc__head-actions">
          <Button
            size="sm"
            variant="secondary"
            data-act="lessons-analyze"
            loading={scanning}
            disabled={scanning}
            onClick={() => void handleAnalyze()}
          >
            <Sparkles size={13} strokeWidth={1.6} />
            <span>重新扫描错题</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            data-act="lessons-refresh"
            loading={loading}
            disabled={loading}
            onClick={() => void fetchLessons(workspaceId)}
          >
            <RefreshCw size={13} strokeWidth={1.6} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      <div className="assets-lessons__filters" role="tablist" aria-label="错题状态筛选">
        {filterItems.map((item) => (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={filter === item.value}
            data-lesson-filter={item.value}
            className={`assets-lessons__filter-btn${filter === item.value ? ' is-active' : ''}`}
            onClick={() => setFilter(item.value)}
          >
            <span>{item.label}</span>
            <span className="mono">{item.count}</span>
          </button>
        ))}
      </div>

      {loadError !== null ? (
        <div className="assets-error" role="alert">
          <span>{loadError}</span>
          <Button
            size="sm"
            variant="ghost"
            loading={loading}
            onClick={() => void fetchLessons(workspaceId)}
          >
            <RefreshCw size={13} strokeWidth={1.6} />
            <span>重试</span>
          </Button>
        </div>
      ) : null}

      {loading && lessons.length === 0 ? (
        <div className="assets-loading">正在读取工作区错题本…</div>
      ) : visibleLessons.length === 0 && loadError === null ? (
        <EmptyState
          title={filter === 'all' ? '当前工作区暂无错题记录' : '当前筛选条件下没有错题记录'}
          description="当 diff 驳回、子任务失败或对抗审阅阻塞跨日重复出现时，系统会自动汇总到这里供你晋升为硬规则。"
        />
      ) : (
        <div className="assets-lessons__list">
          {visibleLessons.map((lesson) => {
            const isBusy = busyLessonId === lesson.id;
            const otherBusy = busyLessonId !== null && busyLessonId !== lesson.id;
            return (
              <article
                key={lesson.id}
                className="assets-doc assets-lesson-card"
                data-testid="workspace-lesson-card"
                data-lesson-id={lesson.id}
                data-lesson-status={lesson.status}
              >
                <div className="assets-doc__head">
                  <Badge variant={statusBadgeVariant(lesson.status)}>
                    {statusLabel(lesson.status)}
                  </Badge>
                  <span className="assets-doc__title">{lesson.title}</span>
                  <span className="chip mono">
                    跨 {lesson.distinctDays.length} 天 / 共 {lesson.observationCount} 次
                  </span>
                  <span className="chip mono">{lesson.category}</span>
                </div>

                <div className="assets-doc__meta">
                  <span>模式键：{lesson.patternKey}</span>
                  {lesson.distinctDays.length > 0 ? (
                    <span>出现日期：{lesson.distinctDays.join('、')}</span>
                  ) : null}
                </div>

                <div className="assets-lesson-card__detail">
                  <strong>规则摘要</strong>
                  <p className="assets-lesson-card__text">{lesson.ruleSummary}</p>
                </div>

                {lesson.rootCause.trim().length > 0 ? (
                  <div className="assets-lesson-card__detail">
                    <strong>根因分析</strong>
                    <p className="assets-lesson-card__text">{lesson.rootCause}</p>
                  </div>
                ) : null}

                <div className="assets-lesson-card__detail">
                  <div className="assets-lesson-card__script-head">
                    <strong>建议检查脚本</strong>
                    <button
                      type="button"
                      className="assets-doc__copy-path"
                      onClick={() => void handleCopyScript(lesson.id, lesson.suggestedCheckScript)}
                    >
                      {copiedId === lesson.id ? (
                        <>
                          <Check size={12} strokeWidth={1.7} />
                          <span>已复制</span>
                        </>
                      ) : (
                        <>
                          <Copy size={12} strokeWidth={1.7} />
                          <span>复制脚本</span>
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="assets-doc__body">{lesson.suggestedCheckScript}</pre>
                </div>

                <div className="assets-lesson-card__detail">
                  <strong>修复指引</strong>
                  <p className="assets-lesson-card__text">{lesson.howToFix}</p>
                </div>

                <div className="assets-doc__foot">
                  {lesson.status === 'promotion_ready' || lesson.status === 'observed' ? (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        data-act="lesson-harden"
                        loading={isBusy}
                        disabled={isBusy || otherBusy}
                        onClick={() => void handleUpdateStatus(lesson, 'hardened')}
                      >
                        <ShieldCheck size={14} strokeWidth={1.7} />
                        <span>晋升并硬化</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        data-act="lesson-dismiss"
                        disabled={isBusy || otherBusy}
                        onClick={() => void handleUpdateStatus(lesson, 'dismissed')}
                      >
                        <X size={14} strokeWidth={1.7} />
                        <span>忽略</span>
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      data-act="lesson-reopen"
                      loading={isBusy}
                      disabled={isBusy || otherBusy}
                      onClick={() => void handleUpdateStatus(lesson, 'promotion_ready')}
                    >
                      <RotateCcw size={13} strokeWidth={1.7} />
                      <span>重新打开为待晋升</span>
                    </Button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
