import { type RequirementCard, type RequirementCardExtractionMode } from '@agent-delegate/shared';
import { type FormEvent, type ReactElement, useEffect, useState } from 'react';
import {
  appendWorkspaceMemoryConclusion,
  formatRequirementCardMemoryMarkdown,
} from '../../lib/workspace-memory.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { Badge, Button, Modal } from '../ui/index.js';

export interface HandoffModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly workspaceId: string | null;
  readonly sourceRoomId: string | null;
  readonly initialCard?: RequirementCard | null;
  readonly onHandedOff?: (plannerChannelId: string) => void;
}

function cardStatusLabel(status: RequirementCard['status']): string {
  switch (status) {
    case 'draft':
      return '草稿';
    case 'confirmed':
      return '已确认';
    case 'handed_off':
      return '已转交';
    case 'archived':
      return '已归档';
  }
}

function extractionModeLabel(mode: RequirementCardExtractionMode): string {
  return mode === 'llm' ? 'LLM 提炼' : '规则兜底';
}

export function HandoffModal({
  open,
  onClose,
  workspaceId,
  sourceRoomId,
  initialCard = null,
  onHandedOff,
}: HandoffModalProps): ReactElement | null {
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const loadWorkspaceMemory = useAppStore((s) => s.loadWorkspaceMemory);
  const saveWorkspaceMemory = useAppStore((s) => s.saveWorkspaceMemory);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const requirementCardsByWorkspace = useChatStore((s) => s.requirementCardsByWorkspace);
  const extractionModeByCardId = useChatStore((s) => s.extractionModeByCardId);
  const extractingCard = useChatStore((s) => s.extractingCard);

  const extractRequirementCard = useChatStore((s) => s.extractRequirementCard);
  const updateRequirementCard = useChatStore((s) => s.updateRequirementCard);
  const handoffRequirementCard = useChatStore((s) => s.handoffRequirementCard);
  const selectChannel = useChatStore((s) => s.selectChannel);

  const workspaceChannels = workspaceId !== null ? (channelsByWorkspace[workspaceId] ?? []) : [];
  const plannerChannels = workspaceChannels.filter((c) => c.type === 'planner');
  const plannerEligibleAgents = rosterAgents.filter(
    (a) => a.enabled && a.adapterId !== 'pi',
  );
  const workspaceCards =
    workspaceId !== null ? (requirementCardsByWorkspace[workspaceId] ?? []) : [];
  const roomCards =
    sourceRoomId !== null
      ? workspaceCards.filter((c) => c.sourceGroupRoomId === sourceRoomId)
      : workspaceCards;

  const [activeCard, setActiveCard] = useState<RequirementCard | null>(initialCard);
  const [extractTitle, setExtractTitle] = useState('');
  const [title, setTitle] = useState('');
  const [backgroundGoal, setBackgroundGoal] = useState('');
  const [decisionsText, setDecisionsText] = useState('');
  const [excludedText, setExcludedText] = useState('');
  const [pathsText, setPathsText] = useState('');
  const [targetPlannerChannelId, setTargetPlannerChannelId] = useState<string>('');
  const [newPlannerAgentId, setNewPlannerAgentId] = useState<string>('');
  const [startPlannerTurn, setStartPlannerTurn] = useState(true);
  const [saveToWorkspaceMemory, setSaveToWorkspaceMemory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function populateFromCard(card: RequirementCard | null): void {
    setActiveCard(card);
    if (card === null) {
      setTitle('');
      setBackgroundGoal('');
      setDecisionsText('');
      setExcludedText('');
      setPathsText('');
      return;
    }
    setTitle(card.title);
    setBackgroundGoal(card.backgroundGoal);
    setDecisionsText(card.agreedDecisions.join('\n'));
    setExcludedText(card.excludedScope.join('\n'));
    setPathsText(card.relatedCodePaths.join('\n'));
    setTargetPlannerChannelId(card.targetPlannerChannelId ?? plannerChannels[0]?.id ?? '');
  }

  useEffect(() => {
    if (!open) {
      return;
    }
    const latestNonHandedOff =
      [...roomCards].reverse().find((c) => c.status !== 'handed_off') ?? null;
    const candidate = initialCard ?? latestNonHandedOff ?? roomCards[roomCards.length - 1] ?? null;
    populateFromCard(candidate);
    setTargetPlannerChannelId(
      candidate?.targetPlannerChannelId ?? plannerChannels[0]?.id ?? '',
    );
    setNewPlannerAgentId(plannerEligibleAgents[0]?.id ?? '');
    setExtractTitle('');
    setStartPlannerTurn(true);
    setSaveToWorkspaceMemory(false);
    setError(null);
    setBusy(false);
  }, [open, initialCard]);

  async function handleExtract(): Promise<void> {
    if (sourceRoomId === null) {
      setError('需要先关联来源群聊房间才能提炼需求卡。');
      return;
    }
    setError(null);
    try {
      const card = await extractRequirementCard(sourceRoomId, {
        ...(extractTitle.trim().length > 0 ? { title: extractTitle.trim() } : {}),
      });
      populateFromCard(card);
    } catch (err) {
      setError(err instanceof Error ? err.message : '提炼需求卡失败。');
    }
  }

  function splitLines(raw: string): string[] {
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  async function handleHandoffSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (activeCard === null) {
      setError('请先提炼或选择一张需求卡。');
      return;
    }
    if (activeCard.status === 'handed_off') {
      setError('该需求卡已完成转交，无法重复转交。');
      return;
    }
    if (title.trim().length === 0 || backgroundGoal.trim().length === 0) {
      setError('标题与背景目标为必填项。');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const updated = await updateRequirementCard(activeCard.id, {
        title: title.trim(),
        backgroundGoal: backgroundGoal.trim(),
        agreedDecisions: splitLines(decisionsText),
        excludedScope: splitLines(excludedText),
        relatedCodePaths: splitLines(pathsText),
        status: 'confirmed',
      });
      const res = await handoffRequirementCard(updated.id, {
        ...(targetPlannerChannelId.length > 0
          ? { targetPlannerChannelId }
          : {
              autoCreatePlannerChannel: true,
              fallbackPlannerAgentId: newPlannerAgentId.length > 0 ? newPlannerAgentId : null,
            }),
        startPlannerTurn,
      });
      if (saveToWorkspaceMemory && workspaceId !== null) {
        try {
          await appendWorkspaceMemoryConclusion({
            workspaceId,
            sectionMarkdown: formatRequirementCardMemoryMarkdown({
              card: res.card,
              plannerChannelTitle: res.plannerChannel.title,
            }),
            loadWorkspaceMemory,
            saveWorkspaceMemory,
          });
        } catch (memErr) {
          pushNotification(
            'warning',
            '保存工作空间记忆失败',
            memErr instanceof Error
              ? memErr.message
              : '无法将结论追加写入工作空间记忆。',
          );
        }
      }
      await selectChannel(res.plannerChannel.id);
      onHandedOff?.(res.plannerChannel.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '转交需求卡失败。');
    } finally {
      setBusy(false);
    }
  }

  const isAlreadyHandedOff = activeCard?.status === 'handed_off';
  const activeExtractionMode: RequirementCardExtractionMode | undefined =
    activeCard !== null ? extractionModeByCardId[activeCard.id] : undefined;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="需求卡与规划频道转交"
      subtitle="将群聊共识提炼为结构化需求简报，确认后转交给规划频道。"
      maxWidth={720}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy || extractingCard}>
            取消
          </Button>
          <Button
            type="submit"
            form="handoff-modal-form"
            variant="primary"
            loading={busy}
            disabled={activeCard === null || extractingCard || isAlreadyHandedOff}
          >
            确认并转交给规划频道
          </Button>
        </>
      }
    >
      {error !== null ? (
        <div role="alert" className="form-error">
          {error}
        </div>
      ) : null}

      {sourceRoomId !== null ? (
        <div className="surface-card">
          <div className="grid-input-action">
            <input
              className="input"
              placeholder="可选：自定义本次提炼的需求卡标题..."
              value={extractTitle}
              onChange={(e) => setExtractTitle(e.target.value)}
            />
            <Button
              variant="primary"
              size="sm"
              loading={extractingCard}
              onClick={() => {
                void handleExtract();
              }}
            >
              从群聊房间提炼
            </Button>
          </div>
        </div>
      ) : null}

      {roomCards.length > 1 ? (
        <div className="form-field">
          <label htmlFor="handoff-card-select" className="form-label">
            选择需求卡
          </label>
          <select
            id="handoff-card-select"
            className="select"
            value={activeCard?.id ?? ''}
            onChange={(e) => {
              const found = roomCards.find((c) => c.id === e.target.value) ?? null;
              populateFromCard(found);
            }}
          >
            {roomCards.map((card) => (
              <option key={card.id} value={card.id}>
                {card.title}（{cardStatusLabel(card.status)}）
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {activeCard === null ? (
        <div className="form-hint">
          暂无需求卡。点击「从群聊房间提炼」即可汇总当前讨论结论。
        </div>
      ) : (
        <form
          id="handoff-modal-form"
          onSubmit={(e) => {
            void handleHandoffSubmit(e);
          }}
          className="stack-md"
        >
          <div className="row-wrap">
            <Badge variant={activeCard.status === 'handed_off' ? 'success' : 'default'}>
              {cardStatusLabel(activeCard.status)}
            </Badge>
            {activeExtractionMode !== undefined ? (
              <Badge variant={activeExtractionMode === 'llm' ? 'success' : 'warning'}>
                提炼方式：{extractionModeLabel(activeExtractionMode)}
              </Badge>
            ) : null}
            <span className="form-hint mono">ID: {activeCard.id}</span>
          </div>

          {activeExtractionMode === 'fallback' ? (
            <div role="status" className="status-banner warning text-sm">
              <span>
                本次需求卡由<strong>规则兜底</strong>生成（LLM 提炼不可用或超时），请重点复核并补充背景目标与共识要点后再转交。
              </span>
            </div>
          ) : null}

          {isAlreadyHandedOff ? (
            <div role="status" className="status-banner success">
              <span className="text-sm">
                该需求卡已转交至规划频道。如需再次发起转交，请重新提炼一张新需求卡。
              </span>
              {activeCard.targetPlannerChannelId !== null ? (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    if (activeCard.targetPlannerChannelId !== null) {
                      void selectChannel(activeCard.targetPlannerChannelId);
                      onClose();
                    }
                  }}
                >
                  前往目标规划频道
                </Button>
              ) : null}
            </div>
          ) : null}

          <div className="form-field">
            <label htmlFor="card-title-input" className="form-label">
              需求标题
            </label>
            <input
              id="card-title-input"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
          </div>

          <div className="form-field">
            <label htmlFor="card-goal-input" className="form-label">
              背景与目标
            </label>
            <textarea
              id="card-goal-input"
              className="textarea"
              value={backgroundGoal}
              onChange={(e) => setBackgroundGoal(e.target.value)}
              required
            />
          </div>

          <div className="grid-2">
            <div className="form-field">
              <label htmlFor="card-decisions-input" className="form-label">
                已达成共识（每行一条）
              </label>
              <textarea
                id="card-decisions-input"
                className="textarea"
                value={decisionsText}
                onChange={(e) => setDecisionsText(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label htmlFor="card-excluded-input" className="form-label">
                排除范围（每行一条）
              </label>
              <textarea
                id="card-excluded-input"
                className="textarea"
                value={excludedText}
                onChange={(e) => setExcludedText(e.target.value)}
              />
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="card-paths-input" className="form-label">
              相关代码路径（仓库相对 POSIX 路径，每行一条）
            </label>
            <textarea
              id="card-paths-input"
              className="textarea mono"
              value={pathsText}
              onChange={(e) => setPathsText(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label htmlFor="handoff-target-planner-select" className="form-label">
              目标规划频道
            </label>
            <select
              id="handoff-target-planner-select"
              className="select"
              value={targetPlannerChannelId}
              onChange={(e) => setTargetPlannerChannelId(e.target.value)}
            >
              {plannerChannels.length === 0 ? (
                <option value="">自动创建新的规划频道</option>
              ) : (
                <>
                  {plannerChannels.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      # {ch.title}
                    </option>
                  ))}
                  <option value="">自动创建新的规划频道</option>
                </>
              )}
            </select>
          </div>

          {targetPlannerChannelId === '' && !isAlreadyHandedOff ? (
            <div className="form-field">
              <label htmlFor="handoff-planner-agent-select" className="form-label">
                自动创建规划频道的主规划师
              </label>
              <select
                id="handoff-planner-agent-select"
                className="select"
                value={newPlannerAgentId}
                onChange={(e) => setNewPlannerAgentId(e.target.value)}
              >
                {plannerEligibleAgents.length === 0 ? (
                  <option value="">暂不指定（暂无可用的非 pi 角色）</option>
                ) : (
                  plannerEligibleAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.monogram ? `[${agent.monogram}] ` : ''}{agent.displayName} ({agent.adapterId})
                    </option>
                  ))
                )}
              </select>
            </div>
          ) : null}

          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={startPlannerTurn}
              onChange={(e) => setStartPlannerTurn(e.target.checked)}
            />
            <span>转交后立即唤醒规划师生成执行计划</span>
          </label>

          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={saveToWorkspaceMemory}
              onChange={(e) => setSaveToWorkspaceMemory(e.target.checked)}
            />
            <span>将讨论结论同步保存到工作空间记忆</span>
          </label>
        </form>
      )}
    </Modal>
  );
}
