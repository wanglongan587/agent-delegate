import { FileText } from 'lucide-react';
import { type ReactElement, useEffect } from 'react';
import { useRoomCardsStore } from '../../stores/room-store.js';

/**
 * M3 圆桌产物面板（07 §4 S4「圆桌只显示本房间产物」/ §11.1 #10）。
 * 生成前如实写「未生成」；生成后显示同一张卡（与圆桌里的卡同源，不是另一份数据）。
 */
export interface RoomProductsPanelProps {
  readonly channelId: string;
}

export function RoomProductsPanel({ channelId }: RoomProductsPanelProps): ReactElement {
  const cards = useRoomCardsStore((s) => s.cardsByChannelId[channelId]);
  const loading = useRoomCardsStore((s) => s.loadingByChannelId[channelId] ?? false);
  const error = useRoomCardsStore((s) => s.errorByChannelId[channelId] ?? null);
  const loadCards = useRoomCardsStore((s) => s.loadCards);

  // 只在「从未取过」时请求一次：失败后不无限重试（避免请求风暴）。
  const attempted = cards !== undefined || loading || error !== null;
  useEffect(() => {
    if (!attempted) {
      void loadCards(channelId, 'source');
    }
  }, [attempted, channelId, loadCards]);

  const card = cards !== undefined && cards.length > 0 ? cards[cards.length - 1]! : null;

  return (
    <section className="room-products" id="room-products" aria-label="本房间产物">
      <header className="room-products__head">
        <FileText size={14} strokeWidth={1.5} />
        <span>本房间产物</span>
      </header>
      {error !== null ? (
        <div className="room-products__line" role="alert">
          {error}
        </div>
      ) : null}
      {card !== null ? (
        <div className="room-products__card" id="room-products-card">
          <div className="room-products__title">需求卡：{card.title}</div>
          <div className="room-products__line">{card.backgroundGoal}</div>
          <div className="room-products__line">
            未决：{card.unresolved.length > 0 ? card.unresolved.join('；') : '没有未回应的点名'}
          </div>
          <div className="room-products__status">
            {card.status === 'handed_off' ? '已转交' : '草稿（可转交）'}
          </div>
        </div>
      ) : (
        <div className="room-products__empty" id="room-products-empty">
          <div className="room-products__title">需求卡（未生成）</div>
          <div className="room-products__line">
            点「收敛提炼」后，这里会出现可转交的需求卡。本轮圆桌不产生 diff。
          </div>
        </div>
      )}
    </section>
  );
}
