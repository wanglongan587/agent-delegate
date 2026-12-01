import {
  ADAPTER_IDS,
  type AdapterId,
  DEFAULT_TRUST_MODE,
  type McpServerRef,
  type RosterAgent,
  TRUST_MODES,
  type TrustMode,
} from '@agent-delegate/shared';
import { type FormEvent, type ReactElement, useEffect, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { Badge, Button, Modal } from '../ui/index.js';

const TERMINAL_PLAN_STATUSES = new Set(['merged', 'failed', 'cancelled']);
const TERMINAL_SUBTASK_STATUSES = new Set(['merged', 'failed', 'cancelled']);

function trustModeLabel(mode: TrustMode): string {
  switch (mode) {
    case 'strict':
      return '严格模式';
    case 'sandbox_smart':
      return '智能沙箱';
    case 'full_trust':
      return '全信任';
  }
}

function subtaskStatusLabel(status: string): string {
  switch (status) {
    case 'pending':
      return '待执行';
    case 'queued':
      return '排队中';
    case 'running':
      return '执行中';
    case 'verifying':
      return '验证中';
    case 'reviewing':
      return '审查中';
    case 'changes_requested':
      return '待返工';
    case 'ready_to_merge':
      return '待合并';
    case 'merged':
      return '已合并';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
    default:
      return status;
  }
}

export interface RosterModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onOpenAgentMemo?: (agentId: string) => void;
}

