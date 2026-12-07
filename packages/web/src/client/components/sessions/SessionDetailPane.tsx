import type {
  GetNativeSessionTranscriptResponse,
  IsolationMode,
  NativeAgentSource,
  NativeSessionBranch,
  NativeSessionEndReason,
  NativeSessionStorageKind,
  NativeSessionSummary,
  NormalizedSessionNode,
} from '@agent-delegate/shared';
import { ArrowRightLeft, GitFork } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import {
  makeTranscriptKey,
  useNativeSessionStore,
} from '../../stores/native-session-store.js';
import { Button } from '../ui/index.js';

export const NATIVE_SOURCE_LABELS: Readonly<Record<NativeAgentSource, string>> = {
  'claude-code': 'Claude Code',
  codex: 'OpenAI Codex',
  opencode: 'OpenCode',
  pi: 'Pi v3',
  cursor: 'Cursor IDE',
  antigravity: 'Antigravity 2.0',
};

export const NATIVE_END_REASON_LABELS: Readonly<Record<NativeSessionEndReason, string>> = {
  completed: '已完成',
  interrupted: '中断',
  error_cascade: '连续报错',
  abandoned: '搁置',
};

const STORAGE_KIND_LABELS: Readonly<Record<NativeSessionStorageKind, string>> = {
  jsonl: 'JSONL',
  jsonl_zst: '.jsonl.zst',
  sqlite_ro: 'SQLite RO',
  tree_jsonl: 'Tree JSONL',
  vscdb_ro: 'vscdb RO',
  antigravity_ro: 'Antigravity RO',
};

const DEFAULT_STORAGE_BY_SOURCE: Readonly<Record<NativeAgentSource, string>> = {
  'claude-code': 'JSONL',
  codex: 'JSONL / .jsonl.zst',
  opencode: 'SQLite RO',
  pi: 'Tree JSONL',
  cursor: 'vscdb RO',
  antigravity: 'Antigravity RO',
};

export function endReasonDotClass(reason: NativeSessionEndReason): string {
  switch (reason) {
    case 'completed':
      return 'status-dot--ok';
    case 'interrupted':
      return 'status-dot--warn';
    case 'error_cascade':
      return 'status-dot--err';
    case 'abandoned':
      return 'status-dot--muted';
  }
}

export function getStorageBadgeLabel(session: NativeSessionSummary): string {
  if (session.storageKind !== undefined) {
    return STORAGE_KIND_LABELS[session.storageKind];
  }
  return DEFAULT_STORAGE_BY_SOURCE[session.source];
}

function getNodeMonogram(role: NormalizedSessionNode['role']): {
  readonly code: string;
  readonly className: string;
  readonly label: string;
} {
  switch (role) {
    case 'user':
      return {
        code: 'ME',
        className: 'monogram monogram--specialist monogram--sm',
        label: '用户历史提问',
      };
    case 'assistant':
      return {
        code: 'AI',
        className: 'monogram monogram--orchestrator monogram--sm',
        label: 'AI 回复',
      };
    case 'tool':
      return {
        code: 'TL',
        className: 'monogram monogram--specialist monogram--sm',
        label: '工具调用',
      };
    case 'system':
      return {
        code: 'SY',
        className: 'monogram monogram--specialist monogram--sm',
        label: '系统上下文',
      };
  }
}

export interface SessionDetailPaneProps {
  readonly onOpenBriefingDialog: (
    targetWorkspaceId: string | null,
    isolationMode: IsolationMode,
  ) => void;
}

