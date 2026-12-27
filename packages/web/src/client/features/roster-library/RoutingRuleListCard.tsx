import {
  REASONING_EFFORTS,
  type ReasoningEffort,
  type RosterAgent,
  type RoutingConditionChip,
  type RoutingExecutionMode,
  TASK_CATEGORIES,
  TASK_DIFFICULTIES,
  type TaskCategory,
  type TaskDifficulty,
  type TaskRoutingRule,
} from '@agent-delegate/contracts';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { Button } from '../../shared/ui/index.js';
import {
  CATEGORY_LABELS,
  DIFFICULTY_LABELS,
  EXECUTION_MODE_LABELS,
  formatConditionChip,
  mergeRuleConditionChip,
} from './routing-group-helpers.js';

interface RoutingRuleListCardProps {
  readonly draftRules: readonly TaskRoutingRule[];
  readonly highlightedRuleId: string | null;
  readonly rosterAgents: readonly RosterAgent[];
  readonly agentById: ReadonlyMap<string, RosterAgent>;
  readonly readOnlyReviewers: readonly RosterAgent[];
  readonly onAddRule: () => void;
  readonly onMoveRule: (index: number, delta: -1 | 1) => void;
  readonly onRemoveRule: (ruleId: string) => void;
  readonly onUpdateRule: (ruleId: string, updater: (r: TaskRoutingRule) => TaskRoutingRule) => void;
  readonly onSelectRule?: (ruleId: string) => void;
}

