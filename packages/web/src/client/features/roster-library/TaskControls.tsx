import type { ChangeChannelTaskRequest } from '@agent-delegate/contracts';
import { useState } from 'react';
import { getSharedApiClient } from '../../shared/state/app-store.js';
import { Button } from '../../shared/ui/index.js';
import { useChatStore } from '../thread-stream/model.js';

export function TaskControls({ channelId, taskId }: { channelId: string; taskId: number }) {
  const data = useChatStore((s) => s.channelTasks[channelId]);
  const messages = useChatStore((s) => s.messagesByChannel[channelId]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [messageId, setMessageId] = useState<number>();
  const [to, setTo] = useState('');
  const task = data?.tasks.find((t) => t.taskId === taskId);
  if (!task || !data) return null;
  const owned =
    messages?.filter((m) => {
      if (m.senderType !== 'user' || m.metadata.offstage) return false;
      const corrected = data.corrections?.find((c) => c.messageId === m.id);
      return (
        (corrected
          ? (corrected.targetTaskId ?? m.id)
          : (m.metadata.routingReceipt?.taskMessageId ?? m.id)) === taskId
      );
    }) ?? [];
  const selected = owned.find((m) => m.id === messageId) ?? owned.at(-1);
  async function update(input: ChangeChannelTaskRequest) {
    setBusy(true);
    setResult('');
    const api = getSharedApiClient();
    try {
      const next = await api.changeChannelTask(channelId, input);
      useChatStore.setState((s) => ({ channelTasks: { ...s.channelTasks, [channelId]: next } }));
      setResult(
        input.action === 'switch'
          ? '已登记，当前步骤结束后按新方案交接。'
          : '已登记纠正，保留原始记录和已发生的改动。',
      );
      setTo('');
    } catch (err) {
      setResult(err instanceof Error ? err.message : '操作失败，请核对最新任务。');
      const latest = await api.listChannelTasks(channelId).catch(() => null);
      if (latest?.tasks)
        useChatStore.setState((s) => ({
          channelTasks: { ...s.channelTasks, [channelId]: latest },
        }));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="task-controls">
      <div className="routing-planner-row">
        <strong>
          {task.title} · {task.groupName} v{task.revision}
        </strong>
        <Button
          size="sm"
          disabled={busy}
          variant="ghost"
          onClick={() => void update({ action: 'switch', taskId, expectedVersion: task.version })}
        >
          本任务也切换
        </Button>
        <span>当前步骤结束后，后续步骤使用新任务方案。</span>
      </div>
      {selected && (
        <div className="routing-planner-row">
          <select
            className="filter-select"
            aria-label="要纠正的消息"
            value={selected.id}
            disabled={busy}
            onChange={(e) => setMessageId(Number(e.currentTarget.value))}
          >
            {owned.map((m) => (
              <option key={m.id} value={m.id}>
                #{m.id} · {m.content.slice(0, 42) || '附件'}
              </option>
            ))}
          </select>
          <select
            className="filter-select"
            aria-label="纠正目标"
            value={to}
            disabled={busy}
            onChange={(e) => setTo(e.currentTarget.value)}
          >
            <option value="">选择正确的任务</option>
            <option value="new">新任务</option>
            {data.tasks
              .filter((t) => t.taskId !== taskId)
              .map((t) => (
                <option key={t.taskId} value={t.taskId}>
                  #{t.taskId} · {t.title}
                </option>
              ))}
          </select>
          <Button
            size="sm"
            disabled={busy || !to}
            variant="secondary"
            onClick={() =>
              void update({
                action: 'correct',
                taskId,
                expectedVersion: task.version,
                messageId: selected.id,
                targetTaskId: to === 'new' ? null : Number(to),
              })
            }
          >
            纠正归属
          </Button>
        </div>
      )}
      {result && <span role="status">{result}</span>}
    </div>
  );
}
