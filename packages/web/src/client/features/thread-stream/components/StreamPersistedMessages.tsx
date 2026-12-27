import type {
  AdapterId,
  Channel,
  DriversModelsResponse,
  Message,
  RosterAgent,
} from '@agent-delegate/contracts';
import { RotateCcw, ShieldAlert } from 'lucide-react';
import { Fragment, type ReactElement } from 'react';
import {
  adapterDisplayName,
  isUserStoppedReason,
  presentExecutionFailure,
  selectAlternativeEngine,
} from '../../../shared/lib/engine-availability.js';
import { formatFullTimestamp, formatRelativeTime } from '../../../shared/lib/format-time.js';
import { classifyInternalText } from '../../../shared/lib/internal-text.js';
import {
  groupPersistedTimeline,
  messageThinkingText,
  splitThinkingBlocks,
} from '../../../shared/lib/stream-model.js';
import { Button, MarkdownView } from '../../../shared/ui/index.js';
import type { ComposerSubmitOutcome } from '../../composer/index.js';
import { PlanProposalRejectedCard } from '../../plan-dag/index.js';
import { TaskRoutingReceiptBar } from '../../roster-library/index.js';
import { type ChangedFileItem, ChangedFilesStrip } from './ChangedFilesStrip.js';
import {
  FailureDiagnosticCard,
  isSystemFailureMessage,
  renderWorkspaceMarkdownImage,
  resolveSenderClass,
  TurnCopyButton,
  TurnStoppedNotice,
} from './stream-helpers.js';
import { StreamUserBubble } from './StreamUserBubble.js';
import { TurnThinkingHeader } from './TurnThinkingHeader.js';
import { type LegacyWorkTraceStep, TurnToolGroup } from './TurnToolGroup.js';

interface StreamPersistedMessagesProps {
  readonly messages: readonly Message[];
  readonly activeChannel: Channel;
  readonly isGroupChannel: boolean;
  readonly workspaceId: string | null;
  readonly channelEffectiveRoot: string | null;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly driversModels: DriversModelsResponse | null;
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly focusedDiffFilePath: string | null;
  readonly steeredInlineMessageIds: ReadonlySet<number>;
  readonly supersededProposalCardIds: ReadonlySet<number>;
  readonly suppressedThinkingMsgIds: ReadonlySet<number>;
  readonly unansweredByMessageId: ReadonlyMap<number, readonly string[]>;
  readonly activeComposerSubmitting: boolean;
  readonly hasActiveChannelRun: boolean;
  readonly sendMessage: (
    channelId: string,
    body: { readonly content: string; readonly senderType: 'user' },
  ) => Promise<unknown>;
  readonly handleOpenContentFile: (rawPath: string) => void;
  readonly handleFocusDiffFile: (
    filePath: string,
    context?: { readonly runId?: string; readonly subtaskId?: string },
  ) => void;
  readonly handleRetryWithEngine: (message: Message, adapterId: AdapterId) => Promise<void>;
  readonly handleSendRegular: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: undefined,
    options?: { readonly existingAttachmentIds?: readonly string[] },
  ) => Promise<ComposerSubmitOutcome>;
}

