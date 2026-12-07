import type {
  ContextDeliveryReceipt,
  RosterAgent,
  ScenarioProfile,
} from '@agent-delegate/shared';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Shield,
  X,
} from 'lucide-react';
import { type ReactElement, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useAssetScenarioStore } from '../../stores/asset-scenario-store.js';
import type { SettingsSection } from '../../stores/types.js';
import { ReceiptPopover } from './ReceiptPopover.js';

export interface ScenarioReceiptRailProps {
  readonly activeScenario: ScenarioProfile | null;
  readonly receipt: ContextDeliveryReceipt | null;
  readonly activeRole: RosterAgent | undefined;
  readonly hasActiveRun: boolean;
  readonly onOpenSettings: (section: SettingsSection) => void;
  readonly onDetachScenario: () => void;
}

function shortPathTail(p: string): string {
  const clean = p.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || clean;
}

export function ScenarioReceiptRail({
  activeScenario,
  receipt,
  activeRole,
  hasActiveRun,
  onOpenSettings,
  onDetachScenario,
}: ScenarioReceiptRailProps): ReactElement | null {
  const promoteSkillToRole = useAssetScenarioStore((s) => s.promoteSkillToRole);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const rosterAgents = useAppStore((s) => s.rosterAgents);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [promotingSkillId, setPromotingSkillId] = useState<string | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);

  const receiptRole = useMemo(() => {
    if (receipt?.roleId) {
      return rosterAgents.find((a) => a.id === receipt.roleId) ?? activeRole;
    }
    return activeRole;
  }, [receipt?.roleId, rosterAgents, activeRole]);

  if (activeScenario === null && receipt === null) {
    return null;
  }

  const totalMemoryBytes = receipt
    ? receipt.memoryBlocks.reduce((acc, m) => acc + m.bytes, 0)
    : 0;
  const memoryCount = receipt
    ? receipt.memoryBlocks.length
    : (activeScenario?.memoryBlockIds.length ?? 0);

  const skillsMounted = receipt ? receipt.skills.length : (activeScenario?.roleSkillGrants.length ?? 0);
  const skillsVerified = receipt
    ? receipt.skills.filter((s) => s.status === 'verified_used').length
    : 0;

  const mcpsMounted = receipt ? receipt.mcps.length : (activeScenario?.mcpMounts.length ?? 0);
  const mcpsVerified = receipt
    ? receipt.mcps.filter((m) => m.status === 'verified_used').length
    : 0;
  const totalAllowlistTools = receipt
    ? receipt.mcps.reduce((acc, m) => acc + m.enabledTools.length, 0)
    : (activeScenario?.mcpMounts.reduce((acc, m) => acc + m.enabledTools.length, 0) ?? 0);

  const verifiedTotal = skillsVerified + mcpsVerified;
  const verifiableTotal = skillsMounted + mcpsMounted;

  const isolationSummary = receipt
    ? receipt.worktreePath
      ? shortPathTail(receipt.worktreePath)
      : receipt.snapshotId
        ? receipt.snapshotId
        : receipt.isolationMode
    : (activeScenario?.isolationMode ?? 'local');

  const hasWarnings = (receipt?.warnings?.length ?? 0) > 0;

  async function handlePromoteSkill(
    skillId: string,
    roleId: string,
    scenarioId: string,
  ): Promise<void> {
    setPromotingSkillId(skillId);
    setPromoteError(null);
    try {
      const res = await promoteSkillToRole(scenarioId, {
        roleId,
        skillId,
        alsoAddToScenario: true,
      });
      pushNotification(
        'success',
        '已提升为角色长期技能',
        `角色「${res.role.displayName}」已永久持有该技能。`,
      );
    } catch (err) {
      setPromoteError(err instanceof Error ? err.message : '提升为角色长期技能失败。');
    } finally {
      setPromotingSkillId(null);
    }
  }

  return (
    <div className="scenario-rail-wrap">
      <div className="scenario-rail" aria-label="当前业务场景与上下文交付回执">
        <div className="scenario-rail-left">
          <span
            className={`status-dot ${
              hasActiveRun
                ? 'status-dot--run status-dot--pulse'
                : verifiedTotal > 0
                  ? 'status-dot--ok'
                  : 'status-dot--run'
            }`}
            aria-hidden="true"
          />
          <span className="scenario-rail-name">
            {activeScenario?.name ?? '运行上下文回执'}
          </span>

          <div className="scenario-rail-items">
            <span className="receipt-chip" title="已注入上下文的记忆字节统计">
              <span>
                记忆 {memoryCount} 块
                {receipt ? ` (${(totalMemoryBytes / 1024).toFixed(1)} KB · 已注入)` : ''}
              </span>
            </span>

            <span
              className={`receipt-chip${skillsVerified > 0 ? ' receipt-chip--verified' : ''}`}
              title="技能挂载与真实读取验证计数"
            >
              {skillsVerified > 0 ? <Check size={14} strokeWidth={1.5} /> : null}
              <span>
                技能 {skillsVerified}/{skillsMounted}
                {receipt ? ` (${skillsVerified} 已调用 · ${skillsMounted} 已挂载)` : ''}
              </span>
            </span>

            <span
              className={`receipt-chip${mcpsVerified > 0 ? ' receipt-chip--verified' : ''}`}
              title="MCP Hub 挂载与工具调用验证"
            >
              {mcpsVerified > 0 ? <Check size={14} strokeWidth={1.5} /> : null}
              <span>
                MCP {mcpsVerified}/{mcpsMounted}
                {totalAllowlistTools > 0 ? ` · ${totalAllowlistTools} 白名单` : ''}
              </span>
            </span>

            <span className="receipt-chip" title="工作区隔离配置">
              <Shield size={14} strokeWidth={1.5} />
              <span>工作区隔离配置: {isolationSummary}</span>
            </span>

            {hasWarnings ? (
              <span
                className="receipt-chip receipt-chip--warn"
                title={receipt?.warnings?.join('；')}
              >
                <AlertTriangle size={14} strokeWidth={1.5} />
                <span>能力提示</span>
              </span>
            ) : null}
          </div>
        </div>

        <div className="row-xs shrink-0">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            style={{ color: 'var(--accent)', fontWeight: 500 }}
            aria-expanded={popoverOpen}
            onClick={() => setPopoverOpen((prev) => !prev)}
          >
            <span>
              {receipt
                ? `回执 ${verifiedTotal}/${verifiableTotal} 已验证`
                : '回执预览'}
            </span>
            <ChevronDown size={14} strokeWidth={1.5} />
          </button>

          {activeScenario !== null ? (
            <>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => onOpenSettings('scenarios')}
              >
                管理场景
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--icon"
                aria-label="卸下当前场景"
                onClick={onDetachScenario}
              >
                <X size={14} strokeWidth={1.5} />
              </button>
            </>
          ) : null}
        </div>
      </div>

      <ReceiptPopover
        open={popoverOpen}
        receipt={receipt}
        activeScenario={activeScenario}
        activeRole={receiptRole}
        promotingSkillId={promotingSkillId}
        promoteError={promoteError}
        onPromoteSkill={handlePromoteSkill}
        onClose={() => setPopoverOpen(false)}
      />
    </div>
  );
}
