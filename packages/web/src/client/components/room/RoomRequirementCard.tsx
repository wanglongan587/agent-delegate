import type { RequirementCard } from '@agent-delegate/contracts';
import { AlertTriangle, CircleAlert, FileText, RefreshCw, Undo2 } from 'lucide-react';
import { type ReactElement } from 'react';
import { Button } from '../../shared/ui/index.js';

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
  readonly reextracting?: boolean;
  readonly error?: string | null;
  readonly onHandoff?: () => void;
  readonly onReextract?: () => void;
  readonly onContinueDiscussion?: () => void;
  readonly onOpenTargetChannel?: (channelId: string) => void;
  readonly onBackToRoom?: () => void;
  readonly onDismissError?: () => void;
}

function listOrFallback(items: readonly string[], emptyText: string): string {
  return items.length > 0 ? items.join('；') : emptyText;
}

export function RoomRequirementCard({
  card,
  variant,
  busy = false,
  reextracting = false,
  error = null,
  onHandoff,
  onReextract,
  onContinueDiscussion,
  onOpenTargetChannel,
  onBackToRoom,
  onDismissError,
}: RoomRequirementCardProps): ReactElement {
  const handedOff = card.status === 'handed_off';
  const canHandoff = !handedOff && !busy && !reextracting;
  const missingFields: string[] = [];
  if (card.agreedDecisions.length === 0) {
    missingFields.push('已敲定决策');
  }
  if (card.excludedScope.length === 0) {
    missingFields.push('排除范围');
  }
  const hasIncompleteFields = missingFields.length > 0;
  const missingFieldLabel = missingFields.map((field) => `「${field}」`).join('、');
  const hasTargetChannel =
    handedOff && card.targetPlannerChannelId !== null && card.targetPlannerChannelId.trim().length > 0;
  const hasSourceRoom = card.sourceGroupRoomId.trim().length > 0;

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
        <span className="chip">{handedOff && variant === 'room' ? '已转交' : '交接单'}</span>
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

      {hasIncompleteFields ? (
        <div className="room-card-incomplete" id="room-card-incomplete" role="status">
          <span className="room-card-incomplete__copy">
            {variant === 'room'
              ? `${missingFieldLabel}尚未从本轮讨论中提取出可靠结论（未拿到有效结构化提炼结果时，服务端仅按确定性规则保底，不会编造内容）。可继续讨论明确结论，或重新提炼更新。`
              : `${missingFieldLabel}未能在圆桌中确定，可在下方输入框补充决策与边界，或回到圆桌继续讨论。`}
          </span>
          {(variant === 'room' && !handedOff && onReextract !== undefined) ||
          onContinueDiscussion !== undefined ? (
            <div className="room-card-incomplete__actions">
              {variant === 'room' && !handedOff && onReextract !== undefined ? (
                <Button
                  size="sm"
                  variant="ghost"
                  id="room-req-reextract"
                  disabled={reextracting || busy}
                  loading={reextracting}
                  onClick={onReextract}
                >
                  <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
                  <span>{reextracting ? '正在重新提炼…' : '重新提炼'}</span>
                </Button>
              ) : null}
              {onContinueDiscussion !== undefined ? (
                <Button
                  size="sm"
                  variant="ghost"
                  id="room-req-continue"
                  onClick={onContinueDiscussion}
                >
                  继续讨论
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {error !== null ? (
        <div className="room-card-error" role="alert" id="room-card-inline-error">
          <div className="room-card-error__content">
            <CircleAlert size={14} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          {onDismissError !== undefined ? (
            <Button size="sm" variant="ghost" onClick={onDismissError}>
              关闭
            </Button>
          ) : null}
        </div>
      ) : null}

      {variant === 'room' ? (
        <footer className="room-card__foot">
          <Button
            size="sm"
            variant="primary"
            id="room-req-handoff"
            disabled={!canHandoff}
            loading={busy}
            onClick={() => {
              if (canHandoff) {
                onHandoff?.();
              }
            }}
          >
            {handedOff ? '已转交' : busy ? '正在转交…' : '转交规划（新建干净频道）'}
          </Button>
          {hasTargetChannel && onOpenTargetChannel !== undefined ? (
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
          <Button
            size="sm"
            variant="ghost"
            id="handoff-back-to-room"
            disabled={!hasSourceRoom || onBackToRoom === undefined}
            onClick={() => {
              if (hasSourceRoom) {
                onBackToRoom?.();
              }
            }}
          >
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

export interface RoomCardErrorBannerProps {
  readonly error: string | null;
  readonly loading?: boolean;
  readonly onRetry?: () => void;
  readonly onDismiss?: () => void;
}

/** 需求卡操作/加载错误横幅（M14-024：使用语义告警样式与图标，不再用弱灰注脚）。 */
export function RoomCardErrorBanner({
  error,
  loading = false,
  onRetry,
  onDismiss,
}: RoomCardErrorBannerProps): ReactElement | null {
  if (error === null || error.trim().length === 0) {
    return null;
  }
  return (
    <div className="room-card-error" role="alert" id="room-card-error">
      <div className="room-card-error__content">
        <CircleAlert size={14} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
        <span>{error}</span>
      </div>
      <div className="room-card-error__actions">
        {onRetry !== undefined ? (
          <Button size="sm" variant="ghost" disabled={loading} loading={loading} onClick={onRetry}>
            <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
            <span>{loading ? '正在重试…' : '重试'}</span>
          </Button>
        ) : null}
        {onDismiss !== undefined ? (
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            关闭
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export interface RoomHandoffCardStatusProps {
  readonly loading: boolean;
  readonly error: string | null;
  readonly fallbackContent?: string | null;
  readonly onRetry: () => void;
}

/**
 * 交接规划频道尚未拉到需求卡时的兜底态（M14-003 / M14-007）：
 * 避免载体消息被跳过后页面呈现完全空白。
 */
export function RoomHandoffCardStatus({
  loading,
  error,
  fallbackContent,
  onRetry,
}: RoomHandoffCardStatusProps): ReactElement {
  if (loading) {
    return (
      <section className="room-card room-card--status" id="handoff-req-card-loading" aria-label="正在读取交接需求卡">
        <header className="room-card__head">
          <FileText size={14} strokeWidth={1.5} />
          <span className="room-card__title">正在读取需求卡…</span>
        </header>
        <div className="room-card__note">正在加载来自圆桌的交接单详情，请稍候。</div>
      </section>
    );
  }
  if (error !== null) {
    return (
      <div className="room-card-error" role="alert" id="handoff-req-card-error">
        <div className="room-card-error__content">
          <CircleAlert size={14} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
          <span>读取交接需求卡失败：{error}</span>
        </div>
        <div className="room-card-error__actions">
          <Button size="sm" variant="ghost" onClick={onRetry}>
            <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
            <span>重试</span>
          </Button>
        </div>
      </div>
    );
  }
  return (
    <section className="room-card room-card--status" id="handoff-req-card-missing" aria-label="交接需求卡缺失">
      <header className="room-card__head">
        <FileText size={14} strokeWidth={1.5} />
        <span className="room-card__title">未读取到关联需求卡</span>
      </header>
      {fallbackContent !== undefined && fallbackContent !== null && fallbackContent.trim().length > 0 ? (
        <div className="room-card__fallback">{fallbackContent}</div>
      ) : null}
      <footer className="room-card__foot">
        <Button size="sm" variant="ghost" onClick={onRetry}>
          <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
          <span>重新读取</span>
        </Button>
        <span className="room-card__note">关联需求卡可能尚未同步或已被清理。</span>
      </footer>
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
    <div className="room-unresolved unresolved" id="room-unresolved">
      <AlertTriangle size={14} strokeWidth={1.5} />
      <div>
        <b>未决：</b>
        {lines.join('；')}
      </div>
    </div>
  );
}
