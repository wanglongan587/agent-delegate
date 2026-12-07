import type { WorktreeSnapshotItem } from '@agent-delegate/shared';
import { FileDiff, GitBranch, RotateCcw, ShieldCheck } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { useAppStore } from '../../stores/app-store.js';
import { Badge, Button, Modal } from '../ui/index.js';

function getPathLabel(fullPath: string): string {
  const clean = fullPath.replace(/\\/g, '/');
  const parts = clean.split('/').filter((p) => p.length > 0);
  if (parts.length <= 2) {
    return clean;
  }
  return parts.slice(-2).join('/');
}

function stateBadge(state: WorktreeSnapshotItem['state']): {
  readonly label: string;
  readonly variant: 'default' | 'success' | 'warning' | 'danger' | 'info';
} {
  switch (state) {
    case 'active':
      return { label: '活跃', variant: 'success' };
    case 'pruned':
      return { label: '已归档', variant: 'info' };
    case 'merged':
      return { label: '已合入', variant: 'default' };
    case 'abandoned':
      return { label: '已放弃', variant: 'warning' };
  }
}

export function WorktreeGcDialog(): ReactElement | null {
  const worktreeGcOpen = useAppStore((s) => s.worktreeGcOpen);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const worktreesByWorkspace = useAppStore((s) => s.worktreesByWorkspace);
  const setWorktreeGcOpen = useAppStore((s) => s.setWorktreeGcOpen);
  const loadWorkspaceWorktrees = useAppStore((s) => s.loadWorkspaceWorktrees);
  const restoreWorktreeSnapshot = useAppStore((s) => s.restoreWorktreeSnapshot);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const selectedWorkspace =
    workspaces.find((w) => w.id === selectedWorkspaceId) ?? null;
  const worktreeData =
    selectedWorkspaceId !== null ? worktreesByWorkspace[selectedWorkspaceId] : undefined;

  useEffect(() => {
    if (!worktreeGcOpen || selectedWorkspaceId === null) {
      return;
    }
    setLoading(true);
    setError(null);
    void loadWorkspaceWorktrees(selectedWorkspaceId)
      .then(() => {
        setLoading(false);
      })
      .catch((err) => {
        setLoading(false);
        setError(err instanceof Error ? err.message : '无法加载工作树快照列表。');
      });
  }, [worktreeGcOpen, selectedWorkspaceId, loadWorkspaceWorktrees]);

  if (!worktreeGcOpen) {
    return null;
  }

  const maxSlots = worktreeData?.maxSlots ?? 15;
  const activeCount = worktreeData?.activeCount ?? 0;
  const ratioPct = Math.min(100, Math.round((activeCount / Math.max(1, maxSlots)) * 100));
  const isNearLimit = activeCount >= Math.max(1, maxSlots - 2);
  const worktreeInclude = worktreeData?.worktreeInclude ?? selectedWorkspace?.worktreeInclude ?? [];
  const snapshots = worktreeData?.snapshots ?? [];
  const protectedCount =
    worktreeData?.protectedCount ??
    snapshots.filter((snap) => snap.state === 'active' && snap.protected).length;
  const reclaimableCount =
    worktreeData?.reclaimableCount ?? Math.max(0, activeCount - protectedCount);
  const allSlotsProtected = activeCount > 0 && reclaimableCount === 0;

  async function handleRestore(snap: WorktreeSnapshotItem): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    setRestoringId(snap.id);
    setError(null);
    try {
      const res = await restoreWorktreeSnapshot(selectedWorkspaceId, snap.id);
      pushNotification('success', '已还原工作树现场', res.worktreePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '还原工作树快照失败。';
      setError(msg);
      pushNotification('error', '还原失败', msg);
    } finally {
      setRestoringId(null);
    }
  }

  async function handleInspectInDiff(snap: WorktreeSnapshotItem): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    try {
      await loadWorkspaceDiff(selectedWorkspaceId, {
        scope: 'working_tree',
        snapshotId: snap.id,
      });
      setDiffPaneCollapsed(false);
      setWorktreeGcOpen(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '无法在 Diff 面板中加载快照对比。';
      setError(msg);
      pushNotification('error', '加载快照 Diff 失败', msg);
    }
  }

  return (
    <Modal
      open={worktreeGcOpen}
      onClose={() => setWorktreeGcOpen(false)}
      title="双层隔离工作树与快照回收"
      subtitle={selectedWorkspace ? selectedWorkspace.name : undefined}
      maxWidth={780}
      footer={
        <Button variant="primary" onClick={() => setWorktreeGcOpen(false)}>
          完成
        </Button>
      }
    >
      <div className="text-sm text-secondary">
        隔离工作树统一采用 Detached HEAD 创建以杜绝分支锁冲突，并按{' '}
        <code>.worktreeinclude</code> 自动同步本地未入库配置。最多滚动保留{' '}
        <strong>{maxSlots}</strong> 个活跃工作树，超限淘汰前自动写入{' '}
        <code>refs/delegate/snapshots/*</code> 快照以便随时还原。
      </div>

      <div className="stack-sm">
        <div className="row-between-wrap">
          <span className="row-sm mono text-sm">
            <GitBranch size={14} strokeWidth={1.5} />
            <span>
              已托管槽位：<strong>{activeCount} / {maxSlots}</strong>
            </span>
          </span>
          <div className="row-wrap">
            {worktreeInclude.length > 0 ? (
              worktreeInclude.map((pattern) => (
                <span key={pattern} className="badge mono">
                  {pattern}
                </span>
              ))
            ) : (
              <span className="text-xs text-muted">未配置 .worktreeinclude 规则</span>
            )}
          </div>
        </div>
        <div className="meter-bar" role="progressbar" aria-valuenow={activeCount} aria-valuemin={0} aria-valuemax={maxSlots}>
          <div
            className={`meter-fill${isNearLimit ? ' meter-fill--warn' : ''}`}
            style={{ width: `${ratioPct}%` }}
          />
        </div>
        {allSlotsProtected ? (
          <div className="status-banner warning" role="status">
            <span className="text-sm">
              全部槽位受保护 · 无可回收工作树（已受保护 {protectedCount} / {maxSlots}，活跃{' '}
              {activeCount} 个，可回收 {reclaimableCount} 个）
            </span>
          </div>
        ) : null}
      </div>

      {error !== null ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}

      {loading && snapshots.length === 0 ? (
        <div className="text-sm text-muted">正在加载工作树快照列表…</div>
      ) : snapshots.length === 0 ? (
        <div className="text-sm text-muted" style={{ padding: '16px 0' }}>
          当前工作空间暂无托管的隔离工作树或归档快照。
        </div>
      ) : (
        <div className="scroller-xy">
          <table className="data-table">
            <thead>
              <tr>
                <th>工作树 / 角色</th>
                <th>提交 / 逻辑引用</th>
                <th>状态</th>
                <th>最近使用</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {snapshots.map((snap) => {
                const badge = stateBadge(snap.state);
                const shortCommit = (snap.headCommit ?? snap.baseCommit).slice(0, 7);
                const canRestore = snap.snapshotRef !== null && snap.state !== 'active';
                const canInspect = snap.state === 'active' || snap.snapshotRef !== null;

                return (
                  <tr key={snap.id}>
                    <td className="mono text-sm">
                      <div className="font-semibold" title={snap.worktreePath}>
                        {getPathLabel(snap.worktreePath)}
                      </div>
                      {snap.roleTag ? (
                        <div className="text-xs text-muted">{snap.roleTag}</div>
                      ) : null}
                    </td>
                    <td className="mono text-sm text-muted">
                      <div>{shortCommit}</div>
                      {snap.branchName ? (
                        <div className="text-xs truncate" style={{ maxWidth: '180px' }} title={snap.branchName}>
                          {snap.branchName}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <div className="stack-xs">
                        <div className="row-xs">
                          <Badge variant={badge.variant}>{badge.label}</Badge>
                          <span className="text-xs text-muted mono">
                            {snap.changedFilesCount} 文件
                          </span>
                        </div>
                        {snap.protected ? (
                          <Badge variant="info">
                            <ShieldCheck size={14} strokeWidth={1.5} />
                            <span>
                              受保护
                              {snap.protectedReason === 'running'
                                ? ' · 运行中'
                                : snap.protectedReason === 'pinned'
                                  ? ' · 已置顶'
                                  : ''}
                            </span>
                          </Badge>
                        ) : null}
                      </div>
                    </td>
                    <td
                      className="text-sm text-secondary mono"
                      title={formatFullTimestamp(snap.lastUsedAt)}
                    >
                      {formatRelativeTime(snap.lastUsedAt)}
                    </td>
                    <td>
                      <div className="row-xs">
                        {canRestore ? (
                          <Button
                            size="sm"
                            loading={restoringId === snap.id}
                            disabled={restoringId !== null && restoringId !== snap.id}
                            onClick={() => {
                              void handleRestore(snap);
                            }}
                          >
                            <RotateCcw size={14} strokeWidth={1.5} />
                            <span>还原现场</span>
                          </Button>
                        ) : null}
                        {canInspect ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              void handleInspectInDiff(snap);
                            }}
                          >
                            <FileDiff size={14} strokeWidth={1.5} />
                            <span>在 Diff 中查看</span>
                          </Button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
