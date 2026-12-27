import type {
  AdapterId,
  Channel,
  DriversModelsResponse,
  Message,
  PermissionRequestRecord,
  RosterAgent,
  TaskRoutingReceipt,
} from '@agent-delegate/contracts';
import { RotateCcw } from 'lucide-react';
import { Fragment, type ReactElement } from 'react';
import {
  adapterDisplayName,
  formatEngineDisplayName,
  isUserStoppedReason,
  presentExecutionFailure,
  selectAlternativeEngine,
} from '../../../shared/lib/engine-availability.js';
import { buildLiveStreamSegments } from '../../../shared/lib/stream-model.js';
import type { ChannelRoutingStatus, RunStreamBuffer } from '../../../shared/state/types.js';
import { Button, MarkdownView } from '../../../shared/ui/index.js';
import type { ComposerSubmitOutcome } from '../../composer/index.js';
import { TaskRoutingReceiptBar } from '../../roster-library/index.js';
import { LiveTurnExecutionSpine } from './LiveTurnExecutionSpine.js';
import {
  FailureDiagnosticCard,
  renderWorkspaceMarkdownImage,
  toKnownAdapterId,
  TurnCopyButton,
  TurnStoppedNotice,
} from './stream-helpers.js';
import { StreamUserBubble } from './StreamUserBubble.js';
import { TurnToolGroup } from './TurnToolGroup.js';

interface StreamLiveStreamsProps {
  readonly channelLiveStreams: readonly RunStreamBuffer[];
  readonly activeChannel: Channel;
  readonly isGroupChannel: boolean;
  readonly workspaceId: string | null;
  readonly channelEffectiveRoot: string | null;
  readonly activeRole: RosterAgent | undefined;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly driversModels: DriversModelsResponse | null;
  readonly messages: readonly Message[];
  readonly messageById: ReadonlyMap<number, Message>;
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly unansweredByMessageId: ReadonlyMap<number, readonly string[]>;
  readonly routingStatusByChannel: Readonly<Record<string, ChannelRoutingStatus>>;
  readonly latestRoutingReceiptByChannelId: Readonly<Record<string, TaskRoutingReceipt>>;
  readonly channelPendingPermissions: readonly PermissionRequestRecord[];
  readonly internalStreamRunIds: ReadonlySet<string>;
  readonly internalStreamThinkingRunIds: ReadonlySet<string>;
  readonly activeComposerSubmitting: boolean;
  readonly hasActiveChannelRun: boolean;
  readonly openSystemLogDockFromStream: () => void;
  readonly handleOpenContentFile: (rawPath: string) => void;
  readonly handleRetryWithEngine: (message: Message, adapterId: AdapterId) => Promise<void>;
  readonly handleSendRegular: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: undefined,
    options?: {
      readonly clearDraftOnSuccess?: boolean;
      readonly existingAttachmentIds?: readonly string[];
    },
  ) => Promise<ComposerSubmitOutcome>;
}

