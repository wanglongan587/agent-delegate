import type { RequirementCard } from '@agent-delegate/contracts';
import { Fragment, type ReactElement } from 'react';
import {
  RoomCardErrorBanner,
  RoomRequirementCard,
  RoomUnresolvedBlock,
} from '../../rfc-room/index.js';

interface StreamRoomCardsProps {
  readonly activeChannelId: string;
  readonly unresolvedLines: readonly string[];
  readonly cardError: string | null;
  readonly cardsLoading: boolean;
  readonly latestRoomCard: RequirementCard | null;
  readonly channelCardsCount: number;
  readonly handingOffCardId: string | null;
  readonly creatingCard: boolean;
  readonly onRetryLoadCards: () => void;
  readonly onDismissError: () => void;
  readonly onReextract: () => void;
  readonly onContinueDiscussion: () => void;
  readonly onHandoff: (cardId: string) => void;
  readonly onOpenTargetChannel: (channelId: string) => void;
}

export function StreamRoomCards(props: StreamRoomCardsProps): ReactElement {
  const {
    unresolvedLines,
    cardError,
    cardsLoading,
    latestRoomCard,
    channelCardsCount,
    handingOffCardId,
    creatingCard,
    onRetryLoadCards,
    onDismissError,
    onReextract,
    onContinueDiscussion,
    onHandoff,
    onOpenTargetChannel,
  } = props;

  return (
    <Fragment>
      <RoomUnresolvedBlock lines={unresolvedLines} />
      <RoomCardErrorBanner
        error={cardError}
        loading={cardsLoading}
        onRetry={onRetryLoadCards}
        onDismiss={onDismissError}
      />
      {latestRoomCard !== null ? (
        <Fragment>
          <RoomRequirementCard
            card={latestRoomCard}
            variant="room"
            busy={handingOffCardId === latestRoomCard.id}
            reextracting={creatingCard}
            onReextract={onReextract}
            onContinueDiscussion={onContinueDiscussion}
            onHandoff={() => onHandoff(latestRoomCard.id)}
            onOpenTargetChannel={onOpenTargetChannel}
          />
          {channelCardsCount > 1 ? (
            <div className="room-card__note" id="room-card-older">
              另有 {channelCardsCount - 1} 张更早的需求卡未显示（只显示最新一张）。
            </div>
          ) : null}
        </Fragment>
      ) : null}
    </Fragment>
  );
}
