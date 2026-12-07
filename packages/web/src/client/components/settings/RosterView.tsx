import {
  ADAPTER_IDS,
  type AdapterId,
  type AgentDomain,
  type ReasoningEffort,
  type RosterAgent,
  TRUST_MODES,
  type TrustMode,
} from '@agent-delegate/shared';
import { BookOpen, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { Badge, Button } from '../ui/index.js';

export interface RosterViewProps {
  readonly onOpenAgentMemoryDrawer?: (agentId: string) => void;
}

function trustModeLabel(mode: TrustMode): string {
  switch (mode) {
    case 'strict':
      return 'strict · 严格审批';
    case 'sandbox_smart':
      return 'sandbox_smart · 目录边界防护（推荐）';
    case 'full_trust':
      return 'full_trust · 工作树边界内直通';
  }
}

function adapterDisplayName(adapterId: AdapterId): string {
  switch (adapterId) {
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'OpenAI Codex';
    case 'opencode':
      return 'OpenCode';
    case 'pi':
      return 'Pi Coding Agent';
  }
}

function defaultSupportedEfforts(adapterId: AdapterId): readonly ReasoningEffort[] {
  return adapterId === 'codex' || adapterId === 'pi'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
}

export function RosterView({ onOpenAgentMemoryDrawer }: RosterViewProps): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const driversModels = useAppStore((s) => s.driversModels);
  const agentMemos = useAppStore((s) => s.agentMemos);

  const loadDriversModels = useAppStore((s) => s.loadDriversModels);
  const createRosterAgent = useAppStore((s) => s.createRosterAgent);
  const updateRosterAgent = useAppStore((s) => s.updateRosterAgent);
  const deleteRosterAgent = useAppStore((s) => s.deleteRosterAgent);
  const loadAgentMemo = useAppStore((s) => s.loadAgentMemo);
  const saveAgentMemo = useAppStore((s) => s.saveAgentMemo);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const [selectedRosterId, setSelectedRosterId] = useState<string | null>(null);
  const [creatingRoster, setCreatingRoster] = useState(false);
  const [rosterName, setRosterName] = useState('');
  const [rosterMonogram, setRosterMonogram] = useState('AG');
  const [rosterDomain, setRosterDomain] = useState<AgentDomain>('engineering');
  const [rosterCanDelegate, setRosterCanDelegate] = useState(false);
  const [rosterAdapter, setRosterAdapter] = useState<AdapterId>('claude-code');
  const [rosterModel, setRosterModel] = useState('');
  const [rosterEffort, setRosterEffort] = useState<ReasoningEffort>('medium');
  const [rosterTrust, setRosterTrust] = useState<TrustMode>('sandbox_smart');
  const [rosterSkillIds, setRosterSkillIds] = useState<readonly string[]>([]);
  const [rosterSpecialty, setRosterSpecialty] = useState('');
  const [rosterPrompt, setRosterPrompt] = useState('');
  const [rosterEnabled, setRosterEnabled] = useState(true);
  const [memoDraft, setMemoDraft] = useState('');
  const [memoDirty, setMemoDirty] = useState(false);
  const [savingMemo, setSavingMemo] = useState(false);
  const [confirmDeleteRosterId, setConfirmDeleteRosterId] = useState<string | null>(null);
  const [rosterBusy, setRosterBusy] = useState(false);
  const [rosterError, setRosterError] = useState<string | null>(null);

  useEffect(() => {
    if (driversModels === null && authStatus === 'authenticated') {
      void loadDriversModels(false).catch(() => {});
    }
  }, [driversModels, authStatus, loadDriversModels]);

  const selectedAgent: RosterAgent | null = useMemo(
    () => rosterAgents.find((a) => a.id === selectedRosterId) ?? rosterAgents[0] ?? null,
    [rosterAgents, selectedRosterId],
  );

  useEffect(() => {
    if (creatingRoster || selectedAgent === null) {
      return;
    }
    setRosterName(selectedAgent.displayName);
    setRosterMonogram(
      selectedAgent.monogram ?? selectedAgent.displayName.slice(0, 2).toUpperCase(),
    );
    setRosterDomain(selectedAgent.domain);
    setRosterCanDelegate(selectedAgent.canDelegate);
    setRosterAdapter(selectedAgent.adapterId);
    setRosterModel(selectedAgent.model ?? '');
    setRosterEffort(selectedAgent.reasoningEffort ?? 'medium');
    setRosterTrust(selectedAgent.defaultTrustMode);
    setRosterSkillIds(selectedAgent.skillIds);
    setRosterSpecialty(selectedAgent.specialtySummary);
    setRosterPrompt(selectedAgent.personaPrompt);
    setRosterEnabled(selectedAgent.enabled);
    setConfirmDeleteRosterId(null);
    setRosterError(null);
  }, [creatingRoster, selectedAgent]);

  useEffect(() => {
    if (creatingRoster || selectedAgent === null) {
      setMemoDraft('');
      setMemoDirty(false);
      return;
    }
    const cached = agentMemos[selectedAgent.id];
    if (cached !== undefined) {
      setMemoDraft(cached.contentMarkdown);
      setMemoDirty(false);
    } else if (authStatus === 'authenticated') {
      void loadAgentMemo(selectedAgent.id)
        .then((memo) => {
          setMemoDraft(memo.contentMarkdown);
          setMemoDirty(false);
        })
        .catch(() => {});
    }
  }, [creatingRoster, selectedAgent?.id, agentMemos, authStatus, loadAgentMemo]);

  const engineProbe = useMemo(
    () => driversModels?.engines.find((e) => e.adapterId === rosterAdapter),
    [driversModels, rosterAdapter],
  );

  const supportedEfforts: readonly ReasoningEffort[] = useMemo(() => {
    if (engineProbe !== undefined) {
      return engineProbe.supportedEfforts;
    }
    return defaultSupportedEfforts(rosterAdapter);
  }, [engineProbe, rosterAdapter]);

  const probedModels: readonly string[] = engineProbe?.models ?? [];

  useEffect(() => {
    if (supportedEfforts.length > 0 && !supportedEfforts.includes(rosterEffort)) {
      setRosterEffort(
        supportedEfforts.includes('high')
          ? 'high'
          : (supportedEfforts[supportedEfforts.length - 1] ?? 'medium'),
      );
    }
  }, [supportedEfforts, rosterEffort]);

  function startNewRosterForm(): void {
    setCreatingRoster(true);
    setConfirmDeleteRosterId(null);
    setRosterError(null);
    setRosterName('');
    setRosterMonogram('AG');
    setRosterDomain('engineering');
    setRosterCanDelegate(false);
    setRosterAdapter('claude-code');
    setRosterModel('');
    setRosterEffort('medium');
    setRosterTrust('sandbox_smart');
    setRosterSkillIds([]);
    setRosterSpecialty('');
    setRosterPrompt('');
    setRosterEnabled(true);
  }

  function handleToggleSkill(skillId: string): void {
    setRosterSkillIds((prev) =>
      prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
    );
  }

  async function handleSaveRoster(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = rosterName.trim();
    if (trimmedName.length === 0) {
      setRosterError('角色名称不能为空。');
      return;
    }
    const cleanMono = rosterMonogram.trim().toUpperCase().slice(0, 4);
    setRosterBusy(true);
    setRosterError(null);
    try {
      if (creatingRoster || selectedAgent === null) {
        const created = await createRosterAgent({
          displayName: trimmedName,
          monogram: cleanMono.length > 0 ? cleanMono : null,
          domain: rosterDomain,
          canDelegate: rosterCanDelegate,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: rosterEffort,
          defaultTrustMode: rosterTrust,
          skillIds: [...rosterSkillIds],
          specialtySummary: rosterSpecialty.trim(),
          personaPrompt: rosterPrompt,
          enabled: rosterEnabled,
        });
        setCreatingRoster(false);
        setSelectedRosterId(created.id);
        pushNotification('success', '已创建角色', `已将「${created.displayName}」加入花名册。`);
      } else {
        const updated = await updateRosterAgent(selectedAgent.id, {
          displayName: trimmedName,
          monogram: cleanMono.length > 0 ? cleanMono : null,
          domain: rosterDomain,
          canDelegate: rosterCanDelegate,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: rosterEffort,
          defaultTrustMode: rosterTrust,
          skillIds: [...rosterSkillIds],
          specialtySummary: rosterSpecialty.trim(),
          personaPrompt: rosterPrompt,
          enabled: rosterEnabled,
        });
        pushNotification('success', '角色已更新', `已保存「${updated.displayName}」的配置。`);
      }
    } catch (err) {
      setRosterError(err instanceof Error ? err.message : '保存角色失败。');
    } finally {
      setRosterBusy(false);
    }
  }

  async function handleSaveMemo(): Promise<void> {
    if (selectedAgent === null) {
      return;
    }
    setSavingMemo(true);
    try {
      await saveAgentMemo(selectedAgent.id, { contentMarkdown: memoDraft });
      setMemoDirty(false);
      pushNotification('success', '角色备忘卡已保存', `已写入 memories/agents/${selectedAgent.id}.md`);
    } catch (err) {
      setRosterError(err instanceof Error ? err.message : '保存角色备忘卡失败。');
    } finally {
      setSavingMemo(false);
    }
  }

  async function handleToggleRosterEnabled(agent: RosterAgent): Promise<void> {
    setRosterBusy(true);
    setRosterError(null);
    try {
      await updateRosterAgent(agent.id, { enabled: !agent.enabled });
    } catch (err) {
      setRosterError(err instanceof Error ? err.message : '切换启用状态失败。');
    } finally {
      setRosterBusy(false);
    }
  }

  async function handleConfirmDeleteRoster(agent: RosterAgent): Promise<void> {
    setRosterBusy(true);
    setRosterError(null);
    try {
      await deleteRosterAgent(agent.id);
      setConfirmDeleteRosterId(null);
      setSelectedRosterId(null);
      pushNotification('info', '角色已删除', `已移除角色「${agent.displayName}」。`);
    } catch (err) {
      setRosterError(err instanceof Error ? err.message : '删除角色失败。');
    } finally {
      setRosterBusy(false);
    }
  }

  return (
    <div className="full-view">
      <div className="view-header">
        <div>
          <h2>角色工坊</h2>
          <div className="view-subtitle">
            配置主控委派角色（canDelegate）与专项直连角色，绑定底层本地 CLI 驱动、模型与明文备忘卡
          </div>
        </div>
        <div className="row-sm">
          <Button size="sm" variant="primary" onClick={startNewRosterForm}>
            <Plus size={14} strokeWidth={1.5} />
            <span>新建常驻角色</span>
          </Button>
        </div>
      </div>

      <div className="split-view" style={{ flex: 1, minHeight: 0 }}>
        <div className="list-column">
          <div className="scroller" style={{ flex: 1 }}>
            {rosterAgents.length === 0 ? (
              <div className="muted text-base" style={{ padding: '24px 16px' }}>
                当前花名册为空，点击右上角「新建常驻角色」或刷新内置角色。
              </div>
            ) : (
              rosterAgents.map((agent) => {
                const isActive = !creatingRoster && selectedAgent?.id === agent.id;
                const mono = agent.monogram ?? agent.displayName.slice(0, 2).toUpperCase();
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`session-row${isActive ? ' is-active' : ''}`}
                    onClick={() => {
                      setCreatingRoster(false);
                      setSelectedRosterId(agent.id);
                    }}
                  >
                    <div className="flex-between">
                      <span className="row-sm">
                        <span
                          className={`monogram monogram--sm ${agent.canDelegate ? 'monogram--orchestrator' : 'monogram--specialist'}`}
                        >
                          {mono}
                        </span>
                        <strong style={{ fontSize: '14px' }}>{agent.displayName}</strong>
                      </span>
                      <span className={agent.canDelegate ? 'accent-text text-xs' : 'muted text-xs'}>
                        {agent.canDelegate ? '主控委派' : '直连专项'}
                      </span>
                    </div>
                    <div className="secondary text-xs">
                      {agent.specialtySummary || (agent.domain === 'office' ? '文档协同' : '工程研发')}
                    </div>
                    <div className="row-between">
                      <span className="muted mono text-xs">
                        {agent.adapterId}
                        {agent.model ? ` · ${agent.model}` : ''}
                      </span>
                      {!agent.enabled ? <Badge variant="warning">已禁用</Badge> : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="detail-column scroller" style={{ padding: '20px 26px' }}>
          {!creatingRoster && selectedAgent === null ? (
            <div className="muted text-base">请选择左侧角色，或点击「新建常驻角色」。</div>
          ) : (
            <form
              className="stack-md"
              style={{ maxWidth: '760px' }}
              onSubmit={(e) => {
                void handleSaveRoster(e);
              }}
            >
              <div className="flex-between" style={{ flexWrap: 'wrap', gap: '10px' }}>
                <div className="row-sm">
                  <span
                    className={`monogram ${rosterCanDelegate ? 'monogram--orchestrator' : 'monogram--specialist'}`}
                  >
                    {(rosterMonogram || 'AG').slice(0, 2).toUpperCase()}
                  </span>
                  <div>
                    <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 600 }}>
                      {creatingRoster ? '新建常驻角色' : selectedAgent?.displayName}
                    </h3>
                    <div className="secondary text-xs">
                      {creatingRoster
                        ? '填写角色能力、绑定驱动与系统提示词'
                        : selectedAgent?.isBuiltinPreset
                          ? '内置预置角色（可调整绑定与参数）'
                          : '自定义常驻角色'}
                    </div>
                  </div>
                </div>

                {!creatingRoster && selectedAgent !== null ? (
                  <div className="row-sm">
                    <Button
                      size="sm"
                      disabled={rosterBusy}
                      onClick={() => {
                        void handleToggleRosterEnabled(selectedAgent);
                      }}
                    >
                      {selectedAgent.enabled ? '停用角色' : '启用角色'}
                    </Button>
                    {onOpenAgentMemoryDrawer ? (
                      <Button
                        size="sm"
                        onClick={() => onOpenAgentMemoryDrawer(selectedAgent.id)}
                      >
                        <BookOpen size={14} strokeWidth={1.5} />
                        <span>个人备忘录</span>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {rosterError !== null ? (
                <div role="alert" className="form-error">
                  {rosterError}
                </div>
              ) : null}

              <div className="form-grid">
                <div className="field">
                  <label htmlFor="roster-name-input">角色名称</label>
                  <input
                    id="roster-name-input"
                    className="input"
                    value={rosterName}
                    onChange={(e) => setRosterName(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label htmlFor="roster-monogram-input">双字母徽标</label>
                  <input
                    id="roster-monogram-input"
                    className="input mono"
                    maxLength={4}
                    value={rosterMonogram}
                    onChange={(e) => setRosterMonogram(e.target.value)}
                  />
                </div>

                <div className="field">
                  <label htmlFor="roster-domain-select">角色领域</label>
                  <select
                    id="roster-domain-select"
                    className="select"
                    value={rosterDomain}
                    onChange={(e) => setRosterDomain(e.target.value as AgentDomain)}
                  >
                    <option value="engineering">工程研发 (engineering)</option>
                    <option value="office">办公文档协同 (office)</option>
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="roster-adapter-select">绑定本地 CLI 驱动</label>
                  <select
                    id="roster-adapter-select"
                    className="select"
                    value={rosterAdapter}
                    onChange={(e) => setRosterAdapter(e.target.value as AdapterId)}
                  >
                    {ADAPTER_IDS.map((id) => (
                      <option key={id} value={id}>
                        {adapterDisplayName(id)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="roster-model-input">默认模型（可选，支持手动输入）</label>
                  <input
                    id="roster-model-input"
                    list="roster-model-options"
                    className="input mono"
                    placeholder={
                      engineProbe?.defaultModel
                        ? `默认 (${engineProbe.defaultModel})`
                        : '留空则使用驱动默认模型'
                    }
                    value={rosterModel}
                    onChange={(e) => setRosterModel(e.target.value)}
                  />
                  <datalist id="roster-model-options">
                    {probedModels.map((modelId) => (
                      <option key={modelId} value={modelId} />
                    ))}
                  </datalist>
                </div>

                <div className="field">
                  <label htmlFor="roster-effort-select">推理强度</label>
                  <select
                    id="roster-effort-select"
                    className="select"
                    value={rosterEffort}
                    onChange={(e) => setRosterEffort(e.target.value as ReasoningEffort)}
                  >
                    {supportedEfforts.map((ef) => (
                      <option key={ef} value={ef}>
                        {ef}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="roster-trust-select">权限模式</label>
                  <select
                    id="roster-trust-select"
                    className="select"
                    value={rosterTrust}
                    onChange={(e) => setRosterTrust(e.target.value as TrustMode)}
                  >
                    {TRUST_MODES.map((tm) => (
                      <option key={tm} value={tm}>
                        {trustModeLabel(tm)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field" style={{ justifyContent: 'flex-end' }}>
                  <label className="checkbox-label">
                    <input
                      className="matrix-check"
                      type="checkbox"
                      checked={rosterCanDelegate}
                      onChange={(e) => setRosterCanDelegate(e.target.checked)}
                    />
                    <span>主控异构委派（canDelegate）</span>
                  </label>
                </div>
              </div>

              <div className="field">
                <label htmlFor="roster-specialty-input">职责简介</label>
                <input
                  id="roster-specialty-input"
                  className="input"
                  placeholder="简述该角色擅长的领域与分工"
                  value={rosterSpecialty}
                  onChange={(e) => setRosterSpecialty(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="roster-prompt-input">系统人设提示词</label>
                <textarea
                  id="roster-prompt-input"
                  className="textarea"
                  value={rosterPrompt}
                  onChange={(e) => setRosterPrompt(e.target.value)}
                />
              </div>

              {skills.length > 0 ? (
                <div className="field">
                  <label>已固化永久技能（{rosterSkillIds.length}）</label>
                  <div className="row-wrap">
                    {skills.map((sk) => {
                      const checked = rosterSkillIds.includes(sk.id);
                      return (
                        <label
                          key={sk.id}
                          className="checkbox-label text-xs"
                          style={{
                            padding: '4px 8px',
                            border: '1px solid var(--border-hairline)',
                            borderRadius: 'var(--radius-sm)',
                          }}
                        >
                          <input
                            className="matrix-check"
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleSkill(sk.id)}
                          />
                          <span className="mono">{sk.name}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {!creatingRoster && selectedAgent !== null ? (
                <div className="field">
                  <div className="flex-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
                    <label
                      htmlFor="roster-memo-input"
                      style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}
                    >
                      角色明文备忘卡（memories/agents/{selectedAgent.id}.md）
                    </label>
                    <Button
                      size="sm"
                      disabled={!memoDirty || savingMemo}
                      loading={savingMemo}
                      onClick={() => {
                        void handleSaveMemo();
                      }}
                    >
                      保存备忘卡
                    </Button>
                  </div>
                  <textarea
                    id="roster-memo-input"
                    className="textarea mono"
                    placeholder="记录该角色的协作偏好、边界约束与记忆笔记…"
                    value={memoDraft}
                    onChange={(e) => {
                      setMemoDraft(e.target.value);
                      setMemoDirty(true);
                    }}
                  />
                </div>
              ) : null}

              <div className="row-between">
                <div>
                  {!creatingRoster && selectedAgent !== null ? (
                    confirmDeleteRosterId === selectedAgent.id ? (
                      <div className="row-xs">
                        <span className="text-danger text-xs">
                          确认删除「{selectedAgent.displayName}」？
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={rosterBusy}
                          onClick={() => setConfirmDeleteRosterId(null)}
                        >
                          取消
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          loading={rosterBusy}
                          onClick={() => {
                            void handleConfirmDeleteRoster(selectedAgent);
                          }}
                        >
                          确认删除
                        </Button>
                      </div>
                    ) : (
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={rosterBusy}
                        onClick={() => setConfirmDeleteRosterId(selectedAgent.id)}
                      >
                        <Trash2 size={14} strokeWidth={1.5} />
                        <span>删除角色</span>
                      </Button>
                    )
                  ) : null}
                </div>

                <div className="row-sm">
                  {creatingRoster ? (
                    <Button
                      size="sm"
                      disabled={rosterBusy}
                      onClick={() => setCreatingRoster(false)}
                    >
                      取消
                    </Button>
                  ) : null}
                  <Button type="submit" size="sm" variant="primary" loading={rosterBusy}>
                    {creatingRoster ? '创建角色' : '保存修改'}
                  </Button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
