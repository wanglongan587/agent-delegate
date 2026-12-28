import {
  ALLOWED_IMAGE_MIME_TYPES,
  type AllowedImageMimeType,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
} from '@agent-delegate/contracts';
import type { ClipboardEvent } from 'react';
import { makeScopedDiffKey, useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';

export interface ComposerSubmitOutcome {
  readonly ok: boolean;
  readonly shouldClearReferences?: boolean;
}

export interface PendingComposerImage {
  readonly id: string;
  readonly file: File;
  readonly name: string;
  readonly mimeType: AllowedImageMimeType;
  readonly sizeBytes: number;
  readonly previewUrl: string;
}

export interface StopProgressSnapshot {
  readonly toolCallCount: number;
  readonly inspectedFiles: readonly string[];
  readonly editedFiles: readonly string[];
  readonly hasTextOutput: boolean;
}

export interface PostStopFeedback {
  readonly queueSummary: string;
  readonly progressSummary: string;
}

const ALLOWED_IMAGE_MIME_SET: ReadonlySet<string> = new Set(ALLOWED_IMAGE_MIME_TYPES);
export const IMAGE_FILE_ACCEPT = ALLOWED_IMAGE_MIME_TYPES.join(',');
export const MAX_ATTACHMENTS_ERROR = `单条消息最多附加 ${MAX_MESSAGE_ATTACHMENTS} 张图片。`;

export function collectChannelStopProgress(
  channelId: string,
  workspaceId: string,
): StopProgressSnapshot {
  const chatState = useChatStore.getState();
  const appState = useAppStore.getState();
  let toolCallCount = 0;
  let hasTextOutput = false;
  const inspectedSet = new Set<string>();
  const editedSet = new Set<string>();

  for (const stream of Object.values(chatState.liveStreamsByRunId)) {
    if (
      stream.channelId !== channelId ||
      (stream.status !== 'running' && stream.status !== 'completed_pending_persist')
    ) {
      continue;
    }
    toolCallCount += stream.toolCalls.length;
    if (stream.text.trim().length > 0) {
      hasTextOutput = true;
    }
    for (const f of stream.inspectedFiles) {
      inspectedSet.add(f);
    }
    for (const f of stream.editedFiles ?? []) {
      editedSet.add(f);
    }
  }

  const scopedKey = makeScopedDiffKey(workspaceId, 'working_tree', channelId);
  const scopedDiff =
    appState.scopedDiffsByKey[scopedKey] ?? appState.scopedDiffStatsByKey[scopedKey];
  if (scopedDiff !== undefined) {
    for (const f of scopedDiff.files) {
      if (f.filePath) {
        editedSet.add(f.filePath);
      }
    }
  }

  return {
    toolCallCount,
    inspectedFiles: Array.from(inspectedSet),
    editedFiles: Array.from(editedSet),
    hasTextOutput,
  };
}

export function formatStopProgressCopy(
  snapshot: StopProgressSnapshot,
  mode: 'confirm' | 'post',
): string {
  if (snapshot.editedFiles.length > 0) {
    const sample = snapshot.editedFiles.slice(0, 3).join('、');
    const suffix =
      snapshot.editedFiles.length > 3 ? ` 等 ${snapshot.editedFiles.length} 个文件` : '';
    return mode === 'confirm'
      ? `已观察到 ${snapshot.editedFiles.length} 个文件改动（${sample}${suffix}）；停止不会自动回滚已写入的改动。`
      : `已观察到 ${snapshot.editedFiles.length} 个文件改动（${sample}${suffix}）。`;
  }
  if (snapshot.toolCallCount > 0 || snapshot.hasTextOutput) {
    const inspectedPart =
      snapshot.inspectedFiles.length > 0 ? `，查阅 ${snapshot.inspectedFiles.length} 个文件` : '';
    return mode === 'confirm'
      ? `当前回合已执行 ${snapshot.toolCallCount} 次工具调用${inspectedPart}；本地文件改动尚未完成采集，停止后请在右侧「变更」面板核对。`
      : `已执行 ${snapshot.toolCallCount} 次工具调用${inspectedPart}；完整文件改动尚未采集，请在右侧「变更」面板核对真实改动。`;
  }
  return mode === 'confirm'
    ? '当前回合尚未采集到文件改动记录（未采集不代表无磁盘改动，停止后请以右侧「变更」面板为准）。'
    : '尚未采集到文件变更记录（不代表未修改磁盘文件，请以右侧「变更」面板为准）。';
}

function inferImageMimeType(file: File): AllowedImageMimeType | null {
  const rawType = file.type.toLowerCase().trim();
  if (rawType === 'image/jpg') {
    return 'image/jpeg';
  }
  if (ALLOWED_IMAGE_MIME_SET.has(rawType)) {
    return rawType as AllowedImageMimeType;
  }
  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.png')) {
    return 'image/png';
  }
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lowerName.endsWith('.webp')) {
    return 'image/webp';
  }
  if (lowerName.endsWith('.gif')) {
    return 'image/gif';
  }
  return null;
}

