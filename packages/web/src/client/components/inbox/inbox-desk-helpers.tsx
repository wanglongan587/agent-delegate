import { Clock, FileWarning, GitBranch, ListChecks, Package, ShieldAlert } from 'lucide-react';
import type { ReactElement } from 'react';
import {
  describePermissionCommand,
  permissionWhatRepeatsCommand,
  type InboxCard,
  type PermissionInboxCard,
  type PlanInboxCard,
} from '../../lib/inbox-model.js';

export type DeskGroup = 'now' | 'later' | 'history';

export type ConfirmAction =
  | { readonly kind: 'session'; readonly card: PermissionInboxCard }
  | { readonly kind: 'cancel-plan'; readonly card: PlanInboxCard }
  | { readonly kind: 'stop-run'; readonly channelId: string; readonly title: string };

export interface DeskQueueItem {
  readonly id: string;
  readonly card: InboxCard;
  readonly outcome?: string;
  readonly resolvedAt?: string;
}

export function monogramFor(
  label: string | null | undefined,
  monogramByName?: ReadonlyMap<string, string>,
): string {
  const clean = (label ?? '').trim();
  if (clean.length === 0) {
    return 'AG';
  }
  const exact = monogramByName?.get(clean);
  if (exact !== undefined && exact.length > 0) {
    return exact.toUpperCase();
  }
  const asciiWords = clean.match(/[A-Za-z]+/g);
  if (asciiWords !== null && asciiWords.length >= 2) {
    return `${asciiWords[0]![0] ?? ''}${asciiWords[1]![0] ?? ''}`.toUpperCase();
  }
  if (asciiWords !== null && asciiWords[0]!.length >= 2) {
    return asciiWords[0]!.slice(0, 2).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

export function formatElapsedCompact(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) {
    return `${sec} 秒`;
  }
  const min = Math.floor(sec / 60);
  if (min < 60) {
    return `${min} 分钟`;
  }
  const hr = Math.floor(min / 60);
  const rem = min % 60;
  return rem === 0 ? `${hr} 小时` : `${hr} 小时 ${rem} 分`;
}

export function cardKindLabel(kind: InboxCard['kind']): string {
  switch (kind) {
    case 'permission':
      return '权限请求';
    case 'plan':
      return '计划审批';
    case 'delivery':
      return '交付验收';
    case 'conflict':
      return '合并冲突';
    case 'stalled':
      return '长时间无进展';
    case 'escape':
      return '越界已放行';
  }
}

export function cardQueueSubject(card: InboxCard): string {
  switch (card.kind) {
    case 'permission':
      return card.command ?? card.what ?? card.toolName;
    case 'plan':
      return card.title;
    case 'delivery':
      return card.title;
    case 'conflict':
      return card.conflictFiles.length > 0
        ? `解决 ${card.conflictFiles[0]} 冲突`
        : `解决 ${card.title} 冲突`;
    case 'stalled':
      return `${card.agentLabel ?? '执行者'} 长时间未输出`;
    case 'escape':
      return card.paths.length > 0 ? `检查 ${card.paths[0]}` : card.subtaskTitle;
  }
}

/** 中西文混排只在 CJK 与拉丁/数字相邻处补空格；已有空格与纯中文边界不动。 */
function spaceCjkLatin(text: string): string {
  return text
    .replace(/([\u3400-\u9FFF\uF900-\uFAFF])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u3400-\u9FFF\uF900-\uFAFF])/g, '$1 $2');
}

/** 权限类别 → 人话动作短语（避免「执行这项命令执行操作」这类重复）。 */
function permissionActionNoun(categoryLabel: string): string {
  switch (categoryLabel) {
    case '命令执行':
      return '执行这条命令';
    case '文件编辑':
      return '修改这些文件';
    case '文件写入':
      return '写入这些文件';
    case '文件读取':
      return '读取这些文件';
    case '网络访问':
      return '访问网络';
    case '外部工具':
      return '调用外部工具';
    default:
      return '执行这项操作';
  }
}

export function cardDecisionQuestion(card: InboxCard): string {
  switch (card.kind) {
    case 'permission': {
      const what = (card.what ?? '').trim();
      const repeatsCommand = permissionWhatRepeatsCommand(what, card.command);
      const summary =
        !repeatsCommand && what.length > 0 && what.length <= 36
          ? what
          : (describePermissionCommand(card.command) ?? permissionActionNoun(card.categoryLabel));
      return spaceCjkLatin(`允许${summary}吗？`);
    }
    case 'plan':
      return `批准「${card.title}」执行计划吗？`;
    case 'delivery':
      return `审阅「${card.title}」交付改动`;
    case 'conflict':
      return `「${card.title}」与主分支存在冲突`;
    case 'stalled':
      return `已有 ${card.idleMinutes} 分钟没有新输出`;
    case 'escape':
      return `${card.agentLabel ?? '执行者'} 已写入范围外文件`;
  }
}

export function CardKindIcon({ kind }: { readonly kind: InboxCard['kind'] }): ReactElement {
  switch (kind) {
    case 'permission':
      return <ShieldAlert size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'plan':
      return <ListChecks size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'delivery':
      return <Package size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'conflict':
      return <GitBranch size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'stalled':
      return <Clock size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'escape':
      return <FileWarning size={18} strokeWidth={1.6} aria-hidden="true" />;
  }
}

export function PermissionGuardIllustration(): ReactElement {
  return (
    <svg
      className="desk-guard-art"
      viewBox="0 0 220 148"
      aria-hidden="true"
      fill="none"
      strokeLinejoin="round"
    >
      <g stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
        <path
          d="m16 97 38 22 104-60 34 20M41 53l36 21m81 28 38 22M135 43l40-23"
          strokeDasharray="3 4"
          opacity="0.45"
        />
        <path d="m48 94 63-35 63 35v8l-63 35-63-35Z" fill="var(--bg-surface)" />
        <path d="m48 94 63 35 63-35m-63 35v8" />
        <path d="m48 81 63-35 63 35v8l-63 35-63-35Z" fill="var(--sig-attend-soft)" />
        <path d="m48 81 63 35 63-35-63-35Z" fill="var(--bg-surface)" />
        <path d="M111 116v8" />
        <path d="m63 81 48-27 48 27-48 27Z" strokeDasharray="2 3" opacity="0.55" />
        <g fill="var(--bg-surface)">
          <circle cx="41" cy="53" r="3" />
          <circle cx="192" cy="79" r="3" />
          <circle cx="175" cy="20" r="3" />
        </g>
        <path
          d="M86 30 112 19l6 3 22 18v20q0 24-32 39l-6-3q-19-17-16-46Z"
          fill="var(--sig-attend-soft)"
        />
        <path
          d="M95 36q12-1 22-9 6 10 17 15v15q0 20-25 32-15-14-14-38Z"
          fill="var(--sig-attend)"
          stroke="none"
        />
        <path d="m106 59 6 7 13-15" stroke="var(--bg-surface)" strokeWidth="3" />
      </g>
    </svg>
  );
}