export function RosterModal({
  open,
  onClose,
  onOpenAgentMemo,
}: RosterModalProps): ReactElement | null {
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const createRosterAgent = useAppStore((s) => s.createRosterAgent);
  const updateRosterAgent = useAppStore((s) => s.updateRosterAgent);
  const deleteRosterAgent = useAppStore((s) => s.deleteRosterAgent);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const loadPlanDetail = usePlanStore((s) => s.loadPlanDetail);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [avatar, setAvatar] = useState('🤖');
  const [specialtySummary, setSpecialtySummary] = useState('');
  const [adapterId, setAdapterId] = useState<AdapterId>('claude-code');
  const [model, setModel] = useState('');
  const [personaPrompt, setPersonaPrompt] = useState('');
  const [selectedSkillIds, setSelectedSkillIds] = useState<readonly string[]>([]);
  const [mcpRefs, setMcpRefs] = useState<readonly McpServerRef[]>([]);
  const [newMcpId, setNewMcpId] = useState('');
  const [newMcpUrl, setNewMcpUrl] = useState('');
  const [defaultTrustMode, setDefaultTrustMode] = useState<TrustMode>(DEFAULT_TRUST_MODE);
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function loadAgentIntoForm(agent: RosterAgent | null): void {
    if (agent === null) {
      setEditingId(null);
      setDisplayName('');
      setAvatar('🤖');
      setSpecialtySummary('');
      setAdapterId('claude-code');
      setModel('');
      setPersonaPrompt('');
      setSelectedSkillIds([]);
      setMcpRefs([]);
      setDefaultTrustMode(DEFAULT_TRUST_MODE);
      setEnabled(true);
    } else {
      setEditingId(agent.id);
      setDisplayName(agent.displayName);
      setAvatar(agent.avatar ?? '🤖');
      setSpecialtySummary(agent.specialtySummary);
      setAdapterId(agent.adapterId);
      setModel(agent.model ?? '');
      setPersonaPrompt(agent.personaPrompt);
      setSelectedSkillIds(agent.skillIds);
      setMcpRefs(agent.mcpRefs);
      setDefaultTrustMode(agent.defaultTrustMode);
      setEnabled(agent.enabled);
    }
    setError(null);
  }

  useEffect(() => {
    if (open) {
      loadAgentIntoForm(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open || selectedWorkspaceId === null) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const currentPlans =
          usePlanStore.getState().plansByWorkspace[selectedWorkspaceId] ??
          (await loadWorkspacePlans(selectedWorkspaceId));
        if (cancelled) return;
        const missingActive = currentPlans.filter(
          (p) =>
            !TERMINAL_PLAN_STATUSES.has(p.status) &&
            usePlanStore.getState().planDetailsById[p.id] === undefined,
        );
        await Promise.all(
          missingActive.map((p) => loadPlanDetail(p.id).catch(() => undefined)),
        );
      } catch {
        // Best-effort loading for active ephemeral display.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, selectedWorkspaceId, loadWorkspacePlans, loadPlanDetail]);

  const workspacePlans =
    selectedWorkspaceId !== null ? (plansByWorkspace[selectedWorkspaceId] ?? []) : [];
  const activeEphemeralEntries = workspacePlans
    .filter((plan) => !TERMINAL_PLAN_STATUSES.has(plan.status))
    .flatMap((plan) => {
      const subtasks = planDetailsById[plan.id]?.subtasks ?? [];
      return subtasks
        .filter(
          (st) => !TERMINAL_SUBTASK_STATUSES.has(st.status) && st.ephemeralSpec !== null,
        )
        .map((st) => ({
          plan,
          subtask: st,
          spec: st.ephemeralSpec!,
        }));
    });

  const adapterModels =
    doctorReport?.adapters.find((a) => a.adapterId === adapterId)?.availableModels ?? [];

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = displayName.trim();
    if (trimmedName.length === 0) {
      setError('请填写角色显示名称。');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const payload = {
        displayName: trimmedName,
        avatar: avatar.trim() || null,
        specialtySummary: specialtySummary.trim(),
        adapterId,
        model: model.trim() || null,
        personaPrompt,
        skillIds: [...selectedSkillIds],
        mcpRefs: [...mcpRefs],
        defaultTrustMode,
        enabled,
      };
      if (editingId !== null) {
        await updateRosterAgent(editingId, payload);
      } else {
        await createRosterAgent(payload);
      }
      loadAgentIntoForm(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存角色失败。');
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(agentId: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await deleteRosterAgent(agentId);
      if (editingId === agentId) {
        loadAgentIntoForm(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除角色失败。');
    } finally {
      setBusy(false);
    }
  }

  function toggleSkill(skillId: string): void {
    setSelectedSkillIds((prev) =>
      prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
    );
  }

  function addHttpMcpRef(): void {
    const id = newMcpId.trim();
    const url = newMcpUrl.trim();
    if (id.length === 0 || url.length === 0) {
      return;
    }
    setMcpRefs((prev) => [...prev, { id, transport: 'streamable_http', url }]);
    setNewMcpId('');
    setNewMcpUrl('');
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="全局角色花名册"
      subtitle="管理可复用的专业智能体角色、适配器、模型、技能挂载与角色个人记忆。"
      maxWidth={860}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            关闭
          </Button>
          {editingId !== null ? (
            <Button onClick={() => loadAgentIntoForm(null)} disabled={busy}>
              新建角色
            </Button>
          ) : null}
          <Button type="submit" form="roster-agent-form" variant="primary" loading={busy}>
            {editingId !== null ? '更新角色' : '创建角色'}
          </Button>
        </>
      }
    >
      {error !== null ? (
        <div role="alert" className="form-error">
          {error}
        </div>
      ) : null}

      <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 16 }}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            maxHeight: 440,
            overflowY: 'auto',
            borderRight: '1px solid var(--border-subtle)',
            paddingRight: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <strong style={{ fontSize: 12 }}>角色花名册（{rosterAgents.length}）</strong>
            <Button size="sm" onClick={() => loadAgentIntoForm(null)}>
              + 新建
            </Button>
          </div>
          {rosterAgents.map((agent) => (
            <div
              key={agent.id}
              style={{
                padding: 8,
                borderRadius: 'var(--radius-md)',
                border:
                  editingId === agent.id
                    ? '1px solid var(--accent-primary)'
                    : '1px solid var(--border-subtle)',
                background: editingId === agent.id ? 'var(--bg-active)' : 'var(--bg-elevated)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <span style={{ fontWeight: 600 }}>
                  {agent.avatar ?? '🤖'} {agent.displayName}
                </span>
                <Badge adapterId={agent.adapterId}>{agent.adapterId}</Badge>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {agent.model ?? '默认模型'} · {trustModeLabel(agent.defaultTrustMode)}
                {!agent.enabled ? ' · 已禁用' : ''}
              </div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <Button size="sm" onClick={() => loadAgentIntoForm(agent)}>
                  编辑
                </Button>
                {onOpenAgentMemo ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      onOpenAgentMemo(agent.id);
                    }}
                  >
                    个人记忆
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() => {
                    void handleDelete(agent.id);
                  }}
                >
                  删除
                </Button>
              </div>
            </div>
          ))}
        </div>

        <form
          id="roster-agent-form"
          onSubmit={(e) => {
            void handleSubmit(e);
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 80px', gap: 8 }}>
            <div className="form-field">
              <label htmlFor="roster-name-input" className="form-label">
                显示名称
              </label>
              <input
                id="roster-name-input"
                className="input"
                placeholder="例如：后端架构师"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                required
              />
            </div>
            <div className="form-field">
              <label htmlFor="roster-avatar-input" className="form-label">
                头像
              </label>
              <input
                id="roster-avatar-input"
                className="input"
                value={avatar}
                onChange={(e) => setAvatar(e.target.value)}
              />
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="roster-specialty-input" className="form-label">
              专长摘要
            </label>
            <input
              id="roster-specialty-input"
              className="input"
              placeholder="例如：API 契约设计、SQLite 持久化、并发安全"
              value={specialtySummary}
              onChange={(e) => setSpecialtySummary(e.target.value)}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
            <div className="form-field">
              <label htmlFor="roster-adapter-select" className="form-label">
                适配器
              </label>
              <select
                id="roster-adapter-select"
                className="select"
                value={adapterId}
                onChange={(e) => setAdapterId(e.target.value as AdapterId)}
              >
                {ADAPTER_IDS.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-field">
              <label htmlFor="roster-model-input" className="form-label">
                模型（选填）
              </label>
              <input
                id="roster-model-input"
                className="input mono"
                list="roster-model-suggestions"
                placeholder="默认模型"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
              <datalist id="roster-model-suggestions">
                {adapterModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>

            <div className="form-field">
              <label htmlFor="roster-trust-select" className="form-label">
                信任模式
              </label>
              <select
                id="roster-trust-select"
                className="select"
                value={defaultTrustMode}
                onChange={(e) => setDefaultTrustMode(e.target.value as TrustMode)}
              >
                {TRUST_MODES.map((m) => (
                  <option key={m} value={m}>
                    {trustModeLabel(m)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="roster-persona-input" className="form-label">
              人设与职责提示词
            </label>
            <textarea
              id="roster-persona-input"
              className="textarea"
              placeholder="输入系统人设与工程职责边界..."
              value={personaPrompt}
              onChange={(e) => setPersonaPrompt(e.target.value)}
            />
          </div>

          <div className="form-field">
            <span className="form-label">已挂载技能（{selectedSkillIds.length}）</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {skills.length === 0 ? (
                <span className="form-hint">技能库中暂无技能。</span>
              ) : (
                skills.map((skill) => (
                  <label
                    key={skill.id}
                    className="badge"
                    style={{ cursor: 'pointer', userSelect: 'none' }}
                  >
                    <input
                      type="checkbox"
                      checked={selectedSkillIds.includes(skill.id)}
                      onChange={() => toggleSkill(skill.id)}
                    />
                    <span>{skill.name}</span>
                  </label>
                ))
              )}
            </div>
          </div>

          <div className="form-field">
            <span className="form-label">MCP 服务引用（{mcpRefs.length}）</span>
            {mcpRefs.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {mcpRefs.map((ref) => (
                  <Badge key={ref.id} variant="info">
                    {ref.id} ({ref.transport})
                    <button
                      type="button"
                      aria-label={`移除 MCP ${ref.id}`}
                      onClick={() => setMcpRefs((prev) => prev.filter((r) => r.id !== ref.id))}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        padding: 0,
                        marginLeft: 4,
                      }}
                    >
                      ×
                    </button>
                  </Badge>
                ))}
              </div>
            ) : null}
            <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr auto', gap: 6 }}>
              <input
                className="input mono"
                placeholder="mcp-id"
                value={newMcpId}
                onChange={(e) => setNewMcpId(e.target.value)}
              />
              <input
                className="input mono"
                placeholder="https://127.0.0.1:8080/mcp"
                value={newMcpUrl}
                onChange={(e) => setNewMcpUrl(e.target.value)}
              />
              <Button size="sm" onClick={addHttpMcpRef}>
                添加 MCP
              </Button>
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>启用此角色</span>
          </label>
        </form>
      </div>

      <section
        aria-label="活跃临时角色"
        style={{
          marginTop: 12,
          paddingTop: 12,
          borderTop: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <strong style={{ fontSize: 12 }}>
            活跃临时角色（{activeEphemeralEntries.length}）
          </strong>
          <span className="form-hint">只读 · 仅在当前执行计划子任务内生效</span>
        </div>
        {activeEphemeralEntries.length === 0 ? (
          <div className="form-hint">当前工作空间的执行计划中暂无活跃的临时角色。</div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 8 }}>
            {activeEphemeralEntries.map(({ plan, subtask, spec }) => (
              <div
                key={`${plan.id}:${subtask.id}`}
                style={{
                  padding: 8,
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-elevated)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <strong style={{ fontSize: 12 }}>{spec.displayName}</strong>
                  <Badge variant="purple">临时角色</Badge>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                  <Badge adapterId={spec.adapterId}>{spec.adapterId}</Badge>
                  {spec.model ? <Badge className="mono">{spec.model}</Badge> : null}
                  <Badge variant="info">{subtaskStatusLabel(subtask.status)}</Badge>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  计划：{plan.title} · 子任务：{subtask.title}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </Modal>
  );
}
