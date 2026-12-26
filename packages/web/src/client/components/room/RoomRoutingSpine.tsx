import type { GroupRoutingReasonCode } from '@agent-delegate/contracts';
import { Sparkles, UserCheck } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import {
  isSpeakableMember,
  memberDisplayName,
  type NextSpeaker,
  type RoomMemberLike,
  routingReasonWord,
} from '../../shared/lib/room-model.js';
import { registerOverlayLayer } from '../../shared/ui/dialog-a11y.js';
import { Button } from '../../shared/ui/index.js';

export interface LastRealRoutingSummary {
  readonly speakerId: string | null;
  readonly reasonCode: GroupRoutingReasonCode;
  readonly reason: string | null;
}

export interface RoomRoutingSpineProps {
  readonly channelId?: string;
  readonly lastRealRouting: LastRealRoutingSummary | null;
  readonly next: NextSpeaker | null;
  readonly membersLoading?: boolean;
  readonly members: readonly RoomMemberLike[];
  readonly pickedAgentId: string | null;
  readonly pickOpen: boolean;
  readonly onTogglePick: () => void;
  readonly onPick: (agentId: string) => void;
  readonly onCancelPick: () => void;
  readonly onClosePick?: () => void;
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
 * 队列条理由：折叠态下未回应的点名只写派生出的事实短句（「被点名，尚未发言」），
 * 点击或键盘展开后直接渲染完整 `next.reasonText`（触屏无需依赖 `title` 悬停）。
 */
function queueReasonText(next: NextSpeaker, expanded: boolean): string {
  if (expanded) {
    return next.reasonText;
  }
  return next.reasonCode === 'unanswered_mention' ? '被点名，尚未发言' : next.reasonText;
}

/**
 * Compact room routing spine separating real routing facts (`#room-routing`),
 * next-speaker prediction (`#room-queue`, honestly labeled as prediction), and on-demand @点名 picker.
 */
export function RoomRoutingSpine({
  channelId,
  lastRealRouting,
  next,
  membersLoading = false,
  members,
  pickedAgentId,
  pickOpen,
  onTogglePick,
  onPick,
  onCancelPick,
  onClosePick,
}: RoomRoutingSpineProps): ReactElement {
  const enabledMembers = members.filter((m) => m.enabled);
  const availableMembers = enabledMembers.filter(isSpeakableMember);
  const pickDisabled = membersLoading || availableMembers.length === 0;
  const pickBarRef = useRef<HTMLDivElement | null>(null);
  const closePickRef = useRef<() => void>(() => {});
  closePickRef.current = onClosePick ?? onTogglePick;
  const [reasonExpanded, setReasonExpanded] = useState(false);

  useEffect(() => {
    setReasonExpanded(false);
  }, [channelId, next?.agentId, next?.reasonText]);

  useEffect(() => {
    if (!pickOpen || typeof globalThis.document === 'undefined') {
      return;
    }
    const doc = pickBarRef.current?.ownerDocument ?? globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () => pickBarRef.current,
      baseZIndex: 45,
    });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closePickRef.current();
        doc.getElementById('room-pick-open')?.focus();
      }
    };
    doc.addEventListener('keydown', onKeyDown, true);
    return () => {
      doc.removeEventListener('keydown', onKeyDown, true);
      layer.dispose();
    };
  }, [pickOpen]);

  const reasonLabel = membersLoading
    ? '正在读取房间成员…'
    : next !== null
      ? queueReasonText(next, reasonExpanded)
      : '房间里没有可以轮到的下一位（只有一位成员，或没有可用成员）';
  const canExpandReason = !membersLoading && next !== null;

  return (
    <div className="room-routing-spine">
      <div className="room-queue" id="room-queue">
        <div className="room-queue__lead">
          <Sparkles size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
          <span className="room-queue__label">下一位：</span>
          {!membersLoading && next !== null ? (
            <>
              <span className="monogram monogram--sm monogram--specialist room-queue__badge">
                {monogramOf(next.agentId, members)}
              </span>
              <span className="room-queue__who" id="room-next-who">
                {next.agentName}
              </span>
            </>
          ) : null}
        </div>

        <div
          className="room-queue__why"
          id="room-next-reason"
          title={next?.reasonText}
          data-expanded={canExpandReason ? (reasonExpanded ? 'true' : 'false') : undefined}
          role={canExpandReason ? 'button' : undefined}
          tabIndex={canExpandReason ? 0 : undefined}
          aria-expanded={canExpandReason ? reasonExpanded : undefined}
          onClick={canExpandReason ? () => setReasonExpanded((prev) => !prev) : undefined}
          onKeyDown={
            canExpandReason
              ? (event) => {
                  if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                    event.preventDefault();
                    setReasonExpanded((prev) => !prev);
                  }
                }
              : undefined
          }
        >
          理由：{reasonLabel}
        </div>

        <div className="room-queue__actions">
          {/* 复核 P3-1：这是预测，不是已决定的下一位——如实标注。 */}
          <span
            className="room-queue__note"
            id="room-next-prediction"
            title="预测 · 实际由默认回复策略或路由模型决定"
          >
            预测
            <span className="room-queue__note-detail"> · 实际由默认回复策略或路由模型决定</span>
          </span>
          <Button
            size="sm"
            variant="ghost"
            id="room-pick-open"
            disabled={pickDisabled}
            aria-expanded={pickOpen}
            aria-controls="room-pick-bar"
            title={
              membersLoading
                ? '正在读取房间成员…'
                : availableMembers.length === 0
                  ? '当前没有可用成员可点名'
                  : '点名下一位先说的成员'
            }
            onClick={onTogglePick}
          >
            <UserCheck size={14} strokeWidth={1.5} />
            <span>点名</span>
          </Button>
        </div>

        {lastRealRouting !== null ? (
          <div className="room-routing-inline" id="room-routing">
            <span className="room-routing__label">上次路由：</span>
            <span className="room-routing__who">
              {memberDisplayName(members, lastRealRouting.speakerId)}
            </span>
            <span className="room-routing__why" id="room-routing-why">
              {routingReasonWord(lastRealRouting.reasonCode)}
            </span>
            {lastRealRouting.reason !== null && lastRealRouting.reason.trim().length > 0 ? (
              <details className="room-routing__details">
                <summary className="room-routing__details-toggle">查看原话</summary>
                <span className="room-routing__raw mono">原话：{lastRealRouting.reason}</span>
              </details>
            ) : null}
          </div>
        ) : null}
      </div>

      {pickOpen ? (
        <div
          ref={pickBarRef}
          className="room-pick"
          id="room-pick-bar"
          role="region"
          aria-label="点名成员"
        >
          <span>点名谁先说：</span>
          {enabledMembers.map((member) => {
            const unavailable = !isSpeakableMember(member);
            return (
              <Button
                key={member.id}
                size="sm"
                variant={pickedAgentId === member.id ? 'primary' : 'default'}
                data-pick-agent={member.id}
                disabled={unavailable}
                title={
                  unavailable
                    ? `${member.displayName} 当前不可用（${member.unavailableLabel ?? '引擎不可用'}）`
                    : `点名 ${member.displayName}`
                }
                onClick={() => onPick(member.id)}
              >
                <span className="mono">{monogram(member)}</span>
                <span>{member.displayName}</span>
                {unavailable ? (
                  <span className="room-pick__unavail">
                    （{member.unavailableLabel ?? '不可用'}）
                  </span>
                ) : null}
              </Button>
            );
          })}
          <Button size="sm" variant="ghost" id="room-pick-cancel" onClick={onCancelPick}>
            取消
          </Button>
        </div>
      ) : null}
    </div>
  );
}
