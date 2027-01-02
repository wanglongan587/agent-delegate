import { type AdapterId, type Message } from '@agent-delegate/contracts';
import {
  Check,
  CircleAlert,
  Copy,
  Gauge,
  KeyRound,
  Lock,
  Menu,
  ShieldAlert,
  Square,
  Timer,
  WifiOff,
} from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import {
  type ExecutionFailurePresentation,
  isUserStoppedReason,
} from '../../../shared/lib/engine-availability.js';
import { formatModShortcut } from '../../../shared/lib/platform.js';
import { isNarrowViewportNow, useIsNarrowViewport } from '../../../shared/lib/viewport-focus.js';
import { ApiClientError } from '../../../shared/api/api-client.js';
import { getSharedApiClient, useAppStore } from '../../../shared/state/app-store.js';
import { Button } from '../../../shared/ui/index.js';
import type { MarkdownLocalImageRenderProps } from '../../../shared/ui/MarkdownView.js';
import { WorkspaceMarkdownImage } from '../../../shared/ui/WorkspaceMarkdownImage.js';
import type { PendingComposerImage } from '../../composer/index.js';
import { useWorkbenchStore } from '../../file-workbench/model.js';

export const AUTO_SCROLL_THRESHOLD_PX = 64;

export function toKnownAdapterId(id: string | null | undefined): AdapterId | null {
  switch (id) {
    case 'claude-code':
    case 'codex':
    case 'opencode':
    case 'pi':
    case 'antigravity':
      return id;
    default:
      return null;
  }
}

function FailureDiagnosticIcon({
  icon,
}: {
  readonly icon: ExecutionFailurePresentation['icon'];
}): ReactElement {
  switch (icon) {
    case 'key':
      return <KeyRound size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'gauge':
      return <Gauge size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'lock':
      return <Lock size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'shield':
      return <ShieldAlert size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'timer':
      return <Timer size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'wifi':
      return <WifiOff size={16} strokeWidth={1.5} aria-hidden="true" />;
    default:
      return <CircleAlert size={16} strokeWidth={1.5} aria-hidden="true" />;
  }
}

export function FailureDiagnosticCard({
  presentation,
  rawError,
  team = false,
}: {
  readonly team?: boolean;
  readonly presentation: ExecutionFailurePresentation;
  readonly rawError: string;
}): ReactElement {
  const openRoutingStudio = useAppStore((s) => s.openRoutingStudio);
  return (
    <div
      className="execution-failure-card"
      role="alert"
      data-failure-category={presentation.category}
    >
      <strong className="row-sm">
        <FailureDiagnosticIcon icon={presentation.icon} />
        <span>{presentation.title}</span>
      </strong>
      <p>
        {team && presentation.category === 'model_access'
          ? '模型服务拒绝了这条请求。请在「调整分工」中为该职责选择已授权的模型渠道，确认后回到这里重试。'
          : team && presentation.category === 'quota'
            ? '请等待额度恢复，或在「调整分工」中确认可用备选后重试。'
            : presentation.guidance}
      </p>
      {team && (
        <Button size="sm" variant="ghost" onClick={() => openRoutingStudio()}>
          调整分工
        </Button>
      )}
      <details className="execution-failure-details">
        <summary>查看原始错误</summary>
        <div className="execution-failure-raw mono text-xs">{rawError}</div>
      </details>
    </div>
  );
}

export function TurnStoppedNotice({
  toolCallCount,
  editedFileCount,
}: {
  readonly toolCallCount: number;
  readonly editedFileCount: number;
}): ReactElement {
  const parts: string[] = [];
  if (toolCallCount > 0) {
    parts.push(`已执行 ${toolCallCount} 次工具调用`);
  }
  if (editedFileCount > 0) {
    parts.push(`已记录改动 ${editedFileCount} 个文件`);
  } else {
    parts.push('已保留当前输出，可在右侧「变更」核对文件改动');
  }
  return (
    <div className="turn-stopped-notice" role="status" data-turn-stopped="true">
      <Square size={12} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
      <strong>已停止</strong>
      <span className="turn-stopped-notice__summary">{parts.join(' · ')}</span>
    </div>
  );
}

