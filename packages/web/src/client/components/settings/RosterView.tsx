import {
  ADAPTER_IDS,
  type AdapterId,
  type ReasoningEffort,
  type RosterAgent,
} from '@agent-delegate/shared';
import { Plus, Trash2 } from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { Badge, Button } from '../ui/index.js';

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

function deriveSpecialtySummary(personaPrompt: string): string {
  const firstLine = personaPrompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return '';
  }
  return firstLine.slice(0, 120);
}

const CUSTOM_MODEL_OPTION = '__custom__';

export function RosterView(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const driversModels = useAppStore((s) => s.driversModels);

  const loadDriversModels = useAppStore((s) => s.loadDriversModels);
  const createRosterAgent = useAppStore((s) => s.createRosterAgent);
  const updateRosterAgent = useAppStore((s) => s.updateRosterAgent);
  const deleteRosterAgent = useAppStore((s) => s.deleteRosterAgent);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const [selectedRosterId, setSelectedRosterId] = useState<string | null>(null);
  const [creatingRoster, setCreatingRoster] = useState(false);
  const [rosterName, setRosterName] = useState('');
  const [rosterAdapter, setRosterAdapter] = useState<AdapterId>('claude-code');
  const [rosterModel, setRosterModel] = useState('');
  const [useCustomModelInput, setUseCustomModelInput] = useState(false);
  const [rosterEffort, setRosterEffort] = useState<ReasoningEffort>('medium');
  const [rosterPrompt, setRosterPrompt] = useState('');
  const [rosterEnabled, setRosterEnabled] = useState(true);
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
    if (creatingRoster || selectedAgent === null) {
      return;
    }
    const model = selectedAgent.model ?? '';
    setRosterName(selectedAgent.displayName);
    setRosterAdapter(selectedAgent.adapterId);
    setRosterModel(model);
    const probe = driversModels?.engines.find((e) => e.adapterId === selectedAgent.adapterId);
    const modelsForAgent = probe?.models ?? [];
    setUseCustomModelInput(model.length > 0 && !modelsForAgent.includes(model));
    setRosterEffort(selectedAgent.reasoningEffort ?? 'medium');
    setRosterPrompt(selectedAgent.personaPrompt);
    setRosterEnabled(selectedAgent.enabled);
    setConfirmDeleteRosterId(null);
    setRosterError(null);
  }, [creatingRoster, selectedAgent, driversModels]);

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
    setRosterAdapter('claude-code');
    setRosterModel('');
    setUseCustomModelInput(false);
    setRosterEffort('medium');
    setRosterPrompt('');
    setRosterEnabled(true);
  }

  async function handleSaveRoster(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = rosterName.trim();
    if (trimmedName.length === 0) {
      setRosterError('角色名称不能为空。');
      return;
    }
    setRosterBusy(true);
    setRosterError(null);
    const derivedSummary = deriveSpecialtySummary(rosterPrompt);
    try {
      if (creatingRoster || selectedAgent === null) {
        const created = await createRosterAgent({
          displayName: trimmedName,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: rosterEffort,
          personaPrompt: rosterPrompt,
          specialtySummary: derivedSummary,
          canDelegate: true,
          defaultTrustMode: 'sandbox_smart',
          domain: 'engineering',
          skillIds: [],
          enabled: rosterEnabled,
        });
        setCreatingRoster(false);
        setSelectedRosterId(created.id);
        pushNotification('success', '已创建角色', `已添加智能体角色「${created.displayName}」。`);
      } else {
        const updated = await updateRosterAgent(selectedAgent.id, {
          displayName: trimmedName,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: rosterEffort,
          personaPrompt: rosterPrompt,
          specialtySummary: derivedSummary || selectedAgent.specialtySummary,
          canDelegate: true,
          defaultTrustMode: 'sandbox_smart',
          domain: 'engineering',
          skillIds: [...selectedAgent.skillIds],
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

  const selectValue = useCustomModelInput
    ? CUSTOM_MODEL_OPTION
    : probedModels.includes(rosterModel)
      ? rosterModel
      : '';

  return (
    <div className="full-view">
      <div className="view-header">
        <div>
          <h2>智能体角色</h2>
          <div className="view-subtitle">
            配置可复用的协作角色，绑定本地 CLI 引擎、默认模型、推理强度与系统提示词
          </div>
        </div>
        <div className="row-sm">
          <Button size="sm" variant="primary" onClick={startNewRosterForm}>
            <Plus size={14} strokeWidth={1.5} />
            <span>新建角色</span>
          </Button>
        </div>
      </div>

      <div className="split-view" style={{ flex: 1, minHeight: 0 }}>
        <div className="list-column">
          <div className="scroller" style={{ flex: 1 }}>
            {rosterAgents.length === 0 ? (
              <div className="muted text-base" style={{ padding: '24px 16px' }}>
                当前角色列表为空，点击右上角「新建角色」创建智能体。
              </div>
            ) : (
              rosterAgents.map((agent) => {
                const isActive = !creatingRoster && selectedAgent?.id === agent.id;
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
                      <strong style={{ fontSize: '14px' }}>{agent.displayName}</strong>
                      <Badge adapterId={agent.adapterId}>{agent.adapterId}</Badge>
                    </div>
                    <div className="row-between">
                      <span className="muted mono text-xs">
                        {agent.model ?? '引擎默认模型'}
                        {agent.reasoningEffort ? ` · ${agent.reasoningEffort}` : ''}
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
            <div className="muted text-base">请选择左侧角色，或点击「新建角色」。</div>
          ) : (
            <form
              className="stack-md"
              style={{ maxWidth: '720px' }}
              onSubmit={(e) => {
                void handleSaveRoster(e);
              }}
            >
              <div className="flex-between" style={{ flexWrap: 'wrap', gap: '10px' }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 600 }}>
                    {creatingRoster ? '新建智能体角色' : selectedAgent?.displayName}
                  </h3>
                  <div className="secondary text-xs">
                    {creatingRoster
                      ? '填写角色名称、CLI 引擎、模型、推理强度与系统提示词'
                      : selectedAgent?.isBuiltinPreset
                        ? '内置预置角色（可随时调整参数）'
                        : '自定义智能体角色'}
                  </div>
                </div>

                {!creatingRoster && selectedAgent !== null ? (
                  <Button
                    size="sm"
                    disabled={rosterBusy}
                    onClick={() => {
                      void handleToggleRosterEnabled(selectedAgent);
                    }}
                  >
                    {selectedAgent.enabled ? '停用角色' : '启用角色'}
                  </Button>
                ) : null}
              </div>

              {rosterError !== null ? (
                <div role="alert" className="form-error">
                  {rosterError}
                </div>
              ) : null}

              <div className="form-grid">
                {/* 1. 角色名称 */}
                <div className="field">
                  <label htmlFor="roster-name-input">角色名称</label>
                  <input
                    id="roster-name-input"
                    className="input"
                    placeholder="例如：架构师 / 前端工程师"
                    value={rosterName}
                    onChange={(e) => setRosterName(e.target.value)}
                    required
                  />
                </div>

                {/* 2. 绑定 CLI 引擎 */}
                <div className="field">
                  <label htmlFor="roster-adapter-select">绑定 CLI 引擎</label>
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

                {/* 3. 默认模型（支持下拉与手动输入） */}
                <div className="field">
                  <label htmlFor="roster-model-select">默认模型</label>
                  <div className="stack-xs">
                    <select
                      id="roster-model-select"
                      className="select"
                      value={selectValue}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === CUSTOM_MODEL_OPTION) {
                          setUseCustomModelInput(true);
                        } else {
                          setUseCustomModelInput(false);
                          setRosterModel(val);
                        }
                      }}
                    >
                      <option value="">
                        {engineProbe?.defaultModel
                          ? `跟随引擎默认 (${engineProbe.defaultModel})`
                          : '跟随引擎默认'}
                      </option>
                      {probedModels.map((modelId) => (
                        <option key={modelId} value={modelId}>
                          {modelId}
                        </option>
                      ))}
                      <option value={CUSTOM_MODEL_OPTION}>手动输入自定义模型 ID…</option>
                    </select>

                    {useCustomModelInput ? (
                      <input
                        id="roster-model-input"
                        aria-label="自定义模型 ID"
                        className="input mono"
                        placeholder="输入自定义模型 ID，例如 claude-sonnet-4-5"
                        value={rosterModel}
                        onChange={(e) => setRosterModel(e.target.value)}
                      />
                    ) : null}
                  </div>
                </div>

                {/* 4. 推理强度 */}
                <div className="field">
                  <label>推理强度</label>
                  <div className="segmented" role="radiogroup" aria-label="推理强度">
                    {supportedEfforts.map((ef) => (
                      <button
                        key={ef}
                        type="button"
                        role="radio"
                        aria-checked={rosterEffort === ef}
                        aria-pressed={rosterEffort === ef}
                        className="segmented-btn"
                        onClick={() => setRosterEffort(ef)}
                      >
                        {ef}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* 5. 系统提示词（含一句话职责简介） */}
              <div className="field">
                <label htmlFor="roster-prompt-input">系统提示词</label>
                <textarea
                  id="roster-prompt-input"
                  className="textarea textarea-tall"
                  placeholder="含一句话职责简介与协作指令，例如：资深全栈工程师，负责代码实现与单元测试，确保改动简洁可靠。"
                  value={rosterPrompt}
                  onChange={(e) => setRosterPrompt(e.target.value)}
                />
              </div>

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
