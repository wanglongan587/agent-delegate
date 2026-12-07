import type { AssetBackupEntry } from '@agent-delegate/shared';
import { History, RotateCcw, X } from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { Badge, Button } from '../ui/index.js';

export interface BackupsPopoverProps {
  readonly open: boolean;
  readonly backups: readonly AssetBackupEntry[];
  readonly loading: boolean;
  readonly mutating: boolean;
  readonly onRestore: (backupId: string) => Promise<void>;
  readonly onClose: () => void;
}

function reasonLabel(reason: AssetBackupEntry['reason']): string {
  switch (reason) {
    case 'skill_sync':
      return '技能同步';
    case 'mcp_sync':
      return 'MCP 同步';
    case 'memory_sync':
      return '记忆同步';
    case 'conflict_resolve':
      return '冲突解决';
    case 'absorb':
      return '吸纳入库';
  }
}

export function BackupsPopover({
  open,
  backups,
  loading,
  mutating,
  onRestore,
  onClose,
}: BackupsPopoverProps): ReactElement | null {
  const [confirmBackupId, setConfirmBackupId] = useState<string | null>(null);

  if (!open) {
    return null;
  }

  return (
    <section
      className="backup-popover"
      role="region"
      aria-label="资产同步回滚快照（最多 30 份）"
    >
      <div className="backup-popover-head">
        <div className="row-sm min-w-0">
          <History size={14} strokeWidth={1.5} />
          <strong>滚动回滚快照 ({backups.length}/30)</strong>
        </div>
        <Button size="sm" variant="ghost" aria-label="关闭快照面板" onClick={onClose}>
          <X size={14} strokeWidth={1.5} />
        </Button>
      </div>

      <div className="backup-list scroller">
        {loading ? (
          <div className="muted text-base" style={{ padding: '12px' }}>
            正在读取本地快照清单…
          </div>
        ) : backups.length === 0 ? (
          <div className="muted text-base" style={{ padding: '12px' }}>
            暂无历史快照。每次跨端同步或冲突解决前均会自动备份原始文件（保留最近 30 份）。
          </div>
        ) : (
          backups.map((entry) => {
            const isConfirming = confirmBackupId === entry.backupId;
            return (
              <div key={entry.backupId} className="backup-item">
                <div className="row-between-wrap">
                  <div className="row-wrap min-w-0">
                    <Badge variant="info">{entry.targetCli}</Badge>
                    <Badge>{reasonLabel(entry.reason)}</Badge>
                    <span className="muted mono text-xs">
                      {entry.storageKind === 'directory_tree' ? '目录树' : '单文件'}
                    </span>
                    <span
                      className="muted mono text-xs"
                      title={formatFullTimestamp(entry.createdAt)}
                    >
                      {formatRelativeTime(entry.createdAt)}
                    </span>
                  </div>
                  <div className="row-xs shrink-0">
                    {isConfirming ? (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={mutating}
                          onClick={() => setConfirmBackupId(null)}
                        >
                          取消
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          loading={mutating}
                          onClick={() => {
                            void onRestore(entry.backupId).then(() => {
                              setConfirmBackupId(null);
                            });
                          }}
                        >
                          <RotateCcw size={14} strokeWidth={1.5} />
                          <span>确认恢复</span>
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        disabled={mutating}
                        onClick={() => setConfirmBackupId(entry.backupId)}
                      >
                        <RotateCcw size={14} strokeWidth={1.5} />
                        <span>恢复此快照</span>
                      </Button>
                    )}
                  </div>
                </div>

                <div className="text-base">{entry.summary}</div>
                <div className="muted mono text-xs backup-path">
                  {entry.targetPath}
                  {entry.originalSha256
                    ? ` · SHA-256 ${entry.originalSha256.slice(0, 12)}`
                    : entry.originalExisted
                      ? ''
                      : ' · 同步前不存在（恢复将移除受管文件）'}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