export function RoutingRuleListCard({
  draftRules,
  highlightedRuleId,
  rosterAgents,
  agentById,
  readOnlyReviewers,
  onAddRule,
  onMoveRule,
  onRemoveRule,
  onUpdateRule,
  onSelectRule,
}: RoutingRuleListCardProps): ReactElement {
  const [addingCondRuleId, setAddingCondRuleId] = useState<string | null>(null);
  const [newCondKind, setNewCondKind] = useState<RoutingConditionChip['kind']>('category');
  const [newCondDifficulty, setNewCondDifficulty] = useState<TaskDifficulty>('hard');
  const [newCondCategory, setNewCondCategory] = useState<TaskCategory>('frontend');
  const [newCondText, setNewCondText] = useState('');
  const [newCondTokens, setNewCondTokens] = useState('80000');

  const handleConfirmAddCondition = (ruleId: string): void => {
    let chip: RoutingConditionChip | null = null;
    if (newCondKind === 'difficulty') {
      chip = { kind: 'difficulty', values: [newCondDifficulty] };
    } else if (newCondKind === 'category') {
      chip = { kind: 'category', values: [newCondCategory] };
    } else if (newCondKind === 'intent') {
      const desc = newCondText.trim();
      if (desc.length === 0) return;
      chip = { kind: 'intent', description: desc };
    } else if (newCondKind === 'path_glob') {
      const globs = newCondText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (globs.length === 0) return;
      chip = { kind: 'path_glob', globs };
    } else if (newCondKind === 'keyword_or_slash') {
      const patterns = newCondText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (patterns.length === 0) return;
      chip = { kind: 'keyword_or_slash', patterns };
    } else if (newCondKind === 'token_min') {
      const parsed = Number.parseInt(newCondTokens, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) return;
      chip = { kind: 'token_min', minTokens: parsed };
    } else if (newCondKind === 'has_image') {
      chip = { kind: 'has_image', value: true };
    } else if (newCondKind === 'subtask_origin') {
      chip = { kind: 'subtask_origin', value: true };
    } else if (newCondKind === 'cross_domain') {
      chip = { kind: 'cross_domain', value: true };
    }
    if (chip === null) return;
    onUpdateRule(ruleId, (r) => mergeRuleConditionChip(r, chip));
    setAddingCondRuleId(null);
    setNewCondText('');
  };

  return (
    <div className="routing-card">
      <div className="routing-card__head">
        <div>
          <h3 className="routing-card__title">
            派工规则（从上往下优先匹配 · First-Match-Wins）
          </h3>
          <p className="routing-card__sub">
            同一规则左侧多个条件需同时满足；右侧按顺序配置首选角色与限流备选链，并可挂载完工后独立代码审核。
          </p>
        </div>
        <Button size="sm" variant="secondary" data-act="routing-add-rule" onClick={onAddRule}>
          <Plus size={14} strokeWidth={1.6} />
          <span>新增规则</span>
        </Button>
      </div>

      {draftRules.length === 0 ? (
        <div className="routing-hint-bar">
          <span>
            这里会出现你的动态派工规则。点击「智能修改」用自然语言描述规则，或点击「新增规则」手动组合条件积木。
          </span>
        </div>
      ) : (
        <div className="routing-rule-list" role="list" aria-label="有序派工规则列表">
          {draftRules.map((rule, index) => {
            const isHighlighted = highlightedRuleId === rule.id;
            const isAddingCond = addingCondRuleId === rule.id;
            const availableTargetsToAdd = rosterAgents.filter(
              (a) => a.enabled && !rule.targetRoleIds.includes(a.id),
            );

            return (
              <article
                key={rule.id}
                role="listitem"
                data-rule-id={rule.id}
                className={`routing-rule-row${isHighlighted ? ' is-highlighted' : ''}${!rule.enabled ? ' is-disabled' : ''}${onSelectRule ? ' is-previewable' : ''}`}
                onClick={(ev) => {
                  if (!onSelectRule) return;
                  if ((ev.target as HTMLElement).closest('button, input, select, textarea, a')) return;
                  onSelectRule(rule.id);
                }}
              >
                <div className="routing-rule-row__head">
                  <div className="routing-rule-row__title-wrap">
                    <span className="routing-rule-index">{index + 1}</span>
                    <input
                      type="checkbox"
                      aria-label={`启用规则 ${rule.name}`}
                      checked={rule.enabled}
                      onChange={() => onUpdateRule(rule.id, (r) => ({ ...r, enabled: !r.enabled }))}
                    />
                    <input
                      className="input routing-rule-name-input"
                      aria-label={`规则 #${index + 1} 名称`}
                      value={rule.name}
                      onChange={(e) =>
                        onUpdateRule(rule.id, (r) => ({ ...r, name: e.target.value }))
                      }
                    />
                  </div>
                  <div className="routing-rule-row__controls">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`上移规则 ${rule.name}`}
                      disabled={index === 0}
                      onClick={() => onMoveRule(index, -1)}
                    >
                      <ArrowUp size={13} strokeWidth={1.6} />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`下移规则 ${rule.name}`}
                      disabled={index === draftRules.length - 1}
                      onClick={() => onMoveRule(index, 1)}
                    >
                      <ArrowDown size={13} strokeWidth={1.6} />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`删除规则 ${rule.name}`}
                      onClick={() => onRemoveRule(rule.id)}
                    >
                      <Trash2 size={13} strokeWidth={1.5} />
                    </Button>
                  </div>
                </div>

                <div className="routing-rule-columns">
                  <div className="routing-rule-pane">
                    <span className="routing-rule-pane__label">触发条件（全部满足）</span>
                    <div className="routing-chip-wrap">
                      {rule.conditions.map((chip, cIdx) => (
                        <span key={`${rule.id}-c-${cIdx}`} className="routing-chip">
                          <span>{formatConditionChip(chip)}</span>
                          {rule.conditions.length > 1 ? (
                            <button
                              type="button"
                              className="routing-chip__remove"
                              aria-label="移除该条件"
                              onClick={() =>
                                onUpdateRule(rule.id, (r) => ({
                                  ...r,
                                  conditions: r.conditions.filter((_, i) => i !== cIdx),
                                }))
                              }
                            >
                              <X size={12} strokeWidth={1.8} />
                            </button>
                          ) : null}
                        </span>
                      ))}
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label="添加触发条件"
                        onClick={() => setAddingCondRuleId(isAddingCond ? null : rule.id)}
                      >
                        <Plus size={13} strokeWidth={1.6} />
                        <span>条件</span>
                      </Button>
                    </div>

                    {isAddingCond ? (
                      <div className="routing-condition-adder">
                        <select
                          aria-label="条件类型"
                          className="routing-inline-select"
                          value={newCondKind}
                          onChange={(e) =>
                            setNewCondKind(e.target.value as RoutingConditionChip['kind'])
                          }
                        >
                          <option value="difficulty">任务难度</option>
                          <option value="category">任务类型</option>
                          <option value="intent">自然语言意图</option>
                          <option value="path_glob">文件路径 Glob</option>
                          <option value="keyword_or_slash">关键词 / 斜杠命令</option>
                          <option value="token_min">最小 Token 数</option>
                          <option value="has_image">包含图片附件</option>
                          <option value="cross_domain">跨模块多步骤</option>
                          <option value="subtask_origin">子代理发出</option>
                        </select>

                        {newCondKind === 'difficulty' ? (
                          <select
                            aria-label="选择难度"
                            className="routing-inline-select"
                            value={newCondDifficulty}
                            onChange={(e) => setNewCondDifficulty(e.target.value as TaskDifficulty)}
                          >
                            {TASK_DIFFICULTIES.map((d) => (
                              <option key={d} value={d}>
                                {DIFFICULTY_LABELS[d]}
                              </option>
                            ))}
                          </select>
                        ) : null}

                        {newCondKind === 'category' ? (
                          <select
                            aria-label="选择任务类型"
                            className="routing-inline-select"
                            value={newCondCategory}
                            onChange={(e) => setNewCondCategory(e.target.value as TaskCategory)}
                          >
                            {TASK_CATEGORIES.map((c) => (
                              <option key={c} value={c}>
                                {CATEGORY_LABELS[c]}
                              </option>
                            ))}
                          </select>
                        ) : null}

                        {newCondKind === 'intent' ||
                        newCondKind === 'path_glob' ||
                        newCondKind === 'keyword_or_slash' ? (
                          <input
                            className="input"
                            style={{ flex: '1 1 160px' }}
                            placeholder={
                              newCondKind === 'intent'
                                ? '例如：页面样式重设计、交互动效优化'
                                : newCondKind === 'path_glob'
                                  ? '例如：packages/web/**/*.tsx'
                                  : '例如：/review, 竞态, 死锁'
                            }
                            value={newCondText}
                            onChange={(e) => setNewCondText(e.target.value)}
                          />
                        ) : null}

                        {newCondKind === 'token_min' ? (
                          <input
                            type="number"
                            className="input mono"
                            style={{ width: 110 }}
                            min={100}
                            value={newCondTokens}
                            onChange={(e) => setNewCondTokens(e.target.value)}
                          />
                        ) : null}

                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => handleConfirmAddCondition(rule.id)}
                        >
                          <Check size={13} strokeWidth={1.6} />
                          <span>添加</span>
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  <div className="routing-rule-arrow" aria-hidden="true">
                    <ArrowRight size={15} strokeWidth={1.6} />
                  </div>

                  <div className="routing-rule-pane">
                    <span className="routing-rule-pane__label">
                      目标角色主备链（首位优先，限流或不可用时顺延）
                    </span>
                    <div className="routing-chip-wrap">
                      {rule.targetRoleIds.map((roleId, tIdx) => {
                        const targetAgent = agentById.get(roleId);
                        const statusSuffix =
                          targetAgent === undefined
                            ? ' · 已删除'
                            : !targetAgent.enabled
                              ? ' · 已停用'
                              : '';
                        const label = targetAgent
                          ? `${targetAgent.monogram ? `${targetAgent.monogram} ` : ''}${targetAgent.displayName} · ${adapterDisplayName(targetAgent.adapterId)}${targetAgent.model ? ` (${targetAgent.model})` : ''}${statusSuffix}`
                          : `${roleId}${statusSuffix}`;
                        return (
                          <span
                            key={`${rule.id}-t-${roleId}`}
                            className="routing-chip routing-chip--target"
                          >
                            <span>{tIdx === 0 ? label : `备选: ${label}`}</span>
                            {rule.targetRoleIds.length > 1 ? (
                              <button
                                type="button"
                                className="routing-chip__remove"
                                aria-label={`移除目标角色 ${label}`}
                                onClick={() =>
                                  onUpdateRule(rule.id, (r) => ({
                                    ...r,
                                    targetRoleIds: r.targetRoleIds.filter((id) => id !== roleId),
                                  }))
                                }
                              >
                                <X size={12} strokeWidth={1.8} />
                              </button>
                            ) : null}
                          </span>
                        );
                      })}

                      {availableTargetsToAdd.length > 0 ? (
                        <select
                          aria-label="添加备选目标角色"
                          className="routing-inline-select"
                          value=""
                          onChange={(e) => {
                            const nextId = e.target.value;
                            if (nextId) {
                              onUpdateRule(rule.id, (r) => ({
                                ...r,
                                targetRoleIds: [...r.targetRoleIds, nextId],
                              }));
                            }
                          }}
                        >
                          <option value="">+ 添加备选角色</option>
                          {availableTargetsToAdd.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.monogram ? `${a.monogram} ` : ''}
                              {a.displayName} ({adapterDisplayName(a.adapterId)})
                            </option>
                          ))}
                        </select>
                      ) : null}
                    </div>

                    <div className="routing-rule-overrides">
                      <select
                        aria-label="执行方式"
                        className="routing-inline-select"
                        value={rule.executionMode}
                        onChange={(e) =>
                          onUpdateRule(rule.id, (r) => ({
                            ...r,
                            executionMode: e.target.value as RoutingExecutionMode,
                          }))
                        }
                      >
                        {(Object.keys(EXECUTION_MODE_LABELS) as RoutingExecutionMode[]).map(
                          (mode) => (
                            <option key={mode} value={mode}>
                              {EXECUTION_MODE_LABELS[mode]}
                            </option>
                          ),
                        )}
                      </select>

                      <select
                        aria-label="推理强度覆写"
                        className="routing-inline-select"
                        value={rule.effortOverride ?? ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          onUpdateRule(rule.id, (r) => ({
                            ...r,
                            effortOverride: val.length > 0 ? (val as ReasoningEffort) : null,
                          }));
                        }}
                      >
                        <option value="">跟随角色推理强度</option>
                        {REASONING_EFFORTS.map((ef) => (
                          <option key={ef} value={ef}>
                            {ef} 推理强度
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label="完工后独立代码审核"
                        className="routing-inline-select"
                        value={rule.verifyReviewerRoleId ?? ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          onUpdateRule(rule.id, (r) => ({
                            ...r,
                            verifyReviewerRoleId: val.length > 0 ? val : null,
                          }));
                        }}
                      >
                        <option value="">免独立审核直出</option>
                        {readOnlyReviewers.map((rev) => (
                          <option key={rev.id} value={rev.id}>
                            完工后交由 {rev.monogram ? `${rev.monogram} ` : ''}
                            {rev.displayName} 独立复核
                          </option>
                        ))}
                      </select>

                      {rule.verifyReviewerRoleId !== null ? (
                        <span className="routing-chip routing-chip--verify">
                          <ShieldCheck size={13} strokeWidth={1.6} aria-hidden="true" />
                          <span>
                            独立审核：
                            {agentById.get(rule.verifyReviewerRoleId)?.displayName ??
                              rule.verifyReviewerRoleId}
                          </span>
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