export function SessionDetailPane({
  onOpenBriefingDialog,
}: SessionDetailPaneProps): ReactElement {
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);
  const selectChannel = useChatStore((s) => s.selectChannel);

  const sessions = useNativeSessionStore((s) => s.sessions);
  const searchQuery = useNativeSessionStore((s) => s.searchQuery);
  const selectedSessionId = useNativeSessionStore((s) => s.selectedSessionId);
  const selectedBranchBySessionId = useNativeSessionStore(
    (s) => s.selectedBranchBySessionId,
  );
  const transcriptsByKey = useNativeSessionStore((s) => s.transcriptsByKey);
  const loadingTranscript = useNativeSessionStore((s) => s.loadingTranscript);
  const forking = useNativeSessionStore((s) => s.forking);
  const selectSession = useNativeSessionStore((s) => s.selectSession);
  const forkSession = useNativeSessionStore((s) => s.forkSession);

  const [targetWorkspaceId, setTargetWorkspaceId] = useState<string>(
    () => selectedWorkspaceId ?? workspaces[0]?.id ?? '',
  );
  const [isolationMode, setIsolationMode] = useState<IsolationMode>('worktree');

  useEffect(() => {
    if (
      targetWorkspaceId.length > 0 &&
      workspaces.some((w) => w.id === targetWorkspaceId)
    ) {
      return;
    }
    const fallback = selectedWorkspaceId ?? workspaces[0]?.id ?? '';
    if (fallback !== targetWorkspaceId) {
      setTargetWorkspaceId(fallback);
    }
  }, [workspaces, selectedWorkspaceId, targetWorkspaceId]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  const selectedTargetWorkspace = useMemo(
    () => workspaces.find((w) => w.id === targetWorkspaceId) ?? null,
    [workspaces, targetWorkspaceId],
  );

  const effectiveIsolationMode: IsolationMode =
    selectedTargetWorkspace?.kind === 'git' ? isolationMode : 'local';

  const activeBranchId =
    activeSession !== null ? selectedBranchBySessionId[activeSession.id] : undefined;

  const transcript: GetNativeSessionTranscriptResponse | undefined = useMemo(() => {
    if (activeSession === null) {
      return undefined;
    }
    if (activeBranchId !== undefined) {
      const exact = transcriptsByKey[makeTranscriptKey(activeSession.id, activeBranchId)];
      if (exact !== undefined) {
        return exact;
      }
    }
    const prefix = `${activeSession.id}:`;
    for (const [k, value] of Object.entries(transcriptsByKey)) {
      if (k.startsWith(prefix)) {
        return value;
      }
    }
    return undefined;
  }, [activeSession, activeBranchId, transcriptsByKey]);

  if (activeSession === null) {
    return (
      <div
        className="muted"
        style={{ padding: '48px 24px', textAlign: 'center', fontSize: 'var(--fs-ui)' }}
      >
        {searchQuery.trim().length > 0
          ? `没有匹配“${searchQuery.trim()}”的本地历史对话。`
          : '请从左侧列表选择一条外部历史会话查看详情，或点击顶部「增量扫描」发现本机记录。'}
      </div>
    );
  }

  const displaySession = transcript?.session ?? activeSession;
  const sourceLabel = NATIVE_SOURCE_LABELS[displaySession.source];
  const endReasonLabel = NATIVE_END_REASON_LABELS[displaySession.endReason];
  const storageBadge = getStorageBadgeLabel(displaySession);
  const branches: readonly NativeSessionBranch[] = transcript?.branches ?? [];
  const resolvedBranchId = transcript?.activeBranchId ?? activeBranchId ?? 'main';
  const nodes: readonly NormalizedSessionNode[] = transcript?.nodes ?? [];
  const compactionFilteredCount =
    transcript?.compactionFilteredCount ?? displaySession.compactionFilteredCount ?? 0;

  const forkDisabledBecauseVirtual = selectedTargetWorkspace?.kind === 'virtual';
  const forkDisabled =
    !displaySession.supportsNativeResume ||
    workspaces.length === 0 ||
    forkDisabledBecauseVirtual ||
    forking;

  const forkTitle = !displaySession.supportsNativeResume
    ? displaySession.resumeDisabledReason ??
      '该外部会话为封闭存储，不支持原生 CLI --resume 分叉，请改用「生成简报转交」。'
    : workspaces.length === 0
      ? '请先导入一个工作空间后再安全分叉恢复'
      : forkDisabledBecauseVirtual
        ? '自由空间无本地工作目录，不支持原生 CLI 安全分叉，请改用「生成简报转交」'
        : displaySession.resumeCommandHint ?? '在隔离运行态目录中克隆并恢复原生会话';

  const compactionBadgeTargetIndex =
    compactionFilteredCount > 0 && nodes.length > 0
      ? (() => {
          const firstAssistant = nodes.findIndex((n) => n.role === 'assistant');
          return firstAssistant !== -1 ? firstAssistant : 0;
        })()
      : -1;

  const activeBranchObj = branches.find((b) => b.branchId === resolvedBranchId);

  async function handleSafeFork(): Promise<void> {
    if (forkDisabled || targetWorkspaceId.trim().length === 0) {
      return;
    }
    try {
      const res = await forkSession(displaySession.id, {
        targetWorkspaceId,
        ...(resolvedBranchId.length > 0 && transcript !== undefined
          ? { branchId: resolvedBranchId }
          : {}),
        isolationMode: effectiveIsolationMode,
      });
      await loadWorkspaceChannels(res.channel.workspaceId).catch(() => {});
      selectWorkspace(res.channel.workspaceId);
      await selectChannel(res.channel.id);
      setActiveView('workspaces');
      pushNotification('success', '已安全分叉恢复会话', res.resumeCommand);
    } catch (err) {
      pushNotification(
        'error',
        '安全分叉恢复失败',
        err instanceof Error ? err.message : '无法分叉恢复该外部会话。',
      );
    }
  }

  return (
    <>
      <div className="session-detail-header">
        <div className="session-detail-heading">
          <div className="meta-line">
            <strong style={{ color: 'var(--text-primary)' }}>{sourceLabel}</strong>
            <span className="meta-dot mono">{storageBadge}</span>
            <span className="meta-dot flex-row" style={{ gap: '5px' }}>
              <span className={`status-dot ${endReasonDotClass(displaySession.endReason)}`} />
              <span>{endReasonLabel}</span>
            </span>
          </div>
          <h2>{displaySession.title || displaySession.nativeSessionId}</h2>
          <div className="session-meta-path">
            {displaySession.cwd ?? '无本地目录'} · {displaySession.turnCount} 轮 ·{' '}
            {displaySession.filePath}
          </div>
        </div>

        <div className="session-detail-actions">
          <div className="session-target-controls">
            <select
              className="session-workspace-select"
              aria-label="选择目标工作空间"
              value={targetWorkspaceId}
              onChange={(e) => setTargetWorkspaceId(e.target.value)}
              disabled={workspaces.length === 0}
            >
              {workspaces.length === 0 ? (
                <option value="">暂无工作空间</option>
              ) : (
                workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))
              )}
            </select>

            <div
              className="segmented"
              role="group"
              aria-label="隔离模式"
              title={
                selectedTargetWorkspace?.kind === 'git'
                  ? '选择新建频道的隔离工作树或本地模式'
                  : '当前目标工作空间非 Git 仓库，自动使用本地直写模式'
              }
            >
              <button
                type="button"
                className="segmented-btn"
                aria-pressed={effectiveIsolationMode === 'worktree'}
                disabled={selectedTargetWorkspace?.kind !== 'git'}
                onClick={() => setIsolationMode('worktree')}
              >
                Worktree
              </button>
              <button
                type="button"
                className="segmented-btn"
                aria-pressed={effectiveIsolationMode === 'local'}
                disabled={selectedTargetWorkspace?.kind !== 'git'}
                onClick={() => setIsolationMode('local')}
              >
                Local
              </button>
            </div>
          </div>

          <Button
            loading={forking}
            disabled={forkDisabled}
            title={forkTitle}
            onClick={() => {
              void handleSafeFork();
            }}
          >
            <GitFork size={14} strokeWidth={1.5} />
            <span>安全分叉恢复</span>
          </Button>

          <Button
            variant="primary"
            disabled={workspaces.length === 0}
            title={
              workspaces.length === 0
                ? '请先导入或创建一个工作空间'
                : '提取 2–4 KiB 确定性上下文简报并转交至工作空间'
            }
            onClick={() =>
              onOpenBriefingDialog(
                targetWorkspaceId.length > 0 ? targetWorkspaceId : null,
                effectiveIsolationMode,
              )
            }
          >
            <ArrowRightLeft size={14} strokeWidth={1.5} />
            <span>生成简报转交</span>
          </Button>
        </div>
      </div>

      {!displaySession.supportsNativeResume ? (
        <div className="session-subbar secondary">
          <span>
            <strong>封闭 IDE 存储提示：</strong>
            {displaySession.resumeDisabledReason ??
              '该存储格式不支持外部 CLI --resume，请使用「生成简报转交」无损接力。'}
          </span>
        </div>
      ) : (
        <div className="session-subbar">
          <span className="session-subbar-cmd">
            分叉命令：{displaySession.resumeCommandHint ?? `${displaySession.source} --resume`}
          </span>
          {branches.length > 1 ? (
            <div className="flex-row" style={{ flexWrap: 'wrap' }}>
              <span className="muted">对话树分支</span>
              <div className="segmented" role="group" aria-label="对话树分支">
                {branches.map((branch) => (
                  <button
                    key={branch.branchId}
                    type="button"
                    className="segmented-btn mono"
                    aria-pressed={resolvedBranchId === branch.branchId}
                    onClick={() => {
                      void selectSession(displaySession.id, branch.branchId).catch(() => {});
                    }}
                  >
                    {branch.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}

      {transcript !== undefined && transcript.warnings.length > 0 ? (
        <div className="session-diagnostics-banner secondary">
          <span>只读解析提示：{transcript.warnings.join('；')}</span>
        </div>
      ) : null}

      <div className="scroller session-transcript-scroll">
        {loadingTranscript && nodes.length === 0 ? (
          <div className="muted" style={{ padding: '24px 0', fontSize: 'var(--fs-ui)' }}>
            正在以严格只读方式读取本地会话记录…
          </div>
        ) : nodes.length === 0 ? (
          <div className="muted" style={{ padding: '24px 0', fontSize: 'var(--fs-ui)' }}>
            该会话记录仅包含只读元数据摘要（暂无可展示的正文节点），可直接点击右上角「生成简报转交」或「安全分叉恢复」。
          </div>
        ) : (
          nodes.map((node, index) => {
            const mono = getNodeMonogram(node.role);
            const authorName = node.role === 'assistant' ? sourceLabel : mono.label;
            const showCompactionBadge =
              compactionFilteredCount > 0 && index === compactionBadgeTargetIndex;
            const toolDisplay =
              node.rawToolCommand && node.rawToolCommand.trim().length > 0
                ? node.rawToolCommand
                : node.toolName
                  ? `${node.toolName}${node.toolCategory ? ` (${node.toolCategory})` : ''}`
                  : null;

            return (
              <div key={node.nodeId} className="session-transcript-item">
                <div className="flex-between" style={{ marginBottom: '6px', flexWrap: 'wrap' }}>
                  <span
                    className="flex-row"
                    style={{ fontSize: 'var(--fs-code)', fontWeight: 600, flexWrap: 'wrap' }}
                  >
                    <span className={mono.className}>{mono.code}</span>
                    <span>{authorName}</span>
                    {node.redactedZdr ? (
                      <span className="muted mono" style={{ fontWeight: 400 }}>
                        · ZDR 加密推理块（只读跳过）
                      </span>
                    ) : null}
                    {showCompactionBadge ? (
                      <span className="muted mono" style={{ fontWeight: 400 }}>
                        · 已过滤 {compactionFilteredCount} 条合成压缩行
                      </span>
                    ) : null}
                    {node.interrupted ? (
                      <span className="alert-pill alert-pill--warn">工具中断点</span>
                    ) : null}
                  </span>
                  {node.timestamp ? (
                    <span
                      className="muted mono"
                      style={{ fontSize: 'var(--fs-code)' }}
                      title={formatFullTimestamp(node.timestamp)}
                    >
                      {formatRelativeTime(node.timestamp)}
                    </span>
                  ) : null}
                </div>

                {node.text.length > 0 ? (
                  <div className="session-transcript-text">{node.text}</div>
                ) : null}

                {toolDisplay !== null ? (
                  <div className="stack-sm" style={{ marginTop: '10px' }}>
                    <div className="code-block">{toolDisplay}</div>
                  </div>
                ) : null}
              </div>
            );
          })
        )}

        {branches.length > 1 &&
        activeBranchObj !== undefined &&
        !activeBranchObj.isDefault ? (
          <div className="flat-section" style={{ maxWidth: '65ch', marginTop: '14px' }}>
            <div className="flat-section-head">
              <strong className="mono">探索分支：{activeBranchObj.label}</strong>
              <span className="muted">沿 parentId 逆向还原</span>
            </div>
            <div className="secondary" style={{ fontSize: 'var(--fs-ui)' }}>
              已切换至该会话的支线节点 <code>{activeBranchObj.branchId}</code>，点击右上角「安全分叉恢复」即可从此分支点开启独立续跑而不改动原记录。
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
