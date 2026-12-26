import type { RosterAgent, Workspace } from '@agent-delegate/contracts';
import { ArrowUp, AtSign, ListOrdered, Loader2, Square, X } from 'lucide-react';
import type { CSSProperties, ReactElement, RefObject } from 'react';
import type { AutocompleteItem, AutocompleteTrigger } from '../../shared/lib/composer-parser.js';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { Button, Modal } from '../../shared/ui/index.js';
import type { ChannelQueueKnowledge } from '../../stores/chat-store.js';
import type { PendingComposerImage } from './composer-stop-and-images.js';

interface ComposerPrimaryCtaProps {
  readonly hasActiveRun: boolean;
  readonly aborting: boolean;
  readonly submitting: boolean;
  readonly hasSubmittableInput: boolean;
  readonly engineUnavailable: boolean;
  readonly resolvedQueueKnowledge: ChannelQueueKnowledge;
  readonly onStopClick: () => void;
  readonly onSendClick: () => void;
}

export function ComposerPrimaryCta({
  hasActiveRun,
  aborting,
  submitting,
  hasSubmittableInput,
  engineUnavailable,
  resolvedQueueKnowledge,
  onStopClick,
  onSendClick,
}: ComposerPrimaryCtaProps): ReactElement {
  if (hasActiveRun) {
    const stopButtonTitle = aborting
      ? '正在停止当前运行…'
      : resolvedQueueKnowledge.kind === 'known_count'
        ? `停止当前运行（将确认清空 ${resolvedQueueKnowledge.count} 条待发消息）`
        : resolvedQueueKnowledge.kind === 'unknown'
          ? '停止当前运行（待发队列状态未确认，将先确认）'
          : '停止当前运行';
    return (
      <Button
        size="sm"
        variant="secondary"
        className="composer-primary-cta composer-stop-cta"
        loading={aborting}
        title={stopButtonTitle}
        aria-label="停止"
        onClick={onStopClick}
      >
        {aborting ? (
          <Loader2 size={15} strokeWidth={2} className="composer-cta-spinner" aria-hidden="true" />
        ) : (
          <Square size={14} strokeWidth={1.8} aria-hidden="true" />
        )}
        <span className="sr-only">停止</span>
      </Button>
    );
  }
  return (
    <Button
      size="sm"
      variant="primary"
      className="composer-primary-cta"
      loading={submitting}
      disabled={!hasSubmittableInput || engineUnavailable}
      aria-label="发送"
      title={
        submitting
          ? '正在发送…'
          : engineUnavailable
            ? '当前引擎不可用，请先切换引擎'
            : !hasSubmittableInput
              ? '请输入指令内容或添加图片'
              : '发送消息 (Enter)'
      }
      onClick={onSendClick}
    >
      {submitting ? (
        <Loader2 size={15} strokeWidth={2} className="composer-cta-spinner" aria-hidden="true" />
      ) : (
        <ArrowUp size={16} strokeWidth={2} aria-hidden="true" />
      )}
      <span className="sr-only">发送</span>
    </Button>
  );
}

interface ComposerAutocompleteListboxProps {
  readonly autocompleteRef: RefObject<HTMLDivElement | null>;
  readonly listboxId: string;
  readonly trigger: AutocompleteTrigger;
  readonly items: readonly AutocompleteItem[];
  readonly activeIndex: number;
  readonly side: 'top' | 'bottom';
  readonly style: CSSProperties;
  readonly onApply: (item: AutocompleteItem) => void;
}

