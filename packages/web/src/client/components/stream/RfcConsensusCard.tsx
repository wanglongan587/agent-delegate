import type { RequirementCard } from '@agent-delegate/shared';
import { ArrowRight } from 'lucide-react';
import type { ReactElement } from 'react';
import { Badge, Button } from '../ui/index.js';

export interface RfcConsensusCardProps {
  readonly card: RequirementCard;
  readonly scenarioName: string | null;
  readonly targetPlannerTitle?: string | null;
  readonly handingOff: boolean;
  readonly onHandoff: () => void;
  readonly onNavigateToPlanner?: (channelId: string) => void;
}

export function RfcConsensusCard({
  card,
  scenarioName,
  targetPlannerTitle,
  handingOff,
  onHandoff,
  onNavigateToPlanner,
}: RfcConsensusCardProps): ReactElement {
  const isHandedOff = card.status === 'handed_off' && card.targetPlannerChannelId !== null;

  return (
    <section className="consensus-surface" aria-label="锁定架构决议">
      <div className="flex-between" style={{ flexWrap: 'wrap' }}>
        <div className="flex-row">
          <span className="alert-pill alert-pill--accent mono">CONSENSUS LOCKED</span>
          <strong>{card.title}</strong>
        </div>
        {scenarioName ? (
          <span className="muted text-xs">绑定场景：{scenarioName}</span>
        ) : null}
      </div>

      <div className="stack-sm text-base" style={{ maxWidth: '65ch' }}>
        {card.backgroundGoal ? <div className="secondary">{card.backgroundGoal}</div> : null}
        {card.agreedDecisions.map((decision, idx) => (
          <div key={`${idx}-${decision}`} className="secondary">
            • {decision}
          </div>
        ))}
        {card.excludedScope.length > 0 ? (
          <div className="muted text-xs" style={{ marginTop: '4px' }}>
            排除范围：{card.excludedScope.join('；')}
          </div>
        ) : null}
        {card.relatedCodePaths.length > 0 ? (
          <div className="muted mono text-xs">
            关联路径：{card.relatedCodePaths.join(', ')}
          </div>
        ) : null}
      </div>

      <div
        className="flex-between"
        style={{ paddingTop: '8px', borderTop: '1px solid var(--border-hairline)', flexWrap: 'wrap' }}
      >
        <span className="muted text-xs">转交后保留双向溯源并自动继承当前业务场景</span>
        {isHandedOff && card.targetPlannerChannelId !== null ? (
          <div className="row-sm">
            <Badge variant="success">已转交主控执行</Badge>
            {onNavigateToPlanner ? (
              <Button
                size="sm"
                onClick={() => onNavigateToPlanner(card.targetPlannerChannelId!)}
              >
                <span>前往：{targetPlannerTitle ?? card.targetPlannerChannelId}</span>
                <ArrowRight size={14} strokeWidth={1.5} />
              </Button>
            ) : null}
          </div>
        ) : (
          <Button variant="primary" loading={handingOff} onClick={onHandoff}>
            <span>转交主控启动执行</span>
            <ArrowRight size={14} strokeWidth={1.5} />
          </Button>
        )}
      </div>
    </section>
  );
}
