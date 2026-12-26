import { CircleAlert, FileText, RefreshCw } from 'lucide-react';
import { type ReactElement, useEffect } from 'react';
import { useRoomCardsStore } from '../../stores/room-store.js';
import { Button } from '../../shared/ui/index.js';

/**
 * M3 圆桌产物面板（07 §4 S4「圆桌只显示本房间产物」/ §11.1 #10）。
 * 严格区分四态：
 * - loading（首次读取中）：显示「正在读取需求卡…」，不闪现「未生成」；
 * - error（读取失败且尚无卡片）：显示错误与「重试」按钮，不渲染「未生成」假空态；
 * - empty（已确认无卡）：显示真实空态「需求卡（未生成）」与可发现的「收敛提炼」触发入口；
 * - ready / handed_off：显示与主区同源的需求卡，已转交时支持打开目标频道。
 */
export interface RoomProductsPanelProps {
  readonly channelId: string;
  readonly canCreate?: boolean;
  readonly onCreateCard?: () => void;
  readonly onOpenTargetChannel?: (channelId: string) => void;
  readonly onFocusCard?: () => void;
}

export function RoomProductsPanel({
  channelId,
  canCreate = true,
  onCreateCard,
  onOpenTargetChannel,
  onFocusCard,
}: RoomProductsPanelProps): ReactElement {
  const cards = useRoomCardsStore((s) => s.cardsByChannelId[channelId]);
  const loading = useRoomCardsStore((s) => s.loadingByChannelId[channelId] ?? false);
  const error = useRoomCardsStore((s) => s.errorByChannelId[channelId] ?? null);
  const creating = useRoomCardsStore((s) => s.creatingByChannelId[channelId] ?? false);
  const loadCards = useRoomCardsStore((s) => s.loadCards);
  const createCard = useRoomCardsStore((s) => s.createCard);
  const clearError = useRoomCardsStore((s) => s.clearError);

  // 只在「从未取过」时请求一次：失败后不无限重试（避免请求风暴），由用户点「重试」恢复。
  const attempted = cards !== undefined || loading || error !== null;
  useEffect(() => {
    if (!attempted) {
      void loadCards(channelId, 'source');
    }
  }, [attempted, channelId, loadCards]);

  const card = cards !== undefined && cards.length > 0 ? cards[cards.length - 1]! : null;
  const isInitialLoading = loading && cards === undefined;
  const isTrueEmpty = cards !== undefined && cards.length === 0 && !loading && error === null;

  function handleTriggerCreate(): void {
    if (creating || !canCreate) {
      return;
    }
    if (onCreateCard !== undefined) {
      onCreateCard();
      return;
    }
    void createCard(channelId);
  }

  return (
    <section className="room-products" id="room-products" aria-label="本房间产物">
      <header className="room-products__head">
        <FileText size={14} strokeWidth={1.5} />
        <span>本房间产物</span>
      </header>

      {error !== null ? (
        <div className="room-products__error" id="room-products-error" role="alert">
          <div className="room-products__error-row">
            <CircleAlert size={14} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          <div className="room-products__actions">
            <Button
              size="sm"
              variant="ghost"
              id="room-products-retry"
              disabled={loading}
              loading={loading}
              onClick={() => {
                void loadCards(channelId, 'source');
              }}
            >
              <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
              <span>{loading ? '正在重试…' : '重试'}</span>
            </Button>
            {card !== null ? (
              <Button
                size="sm"
                variant="ghost"
                id="room-products-error-dismiss"
                onClick={() => clearError(channelId)}
              >
                关闭
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {isInitialLoading ? (
        <div className="room-products__loading" id="room-products-loading" role="status">
          <div className="room-products__title">正在读取需求卡…</div>
          <div className="room-products__line">正在同步本房间已生成的需求卡与状态。</div>
        </div>
      ) : card !== null ? (
        <div className="room-products__card" id="room-products-card">
          <div className="room-products__title">需求卡：{card.title}</div>
          <div className="room-products__line">{card.backgroundGoal}</div>
          <div className="room-products__line">
            未决：{card.unresolved.length > 0 ? card.unresolved.join('；') : '没有未回应的点名'}
          </div>
          <div className="room-products__status">
            {card.status === 'handed_off' ? '已转交' : '草稿（可转交）'}
          </div>
          {(card.status === 'handed_off' &&
            card.targetPlannerChannelId !== null &&
            onOpenTargetChannel !== undefined) ||
          onFocusCard !== undefined ? (
            <div className="room-products__actions">
              {card.status === 'handed_off' &&
              card.targetPlannerChannelId !== null &&
              onOpenTargetChannel !== undefined ? (
                <Button
                  size="sm"
                  variant="ghost"
                  id="room-products-open-target"
                  onClick={() => onOpenTargetChannel(card.targetPlannerChannelId!)}
                >
                  打开转交后的频道
                </Button>
              ) : null}
              {onFocusCard !== undefined ? (
                <Button size="sm" variant="ghost" id="room-products-focus" onClick={onFocusCard}>
                  定位到需求卡
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : isTrueEmpty ? (
        <div className="room-products__empty" id="room-products-empty">
          <div className="room-products__title">需求卡（未生成）</div>
          <div className="room-products__line">
            点「收敛提炼」后，这里会出现可转交的需求卡。本轮圆桌不产生 diff。
          </div>
          <div className="room-products__actions">
            <Button
              size="sm"
              variant="secondary"
              id="room-products-create"
              disabled={creating || !canCreate}
              loading={creating}
              title={!canCreate ? '请先发送至少一条讨论消息后再提炼需求卡' : '从本房间讨论提炼结构化需求卡'}
              onClick={handleTriggerCreate}
            >
              <FileText size={13} strokeWidth={1.6} aria-hidden="true" />
              <span>{creating ? '正在提炼…' : '收敛提炼'}</span>
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