const uploads = new WeakMap<File, { channelId: string; id: string }>();
async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return globalThis.btoa(binary);
}

export async function uploadPendingImages(
  channelId: string,
  images: readonly PendingComposerImage[] | undefined,
): Promise<string[]> {
  if (images === undefined || images.length === 0) {
    return [];
  }
  const api = getSharedApiClient();
  const uploadedIds: string[] = [];
  for (const img of images) {
    const existing = uploads.get(img.file);
    if (existing?.channelId === channelId) {
      uploadedIds.push(existing.id);
      continue;
    }
    const dataBase64 = await fileToBase64(img.file);
    const res = await api.uploadChannelAttachment(channelId, {
      name: img.name,
      mimeType: img.mimeType,
      dataBase64,
    });
    uploads.set(img.file, { channelId, id: res.attachment.id });
    uploadedIds.push(res.attachment.id);
  }
  return uploadedIds;
}

export function renderWorkspaceMarkdownImage(
  props: MarkdownLocalImageRenderProps,
): ReactElement | null {
  if (!props.workspaceId) {
    return null;
  }
  return (
    <WorkspaceMarkdownImage
      workspaceId={props.workspaceId}
      channelId={props.channelId}
      subtaskId={props.subtaskId}
      runId={props.runId}
      filePath={props.filePath}
      alt={props.alt}
    />
  );
}

