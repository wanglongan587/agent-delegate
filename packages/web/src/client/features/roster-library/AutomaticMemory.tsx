import type {
  AutomaticMemoryEntry,
  AutomaticMemoryRequest,
  AutomaticMemoryResponse,
  AutomaticMemorySettings,
  WorkspaceLesson,
} from '@agent-delegate/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { Badge, Button } from '../../shared/ui/index.js';

const scopeLabel = { workspace: '仅本项目', global: '跨项目' };
const runLabel = {
  completed: '已完成',
  skipped: '已跳过',
  failed: '失败',
  running: '整理中',
  uncertain: '回执待核对',
};
const dateLabel = (at: string) =>
  new Date(at).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
type Editor =
  | { kind: 'entry'; value: AutomaticMemoryEntry }
  | { kind: 'settings'; value: AutomaticMemorySettings };

function Lesson({ workspaceId, lessonId }: { workspaceId: string; lessonId: string }) {
  const [item, setItem] = useState<WorkspaceLesson | null>();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    let alive = true;
    void getSharedApiClient()
      .listWorkspaceLessons(workspaceId)
      .then(({ lessons }) => {
        if (alive)
          setItem(lessons.find((l) => l.id === lessonId && l.workspaceId === workspaceId) ?? null);
      })
      .catch(() => {
        if (alive) setItem(null);
      });
    ref.current?.focus();
    return () => {
      alive = false;
    };
  }, [workspaceId, lessonId]);
  return (
    <article className="assets-doc" ref={ref} tabIndex={-1} aria-label="收件箱经验">
      {item ? (
        <>
          <strong>{item.title}</strong>
          <span>{item.ruleSummary}</span>
          <span>{item.howToFix}</span>
          <small className="muted">
            最近 {item.distinctDays.length} 天共出现 {item.observationCount} 次
          </small>
        </>
      ) : item === null ? (
        '这条经验已不可用。'
      ) : (
        '正在读取经验…'
      )}
    </article>
  );
}

function Schedule({
  data,
  settings,
  onChange,
}: {
  data: AutomaticMemoryResponse;
  settings: AutomaticMemorySettings;
  onChange: (next: AutomaticMemorySettings) => void;
}) {
  const set = (patch: Partial<AutomaticMemorySettings>) => onChange({ ...settings, ...patch });
  const selected = data.sources.find((s) => s.roleId === settings.roleId);
  return (
    <div className="memory-schedule">
      <label>
        每天{' '}
        <input
          className="filter-select"
          type="time"
          value={settings.time}
          onChange={(e) => set({ time: e.currentTarget.value })}
        />
      </label>
      <label>
        时区{' '}
        <input
          className="filter-select"
          value={settings.timeZone}
          onChange={(e) => set({ timeZone: e.currentTarget.value })}
        />
      </label>
      {!data.sources.length && (
        <span className="muted">经济组需有可隔离的 Pi 或 Claude Code 来源。</span>
      )}
      <label>
        整理模型{' '}
        <select
          className="filter-select"
          aria-label="整理模型"
          value={settings.roleId ?? ''}
          onChange={(e) => {
            const roleId = e.currentTarget.value || null;
            set({ roleId, billing: 'unknown', allowPaid: false });
          }}
        >
          <option value="">自动 · 已授权的经济订阅</option>
          {!selected && settings.roleId && (
            <option value={settings.roleId} disabled>
              原来源不可用
            </option>
          )}
          {data.sources.map((s) => (
            <option value={s.roleId} key={s.roleId} disabled={!s.available}>
              {adapterDisplayName(s.adapterId)} · {s.model} · {s.connectionId}
              {!s.available ? ' · 暂不可用' : s.authorized ? ' · 已授权' : ' · 待授权'}
            </option>
          ))}
        </select>
      </label>
      {settings.roleId && (
        <label>
          确认计费方式{' '}
          <select
            className="filter-select"
            aria-label="确认计费方式"
            value={settings.billing}
            onChange={(e) =>
              set({
                billing: e.currentTarget.value as AutomaticMemorySettings['billing'],
                allowPaid: false,
              })
            }
          >
            <option value="unknown">未确认 · 不自动调用</option>
            <option value="subscription">已有订阅</option>
            <option value="metered">按量计费 API</option>
          </select>
        </label>
      )}
      {settings.roleId && settings.billing === 'metered' && (
        <label>
          <input
            type="checkbox"
            checked={settings.allowPaid}
            onChange={(e) => set({ allowPaid: e.currentTarget.checked })}
          />
          允许整理使用这个付费 API
        </label>
      )}
      <p className="assets-sub">
        保存后授权所选来源整理本项目。本机先筛选并脱敏要求、纠正、关键对话、方案和验证结果，所选模型可能在远端处理。排除完整源码、附件和原始日志。
      </p>
    </div>
  );
}

