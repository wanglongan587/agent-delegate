import {
  ADAPTER_IDS,
  type AdapterId,
  type ReasoningEffort,
  type RoleExecutionTarget,
  type RolePermissionMode,
  type RosterAgent,
} from '@agent-delegate/contracts';
import { Check, Info, Shield, Terminal, Wrench } from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { Button, Drawer } from '../../shared/ui/index.js';

export interface QuickRoleDrawerProps {
  readonly open: boolean;
  readonly editingAgent?: RosterAgent | null;
  readonly onClose: () => void;
  readonly onSaved?: (agent: RosterAgent) => void;
}

interface QuickRoleTemplate {
  readonly key: string;
  readonly displayName: string;
  readonly monogram: string;
  readonly specialtySummary: string;
  readonly preferredAdapters: readonly AdapterId[];
  readonly preferredModelPattern: RegExp;
  readonly effort: ReasoningEffort;
  readonly permissionMode: RolePermissionMode;
}

const QUICK_ROLE_TEMPLATES: readonly QuickRoleTemplate[] = [
  {
    key: 'ar',
    displayName: '方案架构师',
    monogram: 'AR',
    specialtySummary: '高难度技术方案设计、架构边界梳理、接口契约设计与重构规划',
    preferredAdapters: ['codex', 'antigravity', 'opencode', 'claude-code'],
    preferredModelPattern: /gpt-6|gpt-5|astra|o3|claude-opus|gemini-4-neon|gemini-4-carbon/i,
    effort: 'xhigh',
    permissionMode: 'readonly_review',
  },
  {
    key: 'cr',
    displayName: '方案与代码审核员',
    monogram: 'CR',
    specialtySummary: '方案审核、代码审核、安全边界审计、竞态与回归风险复核',
    preferredAdapters: ['codex', 'antigravity', 'opencode', 'claude-code'],
    preferredModelPattern: /gpt-6|gpt-5|astra|o3|claude-opus|gemini-4-neon|gemini-4-carbon/i,
    effort: 'xhigh',
    permissionMode: 'readonly_review',
  },
  {
    key: 'fe',
    displayName: '前端页面开发',
    monogram: 'FE',
    specialtySummary: '页面布局、React 组件、CSS 样式、无障碍交互体验与前端状态联调',
    preferredAdapters: ['antigravity', 'opencode', 'pi', 'claude-code', 'codex'],
    preferredModelPattern: /antigravity|gemini.*(?:pro|neon|carbon)|claude-sonnet|minimax/i,
    effort: 'high',
    permissionMode: 'workspace_write',
  },
  {
    key: 'be',
    displayName: '核心功能开发',
    monogram: 'BE',
    specialtySummary: '后端服务、SQLite 迁移、API 接口、并发状态机与单测开发',
    preferredAdapters: ['claude-code', 'codex', 'opencode', 'pi'],
    preferredModelPattern: /claude-sonnet|gpt-5|qwen|glm/i,
    effort: 'high',
    permissionMode: 'workspace_write',
  },
  {
    key: 'qk',
    displayName: '轻量快修助手',
    monogram: 'QK',
    specialtySummary: '简单需求开发、小 Bug 快修、文案与配置微调（Pi Agent 高速直出）',
    preferredAdapters: ['pi', 'opencode', 'claude-code', 'codex'],
    preferredModelPattern: /deepseek.*flash|flash|mini|haiku|qwen|glm/i,
    effort: 'medium',
    permissionMode: 'workspace_write',
  },
];

function synthesizePersonaPrompt(input: {
  readonly displayName: string;
  readonly specialtySummary: string;
  readonly permissionMode: RolePermissionMode;
}): string {
  const scope = input.specialtySummary.trim() || input.displayName.trim();
  if (input.permissionMode === 'readonly_review') {
    return `你是「${input.displayName.trim()}」（强制只读角色）。适用范围：${scope}。请深入勘察代码与契约，严禁直接修改文件，输出结构化设计或按 Blocker / Major / Minor 分级的审查结论。`;
  }
  return `你是「${input.displayName.trim()}」（代码开发角色）。适用范围：${scope}。请精准完成任务范围内的代码修改并自检测试，避免改动无关模块。`;
}

function defaultEffortsForAdapter(adapterId: AdapterId): readonly ReasoningEffort[] {
  if (adapterId === 'antigravity') {
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  }
  return adapterId === 'codex' || adapterId === 'pi'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
}