export function resolveSenderClass(senderType: Message['senderType']): string {
  switch (senderType) {
    case 'user':
      return 'turn-entry turn-entry--user';
    case 'system':
      return 'turn-entry turn-entry--system';
    default:
      return 'turn-entry';
  }
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isSystemFailureMessage(msg: Message): boolean {
  if (isUserStoppedReason(msg.metadata.failureReason, msg.content)) {
    return false;
  }
  const meta = msg.metadata as Readonly<Record<string, unknown>>;
  if (
    msg.metadata.failureReason !== undefined ||
    meta['isError'] === true ||
    meta['failed'] === true
  ) {
    return true;
  }
  if (msg.senderType !== 'system') {
    return false;
  }
  if (/(?:无|没有|未发现|已修复|已解决|已恢复)(?:任何)?(?:失败|错误|异常)/.test(msg.content)) {
    return false;
  }
  return /^(?:Error|Failed|Aborted|Timeout|执行失败|运行失败|请求失败|连接失败|权限被拒|超时)[:：\s]|(?:Driver\s+reported\s+a\s+failed|timed\s+out|Unauthorized|rate[_ ]?limit|ECONNREFUSED|status\s+[45]\d\d|(?:^|\s)(?:failed|aborted|error)\b(?!\s+(?:free|resolved|fixed)))/i.test(
    msg.content,
  );
}

function fallbackExecCopy(text: string): boolean {
  if (
    typeof globalThis.document === 'undefined' ||
    typeof globalThis.document.execCommand !== 'function'
  ) {
    return false;
  }
  try {
    const el = globalThis.document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', 'true');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    globalThis.document.body.appendChild(el);
    el.select();
    const ok = globalThis.document.execCommand('copy');
    el.remove();
    return ok;
  } catch {
    return false;
  }
}

export function TurnCopyButton({ text }: { readonly text: string }): ReactElement {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  function scheduleReset(next: 'copied' | 'failed'): void {
    setCopyState(next);
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    timerRef.current = setTimeout(() => setCopyState('idle'), 1800);
  }

  function handleCopy(): void {
    if (
      typeof globalThis.navigator !== 'undefined' &&
      globalThis.navigator.clipboard !== undefined &&
      typeof globalThis.navigator.clipboard.writeText === 'function'
    ) {
      void globalThis.navigator.clipboard.writeText(text).then(
        () => scheduleReset('copied'),
        () => {
          scheduleReset(fallbackExecCopy(text) ? 'copied' : 'failed');
        },
      );
      return;
    }
    scheduleReset(fallbackExecCopy(text) ? 'copied' : 'failed');
  }

  return (
    <button
      type="button"
      className="turn-hover-action"
      aria-label={
        copyState === 'copied'
          ? '已复制 Markdown'
          : copyState === 'failed'
            ? '复制失败'
            : '复制 Markdown'
      }
      aria-live="polite"
      onClick={handleCopy}
    >
      {copyState === 'copied' ? (
        <Check size={14} strokeWidth={1.5} />
      ) : (
        <Copy size={14} strokeWidth={1.5} />
      )}
      <span>
        {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
      </span>
    </button>
  );
}

export function CenterSidebarToggleButton({ id }: { readonly id?: string }): ReactElement {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const isNarrow = useIsNarrowViewport();

  function handleToggleSidebar(): void {
    if (isNarrowViewportNow()) {
      setMobileDrawerOpen(!mobileDrawerOpen);
    } else {
      setSidebarCollapsed(!sidebarCollapsed);
    }
  }

  const isExpanded = isNarrow ? mobileDrawerOpen : !sidebarCollapsed;
  const label = isExpanded ? '切换左侧导航栏' : '展开左侧导航栏';

  return (
    <button
      id={id}
      type="button"
      className="btn btn--ghost btn--icon stage-nav-toggle"
      title={`${label} (${formatModShortcut('B')})`}
      aria-label={label}
      aria-controls="left-sidebar"
      aria-expanded={isExpanded}
      onClick={handleToggleSidebar}
    >
      <Menu size={19} strokeWidth={1.6} aria-hidden="true" />
    </button>
  );
}

export function CenterNarrowSplitSwitch({
  id,
  channelId,
  workspaceKind,
  splitTabLabel,
  changedFileCount,
}: {
  readonly id?: string;
  readonly channelId: string | null;
  readonly workspaceKind: string | null;
  readonly splitTabLabel: string;
  readonly changedFileCount: number;
}): ReactElement | null {
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);

  if (channelId === null || workspaceKind === 'virtual') {
    return null;
  }

  function handleSelectDiffPane(): void {
    if (channelId !== null) {
      const wb = useWorkbenchStore.getState();
      const chState = wb.getChannelState(channelId);
      if (changedFileCount > 0 && chState.tabs.length === 0) {
        wb.openAllChangesTab(channelId);
      } else {
        wb.setChannelOpen(channelId, true);
      }
    }
    setSplitActivePane('diff');
  }

  return (
    <div id={id} className="segmented split-only" role="group" aria-label="窄窗视图切换">
      <button
        type="button"
        className="segmented-btn"
        aria-pressed={splitActivePane === 'stream'}
        onClick={() => setSplitActivePane('stream')}
      >
        对话
      </button>
      <button
        type="button"
        className="segmented-btn"
        aria-pressed={splitActivePane === 'diff'}
        title={
          changedFileCount > 0
            ? `${splitTabLabel}（${changedFileCount} 个改动文件）`
            : `打开文件与${splitTabLabel}面板`
        }
        onClick={handleSelectDiffPane}
      >
        {splitTabLabel}
      </button>
    </div>
  );
}

export function formatSubmissionError(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError && err.code === 'TASK_AMBIGUOUS')
    return '有多个可能的任务。请在输入框上方选择要追问的任务，或选择「新任务」后再发送。草稿和附件已保留。';
  const raw = err instanceof Error && err.message.trim().length > 0 ? err.message : fallback;
  const isNetwork =
    err instanceof TypeError ||
    /failed to fetch|network|disconnect|timeout|ECONNREFUSED|aborted/i.test(raw);
  return isNetwork
    ? `${raw}（网络连接中断或结果未确认，草稿与引用已保留，请核对后重试）`
    : `${raw}（草稿与引用已保留）`;
}