function createSafePreviewUrl(file: File): string {
  try {
    if (typeof globalThis.URL?.createObjectURL === 'function') {
      return globalThis.URL.createObjectURL(file);
    }
  } catch {
    // Non-browser / test DOM without createObjectURL
  }
  return '';
}

export function revokeSafePreviewUrl(url: string): void {
  if (!url.startsWith('blob:')) {
    return;
  }
  try {
    if (typeof globalThis.URL?.revokeObjectURL === 'function') {
      globalThis.URL.revokeObjectURL(url);
    }
  } catch {
    // Best-effort cleanup
  }
}

export function validateIncomingImageFiles(
  rawFiles: Iterable<File>,
  currentCount: number,
): {
  readonly accepted: readonly PendingComposerImage[];
  readonly errors: readonly string[];
} {
  const incoming = Array.from(rawFiles);
  if (incoming.length === 0) {
    return { accepted: [], errors: [] };
  }
  const errors: string[] = [];
  const accepted: PendingComposerImage[] = [];
  let remainingSlots = MAX_MESSAGE_ATTACHMENTS - currentCount;
  let recordedLimitError = false;

  for (const file of incoming) {
    const mimeType = inferImageMimeType(file);
    if (mimeType === null) {
      errors.push(`「${file.name || '未命名文件'}」格式不支持，仅支持 PNG、JPEG、WebP、GIF 图片。`);
      continue;
    }
    if (file.size <= 0) {
      errors.push(`「${file.name || '未命名图片'}」内容为空。`);
      continue;
    }
    if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) {
      errors.push(
        `「${file.name || '图片'}」超过 ${Math.round(MAX_IMAGE_ATTACHMENT_BYTES / (1024 * 1024))} MB 限制。`,
      );
      continue;
    }
    if (remainingSlots <= 0) {
      if (!recordedLimitError) {
        errors.push(MAX_ATTACHMENTS_ERROR);
        recordedLimitError = true;
      }
      continue;
    }
    remainingSlots -= 1;
    const ext = mimeType === 'image/jpeg' ? 'jpg' : (mimeType.split('/')[1] ?? 'png');
    const fallbackName = `image-${Date.now()}-${accepted.length + 1}.${ext}`;
    accepted.push({
      id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      file,
      name: file.name && file.name.trim().length > 0 ? file.name.trim() : fallbackName,
      mimeType,
      sizeBytes: file.size,
      previewUrl: createSafePreviewUrl(file),
    });
  }

  return { accepted, errors };
}

export function extractClipboardImageFiles(
  event: ClipboardEvent<HTMLTextAreaElement>,
): readonly File[] {
  const clipboard = event.clipboardData;
  if (!clipboard) {
    return [];
  }
  const imageFiles: File[] = [];
  if (clipboard.items && clipboard.items.length > 0) {
    for (const item of Array.from(clipboard.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file !== null) {
          imageFiles.push(file);
        }
      }
    }
  } else if (clipboard.files && clipboard.files.length > 0) {
    for (const file of Array.from(clipboard.files)) {
      if (inferImageMimeType(file) !== null) {
        imageFiles.push(file);
      }
    }
  }
  return imageFiles;
}
