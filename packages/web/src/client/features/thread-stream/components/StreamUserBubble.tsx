import { IMAGE_ONLY_FALLBACK_CONTENT, type Message } from '@agent-delegate/contracts';
import type { ReactElement } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../../shared/lib/format-time.js';
import { MarkdownView } from '../../../shared/ui/index.js';
import { ChannelAttachmentImage } from './ChannelAttachmentImage.js';
import {
  renderWorkspaceMarkdownImage,
  resolveSenderClass,
  TurnCopyButton,
} from './stream-helpers.js';

interface StreamUserBubbleProps {
  readonly msg: Message;
  readonly channelId: string;
  readonly workspaceId: string | null;
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly unansweredNotes: readonly string[] | undefined;
  readonly asRoomSpeech?: boolean;
  readonly onOpenFilePath: (rawPath: string) => void;
}

export function StreamUserBubble({
  msg,
  channelId,
  workspaceId,
  knownFiles,
  knownTopLevelDirs,
  unansweredNotes,
  asRoomSpeech = false,
  onOpenFilePath,
}: StreamUserBubbleProps): ReactElement {
  const attachments = msg.metadata.attachments ?? [];
  const hasAttachments = attachments.length > 0;
  const showBodyText = !hasAttachments || msg.content.trim() !== IMAGE_ONLY_FALLBACK_CONTENT;
  const userContent = (
    <>
      {unansweredNotes !== undefined ? (
        <div className="room-unanswered">
          <span className="chip">未回应</span>
          <span className="room-unanswered__note">{unansweredNotes.join('；')}</span>
        </div>
      ) : null}
      {hasAttachments ? (
        <div className="turn-user-attachments" role="list" aria-label="已发送的图片">
          {attachments.map((att) => (
            <div key={att.id} className="turn-user-attachment-item" role="listitem">
              <ChannelAttachmentImage channelId={channelId} attachment={att} />
            </div>
          ))}
        </div>
      ) : null}
      {showBodyText ? (
        <div className={`turn-body${hasAttachments ? ' turn-user-text-bubble' : ''}`}>
          <MarkdownView
            content={msg.content}
            workspaceId={workspaceId}
            channelId={channelId}
            knownFiles={knownFiles}
            knownTopLevelDirs={knownTopLevelDirs}
            renderImage={renderWorkspaceMarkdownImage}
            onOpenFilePath={onOpenFilePath}
          />
        </div>
      ) : null}
      <div className="turn-hover-toolbar">
        <TurnCopyButton text={msg.content} />
        <time
          className="muted mono"
          dateTime={msg.createdAt}
          title={formatFullTimestamp(msg.createdAt)}
        >
          {formatRelativeTime(msg.createdAt)}
        </time>
      </div>
    </>
  );
  return (
    <article
      className={`${resolveSenderClass('user')}${asRoomSpeech ? ' turn-entry--room-user' : ''}${hasAttachments ? ' turn-entry--has-attachments' : ''}`}
    >
      {asRoomSpeech ? (
        <div className="v6-speech-layout">
          <span className="desk-mono-badge v6-byline-mono v6-speech-mono" aria-hidden="true">
            我
          </span>
          <div className="v6-speech-body">
            <div className="turn-header turn-header--group">
              <span className="turn-author">
                <span>你</span>
              </span>
            </div>
            {userContent}
          </div>
        </div>
      ) : (
        <>
          <div className="turn-user-label">
            <span className="turn-author">你</span>
          </div>
          {userContent}
        </>
      )}
    </article>
  );
}
