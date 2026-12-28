import type { RosterAgent } from '@agent-delegate/contracts';
import { ArrowDown, ArrowUp, Pencil, Plus, X } from 'lucide-react';
import type { ReactElement } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { Button } from '../../shared/ui/index.js';

interface RoutingMetaAndPoolCardsProps {
  readonly draftName: string;
  readonly onChangeName: (name: string) => void;
  readonly draftNote: string;
  readonly onChangeNote: (note: string) => void;
  readonly draftMainPlannerId: string;
  readonly onChangeMainPlanner: (id: string) => void;
  readonly draftFallbackPlanners: readonly string[];
  readonly onAddFallbackPlanner: (id: string) => void;
  readonly onRemoveFallbackPlanner: (id: string) => void;
  readonly plannerEligibleAgents: readonly RosterAgent[];
  readonly agentById: ReadonlyMap<string, RosterAgent>;
  readonly orderedPoolAgents: readonly RosterAgent[];
  readonly onQuickAddRole: () => void;
  readonly onEditRole: (agent: RosterAgent) => void;
  readonly onToggleAgentEnabled: (agent: RosterAgent) => void;
  readonly onMovePool: (index: number, delta: -1 | 1) => void;
}

export function RoutingMetaAndPoolCards({
  draftName,
  onChangeName,
  draftNote,
  onChangeNote,
  draftMainPlannerId,
  onChangeMainPlanner,
  draftFallbackPlanners,
  onAddFallbackPlanner,
  onRemoveFallbackPlanner,
  plannerEligibleAgents,
  agentById,
  orderedPoolAgents,
  onQuickAddRole,
  onEditRole,
  onToggleAgentEnabled,
  onMovePool,
}: RoutingMetaAndPoolCardsProps): ReactElement {
  return (
    <>
      <div className="routing-card">
        <div className="routing-meta-grid">
          <label className="routing-meta-label" htmlFor="routing-group-name">
            路由组名称
          </label>
          <input
            id="routing-group-name"
            className="input"
            value={draftName}
            onChange={(e) => onChangeName(e.target.value)}
          />

          <label className="routing-meta-label" htmlFor="routing-group-note">
            策略摘要
          </label>
          <input
            id="routing-group-note"
            className="input"
            placeholder="例如：高难设计/审核(GPT) · 前端页面(Antigravity) · 简单任务(Pi 普通模型)"
            value={draftNote}
            onChange={(e) => onChangeNote(e.target.value)}
          />

          <label className="routing-meta-label" htmlFor="routing-main-planner">
            主规划器
          </label>
          <div className="routing-planner-row">
            <select
              id="routing-main-planner"
              className="filter-select"
              style={{ flex: '1 1 260px' }}
              value={draftMainPlannerId}
              onChange={(e) => onChangeMainPlanner(e.target.value)}
            >
              {draftMainPlannerId &&
              !plannerEligibleAgents.some((a) => a.id === draftMainPlannerId) ? (
                <option value={draftMainPlannerId}>
                  {draftMainPlannerId}（角色已删除或不支持主规划器，请重新指定）
                </option>
              ) : null}
              {plannerEligibleAgents.length === 0 ? (
                <option value={draftMainPlannerId}>
                  请先创建支持 Planner MCP 的主规划器（Codex / Claude / OpenCode）
                </option>
              ) : (
                plannerEligibleAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.monogram ? `${a.monogram} ` : ''}
                    {a.displayName} · {adapterDisplayName(a.adapterId)}
                    {a.model ? ` · ${a.model}` : ''}
                    {a.reasoningEffort ? ` · ${a.reasoningEffort}` : ''}
                    {!a.enabled ? '（已停用）' : ''}
                  </option>
                ))
              )}
            </select>
            <span className="routing-card__sub">
              跨模块复杂任务唤醒主规划器（编排态强制只读，仅查代码与拆解派工，不直接改业务文件）。
            </span>
          </div>

          <label className="routing-meta-label" htmlFor="routing-fallback-planner">
            备选规划器
          </label>
          <div className="routing-chip-wrap">
            {draftFallbackPlanners.map((fid) => {
              const fb = agentById.get(fid);
              const fbLabel = fb
                ? `${fb.monogram ? `${fb.monogram} ` : ''}${fb.displayName} (${adapterDisplayName(fb.adapterId)})${!fb.enabled ? ' · 已停用' : ''}`
                : `${fid} (已删除)`;
              return (
                <span key={fid} className="routing-chip">
                  <span>{fbLabel}</span>
                  <button
                    type="button"
                    className="routing-chip__remove"
                    aria-label={`移除备选规划器 ${fbLabel}`}
                    onClick={() => onRemoveFallbackPlanner(fid)}
                  >
                    <X size={12} strokeWidth={1.8} />
                  </button>
                </span>
              );
            })}
            <select
              id="routing-fallback-planner"
              aria-label="添加备选主规划器"
              className="routing-inline-select"
              value=""
              onChange={(e) => {
                if (e.target.value) {
                  onAddFallbackPlanner(e.target.value);
                }
              }}
            >
              <option value="">+ 添加限流备选规划器</option>
              {plannerEligibleAgents
                .filter(
                  (a) =>
                    a.enabled &&
                    a.id !== draftMainPlannerId &&
                    !draftFallbackPlanners.includes(a.id),
                )
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.monogram ? `${a.monogram} ` : ''}
                    {a.displayName} ({adapterDisplayName(a.adapterId)})
                  </option>
                ))}
            </select>
          </div>
        </div>
      </div>

      <div className="routing-card">
        <div className="routing-card__head">
          <div>
            <h3 className="routing-card__title">团队角色池（未命中专项规则时按顺序兜底）</h3>
            <p className="routing-card__sub">
              每个专职角色绑定具体底层模型与权限边界；点击编辑即可随时切换模型、推理强度或
              Antigravity 伴生模式。
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            data-act="routing-quick-add-role"
            onClick={onQuickAddRole}
          >
            <Plus size={14} strokeWidth={1.6} />
            <span>快速新增角色</span>
          </Button>
        </div>

        {orderedPoolAgents.length === 0 ? (
          <div className="routing-hint-bar">
            <span>
              这里会列出你的专职执行角色池。点击右上角「快速新增角色」或「一键推荐团队」即可立即创建。
            </span>
          </div>
        ) : (
          <div className="routing-pool-list" role="list" aria-label="团队专职角色池">
            {orderedPoolAgents.map((agent, index) => {
              const isReadOnly = (agent.permissionMode ?? 'workspace_write') === 'readonly_review';
              const isAgyIde = agent.executionTarget === 'antigravity_ide';
              return (
                <div
                  key={agent.id}
                  role="listitem"
                  className={`routing-pool-row${!agent.enabled ? ' is-disabled' : ''}`}
                >
                  <div className="routing-pool-row__left">
                    <input
                      type="checkbox"
                      aria-label={`启用角色 ${agent.displayName}`}
                      checked={agent.enabled}
                      onChange={() => onToggleAgentEnabled(agent)}
                    />
                    <span className="routing-pool-order">{index + 1}</span>
                    <span className="desk-mono-badge" aria-hidden="true">
                      {(agent.monogram ?? agent.displayName.slice(0, 2)).toUpperCase()}
                    </span>
                    <div className="routing-pool-info">
                      <span className="routing-pool-name">{agent.displayName}</span>
                      <span className="routing-pool-meta">
                        {adapterDisplayName(agent.adapterId)}
                        {agent.model ? ` · ${agent.model}` : ''}
                        {agent.reasoningEffort ? ` · ${agent.reasoningEffort}` : ''}
                      </span>
                    </div>
                  </div>
                  <div className="routing-pool-row__right">
                    <span className="routing-chip routing-chip--readonly">
                      {isReadOnly ? '只读设计/审核' : '代码读写'}
                    </span>
                    {isAgyIde ? <span className="routing-chip">IDE 伴生</span> : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`上移 ${agent.displayName}`}
                      disabled={index === 0}
                      onClick={() => onMovePool(index, -1)}
                    >
                      <ArrowUp size={13} strokeWidth={1.6} />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`下移 ${agent.displayName}`}
                      disabled={index === orderedPoolAgents.length - 1}
                      onClick={() => onMovePool(index, 1)}
                    >
                      <ArrowDown size={13} strokeWidth={1.6} />
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onEditRole(agent)}>
                      <Pencil size={13} strokeWidth={1.5} />
                      <span>编辑</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
