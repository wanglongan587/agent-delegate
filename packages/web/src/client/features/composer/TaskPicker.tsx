import { useEffect, useState } from 'react';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { SchemePicker } from '../roster-library/index.js';

export function TaskPicker({
  channelId,
  workspaceId,
  disabled,
  legacyOnly,
}: {
  channelId: string;
  workspaceId: string;
  disabled: boolean;
  legacyOnly: boolean;
}) {
  const tasks = useChatStore((s) => s.channelTasks[channelId]?.tasks);
  const pending = useChatStore((s) => s.queuedItemsByChannel[channelId]);
  const pendingCount = useChatStore((s) => s.queuedCountByChannel[channelId]);
  const rows = useChatStore((s) => s.channelTasks[channelId]?.queued);
  const queued = legacyOnly ? rows?.filter((q) => q.legacyUnconfirmed) : rows;
  const [saving, setSaving] = useState(false);
  const [issue, setIssue] = useState('');
  const target = useChatStore((s) => s.taskTargetByChannel[channelId]);
  const newest = useChatStore((s) => s.messagesByChannel[channelId]?.at(-1)?.id);
  const error = useChatStore((s) => s.composerErrorByChannelId[channelId]);
  const status = useAppStore((s) => s.wsStatus);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let ignore = false;
    const initial = useChatStore.getState().channelTasks[channelId];
    void getSharedApiClient()
      .listChannelTasks(channelId)
      .then((data) => {
        if (ignore || initial !== useChatStore.getState().channelTasks[channelId]) return;
        if (!Array.isArray(data?.tasks)) throw new Error('任务列表不可用');
        useChatStore.setState((s) => ({ channelTasks: { ...s.channelTasks, [channelId]: data } }));
        setFailed(false);
      })
      .catch(() => {
        if (!ignore) setFailed(true);
      });
    return () => {
      ignore = true;
    };
  }, [channelId, newest, error, status, refresh, pending, pendingCount]);
  if (legacyOnly && !queued?.length) return null;
  return (
    <div className="task-picker">
      {!legacyOnly && (
        <>
          <SchemePicker workspaceId={workspaceId} compact disabled={disabled} />
          <select
            className="filter-select"
            aria-label="本次消息归属"
            disabled={disabled}
            value={target === undefined ? 'auto' : target === null ? 'new' : String(target)}
            onChange={(e) => {
              const value = e.currentTarget.value;
              const id = value === 'auto' ? undefined : value === 'new' ? null : Number(value);
              useChatStore.setState((s) => ({
                taskTargetByChannel: { ...s.taskTargetByChannel, [channelId]: id },
              }));
            }}
          >
            <option value="auto">自动识别任务</option>
            <option value="new">新任务</option>
            {typeof target === 'number' && !tasks?.some((t) => t.taskId === target) && (
              <option value={target} disabled>
                原任务待核对
              </option>
            )}
            {tasks?.map((task) => (
              <option key={task.taskId} value={task.taskId}>
                追问 #{task.taskId} · {task.title} · {task.groupName}
              </option>
            ))}
          </select>
        </>
      )}
      {!!queued?.length && (
        <details key={channelId}>
          <summary>
            {queued.some((item) => item.legacyUnconfirmed) ? '升级前的请求待核对' : '排队归属'} ·{' '}
            {queued.length}
          </summary>
          {queued.map((item) => (
            <form
              className="routing-planner-row"
              key={item.queueItemId + '-' + item.version}
              onSubmit={(event) => {
                event.preventDefault();
                const value = new FormData(event.currentTarget).get('task');
                if (!value || saving) return;
                setIssue('');
                setSaving(true);
                void getSharedApiClient()
                  .changeChannelTask(channelId, {
                    action: 'retarget',
                    queueItemId: item.queueItemId,
                    targetTaskId: value === 'new' ? null : Number(value),
                    expectedVersion: item.version,
                    confirmReviewed: item.legacyUnconfirmed,
                  })
                  .then((data) =>
                    useChatStore.setState((s) => ({
                      channelTasks: { ...s.channelTasks, [channelId]: data },
                    })),
                  )
                  .catch((err) =>
                    setIssue(err instanceof Error ? err.message : '排队请求已更新，请重新核对。'),
                  )
                  .finally(() => {
                    setSaving(false);
                    setRefresh((n) => n + 1);
                  });
              }}
            >
              <span>
                {item.title || '附件'} · {item.groupName ?? '待确认'}
              </span>
              <select
                aria-label={'排队归属 · ' + item.title}
                className="filter-select"
                name="task"
                defaultValue={item.targetTaskId ?? 'new'}
                disabled={saving}
              >
                <option value="new">新任务</option>
                {tasks?.map((t) => (
                  <option key={t.taskId} value={t.taskId}>
                    #{t.taskId} · {t.title}
                  </option>
                ))}
              </select>
              <button className="btn btn--secondary btn--sm" type="submit" disabled={saving}>
                {item.legacyUnconfirmed ? '已核对未执行，继续排队' : '更改排队归属'}
              </button>
            </form>
          ))}
          {issue && <span role="alert">{issue}</span>}
        </details>
      )}
      {failed && (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => setRefresh((n) => n + 1)}
        >
          重试读取任务
        </button>
      )}
    </div>
  );
}