export function StreamLiveStreams(props: StreamLiveStreamsProps): ReactElement {
  const {
    channelLiveStreams,
    activeChannel,
    isGroupChannel,
    workspaceId,
    channelEffectiveRoot,
    activeRole,
    rosterMap,
    driversModels,
    messages,
    messageById,
    knownFiles,
    knownTopLevelDirs,
    unansweredByMessageId,
    routingStatusByChannel,
    latestRoutingReceiptByChannelId,
    channelPendingPermissions,
    internalStreamRunIds,
    internalStreamThinkingRunIds,
    activeComposerSubmitting,
    hasActiveChannelRun,
    openSystemLogDockFromStream,
    handleOpenContentFile,
    handleRetryWithEngine,
    handleSendRegular,
  } = props;

  const liveChannelReceipt = !isGroupChannel
    ? latestRoutingReceiptByChannelId[activeChannel.id]
    : undefined;
  const channelIsolation: 'local' | 'worktree' =
    activeChannel.type === 'planner' && activeChannel.isolationMode === 'worktree'
      ? 'worktree'
      : 'local';
  const showPendingDispatchCard =
    !isGroupChannel &&
    channelLiveStreams.length === 0 &&
    liveChannelReceipt !== undefined;
  const pendingRoleName =
    liveChannelReceipt?.selectedRoleName ?? activeRole?.displayName ?? '智能体';
  const pendingRoleMono = (
    liveChannelReceipt?.selectedRoleMonogram ??
    activeRole?.monogram ??
    pendingRoleName.slice(0, 2)
  ).toUpperCase();

  return (
    <Fragment>
            {showPendingDispatchCard && liveChannelReceipt !== undefined ? (
              <article
                className="turn-entry"
                data-stream-phase="running"
                data-testid="live-dispatch-pending-card"
                aria-label="正在启动委派引擎"
              >
                <div className="v6-agent-turn-head">
                  <TaskRoutingReceiptBar
                    receipt={liveChannelReceipt}
                    turnStatus="running"
                    isolationMode={channelIsolation}
                    channelId={activeChannel.id}
                  />
                  <div className="v6-agent-byline">
                    <span className="desk-mono-badge v6-byline-mono" aria-hidden="true">
                      {pendingRoleMono}
                    </span>
                    <strong className="v6-byline-name">{pendingRoleName}</strong>
                    <span className="status-dot status-dot--run status-dot--pulse" aria-hidden="true" />
                    <span className="muted">正在启动引擎并准备上下文…</span>
                  </div>
                </div>
                <div className="skeleton-block" aria-label="智能体正在准备执行">
                  <div className="skeleton-line" style={{ width: '84%' }} />
                  <div className="skeleton-line" style={{ width: '62%' }} />
                </div>
              </article>
            ) : null}
            {channelLiveStreams.map((stream) => {
              const isStreamStopped =
                stream.status === 'failed' &&
                isUserStoppedReason(stream.failureReason, stream.errorMessage);
              const isStreamFailure = stream.status === 'failed' && !isStreamStopped;
              const streamPhase = isStreamStopped
                ? 'stopped'
                : isStreamFailure
                  ? 'failed'
                  : stream.status === 'completed_pending_persist'
                    ? 'settling'
                    : 'running';
              const phaseLabel =
                streamPhase === 'stopped'
                  ? '已停止'
                  : streamPhase === 'failed'
                    ? '执行失败'
                    : streamPhase === 'settling'
                      ? '正在保存'
                      : '生成中';
              const dotClass =
                streamPhase === 'stopped'
                  ? 'status-dot--idle'
                  : streamPhase === 'failed'
                    ? 'status-dot--err'
                    : streamPhase === 'settling'
                      ? 'status-dot--idle'
                      : 'status-dot--run status-dot--pulse';

              const segments = buildLiveStreamSegments(stream, messageById);
              const streamFailurePresentation = isStreamFailure
                ? presentExecutionFailure(
                    stream.errorMessage ?? '',
                    stream.adapterId,
                    stream.failureReason,
                  )
                : null;
              const showSettleWarning =
                isStreamFailure &&
                (stream.failureReason === 'not_persisted' || stream.text.length > 0) &&
                Boolean(stream.errorMessage);
              const finishedMs =
                stream.finishedAt !== null
                  ? Math.max(0, Date.parse(stream.finishedAt) - Date.parse(stream.startedAt))
                  : undefined;

              let latestUserMsg: Message | null = null;
              if (isStreamFailure || isStreamStopped) {
                for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
                  const candidate = messages[idx];
                  if (candidate?.senderType === 'user') {
                    latestUserMsg = candidate;
                    break;
                  }
                }
              }

              // P1：实时回合与已落定回合共用同一条 byline，身份不随落定跳变。
              const liveBylineName =
                liveChannelReceipt?.selectedRoleName ?? activeRole?.displayName ?? '智能体';
              const liveBylineMono = (
                liveChannelReceipt?.selectedRoleMonogram ??
                activeRole?.monogram ??
                liveBylineName.slice(0, 2)
              ).toUpperCase();

              const turnState = isGroupChannel
                ? routingStatusByChannel[activeChannel.id]?.turnState
                : undefined;
              const matchedTurnSpeakerId =
                turnState !== undefined &&
                (turnState.runId === undefined || turnState.runId === stream.runId)
                  ? (turnState.speakerId ?? turnState.rosterAgentId ?? null)
                  : null;
              const liveGroupSpeaker =
                matchedTurnSpeakerId !== null ? rosterMap.get(matchedTurnSpeakerId) : undefined;
              const liveGroupSpeakerName = liveGroupSpeaker?.displayName ?? '待确认';
              const liveGroupSpeakerMono = liveGroupSpeaker
                ? (liveGroupSpeaker.monogram ?? liveGroupSpeaker.displayName.slice(0, 2)).toUpperCase()
                : '??';
              const streamRecoveryEngine =
                isStreamFailure &&
                streamFailurePresentation?.category !== 'workspace_guard' &&
                driversModels !== null
                  ? selectAlternativeEngine(driversModels.engines, toKnownAdapterId(stream.adapterId))
                  : null;

              // Keep the timeline in order. Only the leading group belongs in the
              // disclosure. Failed and approval-blocked groups remain visible inline.
              const firstChunk = segments[0]?.chunks[0];
              const leadingTools =
                firstChunk?.kind === 'tools' &&
                !firstChunk.items.some((item) => item.isError) &&
                !channelPendingPermissions.some((p) =>
                  p.runId === stream.runId ||
                  (stream.subtaskId !== undefined && p.subtaskId === stream.subtaskId),
                )
                  ? firstChunk
                  : null;
              const liveSpine = (
                <LiveTurnExecutionSpine
                  stream={stream}
                  leadingTools={leadingTools?.items}
                  effectiveRoot={channelEffectiveRoot}
                  onOpenFilePath={handleOpenContentFile}
                  thinkingText={
                    internalStreamThinkingRunIds.has(stream.runId)
                      ? null
                      : stream.thinking.length > 0
                        ? stream.thinking
                        : null
                  }
                  onOpenSystemLog={openSystemLogDockFromStream}
                />
              );

              return (
                <Fragment key={stream.runId}>
                  {segments.map((seg, segIdx) => {
                    const isFirst = segIdx === 0;
                    const isLast = segIdx === segments.length - 1;
                    const segContent = (
                      <>
                          {isFirst ? (
                            <>
                              {isGroupChannel ? (
                                <>
                                  <div className="turn-header turn-header--group">
                                    <span className="turn-author">
                                      <span>{liveGroupSpeakerName}</span>
                                      <span className={`status-dot ${dotClass}`} aria-hidden="true" />
                                      <span className="muted">{phaseLabel}</span>
                                      {stream.adapterId ? (
                                        <span className="turn-meta">
                                          {formatEngineDisplayName(stream.adapterId)}
                                        </span>
                                      ) : null}
                                    </span>
                                  </div>
                                  {liveSpine}
                                </>
                              ) : (
                                <div className="v6-agent-turn-head">
                                  {liveChannelReceipt !== undefined ? (
                                    <TaskRoutingReceiptBar
                                      receipt={liveChannelReceipt}
                                      turnStatus={isStreamFailure ? 'failed' : 'running'}
                                      isolationMode={channelIsolation}
                                      startedAt={stream.startedAt}
                                      channelId={activeChannel.id}
                                    />
                                  ) : null}
                                  <div className="v6-agent-byline">
                                    <span className="desk-mono-badge v6-byline-mono" aria-hidden="true">
                                      {liveBylineMono}
                                    </span>
                                    <strong className="v6-byline-name">{liveBylineName}</strong>
                                  </div>
                                  {liveSpine}
                                </div>
                              )}

                              {showSettleWarning ? (
                                <div className="stream-settle-warning" role="alert">
                                  {stream.errorMessage}
                                </div>
                              ) : null}
                            </>
                          ) : null}

                          {seg.chunks.map((chunk, chunkIdx) =>
                            chunk === leadingTools ? null : chunk.kind === 'text' ? (
                              internalStreamRunIds.has(stream.runId) ? (
                                <div key={`live-txt-${segIdx}-${chunkIdx}`} className="turn-body">
                                  <button
              type="button"
              className="muted internal-stream-note"
              onClick={openSystemLogDockFromStream}
            >
              内部过程输出已记录到系统日志（点击查看）。
            </button>
                                </div>
                              ) : (
                              <div key={`live-txt-${segIdx}-${chunkIdx}`} className="turn-body">
                                <MarkdownView
                                  content={chunk.text}
                                  workspaceId={workspaceId}
                                  channelId={activeChannel.id}
                                  subtaskId={stream.subtaskId}
                                  runId={stream.runId}
                                  isStreaming={stream.status === 'running'}
                                  knownFiles={knownFiles}
                                  knownTopLevelDirs={knownTopLevelDirs}
                                  renderImage={renderWorkspaceMarkdownImage}
                                  onOpenFilePath={handleOpenContentFile}
                                />
                              </div>
                              )
                            ) : (
                              (() => {
                                const chunkHasRunning = chunk.items.some(
                                  (i) => i.status === 'running',
                                );
                                const chunkHasError = chunk.items.some((i) => i.isError);
                                const chunkHasPerm =
                                  chunkHasRunning &&
                                  channelPendingPermissions.some(
                                    (p) =>
                                      p.runId === stream.runId ||
                                      (stream.subtaskId !== undefined &&
                                        p.subtaskId === stream.subtaskId),
                                  );
                                return (
                                  <TurnToolGroup
                                    key={`live-tools-${segIdx}-${chunkIdx}`}
                                    turnKey={`run-${stream.runId}-s${segIdx}-tg${chunkIdx}`}
                                    items={chunk.items}
                                    isRunning={chunkHasRunning}
                                    hasError={chunkHasError}
                                    hasPendingPermission={chunkHasPerm}
                                    channelId={activeChannel.id}
                                    workspaceId={workspaceId}
                                    effectiveRoot={channelEffectiveRoot}
                                    subtaskId={stream.subtaskId}
                                    runId={stream.runId}
                                    onOpenFilePath={handleOpenContentFile}
                                  />
                                );
                              })()
                            ),
                          )}

                          {isLast && isStreamStopped ? (
                            <div className="turn-body">
                              <TurnStoppedNotice
                                toolCallCount={stream.toolCalls.length}
                                editedFileCount={stream.editedFiles?.length ?? 0}
                              />
                            </div>
                          ) : isLast && isStreamFailure && streamFailurePresentation !== null && seg.chunks.length > 0 ? (
                            <div className="turn-body">
                              <FailureDiagnosticCard
                                presentation={streamFailurePresentation}
                                rawError={stream.errorMessage ?? '本轮执行失败，请重试。'}
                              />
                            </div>
                          ) : null}

                          {isLast && seg.chunks.length === 0 ? (
                            isStreamFailure && streamFailurePresentation !== null ? (
                              <div className="turn-body">
                                <FailureDiagnosticCard
                                  presentation={streamFailurePresentation}
                                  rawError={stream.errorMessage ?? '本轮执行失败，请重试。'}
                                />
                              </div>
                            ) : stream.status === 'running' ? (
                              <div className="skeleton-block" aria-label="智能体正在生成响应">
                                <div className="skeleton-line" style={{ width: '92%' }} />
                                <div className="skeleton-line" style={{ width: '76%' }} />
                                <div className="skeleton-line" style={{ width: '54%' }} />
                              </div>
                            ) : null
                          ) : null}

                          {isLast && (isStreamFailure || isStreamStopped) ? (
                            <div className="row-end">
                              {stream.text.trim().length > 0 && !internalStreamRunIds.has(stream.runId) ? (
                                <TurnCopyButton text={stream.text} />
                              ) : null}
                              {isStreamFailure && latestUserMsg !== null && streamRecoveryEngine !== null ? (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={activeComposerSubmitting || hasActiveChannelRun}
                                  onClick={() => {
                                    if (latestUserMsg !== null) {
                                      void handleRetryWithEngine(
                                        latestUserMsg,
                                        streamRecoveryEngine.adapterId,
                                      );
                                    }
                                  }}
                                >
                                  <RotateCcw size={14} strokeWidth={1.5} />
                                  <span>
                                    使用 {adapterDisplayName(streamRecoveryEngine.adapterId)} 重试
                                  </span>
                                </Button>
                              ) : null}
                              {latestUserMsg !== null ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={activeComposerSubmitting || hasActiveChannelRun}
                                  onClick={() => {
                                    if (latestUserMsg !== null) {
                                      void handleSendRegular(
                                        latestUserMsg.content,
                                        latestUserMsg.metadata.mentionedAgentIds ?? [],
                                        latestUserMsg.metadata.mentionedSkillIds ?? [],
                                        undefined,
                                        {
                                          clearDraftOnSuccess: false,
                                          existingAttachmentIds: (
                                            latestUserMsg.metadata.attachments ?? []
                                          ).map((att) => att.id),
                                        },
                                      );
                                    }
                                  }}
                                >
                                  <RotateCcw size={14} strokeWidth={1.5} />
                                  <span>重试</span>
                                </Button>
                              ) : null}
                            </div>
                          ) : null}
                      </>
                    );

                    return (
                      <Fragment key={`${stream.runId}-seg-${segIdx}`}>
                        {seg.steeredMessage !== undefined
                          ? <StreamUserBubble msg={seg.steeredMessage} channelId={activeChannel.id} workspaceId={workspaceId} knownFiles={knownFiles} knownTopLevelDirs={knownTopLevelDirs} unansweredNotes={unansweredByMessageId.get(seg.steeredMessage.id)} asRoomSpeech={isGroupChannel} onOpenFilePath={handleOpenContentFile} />
                          : null}

                        <article
                          className="turn-entry"
                          data-stream-phase={streamPhase}
                          aria-label={
                            isFirst
                              ? `实时输出流 ${stream.runId}`
                              : `实时输出流 ${stream.runId} 续段 ${segIdx}`
                          }
                        >
                          {isGroupChannel ? (
                            <div className="v6-speech-layout">
                              {isFirst ? (
                                <span
                                  className="desk-mono-badge v6-byline-mono v6-speech-mono"
                                  aria-hidden="true"
                                >
                                  {liveGroupSpeakerMono}
                                </span>
                              ) : (
                                <span aria-hidden="true" />
                              )}
                              <div className="v6-speech-body">{segContent}</div>
                            </div>
                          ) : (
                            segContent
                          )}
                        </article>
                      </Fragment>
                    );
                  })}
                </Fragment>
              );
            })}
    </Fragment>
  );
}
