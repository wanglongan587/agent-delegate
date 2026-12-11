import { Sparkles, UserCheck } from 'lucide-react';
import { type ReactElement } from 'react';
import type { NextSpeaker, RoomMemberLike } from '../../lib/room-model.js';
import { Button } from '../ui/index.js';

/**
 * M3 圆桌「下一位 + 理由」（07 §4 S5）。
 *
 * - 「下一位」是**预测**：下一次有人发言时由真实路由决定；理由只复述派生到的事实。
 * - 理由必须可完整阅读（不截断）：CSS 允许换行，禁止 nowrap + overflow hidden。
 * - 「点名」（C3-A）= 预填 @成员 到输入框；发出消息前只是待生效的意图，不写假队列。
 */

export interface RoomQueueBarProps {
  readonly next: NextSpeaker | null;
  /** 成员列表尚未加载完成：不写「没有下一位」（那是假话）。 */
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

export function RoomQueueBar({
  next,
  membersLoading = false,
  members,
  pickedAgentId,
  pickOpen,
  onTogglePick,
  onPick,
  onCancelPick,
}: RoomQueueBarProps): ReactElement {
  const enabledMembers = members.filter((m) => m.enabled);
  return (
    <div className="room-queue-wrap">
      <div className="room-queue" id="room-queue">
        <Sparkles size={14} strokeWidth={1.5} />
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
            <span className="room-queue__why" id="room-next-reason">
              理由：{next.reasonText}
            </span>
          </>
        ) : (
          <span className="room-queue__why" id="room-next-reason">
            理由：房间里没有可以轮到的下一位（只有一位成员，或没有可用成员）
          </span>
        )}
        <span className="room-queue__spacer" />
        {/* 复核 P3-1：这是预测，不是已决定的下一位——如实标注。 */}
        <span className="room-queue__note" id="room-next-prediction">
          预测 · 实际由默认回复策略或路由模型决定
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

function monogramOf(agentId: string, members: readonly RoomMemberLike[]): string {
  const member = members.find((m) => m.id === agentId);
  return member === undefined ? agentId.slice(0, 2).toUpperCase() : monogram(member);
}
