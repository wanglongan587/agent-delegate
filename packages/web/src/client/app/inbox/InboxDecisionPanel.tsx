import type { PermissionDecision, Workspace } from '@agent-delegate/contracts';
import { AlertTriangle, ExternalLink, RefreshCw } from 'lucide-react';
import type { ReactElement } from 'react';
import { formatRelativeTime } from '../../shared/lib/format-time.js';
import type {
  ConflictInboxCard,
  DeliveryInboxCard,
  InboxCard,
  PermissionInboxCard,
  PlanInboxCard,
} from '../../shared/lib/inbox-model.js';
import { Button } from '../../shared/ui/index.js';
import {
  CardKindIcon,
  cardDecisionQuestion,
  cardKindLabel,
  monogramFor,
  PermissionGuardIllustration,
  type ConfirmAction,
  type DeskQueueItem,
} from './inbox-desk-helpers.js';
import type { PermissionLifecycleEntry } from './inbox-store.js';
import { renderInboxDecisionContent } from './InboxDecisionBodies.js';

interface InboxDecisionPanelProps {
  readonly item: DeskQueueItem;
  readonly workspaces: readonly Workspace[];
  readonly workspaceNameById: ReadonlyMap<string, string>;
  readonly monogramByName: ReadonlyMap<string, string>;
  readonly blockingCards: readonly InboxCard[];
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
  readonly clockDate?: Date;
  readonly autoApproveByChannelId?: Readonly<Record<string, boolean>>;
  readonly isBusy: boolean;
  readonly detailError: string | null;
  readonly dirtyConflictPlanId: string | null;
  readonly copiedCmd: boolean;
  readonly stalledSteerOpen: boolean;
  readonly onClearDetailErrorAndRefresh: () => void;
  readonly onCopyCommand: (cmd: string) => void;
  readonly onNavigateToThread: (card: InboxCard) => void;
  readonly onRequestConfirm: (action: ConfirmAction) => void;
  readonly onPermissionDecision: (card: PermissionInboxCard, decision: PermissionDecision) => void;
  readonly onPlanApprove: (
    card: PlanInboxCard,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ) => void;
  readonly onPlanAdjust: (card: PlanInboxCard) => void;
  readonly onToggleAutoApprove?: (channelId: string, enabled: boolean) => void;
  readonly onSelectItem: (id: string) => void;
  readonly onOpenReview: (card: DeliveryInboxCard | ConflictInboxCard) => void;
  readonly onOpenDropDialog: (card: DeliveryInboxCard | ConflictInboxCard) => void;
  readonly onConflictDelegate: (card: ConflictInboxCard) => void;
  readonly onToggleStalledSteer: () => void;
  readonly onCancelStalledSteer: () => void;
  readonly onSteerChannel: (channelId: string, prompt: string) => Promise<void>;
  readonly onDismissCard: (cardId: string) => void;
}

export function InboxDecisionPanel(props: InboxDecisionPanelProps): ReactElement {
  const {
    item,
    workspaceNameById,
    monogramByName,
    permissionLifecycleById,
    clockDate,
    detailError,
  } = props;
  const { card, outcome } = item;
  const wsName = card.workspaceId !== null ? workspaceNameById.get(card.workspaceId) : undefined;
  const threadLabel = card.threadTitle ?? (card.channelId === null ? '后台独立任务' : '所属线程');

  const { body, footer } = renderInboxDecisionContent({
    card,
    outcome,
    workspaces: props.workspaces,
    monogramByName,
    blockingCards: props.blockingCards,
    permissionLifecycleById,
    autoApproveByChannelId: props.autoApproveByChannelId,
    isBusy: props.isBusy,
    dirtyConflictPlanId: props.dirtyConflictPlanId,
    copiedCmd: props.copiedCmd,
    stalledSteerOpen: props.stalledSteerOpen,
    threadLabel,
    onCopyCommand: props.onCopyCommand,
    onNavigateToThread: props.onNavigateToThread,
    onRequestConfirm: props.onRequestConfirm,
    onPermissionDecision: props.onPermissionDecision,
    onPlanApprove: props.onPlanApprove,
    onPlanAdjust: props.onPlanAdjust,
    onToggleAutoApprove: props.onToggleAutoApprove,
    onSelectItem: props.onSelectItem,
    onOpenReview: props.onOpenReview,
    onOpenDropDialog: props.onOpenDropDialog,
    onConflictDelegate: props.onConflictDelegate,
    onToggleStalledSteer: props.onToggleStalledSteer,
    onCancelStalledSteer: props.onCancelStalledSteer,
    onSteerChannel: props.onSteerChannel,
    onDismissCard: props.onDismissCard,
  });

  return (
    <article
      className="desk-decision inbox-card"
      data-kind={card.kind}
      data-card-id={card.id}
      aria-label={cardKindLabel(card.kind)}
    >
      <div key={`top:${item.id}`} className="desk-decision-top">
        <div className="desk-decision-title">
          <div className="desk-eyebrow">
            <span
              className={`chip${card.blocking && outcome === undefined ? ' chip--attend' : ''}`}
            >
              <CardKindIcon kind={card.kind} />
              <span>{cardKindLabel(card.kind)}</span>
            </span>
            <span className="muted text-xs">
              {outcome !== undefined
                ? `已处理 · ${formatRelativeTime(item.resolvedAt ?? card.createdAt, clockDate)}`
                : formatRelativeTime(card.createdAt, clockDate)}
            </span>
          </div>
          <h2>{cardDecisionQuestion(card)}</h2>
          <div className="desk-origin">
            <span className="desk-mono-badge">{monogramFor(card.agentLabel, monogramByName)}</span>
            <span>{card.agentLabel ?? '系统编排'}</span>
            <span className="desk-sep" aria-hidden="true">
              /
            </span>
            {card.channelId !== null ? (
              <button
                type="button"
                className="desk-origin-link"
                onClick={() => props.onNavigateToThread(card)}
              >
                <span>
                  {wsName ? `${wsName} · ` : ''}
                  {threadLabel}
                </span>
                <ExternalLink size={13} strokeWidth={1.6} aria-hidden="true" />
              </button>
            ) : (
              <span className="muted">{threadLabel}</span>
            )}
          </div>
        </div>
        {card.kind === 'permission' && outcome === undefined ? (
          <PermissionGuardIllustration />
        ) : null}
      </div>

      <div key={`body:${item.id}`} className="desk-decision-body">
        {body}
        {card.kind === 'permission' &&
        permissionLifecycleById[card.requestId]?.status === 'expired' &&
        detailError === null ? (
          <div className="fail-line" role="status" style={{ marginTop: 12 }}>
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>
              {permissionLifecycleById[card.requestId]?.message ??
                '该权限请求已过期或已处理，请刷新列表。'}
            </span>
            <Button size="sm" variant="ghost" onClick={props.onClearDetailErrorAndRefresh}>
              <RefreshCw size={13} strokeWidth={1.6} />
              <span>刷新</span>
            </Button>
          </div>
        ) : null}
        {detailError !== null ? (
          <div className="fail-line" role="alert" style={{ marginTop: 12 }}>
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>{detailError}</span>
            <Button size="sm" variant="ghost" onClick={props.onClearDetailErrorAndRefresh}>
              <RefreshCw size={13} strokeWidth={1.6} />
              <span>刷新</span>
            </Button>
          </div>
        ) : null}
      </div>

      <footer className="desk-decision-foot">{footer}</footer>
    </article>
  );
}
