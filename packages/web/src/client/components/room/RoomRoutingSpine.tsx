import type { GroupRoutingReasonCode } from '@agent-delegate/shared';
import { Sparkles, UserCheck } from 'lucide-react';
import type { ReactElement } from 'react';
import {
  memberDisplayName,
  type NextSpeaker,
  type RoomMemberLike,
  routingReasonWord,
} from '../../lib/room-model.js';
import { Button } from '../ui/index.js';

export interface LastRealRoutingSummary {
  readonly speakerId: string | null;
  readonly reasonCode: GroupRoutingReasonCode;
  readonly reason: string | null;
}

export interface RoomRoutingSpineProps {
  readonly lastRealRouting: LastRealRoutingSummary | null;
  readonly next: NextSpeaker | null;
  readonly membersLoading?: boolean;
  readonly members: readonly RoomMemberLike[];
  readonly pickedAgentId: string | null;
  readonly pickOpen: boolean;
  readonly onTogglePick: () => void;
  readonly onPick: (agentId: string) => void;
  readonly onCancelPick: () => void;
}

function monogram(member: RoomMemberLike): string {
  const trimmed = member.displayName.trim();
  if (trimmed.length === 0) {
    return member.id.slice(0, 2).toUpperCase();
  }
  const words = trimmed.split(/\s+/);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

function monogramOf(agentId: string, members: readonly RoomMemberLike[]): string {
  const member = members.find((m) => m.id === agentId);
  return member === undefined ? agentId.slice(0, 2).toUpperCase() : monogram(member);
}

/**
 * 队列条理由：未回应的点名只写派生出的事实短句（「被点名，尚未发言」），
 * 完整句子（谁点名了谁）已经由未决区块与需求卡「未决」栏承担，同屏不重复四遍；
 * 完整原句保留在 `title` 里，可悬停查看。
 */
function queueReasonText(next: NextSpeaker): string {
  return next.reasonCode === 'unanswered_mention' ? '被点名，尚未发言' : next.reasonText;
}

/**
 * Compact single-axis room routing spine combining the last real routing decision,
 * next-speaker prediction (honestly labeled as prediction), and on-demand @点名 picker.
 */
export function RoomRoutingSpine({
  lastRealRouting,
  next,
  membersLoading = false,
  members,
  pickedAgentId,
  pickOpen,
  onTogglePick,
  onPick,
  onCancelPick,
}: RoomRoutingSpineProps): ReactElement {
  const enabledMembers = members.filter((m) => m.enabled);

  return (
    <div className="room-routing-spine">
      <div className="room-queue" id="room-queue">
        {lastRealRouting !== null ? (
          <span className="room-routing-inline" id="room-routing">
            <span className="room-routing__label">上次路由：</span>
            <span className="room-routing__who">
              {memberDisplayName(members, lastRealRouting.speakerId)}
            </span>
            <span className="room-routing__why" id="room-routing-why">
              {routingReasonWord(lastRealRouting.reasonCode)}
            </span>
            {lastRealRouting.reason !== null && lastRealRouting.reason.length > 0 ? (
              <span className="room-routing__raw mono" title="路由器原话">
                {lastRealRouting.reason}
              </span>
            ) : null}
            <span className="room-routing-sep" aria-hidden="true">·</span>
          </span>
        ) : null}

        <Sparkles size={14} strokeWidth={1.5} className="shrink-0" />
        <span className="room-queue__label">下一位：</span>
        {membersLoading ? (
          <span className="room-queue__why" id="room-next-reason">
            理由：正在读取房间成员…
          </span>
        ) : next !== null ? (
          <>
            <span className="mono room-queue__badge">{monogramOf(next.agentId, members)}</span>
            <span className="room-queue__who" id="room-next-who">
              {next.agentName}
            </span>
            <span className="room-queue__why" id="room-next-reason" title={next.reasonText}>
              理由：{queueReasonText(next)}
            </span>
          </>
        ) : (
          <span className="room-queue__why" id="room-next-reason">
            理由：房间里没有可以轮到的下一位（只有一位成员，或没有可用成员）
          </span>
        )}
        <span className="room-queue__spacer" />
        {/* 复核 P3-1：这是预测，不是已决定的下一位——如实标注。宽屏只留「预测」标记，完整说明在 title 与窄屏文本里。 */}
        <span
          className="room-queue__note"
          id="room-next-prediction"
          title="预测 · 实际由默认回复策略或路由模型决定"
        >
          预测
          <span className="room-queue__note-detail"> · 实际由默认回复策略或路由模型决定</span>
        </span>
        <Button size="sm" variant="ghost" id="room-pick-open" onClick={onTogglePick}>
          <UserCheck size={14} strokeWidth={1.5} />
          <span>点名</span>
        </Button>
      </div>

      {pickOpen ? (
        <div className="room-pick" id="room-pick-bar">
          <span>点名谁先说：</span>
          {enabledMembers.map((member) => (
            <Button
              key={member.id}
              size="sm"
              variant={pickedAgentId === member.id ? 'primary' : 'default'}
              data-pick-agent={member.id}
              onClick={() => onPick(member.id)}
            >
              <span className="mono">{monogram(member)}</span>
              <span>{member.displayName}</span>
            </Button>
          ))}
          <Button size="sm" variant="ghost" id="room-pick-cancel" onClick={onCancelPick}>
            取消
          </Button>
        </div>
      ) : null}
    </div>
  );
}
