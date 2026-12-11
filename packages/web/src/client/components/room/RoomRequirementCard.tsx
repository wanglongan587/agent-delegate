import type { RequirementCard } from '@agent-delegate/shared';
import { AlertTriangle, FileText, Undo2 } from 'lucide-react';
import { type ReactElement } from 'react';
import { Button } from '../ui/index.js';

/**
 * M3 需求卡（07 §4 S5）。两种形态：
 * - `room`：圆桌里的卡，带「转交规划（新建干净频道）」。
 * - `handoff`：转交后新频道里的卡，带「回到圆桌原发言」。
 *
 * 诚实规则：没有可靠来源的栏位（已敲定决策 / 排除范围）如实写「本轮未能从对话中确定」，
 * 不填演示文案；未决与相关路径为空时也如实说明。
 */

export interface RoomRequirementCardProps {
  readonly card: RequirementCard;
  readonly variant: 'room' | 'handoff';
  readonly busy?: boolean;
  readonly onHandoff?: () => void;
  readonly onOpenTargetChannel?: (channelId: string) => void;
  readonly onBackToRoom?: () => void;
}

function listOrFallback(items: readonly string[], emptyText: string): string {
  return items.length > 0 ? items.join('；') : emptyText;
}

export function RoomRequirementCard({
  card,
  variant,
  busy = false,
  onHandoff,
  onOpenTargetChannel,
  onBackToRoom,
}: RoomRequirementCardProps): ReactElement {
  const handedOff = card.status === 'handed_off';
  return (
    <section
      className="room-card"
      id={variant === 'room' ? 'room-req-card' : 'handoff-req-card'}
      aria-label="需求卡"
    >
      <header className="room-card__head">
        <FileText size={14} strokeWidth={1.5} />
        <span className="room-card__title">
          {variant === 'room' ? `需求卡：${card.title}` : `需求卡（来自圆桌「${card.title}」）`}
        </span>
        <span className="chip">交接单</span>
      </header>

      <dl className="room-card__fields">
        <div className="room-card__field">
          <dt>背景目标</dt>
          <dd>{card.backgroundGoal}</dd>
        </div>
        <div className="room-card__field">
          <dt>已敲定决策</dt>
          <dd>{listOrFallback(card.agreedDecisions, '本轮未能从对话中确定')}</dd>
        </div>
        <div className="room-card__field">
          <dt>排除范围</dt>
          <dd>{listOrFallback(card.excludedScope, '本轮未能从对话中确定')}</dd>
        </div>
        <div className="room-card__field">
          <dt>未决</dt>
          <dd>{listOrFallback(card.unresolved, '没有未回应的点名')}</dd>
        </div>
        <div className="room-card__field">
          <dt>相关路径</dt>
          <dd className="mono">{listOrFallback(card.relatedCodePaths, '本轮没有记录到相关路径')}</dd>
        </div>
      </dl>

      {variant === 'room' ? (
        <footer className="room-card__foot">
          <Button
            size="sm"
            variant="primary"
            id="room-req-handoff"
            disabled={handedOff || busy}
            onClick={() => onHandoff?.()}
          >
            {handedOff ? '已转交' : busy ? '正在转交…' : '转交规划（新建干净频道）'}
          </Button>
          {handedOff && card.targetPlannerChannelId !== null && onOpenTargetChannel !== undefined ? (
            <Button
              size="sm"
              variant="ghost"
              id="room-req-open-target"
              onClick={() => onOpenTargetChannel(card.targetPlannerChannelId!)}
            >
              打开转交后的频道
            </Button>
          ) : null}
          <span className="room-card__note">
            转交会新建一条只带这张卡的规划频道，不会塞进已有线程。
          </span>
        </footer>
      ) : (
        <footer className="room-card__foot">
          <Button size="sm" variant="ghost" id="handoff-back-to-room" onClick={() => onBackToRoom?.()}>
            <Undo2 size={14} strokeWidth={1.5} />
            <span>回到圆桌原发言</span>
          </Button>
          <span className="room-card__note">
            这是一条干净的规划频道：只有这张卡，没有历史消息。
          </span>
        </footer>
      )}
    </section>
  );
}

export interface RoomUnresolvedBlockProps {
  readonly lines: readonly string[];
}

/** 未决区块：只在有真实未回应时出现（不写「暂无」占位）。 */
export function RoomUnresolvedBlock({ lines }: RoomUnresolvedBlockProps): ReactElement | null {
  if (lines.length === 0) {
    return null;
  }
  return (
    <div className="room-unresolved" id="room-unresolved">
      <AlertTriangle size={14} strokeWidth={1.5} />
      <div>
        <b>未决：</b>
        {lines.join('；')}
      </div>
    </div>
  );
}