export function ComposerAutocompleteListbox({
  autocompleteRef,
  listboxId,
  trigger,
  items,
  activeIndex,
  side,
  style,
  onApply,
}: ComposerAutocompleteListboxProps): ReactElement {
  return (
    <div
      ref={autocompleteRef}
      id={listboxId}
      className="mention-popover"
      role="listbox"
      aria-label={trigger.kind === 'mention' ? '提及成员' : '插入技能'}
      data-side={side}
      style={style}
    >
      {items.map((item, index) => {
        const isActive = index === activeIndex;
        const optionId = `${listboxId}-opt-${index}`;
        if (item.kind === 'everyone') {
          return (
            <button
              key="__everyone__"
              id={optionId}
              type="button"
              role="option"
              aria-selected={isActive}
              className={`mention-item${isActive ? ' active' : ''}`}
              onClick={() => onApply(item)}
            >
              <span>@所有人</span>
              <span className="muted">通知群内全部成员</span>
            </button>
          );
        }
        if (item.kind === 'mention') {
          return (
            <button
              key={item.agent.id}
              id={optionId}
              type="button"
              role="option"
              aria-selected={isActive}
              className={`mention-item${isActive ? ' active' : ''}`}
              onClick={() => onApply(item)}
            >
              <span>@{item.agent.displayName}</span>
              <span className="muted mono">{adapterDisplayName(item.agent.adapterId)}</span>
            </button>
          );
        }
        return (
          <button
            key={item.skill.id}
            id={optionId}
            type="button"
            role="option"
            aria-selected={isActive}
            className={`mention-item${isActive ? ' active' : ''}`}
            onClick={() => onApply(item)}
          >
            <span className="mono">/{item.skill.name}</span>
            <span className="muted truncate">{item.skill.description}</span>
          </button>
        );
      })}
    </div>
  );
}

interface ComposerStopConfirmModalProps {
  readonly open: boolean;
  readonly aborting: boolean;
  readonly resolvedQueueKnowledge: ChannelQueueKnowledge;
  readonly progressCopy: string;
  readonly stopAttemptedInModal: boolean;
  readonly composerError: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => Promise<void>;
}

export function ComposerStopConfirmModal({
  open,
  aborting,
  resolvedQueueKnowledge,
  progressCopy,
  stopAttemptedInModal,
  composerError,
  onCancel,
  onConfirm,
}: ComposerStopConfirmModalProps): ReactElement {
  const stopConfirmCopy =
    resolvedQueueKnowledge.kind === 'known_count'
      ? `当前会话还有 ${resolvedQueueKnowledge.count} 条待发消息正在排队。停止运行会立即中止当前任务，并清空这 ${resolvedQueueKnowledge.count} 条待发消息。`
      : resolvedQueueKnowledge.kind === 'unknown' &&
          resolvedQueueKnowledge.reason === 'pending_queue'
        ? `当前有排队请求尚未回执${resolvedQueueKnowledge.minCount ? `（已确认 ${resolvedQueueKnowledge.minCount} 条）` : ''}。停止运行会立即中止当前任务，并可能清空待发队列中的消息。`
        : resolvedQueueKnowledge.kind === 'unknown' &&
            resolvedQueueKnowledge.reason === 'reconnected'
          ? `连接恢复后待发队列数量尚未重新同步${resolvedQueueKnowledge.minCount ? `（断线前已记录 ${resolvedQueueKnowledge.minCount} 条）` : ''}。停止运行会立即中止当前任务，并可能清空待发队列中的消息。`
          : `当前待发队列数量尚未确认${resolvedQueueKnowledge.kind === 'unknown' && resolvedQueueKnowledge.minCount ? `（本地可见 ${resolvedQueueKnowledge.minCount} 条）` : ''}。停止运行会立即中止当前任务，并可能清空待发队列中的消息。`;
  const stopConfirmActionLabel =
    resolvedQueueKnowledge.kind === 'known_count'
      ? `停止并清空 ${resolvedQueueKnowledge.count} 条待发消息`
      : '停止并可能清空待发队列';

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!aborting) {
          onCancel();
        }
      }}
      title="确认停止当前运行"
      maxWidth={440}
      footer={
        <>
          <Button size="sm" disabled={aborting} onClick={onCancel}>
            取消
          </Button>
          <Button
            size="sm"
            variant="danger"
            loading={aborting}
            onClick={() => {
              void onConfirm();
            }}
          >
            {aborting ? '正在停止…' : stopConfirmActionLabel}
          </Button>
        </>
      }
    >
      <p className="composer-stop-confirm-copy">{stopConfirmCopy}</p>
      <p className="composer-stop-progress">{progressCopy}</p>
      {stopAttemptedInModal && composerError !== null ? (
        <div role="alert" className="form-error">
          {composerError}
        </div>
      ) : null}
    </Modal>
  );
}