export function AutomaticMemory({ workspaceId }: { workspaceId: string }) {
  const target = useAppStore((s) => s.memoryEntryId);
  const lessonId = useAppStore((s) => s.memoryLessonId);
  const [data, setData] = useState<AutomaticMemoryResponse | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const version = useRef(0);
  const dirty = editor !== null;
  const draft = useAppStore((s) => s.unsavedDraftSource);
  useEffect(() => {
    const app = useAppStore.getState();
    if (dirty && draft === null) app.setUnsavedDraftSource('assets');
    if (!dirty && draft === 'assets') app.setUnsavedDraftSource(null);
  }, [dirty, draft]);
  const refresh = useCallback(
    async (body?: AutomaticMemoryRequest) => {
      const id = ++version.current;
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const api = getSharedApiClient();
        const next = body
          ? await api.updateAutomaticMemory(workspaceId, body)
          : await api.getAutomaticMemory(workspaceId);
        if (id !== version.current) return;
        if (!next?.settings || !Array.isArray(next.entries))
          throw new Error('暂时无法读取自动记忆。');
        useAppStore.setState((s) => ({
          memoryConflicts: [
            ...s.memoryConflicts.filter((c) => c.workspaceId !== workspaceId),
            ...next.entries
              .filter((e) => !e.deleted && e.conflict)
              .map((e) => ({ workspaceId, entryId: e.id })),
          ],
        }));
        setData(next);
        setEditor(null);
        if (body) setNotice(body.action === 'run' ? '已更新整理状态' : '已保存');
      } catch (err) {
        if (id === version.current)
          setError(err instanceof Error ? err.message : '操作失败，请稍后重试。');
      } finally {
        if (id === version.current) setBusy(false);
      }
    },
    [workspaceId],
  );
  useEffect(() => {
    void refresh();
    return () => {
      version.current++;
      const app = useAppStore.getState();
      if (app.unsavedDraftSource === 'assets') app.setUnsavedDraftSource(null);
    };
  }, [refresh]);
  useEffect(() => {
    if (data?.lastRun?.status !== 'running' || dirty || busy || error) return;
    const timer = setTimeout(() => void refresh(), 4000);
    return () => clearTimeout(timer);
  }, [data, refresh, dirty, busy, error]);
  useEffect(() => {
    if (target && data) document.getElementById('memory-entry-' + target)?.focus();
  }, [data, target]);
  const controls = (body: AutomaticMemoryRequest, invalid = false) => (
    <div className="routing-planner-row">
      <Button
        size="sm"
        variant="primary"
        disabled={invalid || busy}
        onClick={() => void refresh(body)}
      >
        保存
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onClick={() => {
          setEditor(null);
          setError('');
        }}
      >
        取消
      </Button>
    </div>
  );
  const schedule = editor?.kind === 'settings' ? editor.value : null;
  const last = data?.lastRun;
  return (
    <>
      {lessonId && <Lesson key={lessonId} workspaceId={workspaceId} lessonId={lessonId} />}
      <div className="routing-header">
        <h1 className="routing-header__title">最近记住的内容</h1>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => useAppStore.getState().requestGuardedAction(() => void refresh())}
        >
          刷新
        </Button>
      </div>
      {error && (
        <div role="alert" className="assets-sub">
          {error}
        </div>
      )}
      {notice && (
        <span role="status" className="muted">
          {notice}
        </span>
      )}
      {data && (
        <>
          <section className="assets-doc" aria-label="每日整理">
            <div className="routing-planner-row">
              <strong>每日整理</strong>
              <span>
                {data.settings.enabled
                  ? data.settings.time + ' · ' + data.settings.timeZone
                  : '已暂停'}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || dirty}
                onClick={() => setEditor({ kind: 'settings', value: data.settings })}
              >
                调整时间与模型
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || dirty}
                onClick={() =>
                  void refresh({
                    action: 'settings',
                    settings: { ...data.settings, enabled: !data.settings.enabled },
                  })
                }
              >
                {data.settings.enabled ? '暂停' : '恢复'}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={
                  busy || dirty || last?.status === 'uncertain' || last?.status === 'running'
                }
                onClick={() => void refresh({ action: 'run' })}
              >
                立即整理
              </Button>
            </div>
            <div className="assets-sub">
              {last
                ? '上次 ' + dateLabel(last.at) + ' · ' + runLabel[last.status] + ' · ' + last.detail
                : '尚无整理记录'}
              {data.nextRunAt ? ' · 下次 ' + dateLabel(data.nextRunAt) : ''}
            </div>
            {last?.status === 'uncertain' && (
              <Button
                size="sm"
                disabled={busy || dirty}
                onClick={() => void refresh({ action: 'acknowledge', at: last.at })}
              >
                已核对，跳过此次请求
              </Button>
            )}
            {schedule && (
              <>
                <Schedule
                  data={data}
                  settings={schedule}
                  onChange={(value) => setEditor({ kind: 'settings', value })}
                />
                {controls(
                  {
                    action: 'settings',
                    settings: schedule,
                    source: data.sources.find((s) => s.roleId === schedule.roleId),
                  },
                  !schedule.time || !schedule.timeZone.trim(),
                )}
              </>
            )}
          </section>
          {!data.entries.length && (
            <p className="assets-sub">
              还没有可复用的记忆。你在对话里提出的长期偏好和项目约定会出现在这里。
            </p>
          )}
          {data.entries.map((item) => {
            const revision = { id: item.id, expectedVersion: item.version };
            const edit =
              editor?.kind === 'entry' && editor.value.id === item.id ? editor.value : null;
            const update = (patch: Partial<AutomaticMemoryEntry>) =>
              setEditor({ kind: 'entry', value: { ...item, ...edit, ...patch } });
            return (
              <article
                className="assets-doc memory-entry"
                key={item.id}
                data-memory-id={item.id}
                id={'memory-entry-' + item.id}
                tabIndex={-1}
              >
                <div className="routing-planner-row">
                  <Badge>{item.deleted ? '已删除' : scopeLabel[item.scope]}</Badge>
                  <span className="muted">
                    {dateLabel(item.updatedAt)} · {item.source}
                  </span>
                </div>
                {edit ? (
                  <>
                    <textarea
                      className="input"
                      aria-label="记忆内容"
                      maxLength={320}
                      value={edit.content}
                      onChange={(e) => update({ content: e.currentTarget.value })}
                    />
                    <label>
                      适用范围{' '}
                      <select
                        className="filter-select"
                        aria-label="适用范围"
                        value={edit.scope}
                        onChange={(e) =>
                          update({
                            scope: e.currentTarget.value === 'workspace' ? 'workspace' : 'global',
                          })
                        }
                      >
                        <option value="workspace">仅本项目</option>
                        <option value="global">跨项目</option>
                      </select>
                    </label>
                    {edit.scope === 'global' && (
                      <span className="muted">
                        其他项目可使用这条结论。请去掉仅属于本项目的细节。
                      </span>
                    )}
                    {controls(
                      {
                        action: 'edit',
                        ...revision,
                        scope: edit.scope,
                        content: edit.content.trim(),
                      },
                      !edit.content.trim(),
                    )}
                  </>
                ) : (
                  <>
                    {!item.deleted && <strong>{item.content}</strong>}
                    {item.conflict && !item.deleted && (
                      <div role="status">与现有记忆冲突 · {item.conflict}</div>
                    )}
                    <div className="routing-planner-row">
                      {!item.deleted && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || dirty}
                            onClick={() => update({})}
                          >
                            纠正
                          </Button>
                          {item.conflict && (
                            <>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={busy || dirty}
                                onClick={() => update({ content: item.conflict ?? item.content })}
                              >
                                查看新说法
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={busy || dirty}
                                onClick={() => void refresh({ action: 'dismiss', ...revision })}
                              >
                                保留原值
                              </Button>
                            </>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || dirty}
                            onClick={() => void refresh({ action: 'delete', ...revision })}
                          >
                            删除
                          </Button>
                        </>
                      )}
                      {item.canUndo && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy || dirty}
                          onClick={() => void refresh({ action: 'undo', ...revision })}
                        >
                          撤销
                        </Button>
                      )}
                    </div>
                  </>
                )}
              </article>
            );
          })}
        </>
      )}
    </>
  );
}
