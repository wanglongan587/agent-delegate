import {
  type Channel,
  type ChannelType,
  DEFAULT_GROUP_MAX_AUTO_TURNS,
  DEFAULT_ROOM_MODE,
  ROOM_MODES,
  type RoomMode,
} from '@agent-delegate/shared';
import { type FormEvent, type ReactElement, useEffect, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { Badge, Button, Modal } from '../ui/index.js';

export interface ChannelModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly workspaceId: string | null;
  readonly initialType?: ChannelType;
  readonly onCreated?: (channel: Channel) => void;
}

interface MemberDraft {
  readonly selected: boolean;
  readonly roleInRoom: string;
}

function roomModeLabel(mode: RoomMode): string {
  switch (mode) {
    case 'consensus':
      return '共识模式';
    case 'debate':
      return '红蓝辩论';
    case 'roleplay':
      return '角色扮演';
  }
}

export function ChannelModal({
  open,
  onClose,
  workspaceId,
  initialType = 'group',
  onCreated,
}: ChannelModalProps): ReactElement | null {
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const roomTemplates = useAppStore((s) => s.roomTemplates);
  const createChannel = useChatStore((s) => s.createChannel);
  const selectChannel = useChatStore((s) => s.selectChannel);

  const enabledAgents = rosterAgents.filter((a) => a.enabled);
  const plannerEligibleAgents = enabledAgents.filter((a) => a.adapterId !== 'pi');

  const [channelType, setChannelType] = useState<ChannelType>(initialType);
  const [title, setTitle] = useState('');
  const [templateId, setTemplateId] = useState<string>('custom');
  const [roomMode, setRoomMode] = useState<RoomMode>(DEFAULT_ROOM_MODE);
  const [scenarioPrompt, setScenarioPrompt] = useState('');
  const [maxAutoTurns, setMaxAutoTurns] = useState<number>(DEFAULT_GROUP_MAX_AUTO_TURNS);
  const [memberDrafts, setMemberDrafts] = useState<Readonly<Record<string, MemberDraft>>>({});
  const [plannerAgentId, setPlannerAgentId] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    setChannelType(initialType);
    setTitle('');
    setTemplateId('custom');
    setRoomMode(DEFAULT_ROOM_MODE);
    setScenarioPrompt('');
    setMaxAutoTurns(DEFAULT_GROUP_MAX_AUTO_TURNS);
    setPlannerAgentId(plannerEligibleAgents[0]?.id ?? '');

    const initialDrafts: Record<string, MemberDraft> = {};
    for (const agent of enabledAgents) {
      initialDrafts[agent.id] = { selected: false, roleInRoom: '' };
    }
    setMemberDrafts(initialDrafts);
    setError(null);
    setSaving(false);
  }, [open, initialType]);

  function applyTemplate(nextTemplateId: string): void {
    setTemplateId(nextTemplateId);
    if (nextTemplateId === 'custom') {
      return;
    }
    const tpl = roomTemplates.find((item) => item.id === nextTemplateId);
    if (tpl === undefined) {
      return;
    }
    if (title.trim().length === 0) {
      setTitle(tpl.title);
    }
    setRoomMode(tpl.roomMode);
    setScenarioPrompt(tpl.scenarioPrompt);
    setMaxAutoTurns(tpl.maxAutoTurns);

    // Pre-assign enabled agents to recommended role slots sequentially if none selected yet
    const nextDrafts: Record<string, MemberDraft> = {};
    for (const agent of enabledAgents) {
      nextDrafts[agent.id] = { selected: false, roleInRoom: '' };
    }
    tpl.recommendedRoleSlots.forEach((slot, idx) => {
      const candidate = enabledAgents[idx];
      if (candidate !== undefined) {
        nextDrafts[candidate.id] = { selected: true, roleInRoom: slot.roleInRoom };
      }
    });
    setMemberDrafts(nextDrafts);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (workspaceId === null) {
      setError('请先选择或创建一个工作空间。');
      return;
    }
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      setError('请填写频道名称。');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      let created: Channel;
      if (channelType === 'planner') {
        created = await createChannel(workspaceId, {
          type: 'planner',
          title: trimmedTitle,
          plannerAgentId: plannerAgentId.length > 0 ? plannerAgentId : null,
        });
      } else {
        const members = enabledAgents
          .filter((agent) => memberDrafts[agent.id]?.selected === true)
          .map((agent) => ({
            rosterAgentId: agent.id,
            roleInRoom: memberDrafts[agent.id]?.roleInRoom.trim() || null,
          }));
        created = await createChannel(workspaceId, {
          type: 'group',
          title: trimmedTitle,
          roomMode,
          scenarioPrompt: scenarioPrompt.trim() || null,
          maxAutoTurns: Math.min(50, Math.max(1, Math.trunc(maxAutoTurns) || DEFAULT_GROUP_MAX_AUTO_TURNS)),
          templateId: templateId !== 'custom' ? templateId : null,
          members,
        });
      }
      await selectChannel(created.id);
      onCreated?.(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建频道失败。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={channelType === 'planner' ? '新建规划频道' : '新建群聊房间'}
      subtitle="规划频道负责编排 DAG 执行计划；群聊房间用于多智能体讨论与碰撞。"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" form="channel-modal-form" variant="primary" loading={saving}>
            创建{channelType === 'planner' ? '规划频道' : '群聊房间'}
          </Button>
        </>
      }
    >
      <form
        id="channel-modal-form"
        onSubmit={(e) => {
          void handleSubmit(e);
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        {error !== null ? (
          <div role="alert" className="form-error">
            {error}
          </div>
        ) : null}

        <div className="tabs-row" role="tablist" aria-label="频道类型">
          <button
            type="button"
            role="tab"
            aria-selected={channelType === 'group'}
            className={`tab-pill${channelType === 'group' ? ' active' : ''}`}
            onClick={() => setChannelType('group')}
          >
            群聊房间
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={channelType === 'planner'}
            className={`tab-pill${channelType === 'planner' ? ' active' : ''}`}
            onClick={() => setChannelType('planner')}
          >
            规划频道
          </button>
        </div>

        <div className="form-field">
          <label htmlFor="ch-title-input" className="form-label">
            频道名称
          </label>
          <input
            id="ch-title-input"
            className="input"
            placeholder={
              channelType === 'planner' ? '例如：主规划频道' : '例如：架构评审房间'
            }
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
        </div>

        {channelType === 'planner' ? (
          <div className="form-field">
            <label htmlFor="ch-planner-agent-select" className="form-label">
              主规划智能体
            </label>
            <select
              id="ch-planner-agent-select"
              className="select"
              value={plannerAgentId}
              onChange={(e) => setPlannerAgentId(e.target.value)}
            >
              <option value="">（暂不指定 / 稍后选择）</option>
              {plannerEligibleAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.displayName} ({agent.adapterId}
                  {agent.model ? ` / ${agent.model}` : ''})
                </option>
              ))}
            </select>
            <span className="form-hint">
              已排除绑定 <code>pi</code> 适配器的角色，因为规划频道需要 Streamable HTTP MCP 编排能力。
            </span>
          </div>
        ) : (
          <>
            <div className="form-field">
              <label htmlFor="ch-template-select" className="form-label">
                房间模板
              </label>
              <select
                id="ch-template-select"
                className="select"
                value={templateId}
                onChange={(e) => applyTemplate(e.target.value)}
              >
                <option value="custom">自定义房间</option>
                {roomTemplates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.title}（{roomModeLabel(tpl.roomMode)}）
                  </option>
                ))}
              </select>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 140px', gap: 10 }}>
              <div className="form-field">
                <label htmlFor="ch-mode-select" className="form-label">
                  房间模式
                </label>
                <select
                  id="ch-mode-select"
                  className="select"
                  value={roomMode}
                  onChange={(e) => setRoomMode(e.target.value as RoomMode)}
                >
                  {ROOM_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {roomModeLabel(mode)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="ch-max-turns-input" className="form-label">
                  最大自动轮数
                </label>
                <input
                  id="ch-max-turns-input"
                  type="number"
                  min={1}
                  max={50}
                  className="input"
                  value={maxAutoTurns}
                  onChange={(e) => setMaxAutoTurns(Number(e.target.value))}
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="ch-scenario-input" className="form-label">
                场景 / 舞台提示词
              </label>
              <textarea
                id="ch-scenario-input"
                className="textarea"
                placeholder="描述本次讨论的目标、约束条件或角色扮演背景设定..."
                value={scenarioPrompt}
                onChange={(e) => setScenarioPrompt(e.target.value)}
              />
            </div>

            <div className="form-field">
              <span className="form-label">房间成员（可选 {enabledAgents.length} 位）</span>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  maxHeight: 200,
                  overflowY: 'auto',
                  padding: 8,
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--bg-elevated)',
                }}
              >
                {enabledAgents.length === 0 ? (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    暂无已启用的角色。请先初始化预置阵容，或在角色花名册中添加角色。
                  </span>
                ) : (
                  enabledAgents.map((agent) => {
                    const draft = memberDrafts[agent.id] ?? { selected: false, roleInRoom: '' };
                    return (
                      <div
                        key={agent.id}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'auto 1fr 160px',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <input
                          type="checkbox"
                          aria-label={`选择 ${agent.displayName}`}
                          checked={draft.selected}
                          onChange={(e) =>
                            setMemberDrafts((prev) => ({
                              ...prev,
                              [agent.id]: { ...draft, selected: e.target.checked },
                            }))
                          }
                        />
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span>{agent.avatar ?? '🤖'}</span>
                          <span style={{ fontWeight: 500 }}>{agent.displayName}</span>
                          <Badge adapterId={agent.adapterId}>{agent.adapterId}</Badge>
                        </div>
                        <input
                          className="input"
                          placeholder="房内角色分工（选填）"
                          value={draft.roleInRoom}
                          disabled={!draft.selected}
                          onChange={(e) =>
                            setMemberDrafts((prev) => ({
                              ...prev,
                              [agent.id]: { ...draft, roleInRoom: e.target.value },
                            }))
                          }
                        />
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </>
        )}
      </form>
    </Modal>
  );
}
