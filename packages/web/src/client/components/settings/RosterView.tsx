import {
  ADAPTER_IDS,
  type AdapterId,
  type ReasoningEffort,
  type RosterAgent,
  TRUST_MODES,
  type TrustMode,
} from '@agent-delegate/shared';
import { Plus, Trash2 } from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { getSharedApiClient, useAppStore } from '../../stores/app-store.js';
import { Badge, Button } from '../ui/index.js';

/**
 * M3 C7-A：信任档 radio 组（后端只有三档；「只读」是每次 run 的上下文标志，不是角色档位）。
 * 后果文案只写 permission-policy 的真实行为。
 */
const TRUST_MODE_SPECS: Readonly<
  Record<TrustMode, { readonly label: string; readonly effect: string; readonly when: string }>
> = {
  strict: {
    label: '严格',
    effect: '每个工具都要你批准',
    when: '评审、调研',
  },
  sandbox_smart: {
    label: '工作区内放行',
    effect: '工作区内的读写直接放行；工作区之外、敏感文件、OpenCode 外部目录会停下来问你',
    when: '默认档',
  },
  full_trust: {
    label: '完全信任',
    // 事实（permission-policy.ts）：full_trust 落到无条件 allow；daemon_token 只在只读/沙箱档被特殊处理；
    // OpenCode external_directory 在信任档矩阵之前就 ask。
    effect:
      '除硬性禁止项（.git 元数据写入、歧义路径参数）外全部放行；OpenCode 外部目录仍会停下来问你；守护进程令牌文件在这一档不再特殊保护',
    when: '不推荐',
  },
};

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
  const [rosterTrustMode, setRosterTrustMode] = useState<TrustMode>('sandbox_smart');
  const [rosterMemo, setRosterMemo] = useState('');
  const [memoOriginal, setMemoOriginal] = useState('');
  const [memoUpdatedAt, setMemoUpdatedAt] = useState<string | null>(null);
  const [memoError, setMemoError] = useState<string | null>(null);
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

  // 只在「选中的角色 id 变了」时重置表单：任何无关的 store 更新（例如 driversModels 迟到、
  // WS 事件）都不得冲掉用户正在编辑的字段（M3 C7-A/C8-A 引入的信任档与备忘尤其不能被冲掉）。
  const selectedAgentId = selectedAgent?.id ?? null;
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
    setRosterTrustMode(selectedAgent.defaultTrustMode);
    setRosterEnabled(selectedAgent.enabled);
    setConfirmDeleteRosterId(null);
    setRosterError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId]);

  // driversModels 迟到时只更新「是否需要手动输入模型」这一项派生状态，不重置其它字段。
  useEffect(() => {
    if (creatingRoster || selectedAgent === null) {
      return;
    }
    const model = selectedAgent.model ?? '';
    const probe = driversModels?.engines.find((e) => e.adapterId === selectedAgent.adapterId);
    const modelsForAgent = probe?.models ?? [];
    setUseCustomModelInput(model.length > 0 && !modelsForAgent.includes(model));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId, driversModels]);

  // M3 C8-A：备忘是独立契约（GET/PUT /api/roster-agents/:id/memo），与「系统提示词」拆成两个字段。
  // 复核 P2-2：只依赖选中角色 **id**——保存角色时 store 会换新的 agent 对象，若依赖对象身份会重跑
  // 一次 GET 并可能用旧值覆盖刚保存的内容（UI 与 API 不一致，再点保存会静默清空备忘）。
  useEffect(() => {
    if (creatingRoster || selectedAgentId === null) {
      setRosterMemo('');
      setMemoOriginal('');
      setMemoUpdatedAt(null);
      setMemoError(null);
      return;
    }
    let cancelled = false;
    setMemoError(null);
    void (async () => {
      try {
        const res = await getSharedApiClient().getAgentMemo(selectedAgentId);
        if (!cancelled) {
          setRosterMemo(res.memo.contentMarkdown);
          setMemoOriginal(res.memo.contentMarkdown);
          setMemoUpdatedAt(res.memo.updatedAt);
        }
      } catch (err) {
        if (!cancelled) {
          setMemoError(err instanceof Error ? err.message : '读取角色备忘失败。');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId]);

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
    setRosterTrustMode('sandbox_smart');
    setRosterMemo('');
    setMemoUpdatedAt(null);
    setMemoError(null);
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
          defaultTrustMode: rosterTrustMode,
          domain: 'engineering',
          skillIds: [],
          enabled: rosterEnabled,
        });
        setCreatingRoster(false);
        setSelectedRosterId(created.id);
        pushNotification('success', '已创建角色', `已添加智能体角色「${created.displayName}」。`);
        const createdMemoError = await saveMemoBestEffort(created.id, rosterMemo, true);
        if (createdMemoError !== null) {
          pushNotification('warning', '备忘未保存', createdMemoError);
        }
      } else {
        const updated = await updateRosterAgent(selectedAgent.id, {
          displayName: trimmedName,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: rosterEffort,
          personaPrompt: rosterPrompt,
          specialtySummary: derivedSummary || selectedAgent.specialtySummary,
          canDelegate: true,
          defaultTrustMode: rosterTrustMode,
          domain: 'engineering',
          skillIds: [...selectedAgent.skillIds],
          enabled: rosterEnabled,
        });
        pushNotification('success', '角色已更新', `已保存「${updated.displayName}」的配置。`);
        const memoSaveError = await saveMemoBestEffort(selectedAgent.id, rosterMemo, false);
        if (memoSaveError !== null) {
          pushNotification('warning', '备忘未保存', memoSaveError);
        }
      }
    } catch (err) {
      setRosterError(err instanceof Error ? err.message : '保存角色失败。');
    } finally {
      setRosterBusy(false);
    }
  }

  /**
   * 备忘保存：非致命（角色本体已保存成功就不回滚），内容无改动时跳过 PUT。
   * 失败返回错误文案，由调用方单独提示——不谎称「已保存」。
   */
  async function saveMemoBestEffort(
    agentId: string,
    content: string,
    force: boolean,
  ): Promise<string | null> {
    if (!force && content === memoOriginal) {
      return null;
    }
    try {
      const res = await getSharedApiClient().updateAgentMemo(agentId, { contentMarkdown: content });
      setRosterMemo(res.memo.contentMarkdown);
      setMemoOriginal(res.memo.contentMarkdown);
      setMemoUpdatedAt(res.memo.updatedAt);
      setMemoError(null);
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : '保存角色备忘失败。';
      setMemoError(message);
      return message;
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
                    data-agent-id={agent.id}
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

              {/* 6. 备忘（事实性偏好；独立契约，会注入每轮上下文） */}
              <div className="field">
                <label htmlFor="roster-memo-input">备忘（事实性偏好，会注入每轮上下文）</label>
                <textarea
                  id="roster-memo-input"
                  className="textarea"
                  placeholder="例如：任何网络写操作都必须显式授权。"
                  value={rosterMemo}
                  onChange={(e) => setRosterMemo(e.target.value)}
                />
                <div className="field-hint">
                  {memoError !== null ? (
                    <span className="text-danger">{memoError}</span>
                  ) : memoUpdatedAt !== null ? (
                    <span title={formatFullTimestamp(memoUpdatedAt)}>
                      最后修改：{formatRelativeTime(memoUpdatedAt)} · 保存后下一轮起生效
                    </span>
                  ) : (
                    <span>保存后下一轮起生效</span>
                  )}
                </div>
              </div>

              {/* 7. 信任档 radio 组（M3 C7-A；三档后果并排可比较） */}
              <div className="field">
                <label id="roster-trust-label">信任档位</label>
                <div className="trust-radios" role="radiogroup" aria-labelledby="roster-trust-label">
                  {TRUST_MODES.map((mode) => {
                    const spec = TRUST_MODE_SPECS[mode];
                    return (
                      <label
                        key={mode}
                        className={`trust-radio${rosterTrustMode === mode ? ' is-on' : ''}`}
                      >
                        <input
                          type="radio"
                          name="roster-trust"
                          value={mode}
                          checked={rosterTrustMode === mode}
                          onChange={() => setRosterTrustMode(mode)}
                        />
                        <span className="trust-radio__name">{spec.label}</span>
                        <span className="trust-radio__effect">{spec.effect}</span>
                        <span className="trust-radio__when">{spec.when}</span>
                      </label>
                    );
                  })}
                </div>
                <div className="field-hint">
                  只读不是角色档位：它由任务或子任务决定。越界（超出子任务允许路径）不会在这里被拦，
                  四个引擎都在回合结束后校验。
                </div>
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
