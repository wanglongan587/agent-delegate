import type { AssetConflictDetail, ResolveConflictRequest } from '@agent-delegate/shared';
import { AlertTriangle, ArrowDownToLine, Check, GitMerge, Upload } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';
import { Badge, Button, Modal } from '../ui/index.js';

export interface ConflictMergeDialogProps {
  readonly conflict: AssetConflictDetail | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onResolve: (req: ResolveConflictRequest) => Promise<void>;
  readonly onDismiss: () => void;
}

function assetKindLabel(kind: AssetConflictDetail['assetKind']): string {
  switch (kind) {
    case 'skill':
      return '技能 SKILL.md';
    case 'mcp_server':
      return 'MCP 配置';
    case 'memory_block':
      return '记忆与规则';
  }
}

export function ConflictMergeDialog({
  conflict,
  busy,
  error,
  onResolve,
  onDismiss,
}: ConflictMergeDialogProps): ReactElement | null {
  const [mergedContent, setMergedContent] = useState('');

  useEffect(() => {
    if (conflict !== null) {
      setMergedContent(conflict.localContent);
    }
  }, [conflict]);

  if (conflict === null) {
    return null;
  }

  return (
    <Modal
      open={true}
      onClose={() => {
        if (!busy) {
          onDismiss();
        }
      }}
      title={`同步冲突合并 · ${conflict.assetName}`}
      subtitle={`${assetKindLabel(conflict.assetKind)} · ${conflict.targetCli} · ${conflict.targetPath}`}
      maxWidth={900}
    >
      <div className="stack-md">
        <div className="status-banner warning">
          <div className="row-sm">
            <AlertTriangle size={14} strokeWidth={1.5} className="text-warning shrink-0" />
            <span className="text-base">
              检测到外部工具文件与中央资产库均发生变更（SHA-256 不一致），请选择解决策略：
            </span>
          </div>
          <div className="row-xs">
            <Badge className="mono">中央 {conflict.localSha256.slice(0, 8)}</Badge>
            <Badge variant="warning" className="mono">
              外部 {conflict.externalSha256.slice(0, 8)}
            </Badge>
          </div>
        </div>

        {error !== null ? (
          <div role="alert" className="form-error">
            {error}
          </div>
        ) : null}

        <div className="conflict-grid">
          <div className="conflict-pane">
            <div className="conflict-pane-head">
              <strong>中央资产库</strong>
              <span className="muted mono text-xs">{conflict.localSha256.slice(0, 12)}</span>
            </div>
            <pre className="code-block conflict-code">{conflict.localContent || '(空内容)'}</pre>
          </div>

          <div className="conflict-pane">
            <div className="conflict-pane-head">
              <strong>外部工具文件</strong>
              <span className="muted mono text-xs truncate" title={conflict.targetPath}>
                {conflict.targetPath}
              </span>
            </div>
            <pre className="code-block conflict-code">{conflict.externalContent || '(空内容)'}</pre>
          </div>
        </div>

        <div className="field">
          <label htmlFor="conflict-manual-merge-input">手动合并结果（用于「手动合并后同步」）</label>
          <textarea
            id="conflict-manual-merge-input"
            aria-label="手动合并内容"
            className="textarea mono"
            rows={8}
            value={mergedContent}
            onChange={(e) => setMergedContent(e.target.value)}
            disabled={busy}
          />
        </div>

        <div className="row-between-wrap">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDismiss}>
            暂不处理
          </Button>
          <div className="row-wrap">
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                void onResolve({
                  assetKind: conflict.assetKind,
                  assetId: conflict.assetId,
                  targetCli: conflict.targetCli,
                  resolution: 'keep_local',
                });
              }}
            >
              <Upload size={14} strokeWidth={1.5} />
              <span>保留中央版本并覆盖</span>
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                void onResolve({
                  assetKind: conflict.assetKind,
                  assetId: conflict.assetId,
                  targetCli: conflict.targetCli,
                  resolution: 'accept_external',
                });
              }}
            >
              <ArrowDownToLine size={14} strokeWidth={1.5} />
              <span>吸纳外部更改至中央库</span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              disabled={busy}
              onClick={() => {
                void onResolve({
                  assetKind: conflict.assetKind,
                  assetId: conflict.assetId,
                  targetCli: conflict.targetCli,
                  resolution: 'manual_merge',
                  mergedContent,
                });
              }}
            >
              {busy ? (
                <Check size={14} strokeWidth={1.5} />
              ) : (
                <GitMerge size={14} strokeWidth={1.5} />
              )}
              <span>手动合并后同步</span>
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
