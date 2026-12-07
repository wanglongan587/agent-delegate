import type {
  ContextDeliveryReceipt,
  RosterAgent,
  ScenarioProfile,
} from '@agent-delegate/shared';
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Check,
  Layers,
  Server,
  Shield,
  X,
} from 'lucide-react';
import { type ReactElement } from 'react';
import { formatFullTimestamp } from '../../lib/format-time.js';
import { Badge, Button } from '../ui/index.js';

export interface ReceiptPopoverProps {
  readonly open: boolean;
  readonly receipt: ContextDeliveryReceipt | null;
  readonly activeScenario: ScenarioProfile | null;
  readonly activeRole: RosterAgent | undefined;
  readonly promotingSkillId: string | null;
  readonly promoteError: string | null;
  readonly onPromoteSkill: (skillId: string, roleId: string, scenarioId: string) => Promise<void>;
  readonly onClose: () => void;
}

function formatBytesLabel(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function ReceiptPopover({
  open,
  receipt,
  activeScenario,
  activeRole,
  promotingSkillId,
  promoteError,
  onPromoteSkill,
  onClose,
}: ReceiptPopoverProps): ReactElement | null {
  if (!open) {
    return null;
  }

  const targetScenarioId = receipt?.scenarioProfileId ?? activeScenario?.id ?? null;
  const targetRoleId = receipt?.roleId ?? activeRole?.id ?? null;
  const rolePermanentSkillIds = new Set(activeRole?.skillIds ?? []);

  return (
    <div
      id="pop-receipt"
      className="receipt-popover"
      role="dialog"
      aria-label="上下文交付回执详情"
    >
      <div className="receipt-popover-head">
        <div className="row-sm min-w-0">
          <Layers size={14} strokeWidth={1.5} className="text-accent shrink-0" />
          <strong className="truncate">
            上下文交付回执
            {activeScenario ? ` · ${activeScenario.name}` : ''}
          </strong>
        </div>
        <Button size="sm" variant="ghost" aria-label="关闭回执详情" onClick={onClose}>
          <X size={14} strokeWidth={1.5} />
        </Button>
      </div>

      {receipt === null ? (
        <div className="receipt-popover-body">
          <div className="secondary text-base">
            尚未收到该对话的运行回执。发送任务后，系统将基于真实事件流记录记忆注入、技能读取与 MCP 调用凭证。
          </div>
          {activeScenario !== null ? (
            <div className="surface-card">
              <div className="row-between">
                <span className="text-base">待装配场景预算</span>
                <Badge>{activeScenario.isolationMode}</Badge>
              </div>
              <div className="muted mono text-xs">
                记忆 {activeScenario.memoryBlockIds.length} 块 · MCP {activeScenario.mcpMounts.length} 个 · 技能授权 {activeScenario.roleSkillGrants.length} 条
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="receipt-popover-body scroller">
          {promoteError !== null ? (
            <div role="alert" className="form-error">
              {promoteError}
            </div>
          ) : null}

          {receipt.warnings && receipt.warnings.length > 0 ? (
            <div className="status-banner warning">
              <div className="stack-xs">
                {receipt.warnings.map((w, idx) => (
                  <div key={idx} className="row-sm">
                    <AlertTriangle size={14} strokeWidth={1.5} className="text-warning shrink-0" />
                    <span className="text-xs">{w}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="receipt-section">
            <div className="receipt-section-head">
              <span className="row-xs">
                <Shield size={14} strokeWidth={1.5} />
                <strong>工作区隔离配置</strong>
              </span>
              <Badge variant="info" className="mono">
                {receipt.isolationMode}
              </Badge>
            </div>
            <div className="receipt-meta-grid mono text-xs">
              <span>引擎：{receipt.adapterId}{receipt.model ? ` · ${receipt.model}` : ''}</span>
              {receipt.worktreePath ? (
                <span className="truncate" title={receipt.worktreePath}>
                  工作树：{receipt.worktreePath}
                </span>
              ) : null}
              {receipt.snapshotId ? (
                <span className="truncate" title={receipt.snapshotId}>
                  快照：{receipt.snapshotId}
                </span>
              ) : null}
              <span className="muted truncate" title={receipt.overlayDir}>
                隔离层：{receipt.overlayDir}
              </span>
            </div>
          </div>

          <div className="receipt-section">
            <div className="receipt-section-head">
              <span className="row-xs">
                <BookOpen size={14} strokeWidth={1.5} />
                <strong>记忆块 ({receipt.memoryBlocks.length})</strong>
              </span>
              <span className="muted mono text-xs">
                {formatBytesLabel(
                  receipt.memoryBlocks.reduce((acc, m) => acc + m.bytes, 0),
                )}
              </span>
            </div>
            {receipt.memoryBlocks.length === 0 ? (
              <div className="muted text-xs">未注入记忆块</div>
            ) : (
              <div className="stack-xs">
                {receipt.memoryBlocks.map((mem) => (
                  <div key={mem.blockId} className="receipt-item-row">
                    <div className="stack-xs min-w-0">
                      <span className="text-base truncate">{mem.title}</span>
                      <span className="muted mono text-xs">
                        {mem.name} · {formatBytesLabel(mem.bytes)}
                      </span>
                    </div>
                    <Badge variant="success">已注入 ({mem.status})</Badge>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="receipt-section">
            <div className="receipt-section-head">
              <span className="row-xs">
                <Layers size={14} strokeWidth={1.5} />
                <strong>技能挂载与调用验证 ({receipt.skills.length})</strong>
              </span>
              <span className="muted mono text-xs">
                {receipt.skills.filter((s) => s.status === 'verified_used').length} 已验证
              </span>
            </div>
            {receipt.skills.length === 0 ? (
              <div className="muted text-xs">未挂载技能</div>
            ) : (
              <div className="stack-xs">
                {receipt.skills.map((sk) => {
                  const isVerified = sk.status === 'verified_used';
                  const isPermanent = rolePermanentSkillIds.has(sk.skillId);
                  const canPromote =
                    targetScenarioId !== null && targetRoleId !== null && !isPermanent;

                  return (
                    <div key={sk.skillId} className="receipt-item-row">
                      <div className="stack-xs min-w-0">
                        <div className="row-wrap">
                          <strong className="mono text-xs">{sk.name}</strong>
                          <Badge variant={isVerified ? 'info' : 'warning'}>
                            {isVerified ? (
                              <>
                                <Check size={14} strokeWidth={1.5} />
                                <span>已调用验证</span>
                              </>
                            ) : (
                              <span>已挂载 (mounted)</span>
                            )}
                          </Badge>
                        </div>
                        {sk.verifiedAt ? (
                          <span className="muted mono text-xs">
                            验证时间：{formatFullTimestamp(sk.verifiedAt)}
                          </span>
                        ) : null}
                      </div>

                      <div className="row-xs shrink-0">
                        {isPermanent ? (
                          <Badge variant="success">已固化为长期技能</Badge>
                        ) : canPromote ? (
                          <Button
                            size="sm"
                            loading={promotingSkillId === sk.skillId}
                            disabled={promotingSkillId !== null}
                            onClick={() => {
                              void onPromoteSkill(sk.skillId, targetRoleId, targetScenarioId);
                            }}
                          >
                            <ArrowUpRight size={14} strokeWidth={1.5} />
                            <span>提升为角色长期技能</span>
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="receipt-section">
            <div className="receipt-section-head">
              <span className="row-xs">
                <Server size={14} strokeWidth={1.5} />
                <strong>MCP Hub 挂载与白名单 ({receipt.mcps.length})</strong>
              </span>
              <span className="muted mono text-xs">
                {receipt.mcps.filter((m) => m.status === 'verified_used').length} 已调用
              </span>
            </div>
            {receipt.mcps.length === 0 ? (
              <div className="muted text-xs">本次运行未挂载 MCP 服务</div>
            ) : (
              <div className="stack-xs">
                {receipt.mcps.map((mcp) => {
                  const isVerified = mcp.status === 'verified_used';
                  return (
                    <div key={mcp.mcpServerId} className="receipt-item-row">
                      <div className="stack-xs min-w-0">
                        <div className="row-wrap">
                          <strong className="mono text-xs">{mcp.name}</strong>
                          <Badge variant={isVerified ? 'info' : 'warning'}>
                            {isVerified ? (
                              <>
                                <Check size={14} strokeWidth={1.5} />
                                <span>已调用验证</span>
                              </>
                            ) : (
                              <span>已挂载 (mounted)</span>
                            )}
                          </Badge>
                          <span className="muted mono text-xs">
                            {mcp.enabledTools.length > 0
                              ? `白名单 ${mcp.enabledTools.length} 工具`
                              : '全部工具'}
                          </span>
                        </div>
                        {mcp.enabledTools.length > 0 ? (
                          <span className="muted mono text-xs truncate">
                            允许：{mcp.enabledTools.join(', ')}
                          </span>
                        ) : null}
                        {mcp.verifiedAt ? (
                          <span className="muted mono text-xs">
                            调用时间：{formatFullTimestamp(mcp.verifiedAt)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
