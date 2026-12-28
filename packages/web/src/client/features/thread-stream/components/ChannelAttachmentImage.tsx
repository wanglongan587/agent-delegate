import type { MessageAttachment } from '@agent-delegate/contracts';
import { type ReactElement, useEffect, useState } from 'react';
import { getCachedBlobObjectUrl, putCachedBlobObjectUrl } from '../../../shared/api/api-client.js';
import { getSharedApiClient } from '../../../shared/state/app-store.js';
import { Modal } from '../../../shared/ui/index.js';

interface ChannelAttachmentImageProps {
  readonly channelId: string;
  readonly attachment: MessageAttachment;
}

/**
 * Authenticated user-uploaded image renderer for channel messages.
 * Loads via Bearer token blob fetch (never `?token=`) and opens a lightbox modal on click.
 */
export function ChannelAttachmentImage({
  channelId,
  attachment,
}: ChannelAttachmentImageProps): ReactElement {
  const cacheKey = `att:${channelId}:${attachment.id}`;
  const [srcUrl, setSrcUrl] = useState<string | null>(
    () => getCachedBlobObjectUrl(cacheKey) ?? null,
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    setLightboxOpen(false);
    const cached = getCachedBlobObjectUrl(cacheKey);
    if (cached !== undefined) {
      setSrcUrl(cached);
      setErrorMsg(null);
      return;
    }
    let cancelled = false;
    setSrcUrl(null);
    setErrorMsg(null);
    void getSharedApiClient()
      .getChannelAttachmentBlob(channelId, attachment.id)
      .then(({ blob }) => {
        if (cancelled) {
          return;
        }
        const url = putCachedBlobObjectUrl(cacheKey, blob);
        setSrcUrl(url);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : '图片加载失败');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, channelId, attachment.id]);

  if (errorMsg !== null) {
    return (
      <span className="md-image-fallback" role="img" aria-label={attachment.name}>
        [图片无法加载: {attachment.name}]
      </span>
    );
  }
  if (srcUrl === null) {
    return <span className="md-image-loading">加载图片中…</span>;
  }

  return (
    <>
      <button
        type="button"
        className="turn-attachment-btn"
        aria-label={`查看图片 ${attachment.name}`}
        title={attachment.name}
        onClick={() => setLightboxOpen(true)}
      >
        <img
          className="turn-attachment-img"
          src={srcUrl}
          alt={attachment.name}
          loading="lazy"
          onError={() => {
            setLightboxOpen(false);
            setErrorMsg('图片无法显示');
          }}
        />
      </button>

      <Modal
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        title={attachment.name}
        subtitle={
          attachment.width && attachment.height
            ? `${attachment.width} × ${attachment.height}`
            : undefined
        }
        maxWidth={840}
      >
        <div className="attachment-lightbox-body">
          <img
            className="attachment-lightbox-img"
            src={srcUrl}
            alt={attachment.name}
            onError={() => {
              setLightboxOpen(false);
              setErrorMsg('图片无法显示');
            }}
          />
        </div>
      </Modal>
    </>
  );
}