interface ComposerTopStripsProps {
  readonly resolvedMentionPreviewAgent: RosterAgent | null;
  readonly queueStripText: string | null;
}

export function ComposerTopStrips({
  resolvedMentionPreviewAgent,
  queueStripText,
}: ComposerTopStripsProps): ReactElement {
  return (
    <>
      {resolvedMentionPreviewAgent !== null ? (
        <div
          className="composer-mention-confirm"
          role="status"
          data-testid="composer-mention-confirm"
        >
          <span className="flex-row">
            <AtSign size={13} strokeWidth={1.6} aria-hidden="true" />
            <span>
              本轮指定移交：
              <strong>
                {resolvedMentionPreviewAgent.monogram
                  ? `${resolvedMentionPreviewAgent.monogram} `
                  : ''}
                {resolvedMentionPreviewAgent.displayName}
              </strong>
              （{adapterDisplayName(resolvedMentionPreviewAgent.adapterId)}
              {resolvedMentionPreviewAgent.model ? ` · ${resolvedMentionPreviewAgent.model}` : ''}
              {(resolvedMentionPreviewAgent.permissionMode ?? 'workspace_write') ===
              'readonly_review'
                ? ' · 只读'
                : ''}
              ）
            </span>
          </span>
        </div>
      ) : null}
      {queueStripText !== null ? (
        <div className="rfc-strip queue-strip" role="status" aria-label="排队消息状态">
          <span className="flex-row text-xs">
            <ListOrdered size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{queueStripText}</span>
          </span>
        </div>
      ) : null}
    </>
  );
}

interface ComposerInlineAttachmentsProps {
  readonly workspace: Workspace | null;
  readonly isGroupChannel: boolean;
  readonly resolvedBranchLabel: string;
  readonly boundaryChipLabel: string;
  readonly pendingImages: readonly PendingComposerImage[];
  readonly submitting: boolean;
  readonly onRemovePendingImage: (imageId: string) => void;
}

export function ComposerInlineAttachments({
  workspace,
  isGroupChannel,
  resolvedBranchLabel,
  boundaryChipLabel,
  pendingImages,
  submitting,
  onRemovePendingImage,
}: ComposerInlineAttachmentsProps): ReactElement {
  return (
    <>
      <div
        className="composer-context-chips visually-hidden"
        data-composer-readonly="true"
        aria-label="当前会话上下文"
      >
        {workspace !== null ? (
          <span className="composer-context-chip" title={`工作空间：${workspace.name}`}>
            {workspace.name}
          </span>
        ) : null}
        {isGroupChannel ? (
          <span className="composer-context-chip" title={`环境：${resolvedBranchLabel}`}>
            {resolvedBranchLabel}
          </span>
        ) : null}
        <span className="composer-context-chip composer-context-chip--boundary">
          {boundaryChipLabel}
        </span>
      </div>
      {pendingImages.length > 0 ? (
        <div className="composer-attachments" role="list" aria-label="待发送的图片">
          {pendingImages.map((img) => (
            <div key={img.id} className="composer-attachment-item" role="listitem">
              {img.previewUrl ? (
                <img
                  className="composer-attachment-thumb"
                  src={img.previewUrl}
                  alt={img.name}
                  title={img.name}
                />
              ) : (
                <span className="composer-attachment-fallback" title={img.name}>
                  {img.name}
                </span>
              )}
              <button
                type="button"
                className="composer-attachment-remove"
                aria-label={`移除图片 ${img.name}`}
                title={`移除 ${img.name}`}
                disabled={submitting}
                onClick={() => onRemovePendingImage(img.id)}
              >
                <X size={12} strokeWidth={2} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}
