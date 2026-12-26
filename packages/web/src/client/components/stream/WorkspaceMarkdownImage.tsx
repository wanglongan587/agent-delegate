import { type ReactElement, useEffect, useState } from 'react';
import {
  getCachedBlobObjectUrl,
  putCachedBlobObjectUrl,
} from '../../shared/api/api-client.js';
import { getSharedApiClient } from '../../stores/app-store.js';

export interface WorkspaceMarkdownImageProps {
  readonly workspaceId: string;
  readonly channelId?: string | null;
  readonly subtaskId?: string;
  readonly runId?: string;
  readonly filePath: string;
  readonly alt: string;
}

/**
 * Business-layer authenticated workspace image renderer injected into `<MarkdownView renderImage={...} />`.
 * Migrates stream consumers off the Step 1 `components/ui/legacy-workspace-image.tsx` shim.
 */
export function WorkspaceMarkdownImage({
  workspaceId,
  channelId,
  subtaskId,
  runId,
  filePath,
  alt,
}: WorkspaceMarkdownImageProps): ReactElement {
  const cacheKey = `${workspaceId}:${channelId ?? ''}:${subtaskId ?? ''}:${runId ?? ''}:${filePath}`;
  const [srcUrl, setSrcUrl] = useState<string | null>(() => getCachedBlobObjectUrl(cacheKey) ?? null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const cached = getCachedBlobObjectUrl(cacheKey);
    if (cached !== undefined) {
      setSrcUrl(cached);
      setErrorMsg(null);
      return;
    }
    let cancelled = false;
    setErrorMsg(null);
    void getSharedApiClient()
      .getWorkspaceFileBlob(workspaceId, {
        ...(channelId ? { channelId } : {}),
        ...(subtaskId ? { subtaskId } : {}),
        ...(runId ? { runId } : {}),
        path: filePath,
      })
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
  }, [cacheKey, workspaceId, channelId, subtaskId, runId, filePath]);

  if (errorMsg !== null) {
    return (
      <span className="md-image-fallback" role="img" aria-label={alt || filePath}>
        [图片无法加载: {alt || filePath}]
      </span>
    );
  }
  if (srcUrl === null) {
    return <span className="md-image-loading">加载图片中…</span>;
  }
  return <img className="md-workspace-img" src={srcUrl} alt={alt} loading="lazy" />;
}