export function QuickRoleDrawer({
  open,
  editingAgent = null,
  onClose,
  onSaved,
}: QuickRoleDrawerProps): ReactElement | null {
  const driversModels = useAppStore((s) => s.driversModels);
  const skills = useAppStore((s) => s.skills);
  const createRosterAgent = useAppStore((s) => s.createRosterAgent);
  const updateRosterAgent = useAppStore((s) => s.updateRosterAgent);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const [displayName, setDisplayName] = useState('');
  const [monogram, setMonogram] = useState('');
  const [whenToUse, setWhenToUse] = useState('');
  const [adapterId, setAdapterId] = useState<AdapterId>('pi');
  const [model, setModel] = useState('');
  const [customModel, setCustomModel] = useState(false);
  const [effort, setEffort] = useState<ReasoningEffort>('medium');
  const [permissionMode, setPermissionMode] = useState<RolePermissionMode>('workspace_write');
  const [executionTarget, setExecutionTarget] = useState<RoleExecutionTarget>('headless_cli');
  const [personaPrompt, setPersonaPrompt] = useState('');
  const [memoMarkdown, setMemoMarkdown] = useState('');
  const [memoTouched, setMemoTouched] = useState(false);
  const [selectedSkillIds, setSelectedSkillIds] = useState<readonly string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const engineByAdapter = useMemo(() => {
    const map = new Map<AdapterId, NonNullable<typeof driversModels>['engines'][number]>();
    if (Array.isArray(driversModels?.engines)) {
      for (const eng of driversModels.engines) {
        map.set(eng.adapterId, eng);
      }
    }
    return map;
  }, [driversModels]);

  const currentEngine = engineByAdapter.get(adapterId);
  const supportedEfforts: readonly ReasoningEffort[] = useMemo(() => {
    if (currentEngine && currentEngine.supportedEfforts.length > 0) {
      return currentEngine.supportedEfforts;
    }
    return defaultEffortsForAdapter(adapterId);
  }, [currentEngine, adapterId]);

  const groupedModelOptions = useMemo(() => {
    const groups = new Map<string, Array<{ readonly value: string; readonly label: string }>>();
    const seen = new Set<string>();
    const addOption = (groupName: string, value: string, label: string): void => {
      if (seen.has(value)) return;
      seen.add(value);
      const list = groups.get(groupName) ?? [];
      list.push({ value, label });
      groups.set(groupName, list);
    };

    const magpieMetaById = new Map(
      (driversModels?.magpieCatalog?.models ?? []).map((m) => [m.id, m]),
    );

    if (driversModels?.magpieCatalog?.detected) {
      for (const m of driversModels.magpieCatalog.models) {
        if (m.isRoutingGroup) {
          continue;
        }
        const candidate = adapterId === 'codex' ? m.id : `magpie/${m.id}`;
        const groupLabel =
          m.provider === 'chatgpt' || m.provider === 'codex'
            ? 'Magpie · ChatGPT / GPT 系列'
            : m.provider === 'antigravity'
              ? 'Magpie · Antigravity'
              : m.provider === 'claude'
                ? 'Magpie · Claude'
                : `Magpie · ${m.provider}`;
        addOption(groupLabel, candidate, `${m.displayName} (${candidate})`);
      }
    }

    for (const m of currentEngine?.models ?? []) {
      const stripped = m.startsWith('magpie/') ? m.slice('magpie/'.length) : m;
      const meta = magpieMetaById.get(stripped);
      const groupLabel = m.includes('group/')
        ? 'Magpie 路由组（不建议双重路由）'
        : meta !== undefined
          ? `Magpie · ${meta.provider}`
          : `${adapterDisplayName(adapterId)} 本机模型`;
      addOption(groupLabel, m, meta !== undefined ? `${meta.displayName} (${m})` : m);
    }

    const flatValues = [...seen];
    return {
      groups: [...groups.entries()],
      flatValues,
    };
  }, [currentEngine, driversModels, adapterId]);

  useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    setError(null);
    setMemoTouched(false);
    if (editingAgent !== null) {
      setDisplayName(editingAgent.displayName);
      setMonogram(editingAgent.monogram ?? '');
      setWhenToUse(editingAgent.specialtySummary);
      setAdapterId(editingAgent.adapterId);
      const m = editingAgent.model ?? '';
      setModel(m);
      setCustomModel(false);
      setEffort(editingAgent.reasoningEffort ?? 'medium');
      setPermissionMode(editingAgent.permissionMode ?? 'workspace_write');
      setExecutionTarget(editingAgent.executionTarget ?? 'headless_cli');
      setPersonaPrompt(editingAgent.personaPrompt);
      setMemoMarkdown('');
      setSelectedSkillIds([...editingAgent.skillIds]);
      void getSharedApiClient()
        .getAgentMemo(editingAgent.id)
        .then((res) => {
          if (!cancelled && typeof res?.memo?.contentMarkdown === 'string') {
            setMemoMarkdown(res.memo.contentMarkdown);
          }
        })
        .catch(() => {
          // Non-fatal: memo textarea stays editable even if memo fetch fails in offline/mock tests.
        });
    } else {
      setDisplayName('');
      setMonogram('');
      setWhenToUse('');
      const firstInstalled =
        (Array.isArray(driversModels?.engines)
          ? driversModels.engines.find((e) => e.installed && e.authStatus === 'authenticated')
          : undefined)?.adapterId ?? 'pi';
      setAdapterId(firstInstalled);
      setModel(engineByAdapter.get(firstInstalled)?.defaultModel ?? '');
      setCustomModel(false);
      setEffort(engineByAdapter.get(firstInstalled)?.defaultEffort ?? 'medium');
      setPermissionMode('workspace_write');
      setExecutionTarget('headless_cli');
      setPersonaPrompt('');
      setMemoMarkdown('');
      setSelectedSkillIds([]);
    }
    return () => {
      cancelled = true;
    };
  }, [open, editingAgent, driversModels, engineByAdapter]);

  const applyTemplate = (tpl: QuickRoleTemplate): void => {
    setDisplayName(tpl.displayName);
    setMonogram(tpl.monogram);
    setWhenToUse(tpl.specialtySummary);
    setPermissionMode(tpl.permissionMode);

    let chosenAdapter: AdapterId = tpl.preferredAdapters[0]!;
    for (const candidate of tpl.preferredAdapters) {
      const eng = engineByAdapter.get(candidate);
      if (eng !== undefined && eng.installed && eng.authStatus === 'authenticated') {
        chosenAdapter = candidate;
        break;
      }
    }
    setAdapterId(chosenAdapter);
    const eng = engineByAdapter.get(chosenAdapter);
    const concrete = (eng?.models ?? []).filter((m) => !m.includes('group/'));
    const matchedModel = concrete.find((m) => tpl.preferredModelPattern.test(m)) ?? concrete[0] ?? '';
    setModel(matchedModel);
    setCustomModel(false);
    const efforts =
      eng !== undefined && eng.supportedEfforts.length > 0
        ? eng.supportedEfforts
        : defaultEffortsForAdapter(chosenAdapter);
    setEffort(efforts.includes(tpl.effort) ? tpl.effort : (efforts[efforts.length - 1] ?? 'high'));
    setExecutionTarget('headless_cli');
  };

  const isDoubleRoutingModel = model.includes('group/');
  const antigravityDetected =
    Array.isArray(driversModels?.readonlyIntegrations) &&
    driversModels.readonlyIntegrations.some(
      (r) => r.source === 'antigravity' && r.detected,
    );

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const trimmedName = displayName.trim();
    if (trimmedName.length === 0) {
      setError('请填写角色名称。');
      return;
    }
    setSaving(true);
    setError(null);
    const resolvedPrompt =
      personaPrompt.trim().length > 0
        ? personaPrompt.trim()
        : synthesizePersonaPrompt({
            displayName: trimmedName,
            specialtySummary: whenToUse,
            permissionMode,
          });
    const cleanMono = monogram.trim().slice(0, 4).toUpperCase() || null;
    const cleanModel = model.trim().length > 0 ? model.trim() : null;
    const clampedEffort = supportedEfforts.includes(effort)
      ? effort
      : (supportedEfforts[supportedEfforts.length - 1] ?? 'medium');

    try {
      let saved: RosterAgent;
      if (editingAgent !== null) {
        saved = await updateRosterAgent(editingAgent.id, {
          displayName: trimmedName,
          monogram: cleanMono,
          specialtySummary: whenToUse.trim(),
          permissionMode,
          executionTarget,
          adapterId,
          model: cleanModel,
          reasoningEffort: clampedEffort,
          personaPrompt: resolvedPrompt,
          skillIds: [...selectedSkillIds],
          ...(memoTouched ? { memoMarkdown } : {}),
        });
        pushNotification('success', '角色已更新', `已更新角色「${saved.displayName}」。`);
      } else {
        saved = await createRosterAgent({
          displayName: trimmedName,
          monogram: cleanMono,
          canDelegate: false,
          specialtySummary: whenToUse.trim(),
          permissionMode,
          executionTarget,
          adapterId,
          model: cleanModel,
          reasoningEffort: clampedEffort,
          personaPrompt: resolvedPrompt,
          skillIds: [...selectedSkillIds],
          defaultTrustMode: permissionMode === 'readonly_review' ? 'strict' : 'sandbox_smart',
          ...(memoTouched && memoMarkdown.trim().length > 0 ? { memoMarkdown } : {}),
          enabled: true,
        });
        pushNotification('success', '已快速创建角色', `已将「${saved.displayName}」加入团队角色池。`);
      }
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存角色失败，请重试。');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={editingAgent !== null ? `快速编辑角色 · ${editingAgent.displayName}` : '快速新增专职角色'}
      subtitle="只需确认名称与适用任务、执行模型和权限边界；系统提示词将自动生成。"
      width={560}
      footer={
        <div className="flex-row">
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            type="submit"
            form="quick-role-form"
            variant="primary"
            loading={saving}
            disabled={saving || displayName.trim().length === 0}
          >
            <Check size={14} strokeWidth={1.6} />
            <span>{editingAgent !== null ? '保存角色' : '创建并加入角色池'}</span>
          </Button>
        </div>
      }
    >
      {editingAgent === null ? (
        <div className="quick-role-field">
          <label>一键套用常用角色模板</label>
          <div className="quick-role-templates">
            {QUICK_ROLE_TEMPLATES.map((tpl) => (
              <Button
                key={tpl.key}
                size="sm"
                variant="ghost"
                onClick={() => applyTemplate(tpl)}
              >
                <span className="mono">{tpl.monogram}</span>
                <span>{tpl.displayName}</span>
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      <form id="quick-role-form" className="quick-role-form" onSubmit={(e) => void handleSubmit(e)}>
        {error !== null ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}

        <div className="quick-role-field">
          <label htmlFor="quick-role-name">1. 角色名称与代号</label>
          <div className="routing-planner-row">
            <input
              id="quick-role-name"
              className="input"
              style={{ flex: '1 1 220px' }}
              placeholder="例如：前端页面开发 / 方案与代码审核员 / 轻量快修助手"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
            />
            <input
              id="quick-role-mono"
              className="input mono"
              style={{ width: 76 }}
              maxLength={4}
              aria-label="角色双字母代号"
              placeholder="FE"
              value={monogram}
              onChange={(e) => setMonogram(e.target.value.toUpperCase())}
            />
          </div>
        </div>

        <div className="quick-role-field">
          <label htmlFor="quick-role-when">适用任务范围（whenToUse）</label>
          <textarea
            id="quick-role-when"
            className="textarea"
            rows={2}
            placeholder="告诉主规划器和路由组：什么类型的任务应当派给这个角色？"
            value={whenToUse}
            onChange={(e) => setWhenToUse(e.target.value)}
          />
        </div>

        <div className="quick-role-field">
          <label htmlFor="quick-role-adapter">2. 执行引擎、具体模型与推理强度</label>
          <div className="routing-planner-row">
            <select
              id="quick-role-adapter"
              className="filter-select"
              value={adapterId}
              onChange={(e) => {
                const next = e.target.value as AdapterId;
                setAdapterId(next);
                const nextEng = engineByAdapter.get(next);
                setModel(nextEng?.defaultModel ?? '');
                setCustomModel(false);
                if (nextEng?.defaultEffort) {
                  setEffort(nextEng.defaultEffort);
                }
              }}
            >
              {ADAPTER_IDS.map((id) => (
                <option key={id} value={id}>
                  {adapterDisplayName(id)}
                </option>
              ))}
            </select>

            {customModel ? (
              <input
                aria-label="自定义模型 ID"
                className="input mono"
                style={{ flex: '1 1 200px' }}
                placeholder="输入具体模型 ID（例如 gpt-6.3-astra）"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            ) : (
              <select
                id="quick-role-model"
                aria-label="选择具体模型"
                className="filter-select"
                style={{ flex: '1 1 200px' }}
                value={
                  groupedModelOptions.flatValues.includes(model)
                    ? model
                    : model.length > 0
                      ? '__custom__'
                      : ''
                }
                onChange={(e) => {
                  if (e.target.value === '__custom__') {
                    setCustomModel(true);
                  } else {
                    setModel(e.target.value);
                  }
                }}
              >
                <option value="">跟随引擎默认模型</option>
                {groupedModelOptions.groups.map(([groupLabel, opts]) => (
                  <optgroup key={groupLabel} label={groupLabel}>
                    {opts.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
                <option value="__custom__">手动输入模型 ID…</option>
              </select>
            )}

            <select
              id="quick-role-effort"
              aria-label="推理强度"
              className="filter-select"
              value={supportedEfforts.includes(effort) ? effort : (supportedEfforts[0] ?? 'medium')}
              onChange={(e) => setEffort(e.target.value as ReasoningEffort)}
            >
              {supportedEfforts.map((ef) => (
                <option key={ef} value={ef}>
                  {ef}
                </option>
              ))}
            </select>
          </div>
          {isDoubleRoutingModel ? (
            <div className="routing-hint-bar">
              <Info size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>
                当前选择了 Magpie 路由组（{model}）；建议为专职角色绑定具体底层模型，由 Agent-Delegate 任务路由组统一派工，避免双重路由叠加。
              </span>
            </div>
          ) : null}
        </div>

        <div className="quick-role-field">
          <label>3. 权限边界</label>
          <div className="quick-role-perm-grid" role="radiogroup" aria-label="权限模式">
            <button
              type="button"
              role="radio"
              aria-checked={permissionMode === 'readonly_review'}
              className={`quick-role-perm-card${permissionMode === 'readonly_review' ? ' is-selected' : ''}`}
              onClick={() => setPermissionMode('readonly_review')}
            >
              <span className="flex-row">
                <Shield size={14} strokeWidth={1.6} aria-hidden="true" />
                <span className="quick-role-perm-card__title">只读设计 / 审核</span>
              </span>
              <span className="quick-role-perm-card__desc">
                强制只读沙箱，严禁写入文件；适合方案设计、方案审核与代码审核。
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={permissionMode === 'workspace_write'}
              className={`quick-role-perm-card${permissionMode === 'workspace_write' ? ' is-selected' : ''}`}
              onClick={() => setPermissionMode('workspace_write')}
            >
              <span className="flex-row">
                <Wrench size={14} strokeWidth={1.6} aria-hidden="true" />
                <span className="quick-role-perm-card__title">代码读写开发</span>
              </span>
              <span className="quick-role-perm-card__desc">
                可在工作区或隔离工作树中修改文件并运行验证命令。
              </span>
            </button>
          </div>
        </div>

        <div className="quick-role-field">
          <label htmlFor="quick-role-target">执行通道（Antigravity 双模）</label>
          <div className="routing-planner-row">
            <Terminal size={14} strokeWidth={1.5} aria-hidden="true" />
            <select
              id="quick-role-target"
              className="filter-select"
              style={{ flex: 1 }}
              value={executionTarget}
              onChange={(e) => setExecutionTarget(e.target.value as RoleExecutionTarget)}
            >
              <option value="headless_cli">
                无头 CLI 模型执行（支持并发 Worktree 与流内实时轨迹）
              </option>
              <option value="antigravity_ide">
                唤起本机 Antigravity IDE 伴生窗口移交
                {antigravityDetected ? '（已检测到本机 IDE）' : '（未检测到时自动回退无头 CLI）'}
              </option>
            </select>
          </div>
        </div>

        <details className="quick-role-advanced">
          <summary>高级人设、技能与备忘（留空则按前三项自动合成）</summary>
          <div className="quick-role-advanced__body">
            <div className="quick-role-field">
              <label htmlFor="quick-role-prompt">系统人设提示词（可选）</label>
              <textarea
                id="quick-role-prompt"
                className="textarea"
                rows={3}
                placeholder="留空时自动根据角色名称、适用任务范围与权限边界生成精简高质量人设。"
                value={personaPrompt}
                onChange={(e) => setPersonaPrompt(e.target.value)}
              />
            </div>

            {skills.length > 0 ? (
              <div className="quick-role-field">
                <label>绑定技能（可选）</label>
                <div className="routing-chip-wrap">
                  {skills.map((sk) => {
                    const active = selectedSkillIds.includes(sk.id);
                    return (
                      <Button
                        key={sk.id}
                        size="sm"
                        variant={active ? 'primary' : 'ghost'}
                        onClick={() => {
                          setSelectedSkillIds((prev) =>
                            prev.includes(sk.id)
                              ? prev.filter((id) => id !== sk.id)
                              : [...prev, sk.id],
                          );
                        }}
                      >
                        <span>{sk.name}</span>
                      </Button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="quick-role-field">
              <label htmlFor="quick-role-memo">角色备忘 Markdown（原子保存，可选）</label>
              <textarea
                id="quick-role-memo"
                className="textarea mono"
                rows={2}
                placeholder="该角色的长期记忆或检查清单（与角色配置在同一次请求内原子落盘）。"
                value={memoMarkdown}
                onChange={(e) => {
                  setMemoMarkdown(e.target.value);
                  setMemoTouched(true);
                }}
              />
            </div>
          </div>
        </details>
      </form>
    </Drawer>
  );
}
