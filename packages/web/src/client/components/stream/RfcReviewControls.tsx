import { RFC_RULES, type ChannelMember, type RfcRule, type RosterAgent } from '@agent-delegate/shared';
import { Lock, RefreshCw, Users } from 'lucide-react';
import type { ReactElement } from 'react';
import { Button } from '../ui/index.js';

export function rfcRuleLabel(rule: RfcRule): string {
  switch (rule) {
    case 'debate':
      return '红蓝对抗';
    case 'audit':
      return '边界挑刺';
    case 'roundtable':
      return '自由研讨';
  }
}

export interface RfcSeatStripProps {
  readonly members: readonly ChannelMember[];
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly onOpenMembers: () => void;
}

export function RfcSeatStrip({
  members,
  rosterMap,
  onOpenMembers,
}: RfcSeatStripProps): ReactElement {
  return (
    <div className="rfc-strip" aria-label="评审席位">
      <div className="flex-row" style={{ flexWrap: 'wrap', gap: '14px' }}>
        <span className="muted text-xs">评审席位（只读探查，严禁写入）</span>
        {members.map((member) => {
          const agent = rosterMap.get(member.rosterAgentId);
          const mono =
            agent?.monogram ??
            (agent?.displayName ?? member.rosterAgentId).slice(0, 2).toUpperCase();
          const stance = member.stanceRole ?? member.roleInRoom;
          return (
            <span key={member.rosterAgentId} className="flex-row text-xs" style={{ gap: '6px' }}>
              <span
                className={`monogram monogram--sm ${agent?.canDelegate ? 'monogram--orchestrator' : 'monogram--specialist'}`}
              >
                {mono}
              </span>
              <strong>{agent?.displayName ?? member.rosterAgentId}</strong>
              {stance ? <span className="muted">{stance}</span> : null}
            </span>
          );
        })}
      </div>
      <Button size="sm" variant="ghost" onClick={onOpenMembers}>
        <Users size={14} strokeWidth={1.5} />
        <span>{members.length} 位成员</span>
      </Button>
    </div>
  );
}

export interface RfcFooterControlsProps {
  readonly rfcRule: RfcRule;
  readonly hasMessages: boolean;
  readonly consensusLocked: boolean;
  readonly synthesizing: boolean;
  readonly onChangeRule: (rule: RfcRule) => void;
  readonly onNextRound: () => void;
  readonly onSynthesize: () => void;
}

export function RfcFooterControls({
  rfcRule,
  hasMessages,
  consensusLocked,
  synthesizing,
  onChangeRule,
  onNextRound,
  onSynthesize,
}: RfcFooterControlsProps): ReactElement | null {
  if (!hasMessages) {
    return null;
  }

  return (
    <div className="rfc-strip" aria-label="评审室议事控制">
      <span className="secondary text-xs">
        {consensusLocked
          ? '架构决议已锁定，可直接转交主控角色启动执行。'
          : '当前处于多角色交叉评审阶段，可继续追问或收敛锁定决议'}
      </span>

      <div className="row-wrap">
        <div className="segmented" role="group" aria-label="切换评审议事规则">
          {RFC_RULES.map((rule) => (
            <button
              key={rule}
              type="button"
              className="segmented-btn"
              aria-pressed={rfcRule === rule}
              onClick={() => onChangeRule(rule)}
            >
              {rfcRuleLabel(rule)}
            </button>
          ))}
        </div>
        <Button size="sm" onClick={onNextRound}>
          <RefreshCw size={14} strokeWidth={1.5} />
          <span>下一轮质询</span>
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={synthesizing}
          onClick={onSynthesize}
        >
          <Lock size={14} strokeWidth={1.5} />
          <span>收敛并锁定决议</span>
        </Button>
      </div>
    </div>
  );
}
