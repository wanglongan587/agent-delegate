import type {
  ContextBriefingPayload,
  HandoffNativeSessionRequestInput,
  IsolationMode,
  NativeSessionSummary,
} from '@agent-delegate/shared';
import { ArrowRightLeft, FileText, RefreshCw } from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import {
  makeBriefingKey,
  useNativeSessionStore,
} from '../../stores/native-session-store.js';
import { Badge, Button, Modal } from '../ui/index.js';

export interface BriefingHandoffDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly session: NativeSessionSummary | null;
  readonly activeBranchId?: string;
  readonly initialTargetWorkspaceId: string | null;
  readonly initialIsolationMode: IsolationMode;
}

const utf8Encoder = new TextEncoder();

function measureUtf8Bytes(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function BriefingHandoffDialog({
  open,
  onClose,
  session,
  activeBranchId,
  initialTargetWorkspaceId,
  initialIsolationMode,
}: BriefingHandoffDialogProps): ReactElement | null {
  const workspaces = useAppStore((s) => s.workspaces);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const scenarios = useAppStore((s) => s.scenarios);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectChannel = useChatStore((s) => s.selectChannel);

  const briefingsByKey = useNativeSessionStore((s) => s.briefingsByKey);
  const loadingBriefing = useNativeSessionStore((s) => s.loadingBriefing);
  const handingOff = useNativeSessionStore((s) => s.handingOff);
  const loadBriefing = useNativeSessionStore((s) => s.loadBriefing);
  const handoffSession = useNativeSessionStore((s) => s.handoffSession);

  const enabledAgents = useMemo(
    () => rosterAgents.filter((a) => a.enabled),
    [rosterAgents],
  );

  const defaultRoleId = useMemo(() => {
    const planner = enabledAgents.find((a) => a.canDelegate);
    return planner?.id ?? enabledAgents[0]?.id ?? '';
  }, [enabledAgents]);

  const [targetWorkspaceId, setTargetWorkspaceId] = useState<string>('');
  const [handoffTargetMode, setHandoffTargetMode] = useState<'new_channel' | 'existing_channel'>(
    'new_channel',
  );
  const [targetChannelId, setTargetChannelId] = useState<string>('');
  const [targetRoleId, setTargetRoleId] = useState<string>('');
  const [scenarioProfileId, setScenarioProfileId] = useState<string>('');
  const [markdown, setMarkdown] = useState<string>('');
  const [dirtyMarkdown, setDirtyMarkdown] = useState<boolean>(false);
  const [extraNote, setExtraNote] = useState<string>('');
  const [autoSend, setAutoSend] = useState<boolean>(true);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const nextWsId = initialTargetWorkspaceId ?? workspaces[0]?.id ?? '';
    setTargetWorkspaceId(nextWsId);
    setHandoffTargetMode('new_channel');
    setTargetChannelId('');
    setTargetRoleId(defaultRoleId);
    setScenarioProfileId('');
    setMarkdown('');
    setDirtyMarkdown(false);
    setExtraNote('');
    setAutoSend(true);
    setLocalError(null);
  }, [open, initialTargetWorkspaceId, workspaces, defaultRoleId]);

  const existingPlannerChannels = useMemo(() => {
    if (targetWorkspaceId.trim().length === 0) {
      return [];
    }
    return (channelsByWorkspace[targetWorkspaceId] ?? []).filter((ch) => ch.type === 'planner');
  }, [channelsByWorkspace, targetWorkspaceId]);

  useEffect(() => {
    if (!open || targetWorkspaceId.trim().length === 0) {
      return;
    }
    if (useChatStore.getState().channelsByWorkspace[targetWorkspaceId] === undefined) {
      void loadWorkspaceChannels(targetWorkspaceId).catch(() => {});
    }
  }, [open, targetWorkspaceId, loadWorkspaceChannels]);

  useEffect(() => {
    if (handoffTargetMode !== 'existing_channel') {
      return;
    }
    if (
      existingPlannerChannels.length > 0 &&
      !existingPlannerChannels.some((c) => c.id === targetChannelId)
    ) {
      setTargetChannelId(existingPlannerChannels[0]?.id ?? '');
    } else if (existingPlannerChannels.length === 0 && targetChannelId !== '') {
      setTargetChannelId('');
    }
  }, [handoffTargetMode, existingPlannerChannels, targetChannelId]);

  const briefingKey =
    session !== null
      ? makeBriefingKey(
          session.id,
          targetWorkspaceId.length > 0 ? targetWorkspaceId : undefined,
          activeBranchId,
        )
      : '';
  const cachedBriefing: ContextBriefingPayload | undefined =
    briefingKey.length > 0 ? briefingsByKey[briefingKey] : undefined;

  useEffect(() => {
    if (!open || session === null) {
      return;
    }
    const wsId = targetWorkspaceId.length > 0 ? targetWorkspaceId : undefined;
    let cancelled = false;
    setLocalError(null);

    void loadBriefing(session.id, wsId, activeBranchId)
      .then((briefing) => {
        if (!cancelled) {
          setMarkdown((prev) => (dirtyMarkdown && prev.length > 0 ? prev : briefing.markdown));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLocalError(err instanceof Error ? err.message : '提取交接简报失败。');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, session?.id, targetWorkspaceId, activeBranchId, loadBriefing]);

  useEffect(() => {
    if (open && cachedBriefing !== undefined && !dirtyMarkdown && markdown.length === 0) {
      setMarkdown(cachedBriefing.markdown);
    }
  }, [open, cachedBriefing, dirtyMarkdown, markdown.length]);

  if (!open || session === null) {
    return null;
  }

  const selectedTargetWorkspace =
    workspaces.find((w) => w.id === targetWorkspaceId) ?? null;

  const byteLength =
    markdown.length > 0
      ? measureUtf8Bytes(markdown)
      : (cachedBriefing?.byteLength ?? 0);
  const isWithinDeterministicRange = byteLength >= 2048 && byteLength <= 4096;

  async function handleRefreshBriefing(): Promise<void> {
    if (session === null) {
      return;
    }
    setLocalError(null);
    setDirtyMarkdown(false);
    try {
      const wsId = targetWorkspaceId.length > 0 ? targetWorkspaceId : undefined;
      const fresh = await loadBriefing(session.id, wsId, activeBranchId);
      setMarkdown(fresh.markdown);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '重新提取简报失败。');
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (session === null) {
      return;
    }
    if (targetWorkspaceId.trim().length === 0) {
      setLocalError('请先选择目标工作空间。');
      return;
    }
    if (handoffTargetMode === 'existing_channel' && targetChannelId.trim().length === 0) {
      setLocalError('请先选择要转交的已有规划频道。');
      return;
    }
    if (markdown.trim().length === 0) {
      setLocalError('交接简报内容不能为空。');
      return;
    }

    setLocalError(null);
    const effectiveIsolationMode: IsolationMode =
      selectedTargetWorkspace?.kind === 'git' ? initialIsolationMode : 'local';

    const req: HandoffNativeSessionRequestInput = {
      targetWorkspaceId,
      ...(handoffTargetMode === 'existing_channel' && targetChannelId.trim().length > 0
        ? { targetChannelId: targetChannelId.trim() }
        : {}),
      ...(targetRoleId.trim().length > 0 ? { targetRoleId } : {}),
      scenarioProfileId: scenarioProfileId.trim().length > 0 ? scenarioProfileId : null,
      ...(activeBranchId !== undefined ? { branchId: activeBranchId } : {}),
      isolationMode: effectiveIsolationMode,
      briefingMarkdown: markdown,
      ...(extraNote.trim().length > 0 ? { extraNote: extraNote.trim() } : {}),
      autoSend,
    };

    try {
      const res = await handoffSession(session.id, req);
      await loadWorkspaceChannels(res.channel.workspaceId).catch(() => {});
      selectWorkspace(res.channel.workspaceId);
      await selectChannel(res.channel.id);
      setActiveView('workspaces');
      onClose();
      pushNotification(
        'success',
        '已生成简报并转交',
        `${handoffTargetMode === 'existing_channel' ? '已转交至频道' : '已创建频道'}「${res.channel.title}」（${(res.briefing.byteLength / 1024).toFixed(2)} KiB 简报）。`,
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '简报转交失败。');
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="生成简报转交"
      subtitle={session.title || session.nativeSessionId}
      maxWidth={760}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={handingOff}>
            取消
          </Button>
          <Button
            type="submit"
            form="briefing-handoff-form"
            variant="primary"
            loading={handingOff}
            disabled={workspaces.length === 0 || markdown.trim().length === 0}
          >
            <ArrowRightLeft size={14} strokeWidth={1.5} />
            <span>确认交接并启动</span>
          </Button>
        </>
      }
    >
      <form id="briefing-handoff-form" className="stack-md" onSubmit={(e) => void handleSubmit(e)}>
        <div className="row-between-wrap">
          <div className="row-wrap">
            <Badge variant={isWithinDeterministicRange ? 'success' : 'info'}>
              <FileText size={14} strokeWidth={1.5} />
              <span className="mono">
                {(byteLength / 1024).toFixed(2)} KiB · 2–4 KiB 确定性简报
              </span>
            </Badge>
            {cachedBriefing !== undefined ? (
              <span className="text-sm text-secondary mono">
                修改 {cachedBriefing.modifiedFiles.length} 文件 · 查阅{' '}
                {cachedBriefing.inspectedFiles.length} 文件
              </span>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="ghost"
            loading={loadingBriefing}
            onClick={() => {
              void handleRefreshBriefing();
            }}
          >
            <RefreshCw size={14} strokeWidth={1.5} />
            <span>重新提取</span>
          </Button>
        </div>

        <div className="grid-2">
          <div className="field">
            <label htmlFor="handoff-target-workspace">目标工作空间</label>
            <select
              id="handoff-target-workspace"
              value={targetWorkspaceId}
              onChange={(e) => setTargetWorkspaceId(e.target.value)}
              disabled={workspaces.length === 0}
            >
              {workspaces.length === 0 ? (
                <option value="">暂无可用工作空间</option>
              ) : (
                workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name} ({ws.kind === 'git' ? 'Git 仓库' : ws.kind === 'folder' ? '文档目录' : '自由空间'})
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="field">
            <label htmlFor="handoff-target-role">接手角色</label>
            <select
              id="handoff-target-role"
              value={targetRoleId}
              onChange={(e) => setTargetRoleId(e.target.value)}
            >
              {enabledAgents.length === 0 ? (
                <option value="">默认主控规划角色</option>
              ) : (
                enabledAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.displayName} ({agent.adapterId})
                  </option>
                ))
              )}
            </select>
          </div>
        </div>

        <div className="field">
          <label>交接目标频道方式</label>
          <div className="row-wrap">
            <label className="checkbox-label text-sm">
              <input
                type="radio"
                name="handoff-target-mode"
                value="new_channel"
                checked={handoffTargetMode === 'new_channel'}
                onChange={() => setHandoffTargetMode('new_channel')}
              />
              <span>新建规划频道</span>
            </label>
            <label className="checkbox-label text-sm">
              <input
                type="radio"
                name="handoff-target-mode"
                value="existing_channel"
                checked={handoffTargetMode === 'existing_channel'}
                onChange={() => setHandoffTargetMode('existing_channel')}
              />
              <span>发送至已有规划频道</span>
            </label>
          </div>
        </div>

        {handoffTargetMode === 'existing_channel' ? (
          <div className="field">
            <label htmlFor="handoff-target-channel">选择已有规划频道</label>
            <select
              id="handoff-target-channel"
              value={targetChannelId}
              onChange={(e) => setTargetChannelId(e.target.value)}
              disabled={existingPlannerChannels.length === 0}
            >
              {existingPlannerChannels.length === 0 ? (
                <option value="">该工作空间暂无已有规划频道</option>
              ) : (
                existingPlannerChannels.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.title}
                  </option>
                ))
              )}
            </select>
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="handoff-scenario-profile">叠加业务场景（可选）</label>
          <select
            id="handoff-scenario-profile"
            value={scenarioProfileId}
            onChange={(e) => setScenarioProfileId(e.target.value)}
          >
            <option value="">不绑定业务场景</option>
            {scenarios.map((sc) => (
              <option key={sc.id} value={sc.id}>
                {sc.name}
              </option>
            ))}
          </select>
        </div>

        {cachedBriefing?.gitStatusHint ? (
          <div className="surface-card">
            <div className="text-sm font-semibold text-secondary">目标目录实时 Git 状态</div>
            <pre className="code-block" style={{ padding: '7px 10px' }}>
              {cachedBriefing.gitStatusHint}
            </pre>
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="handoff-briefing-markdown">结构化交接简报（Markdown，可编辑）</label>
          <textarea
            id="handoff-briefing-markdown"
            className="textarea textarea-tall mono"
            value={markdown}
            placeholder={loadingBriefing ? '正在确定性提取历史简报…' : '暂无简报内容'}
            onChange={(e) => {
              setDirtyMarkdown(true);
              setMarkdown(e.target.value);
            }}
          />
          <div className="form-hint">
            零外部写入提取：基于原对话目标、修改文件、结论与目标目录实时状态构建，无任何模拟或捏造内容。
          </div>
        </div>

        <div className="field">
          <label htmlFor="handoff-extra-note">补充交接指令（可选）</label>
          <input
            id="handoff-extra-note"
            type="text"
            value={extraNote}
            placeholder="例如：请先核对目标目录下 src/auth.ts 的改动再继续实现测试"
            onChange={(e) => setExtraNote(e.target.value)}
          />
        </div>

        <label className="checkbox-label">
          <input
            type="checkbox"
            className="matrix-check"
            checked={autoSend}
            onChange={(e) => setAutoSend(e.target.checked)}
          />
          <span>交接后立即在目标频道自动启动首轮执行</span>
        </label>

        {localError !== null ? (
          <div className="form-error" role="alert">
            {localError}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