export function StreamPersistedMessages(props: StreamPersistedMessagesProps): ReactElement {
  const {
    messages,
    activeChannel,
    isGroupChannel,
    workspaceId,
    channelEffectiveRoot,
    rosterMap,
    driversModels,
    knownFiles,
    knownTopLevelDirs,
    focusedDiffFilePath,
    steeredInlineMessageIds,
    supersededProposalCardIds,
    suppressedThinkingMsgIds,
    unansweredByMessageId,
    activeComposerSubmitting,
    hasActiveChannelRun,
    sendMessage,
    handleOpenContentFile,
    handleFocusDiffFile,
    handleRetryWithEngine,
    handleSendRegular,
  } = props;

  return (
    <Fragment>

            {messages.map((msg, msgIndex) => {
              if (steeredInlineMessageIds.has(msg.id)) {
                return null;
              }
              // 转交卡由上面的交接单渲染；这条消息是它的载体，不再重复渲染正文。
              if (msg.metadata.requirementCardId !== undefined) {
                return null;
              }
              if (isGroupChannel && msg.senderType === 'user') {
                return <StreamUserBubble key={msg.id} msg={msg} channelId={activeChannel.id} workspaceId={workspaceId} knownFiles={knownFiles} knownTopLevelDirs={knownTopLevelDirs} unansweredNotes={unansweredByMessageId.get(msg.id)} asRoomSpeech onOpenFilePath={handleOpenContentFile} />;
              }
              if (msg.senderType === 'user') {
                return <StreamUserBubble key={msg.id} msg={msg} channelId={activeChannel.id} workspaceId={workspaceId} knownFiles={knownFiles} knownTopLevelDirs={knownTopLevelDirs} unansweredNotes={unansweredByMessageId.get(msg.id)} onOpenFilePath={handleOpenContentFile} />;
              }
              // M5 ①（07 §6）：提案被拦卡。数据来自持久化的 system 消息（重载不丢），
              // 正文不渲染（07 P5：内部文本不上屏）。
              if (msg.metadata.planProposalRejected !== undefined) {
                return (
                  <article
                    key={msg.id}
                    className={resolveSenderClass(msg.senderType)}
                    data-proposal-superseded={supersededProposalCardIds.has(msg.id) ? 'true' : undefined}
                  >
                    <div className="turn-header">
                      <span className="turn-author">
                        <ShieldAlert size={14} strokeWidth={1.5} />
                        <span>系统通知</span>
                      </span>
                      <time
                        className="muted mono text-xs"
                        dateTime={msg.createdAt}
                        title={formatFullTimestamp(msg.createdAt)}
                      >
                        {formatRelativeTime(msg.createdAt)}
                      </time>
                    </div>
                    <PlanProposalRejectedCard
                      rejected={msg.metadata.planProposalRejected}
                      superseded={supersededProposalCardIds.has(msg.id)}
                      onSendInstruction={async (instruction) => {
                        await sendMessage(activeChannel.id, {
                          content: instruction,
                          senderType: 'user',
                        });
                      }}
                    />
                  </article>
                );
              }

              const agent =
                msg.senderType === 'agent' && msg.senderAgentId !== null
                  ? rosterMap.get(msg.senderAgentId)
                  : undefined;
              const parsed = splitThinkingBlocks(msg.content);
              const thinkingText = suppressedThinkingMsgIds.has(msg.id)
                ? null
                : messageThinkingText(msg);
              const inspectedFiles = msg.metadata.inspectedFiles ?? [];
              const traceSteps: readonly LegacyWorkTraceStep[] = (
                msg.metadata.workTraceSteps ?? []
              ).map((s) => ({ kind: s.kind, text: s.text, status: 'finished' }));
              const changedFiles: readonly ChangedFileItem[] = (msg.metadata.changedFiles ?? []).map(
                (f) => ({
                  path: f.path,
                  status: f.status,
                  added: f.added,
                  removed: f.removed,
                  roleCode: f.roleCode,
                }),
              );
              const isStoppedMessage = isUserStoppedReason(
                msg.metadata.failureReason,
                msg.content,
              );
              const isFailureCard = !isStoppedMessage && isSystemFailureMessage(msg);

              let prevUserMessage: Message | null = null;
              const failurePresentation = isFailureCard
                ? presentExecutionFailure(
                    msg.content,
                    msg.metadata.adapterId,
                    msg.metadata.failureReason,
                  )
                : null;
              const recoveryEngine =
                isFailureCard &&
                failurePresentation?.category !== 'workspace_guard' &&
                driversModels !== null
                  ? selectAlternativeEngine(driversModels.engines, msg.metadata.adapterId ?? null)
                  : null;
              if (isFailureCard || isStoppedMessage) {
                for (let idx = msgIndex - 1; idx >= 0; idx -= 1) {
                  const candidate = messages[idx];
                  if (candidate?.senderType === 'user') {
                    prevUserMessage = candidate;
                    break;
                  }
                }
              }

              const timeline = msg.metadata.timeline;
              const hasTimeline = timeline !== undefined && timeline.length > 0;
              const timelineChunks = hasTimeline
                ? groupPersistedTimeline(timeline, msg.metadata.runId, msg.id)
                : [];
              const hasToolCalls = hasTimeline
                ? timeline.some((t) => t.kind === 'tool_call')
                : traceSteps.length > 0 || inspectedFiles.length > 0;
              const bodyMarkdown =
                parsed.thinking !== null ? parsed.body : parsed.body || msg.content;
              const engineLabel = msg.metadata.adapterId
                ? adapterDisplayName(msg.metadata.adapterId)
                : null;
              const modelLabel = [engineLabel, msg.metadata.model, msg.metadata.effort]
                .filter(Boolean)
                .join(' · ');

              const isSoloAgentTurn = !isGroupChannel && msg.senderType === 'agent';
              const leadingTimelineToolsChunk =
                isSoloAgentTurn && hasTimeline && timelineChunks[0]?.kind === 'tools'
                  ? timelineChunks[0]
                  : null;
              const hasLeadingLegacyTools =
                isSoloAgentTurn && !hasTimeline && (traceSteps.length > 0 || inspectedFiles.length > 0);
              const mergeProcessIntoLeadingTools =
                isSoloAgentTurn &&
                (leadingTimelineToolsChunk !== null || hasLeadingLegacyTools);
              const remainingTimelineChunks =
                leadingTimelineToolsChunk !== null ? timelineChunks.slice(1) : timelineChunks;

              const isGroupSpeech = isGroupChannel && msg.senderType === 'agent';
              const groupSpeechMono = isGroupSpeech
                ? (agent?.monogram ?? (agent?.displayName ?? msg.senderAgentId ?? 'AG').slice(0, 2)).toUpperCase()
                : '';

              const channelIsolation: 'local' | 'worktree' =
                activeChannel.type === 'planner' && activeChannel.isolationMode === 'worktree'
                  ? 'worktree'
                  : 'local';

              const turnContent = (
                <>
                  {msg.senderType === 'system' ? (
                    <>
                      {!isGroupChannel && msg.metadata.routingReceipt !== undefined ? (
                        <TaskRoutingReceiptBar
                          receipt={msg.metadata.routingReceipt}
                          turnStatus="failed"
                          isolationMode={channelIsolation}
                          startedAt={msg.createdAt}
                          channelId={activeChannel.id}
                          messageId={msg.id}
                        />
                      ) : null}
                      <div className="turn-header">
                        <span className="turn-author">
                          <ShieldAlert size={14} strokeWidth={1.5} />
                          <span>系统通知</span>
                        </span>
                        <time
                          className="muted mono text-xs"
                          dateTime={msg.createdAt}
                          title={formatFullTimestamp(msg.createdAt)}
                        >
                          {formatRelativeTime(msg.createdAt)}
                        </time>
                      </div>
                    </>
                  ) : isGroupChannel ? (
                    <div className="turn-header turn-header--group">
                      <span className="turn-author">
                        <span>{agent?.displayName ?? msg.senderAgentId ?? '智能体'}</span>
                        {agent?.defaultStance !== undefined ? (
                          <span
                            className="v6-speech-stance"
                            data-stance={agent.defaultStance}
                          >
                            {agent.defaultStance === 'pro'
                              ? '正方'
                              : agent.defaultStance === 'con'
                                ? '反方'
                                : '中立'}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  ) : isSoloAgentTurn ? (
                    <div className="v6-agent-turn-head">
                      {msg.metadata.routingReceipt !== undefined ? (
                        <TaskRoutingReceiptBar
                          receipt={msg.metadata.routingReceipt}
                          turnStatus="completed"
                          isolationMode={channelIsolation}
                          startedAt={msg.createdAt}
                          channelId={activeChannel.id}
                          messageId={msg.id}
                        />
                      ) : null}
                      <div className="v6-agent-byline">
                        <span className="desk-mono-badge v6-byline-mono" aria-hidden="true">
                          {(agent?.monogram ?? (agent?.displayName ?? msg.senderAgentId ?? 'AG').slice(0, 2)).toUpperCase()}
                        </span>
                        <strong className="v6-byline-name">
                          {agent?.displayName ?? msg.senderAgentId ?? '智能体'}
                        </strong>
                      </div>
                      {!mergeProcessIntoLeadingTools ? (
                        <TurnThinkingHeader
                          turnKey={`msg-${msg.id}`}
                          isRunning={false}
                          hasToolCalls={hasToolCalls}
                          thinkingText={thinkingText}
                          durationMs={msg.metadata.durationMs}
                        />
                      ) : null}
                      {leadingTimelineToolsChunk !== null ? (
                        <TurnToolGroup
                          turnKey={`msg-${msg.id}-tg-0`}
                          items={leadingTimelineToolsChunk.items}
                          thinkingText={thinkingText}
                          isRunning={false}
                          hasError={leadingTimelineToolsChunk.items.some((i) => i.isError)}
                          durationMs={msg.metadata.durationMs}
                          channelId={activeChannel.id}
                          workspaceId={workspaceId}
                          effectiveRoot={channelEffectiveRoot}
                          subtaskId={msg.metadata.subtaskId}
                          runId={msg.metadata.runId}
                          messageId={msg.id}
                          onOpenFilePath={handleOpenContentFile}
                        />
                      ) : hasLeadingLegacyTools ? (
                        <TurnToolGroup
                          turnKey={`msg-${msg.id}`}
                          legacySteps={traceSteps}
                          inspectedFiles={inspectedFiles}
                          thinkingText={thinkingText}
                          isRunning={false}
                          hasError={isFailureCard}
                          durationMs={msg.metadata.durationMs}
                          channelId={activeChannel.id}
                          workspaceId={workspaceId}
                          effectiveRoot={channelEffectiveRoot}
                          subtaskId={msg.metadata.subtaskId}
                          runId={msg.metadata.runId}
                          messageId={msg.id}
                          onOpenFilePath={handleOpenContentFile}
                        />
                      ) : null}
                    </div>
                  ) : null}

                  {unansweredByMessageId.has(msg.id) ? (
                    <div className="room-unanswered">
                      <span className="chip">未回应</span>
                      <span className="room-unanswered__note">
                        {unansweredByMessageId.get(msg.id)!.join('；')}
                      </span>
                    </div>
                  ) : null}

                  {msg.senderType !== 'system' && !isSoloAgentTurn ? (
                    <TurnThinkingHeader
                      turnKey={`msg-${msg.id}`}
                      isRunning={false}
                      hasToolCalls={hasToolCalls}
                      thinkingText={thinkingText}
                      durationMs={msg.metadata.durationMs}
                    />
                  ) : null}

                  {hasTimeline ? (
                    <>
                      {remainingTimelineChunks.map((chunk, idx) => {
                        const chunkIdx = leadingTimelineToolsChunk !== null ? idx + 1 : idx;
                        if (chunk.kind === 'text') {
                          if (classifyInternalText(chunk.text) !== null) {
                            return null;
                          }
                          return (
                            <div key={`tl-txt-${chunkIdx}`} className="turn-body">
                              <MarkdownView
                                content={chunk.text}
                                workspaceId={workspaceId}
                                channelId={activeChannel.id}
                                subtaskId={msg.metadata.subtaskId}
                                runId={msg.metadata.runId}
                                knownFiles={knownFiles}
                                knownTopLevelDirs={knownTopLevelDirs}
                                renderImage={renderWorkspaceMarkdownImage}
                                onOpenFilePath={handleOpenContentFile}
                              />
                            </div>
                          );
                        }
                        return (
                          <TurnToolGroup
                            key={`tl-tools-${chunkIdx}`}
                            turnKey={`msg-${msg.id}-tg-${chunkIdx}`}
                            items={chunk.items}
                            isRunning={false}
                            hasError={chunk.items.some((i) => i.isError)}
                            channelId={activeChannel.id}
                            workspaceId={workspaceId}
                            effectiveRoot={channelEffectiveRoot}
                            subtaskId={msg.metadata.subtaskId}
                            runId={msg.metadata.runId}
                            messageId={msg.id}
                            onOpenFilePath={handleOpenContentFile}
                          />
                        );
                      })}
                      {!timelineChunks.some(
                        (c) => c.kind === 'text' && classifyInternalText(c.text) === null,
                      ) &&
                      msg.metadata.toolOnlyTurn !== true &&
                      bodyMarkdown.trim().length > 0 ? (
                        <div className="turn-body">
                          <MarkdownView
                            content={bodyMarkdown}
                            workspaceId={workspaceId}
                            channelId={activeChannel.id}
                            subtaskId={msg.metadata.subtaskId}
                            runId={msg.metadata.runId}
                            knownFiles={knownFiles}
                            knownTopLevelDirs={knownTopLevelDirs}
                            renderImage={renderWorkspaceMarkdownImage}
                            onOpenFilePath={handleOpenContentFile}
                          />
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <>
                      {!hasLeadingLegacyTools && (traceSteps.length > 0 || inspectedFiles.length > 0) ? (
                        <TurnToolGroup
                          turnKey={`msg-${msg.id}`}
                          legacySteps={traceSteps}
                          inspectedFiles={inspectedFiles}
                          isRunning={false}
                          hasError={isFailureCard}
                          channelId={activeChannel.id}
                          workspaceId={workspaceId}
                          effectiveRoot={channelEffectiveRoot}
                          subtaskId={msg.metadata.subtaskId}
                          runId={msg.metadata.runId}
                          messageId={msg.id}
                          onOpenFilePath={handleOpenContentFile}
                        />
                      ) : null}
                      {msg.metadata.toolOnlyTurn !== true &&
                      (bodyMarkdown.trim().length > 0 ||
                        isStoppedMessage ||
                        (isFailureCard && failurePresentation !== null)) ? (
                        <div className="turn-body">
                          {isStoppedMessage ? (
                            <TurnStoppedNotice
                              toolCallCount={
                                hasTimeline
                                  ? timeline.filter((t) => t.kind === 'tool_call').length
                                  : traceSteps.length
                              }
                              editedFileCount={changedFiles.length}
                            />
                          ) : isFailureCard && failurePresentation !== null ? (
                            <FailureDiagnosticCard
                              presentation={failurePresentation}
                              rawError={msg.content}
                            />
                          ) : (
                            <MarkdownView
                              content={bodyMarkdown}
                              workspaceId={workspaceId}
                              channelId={activeChannel.id}
                              subtaskId={msg.metadata.subtaskId}
                              runId={msg.metadata.runId}
                              knownFiles={knownFiles}
                              knownTopLevelDirs={knownTopLevelDirs}
                              renderImage={renderWorkspaceMarkdownImage}
                              onOpenFilePath={handleOpenContentFile}
                            />
                          )}
                        </div>
                      ) : null}
                    </>
                  )}

                  {(isFailureCard || isStoppedMessage) && prevUserMessage !== null ? (
                    <div className="row-end">
                      {isFailureCard && recoveryEngine !== null ? (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={activeComposerSubmitting || hasActiveChannelRun}
                          onClick={() => {
                            if (prevUserMessage !== null) {
                              void handleRetryWithEngine(prevUserMessage, recoveryEngine.adapterId);
                            }
                          }}
                        >
                          <RotateCcw size={14} strokeWidth={1.5} />
                          <span>使用 {adapterDisplayName(recoveryEngine.adapterId)} 重试</span>
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={activeComposerSubmitting || hasActiveChannelRun}
                        onClick={() => {
                          if (prevUserMessage !== null) {
                            void handleSendRegular(
                              prevUserMessage.content,
                              prevUserMessage.metadata.mentionedAgentIds ?? [],
                              prevUserMessage.metadata.mentionedSkillIds ?? [],
                              undefined,
                              {
                                existingAttachmentIds: (
                                  prevUserMessage.metadata.attachments ?? []
                                ).map((att) => att.id),
                              },
                            );
                          }
                        }}
                      >
                        <RotateCcw size={14} strokeWidth={1.5} />
                        <span>重试</span>
                      </Button>
                    </div>
                  ) : null}

                  {changedFiles.length > 0 ? (
                    <ChangedFilesStrip
                      files={changedFiles}
                      focusedPath={focusedDiffFilePath}
                      onSelectFile={(filePath) =>
                        handleFocusDiffFile(filePath, {
                          ...(msg.metadata.runId !== undefined ? { runId: msg.metadata.runId } : {}),
                          ...(msg.metadata.subtaskId !== undefined
                            ? { subtaskId: msg.metadata.subtaskId }
                            : {}),
                        })
                      }
                    />
                  ) : null}

                  <div className="turn-hover-toolbar">
                    {bodyMarkdown.trim().length > 0 ? <TurnCopyButton text={bodyMarkdown} /> : null}
                    <time
                      className="muted mono"
                      dateTime={msg.createdAt}
                      title={
                        modelLabel
                          ? `${formatFullTimestamp(msg.createdAt)} · ${modelLabel}`
                          : formatFullTimestamp(msg.createdAt)
                      }
                    >
                      {formatRelativeTime(msg.createdAt)}
                    </time>
                  </div>
                </>
              );

              return (
                <article key={msg.id} className={resolveSenderClass(msg.senderType)}>
                  {isGroupSpeech ? (
                    <div className="v6-speech-layout">
                      <span
                        className="desk-mono-badge v6-byline-mono v6-speech-mono"
                        aria-hidden="true"
                      >
                        {groupSpeechMono}
                      </span>
                      <div className="v6-speech-body">{turnContent}</div>
                    </div>
                  ) : (
                    turnContent
                  )}
                </article>
              );
            })}
    </Fragment>
  );
}
