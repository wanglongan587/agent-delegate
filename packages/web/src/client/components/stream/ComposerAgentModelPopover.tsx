import type {
  AdapterId,
  Channel,
  DriversModelsResponse,
  ModelProbeEngineEntry,
  ReasoningEffort,
  RosterAgent,
  TrustMode,
  UpdateChannelRequest,
  Workspace,
} from '@agent-delegate/shared';
import { ArrowRight, Check, GitBranch, Plus, Search, SlidersHorizontal, Sparkles } from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { shortModelLabel } from '../../lib/composer-parser.js';
import {
  adapterDisplayName,
  defaultModelForEngine,
  engineAvailabilityDetail,
  engineAvailabilityLabel,
  getEngineAvailability,
} from '../../lib/engine-availability.js';
import { EngineBrandIcon } from '../ui/index.js';

export function effortDisplayLabel(effort: ReasoningEffort | null | undefined): string {
  switch (effort) {
    case 'low':
      return '低';
    case 'medium':
      return '中';
    case 'high':
      return '高';
    case 'xhigh':
      return '极高';
    case 'max':
      return '最高';
    case 'ultra':
      return '极限';
    default:
      return '';
  }
}

export function trustModeDisplayLabel(mode: TrustMode): string {
  switch (mode) {
    case 'strict':
      return '严格';
    case 'sandbox_smart':
      return '工作区内放行';
    case 'full_trust':
      return '完全信任';
  }
}

function shortEngineTabLabel(adapterId: AdapterId): string {
  switch (adapterId) {
    case 'claude-code':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'opencode':
      return 'OpenCode';
    case 'pi':
      return 'Pi';
  }
}

function splitModelDisplay(modelId: string): {
  readonly short: string;
  readonly provider: string | null;
} {
  const slashIdx = modelId.indexOf('/');
  if (slashIdx > 0 && slashIdx < modelId.length - 1) {
    return {
      short: shortModelLabel(modelId) ?? modelId,
      provider: modelId.slice(0, slashIdx),
    };
  }
  return {
    short: shortModelLabel(modelId) ?? modelId,
    provider: null,
  };
}

function roleMonogram(agent: RosterAgent): string {
  const custom = agent.monogram?.trim();
  if (custom && custom.length > 0) {
    return custom;
  }
  return agent.displayName.trim().slice(0, 2).toUpperCase();
}

export interface ComposerAgentModelPopoverProps {
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly side: 'top' | 'bottom';
  readonly align: 'start' | 'end';
  readonly style: CSSProperties;
  readonly channel: Channel;
  readonly workspace: Workspace | null;
  readonly contextKindPrefix: string;
  readonly resolvedBranchLabel: string;
  readonly isHeadError: boolean;
  readonly headDetail: string;
  readonly boundaryChipLabel: string;
  readonly effectiveTrustMode: TrustMode;
  readonly activeRole: RosterAgent | undefined;
  readonly enabledAgents: readonly RosterAgent[];
  readonly activeAdapterId: AdapterId | null;
  readonly activeEngineProbe: ModelProbeEngineEntry | undefined;
  readonly driversModels: DriversModelsResponse | null;
  readonly availableModels: readonly string[];
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly effectiveEffort: ReasoningEffort | null;
  readonly summaryEngineLabel: string;
  readonly configurationSaving: boolean;
  readonly configurationError: string | null;
  readonly onUpdateConfiguration: (
    patch: UpdateChannelRequest,
    options?: { readonly closeAfter?: boolean },
  ) => Promise<boolean>;
  readonly onOpenRosterSettings: () => void;
  readonly routingGroupPersisted?: boolean;
  readonly isAutoRoutingActive?: boolean;
  readonly routingGroupName?: string;
  readonly routingMainPlanner?: RosterAgent | undefined;
  readonly routingGroupRulesEnabledCount?: number;
  readonly onOpenRoutingStudio?: () => void;
  readonly onOpenQuickRoleDrawer?: () => void;
}

export function ComposerAgentModelPopover({
  menuRef,
  side,
  align,
  style,
  channel,
  workspace,
  contextKindPrefix,
  resolvedBranchLabel,
  isHeadError,
  headDetail,
  boundaryChipLabel,
  effectiveTrustMode,
  activeRole,
  enabledAgents,
  activeAdapterId,
  activeEngineProbe,
  driversModels,
  availableModels,
  supportedEfforts,
  effectiveEffort,
  summaryEngineLabel,
  configurationSaving,
  configurationError,
  onUpdateConfiguration,
  onOpenRosterSettings,
  routingGroupPersisted = false,
  isAutoRoutingActive = false,
  routingGroupName,
  routingMainPlanner,
  routingGroupRulesEnabledCount = 0,
  onOpenRoutingStudio,
  onOpenQuickRoleDrawer,
}: ComposerAgentModelPopoverProps): ReactElement {
  const [modelQuery, setModelQuery] = useState('');

  useEffect(() => {
    setModelQuery('');
  }, [activeAdapterId, channel.id]);

  const trimmedQuery = modelQuery.trim();
  const engineDefaultModel = defaultModelForEngine(activeEngineProbe);
  const showModelSearch = availableModels.length >= 6 || modelQuery.length > 0;
  const isAdapterOverridden =
    activeRole !== undefined &&
    activeAdapterId !== null &&
    activeAdapterId !== activeRole.adapterId;

  const filteredModels = useMemo(() => {
    if (trimmedQuery.length === 0) {
      return availableModels;
    }
    const q = trimmedQuery.toLowerCase();
    return availableModels.filter((m) => m.toLowerCase().includes(q));
  }, [availableModels, trimmedQuery]);

  const canApplyCustomModel =
    trimmedQuery.length > 0 &&
    !availableModels.includes(trimmedQuery) &&
    activeEngineProbe?.supportsManualModel !== false;

  const defaultDisplayModel = engineDefaultModel ?? activeRole?.model ?? '引擎默认';

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const target = event.target as HTMLElement | null;
    const isInputFocused =
      target !== null &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    if (isInputFocused) {
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      return;
    }
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
    );
    if (items.length === 0) {
      return;
    }
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : current < 0
            ? 0
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
    items[next]?.focus();
  }

  return (
    <div
      ref={menuRef}
      className="mention-popover composer-role-menu composer-picker-popover"
      role="menu"
      aria-label="选择智能体与本会话模型"
      data-side={side}
      data-align={align}
      style={style}
      onKeyDown={handleMenuKeyDown}
    >
      {/* Zone 1: Compact Role Chips (with Auto-Routing Mode when a routing group is persisted) */}
      <section className="composer-picker-section" aria-label="智能体角色">
        <div className="composer-picker-section__head">
          <span className="pop-section-title">
            {routingGroupPersisted ? '派工模式与直连角色' : '智能体角色'}
          </span>
          <button
            type="button"
            role="menuitem"
            className="composer-picker-manage-link"
            onClick={onOpenRosterSettings}
          >
            <span>前往角色工坊</span>
            <ArrowRight size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
        {routingGroupPersisted ? (
          <div className="composer-role-chips" role="group" aria-label="派工模式">
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isAutoRoutingActive}
              className={`pop-item composer-role-chip${isAutoRoutingActive ? ' is-selected' : ''}`}
              disabled={configurationSaving}
              title={`按 ${routingGroupRulesEnabledCount} 条规则自动分发（跨模块交由 ${routingMainPlanner?.displayName ?? '主规划器'} 拆解）`}
              onClick={() => {
                void onUpdateConfiguration(
                  {
                    defaultRoleId: null,
                    ...(routingMainPlanner !== undefined
                      ? { plannerAgentId: routingMainPlanner.id }
                      : {}),
                    sessionAdapterOverride: null,
                    sessionModelOverride: null,
                    sessionEffortOverride: null,
                  },
                  { closeAfter: false },
                );
              }}
            >
              <GitBranch size={13} strokeWidth={1.6} aria-hidden="true" />
              <span className="composer-role-chip__name">
                自动派工 · {routingGroupName ?? '动态路由'}（{routingGroupRulesEnabledCount} 条）
              </span>
            </button>
          </div>
        ) : null}
        {routingGroupPersisted ? (
          <div className="composer-picker-section__head">
            <span className="pop-section-title">临时直连单一角色（不改主规划器）</span>
          </div>
        ) : null}
        {enabledAgents.length === 0 ? (
          <div className="composer-role-menu__empty muted">
            当前没有已启用的智能体，请先在设置中启用或创建角色。
          </div>
        ) : (
          <div className="composer-role-chips" role="group" aria-label="选择智能体角色">
            {enabledAgents.map((agent) => {
              const selected = routingGroupPersisted
                ? !isAutoRoutingActive && activeRole?.id === agent.id
                : activeRole?.id === agent.id;
              const agentEngine = driversModels?.engines.find((e) => e.adapterId === agent.adapterId);
              const agentAvailability =
                agentEngine !== undefined ? getEngineAvailability(agentEngine) : null;
              const agentUnavailable = agentAvailability !== null && !agentAvailability.usable;
              const titleParts = [
                agent.specialtySummary || agent.displayName,
                `默认引擎：${adapterDisplayName(agent.adapterId)}${agent.model ? ` · ${agent.model}` : ''}`,
                `权限：${trustModeDisplayLabel(agent.defaultTrustMode)}`,
              ];
              if (agentUnavailable && agentEngine !== undefined) {
                titleParts.push(`不可用原因：${engineAvailabilityDetail(agentEngine)}`);
              }
              return (
                <button
                  key={agent.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={`pop-item composer-role-chip${selected ? ' is-selected' : ''}${agentUnavailable ? ' is-unavailable' : ''}`}
                  disabled={configurationSaving}
                  title={titleParts.join('\n')}
                  onClick={() => {
                    void onUpdateConfiguration(
                      routingGroupPersisted
                        ? {
                            defaultRoleId: agent.id,
                            sessionAdapterOverride: null,
                            sessionModelOverride: null,
                            sessionEffortOverride: null,
                          }
                        : {
                            defaultRoleId: agent.id,
                            plannerAgentId: agent.id,
                            sessionAdapterOverride: null,
                            sessionModelOverride: null,
                            sessionEffortOverride: null,
                          },
                      { closeAfter: false },
                    );
                  }}
                >
                  <span className="composer-role-chip__mono" aria-hidden="true">
                    {roleMonogram(agent)}
                  </span>
                  <span className="composer-role-chip__name">{agent.displayName}</span>
                  {agentUnavailable ? (
                    <span
                      className="composer-role-chip__alert-dot"
                      aria-label="默认引擎不可用"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
        {onOpenRoutingStudio !== undefined || onOpenQuickRoleDrawer !== undefined ? (
          <div className="routing-planner-row">
            {onOpenRoutingStudio !== undefined ? (
              <button
                type="button"
                role="menuitem"
                className="composer-picker-manage-link"
                onClick={onOpenRoutingStudio}
              >
                <SlidersHorizontal size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>配置派工路由组</span>
              </button>
            ) : null}
            {onOpenQuickRoleDrawer !== undefined ? (
              <button
                type="button"
                role="menuitem"
                className="composer-picker-manage-link"
                onClick={onOpenQuickRoleDrawer}
              >
                <Sparkles size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>快速新增角色</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      <div className="pop-divider" />

      {/* Zone 2: 4-Engine Horizontal Segmented Tabs */}
      <section className="composer-picker-section" aria-label="执行引擎">
        <div className="composer-picker-section__head">
          <span className="pop-section-title">执行引擎（仅影响当前对话）</span>
          {isAdapterOverridden ? (
            <span className="composer-picker-override-tag">临时覆盖</span>
          ) : null}
        </div>
        <div role="group" aria-label="选择执行引擎" className="engine-choice-list composer-engine-tabs">
          {(driversModels?.engines ?? []).map((engine) => {
            const availability = getEngineAvailability(engine);
            const selected = activeAdapterId === engine.adapterId;
            return (
              <button
                key={engine.adapterId}
                type="button"
                className={`pop-item engine-choice composer-engine-tab${selected ? ' is-selected' : ''}`}
                data-adapter-id={engine.adapterId}
                role="menuitemradio"
                aria-checked={selected}
                aria-label={`${adapterDisplayName(engine.adapterId)}（${engineAvailabilityLabel(availability.reason)}）`}
                disabled={!availability.usable || configurationSaving}
                title={`${adapterDisplayName(engine.adapterId)}：${engineAvailabilityDetail(engine)}`}
                onClick={() => {
                  setModelQuery('');
                  void onUpdateConfiguration(
                    {
                      sessionAdapterOverride: engine.adapterId,
                      sessionModelOverride: defaultModelForEngine(engine),
                      sessionEffortOverride: engine.defaultEffort,
                    },
                    { closeAfter: false },
                  );
                }}
              >
                <EngineBrandIcon adapterId={engine.adapterId} size={16} />
                <span className="composer-engine-tab__name">
                  {shortEngineTabLabel(engine.adapterId)}
                </span>
                {!availability.usable ? (
                  <span className="composer-engine-tab__status">
                    {engineAvailabilityLabel(availability.reason)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </section>

      {/* Zone 3: Searchable Custom Model List */}
      {activeAdapterId !== null || activeRole !== undefined ? (
        <>
          <div className="pop-divider" />
          <section className="composer-picker-section" aria-label="模型选择">
            <div className="composer-picker-section__head">
              <span className="pop-section-title">模型（{summaryEngineLabel}）</span>
            </div>
            {showModelSearch ? (
              <div className="composer-model-search-wrap">
                <Search
                  size={13}
                  strokeWidth={1.6}
                  className="composer-model-search__icon"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  className="composer-model-search"
                  value={modelQuery}
                  onChange={(e) => setModelQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'ArrowDown' ||
                      e.key === 'ArrowUp' ||
                      e.key === 'Home' ||
                      e.key === 'End'
                    ) {
                      e.stopPropagation();
                    }
                  }}
                  placeholder="筛选模型，或输入自定义模型 ID…"
                  aria-label="筛选或输入模型"
                  disabled={configurationSaving}
                />
              </div>
            ) : null}

            <div role="group" aria-label="本会话模型覆盖" className="composer-model-list">
              {trimmedQuery.length === 0 ? (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={channel.sessionModelOverride === null}
                  data-model-id=""
                  disabled={configurationSaving}
                  className={`pop-item composer-model-item${channel.sessionModelOverride === null ? ' is-selected' : ''}`}
                  onClick={() => {
                    void onUpdateConfiguration({ sessionModelOverride: null }, { closeAfter: true });
                  }}
                >
                  <span className="composer-model-item__main">
                    <span className="composer-model-item__name">跟随引擎默认</span>
                    <span className="composer-model-item__meta">{defaultDisplayModel}</span>
                  </span>
                  {channel.sessionModelOverride === null ? (
                    <Check size={14} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                  ) : null}
                </button>
              ) : null}

              {filteredModels.map((modelId) => {
                const selected = channel.sessionModelOverride === modelId;
                const { short, provider } = splitModelDisplay(modelId);
                const isDefault = modelId === engineDefaultModel;
                const metaParts: string[] = [];
                if (isDefault) {
                  metaParts.push('默认');
                }
                if (provider !== null) {
                  metaParts.push(provider);
                }
                return (
                  <button
                    key={modelId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    data-model-id={modelId}
                    disabled={configurationSaving}
                    title={modelId}
                    className={`pop-item composer-model-item${selected ? ' is-selected' : ''}`}
                    onClick={() => {
                      void onUpdateConfiguration(
                        { sessionModelOverride: modelId },
                        { closeAfter: true },
                      );
                    }}
                  >
                    <span className="composer-model-item__main">
                      <span className="composer-model-item__name">{short}</span>
                      {metaParts.length > 0 ? (
                        <span className="composer-model-item__meta">{metaParts.join(' · ')}</span>
                      ) : null}
                    </span>
                    {selected ? (
                      <Check size={14} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })}

              {canApplyCustomModel ? (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={false}
                  data-custom-model={trimmedQuery}
                  disabled={configurationSaving}
                  className="pop-item composer-model-item composer-model-item--custom"
                  onClick={() => {
                    void onUpdateConfiguration(
                      { sessionModelOverride: trimmedQuery },
                      { closeAfter: true },
                    );
                  }}
                >
                  <span className="composer-model-item__main">
                    <Plus size={13} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                    <span className="composer-model-item__name">
                      使用自定义模型「{trimmedQuery}」
                    </span>
                  </span>
                </button>
              ) : null}

              {trimmedQuery.length > 0 && filteredModels.length === 0 && !canApplyCustomModel ? (
                <div className="composer-role-menu__empty muted">
                  当前筛选条件下没有探测到的模型，请清空关键词重新筛选。
                </div>
              ) : null}
            </div>
          </section>
        </>
      ) : null}

      {/* Zone 4: Reasoning Effort + Read-Only Context & Permission Boundary + Persist Note */}
      {supportedEfforts.length > 0 ? (
        <>
          <div className="pop-divider" />
          <div className="composer-effort-row">
            <span className="composer-effort-row__label muted">推理强度</span>
            <div className="composer-effort-inline" role="group" aria-label="本会话推理强度覆盖">
              {supportedEfforts.map((ef) => (
                <button
                  key={ef}
                  type="button"
                  data-effort={ef}
                  className={`composer-effort-btn${effectiveEffort === ef ? ' is-active' : ''}`}
                  aria-pressed={effectiveEffort === ef}
                  aria-label={`推理强度 ${effortDisplayLabel(ef)}`}
                  title={`推理强度：${effortDisplayLabel(ef)}（${ef}）`}
                  disabled={configurationSaving}
                  onClick={() => {
                    void onUpdateConfiguration(
                      {
                        sessionEffortOverride: channel.sessionEffortOverride === ef ? null : ef,
                      },
                      { closeAfter: false },
                    );
                  }}
                >
                  {effortDisplayLabel(ef)}
                </button>
              ))}
            </div>
          </div>
        </>
      ) : null}

      <div className="pop-divider" />
      <div
        className="composer-context-summary"
        data-composer-readonly="true"
        aria-label="当前会话上下文详情"
      >
        <div className="composer-context-summary__row">
          <span className="composer-context-summary__label">当前分支</span>
          <span
            className={`composer-context-summary__value${isHeadError ? ' text-danger' : ''}`}
            title={headDetail}
          >
            {workspace !== null ? `${workspace.name} · ` : ''}
            {contextKindPrefix} · {resolvedBranchLabel}
          </span>
        </div>
        {workspace !== null &&
        workspace.kind === 'git' &&
        workspace.defaultBranch &&
        workspace.currentBranch &&
        workspace.defaultBranch !== workspace.currentBranch ? (
          <div className="composer-context-summary__row">
            <span className="composer-context-summary__label">默认分支</span>
            <span className="composer-context-summary__value">{workspace.defaultBranch}</span>
          </div>
        ) : null}
        <div className="composer-context-summary__row">
          <span className="composer-context-summary__label">边界</span>
          <span className="composer-context-summary__value">
            {boundaryChipLabel} · 权限：{trustModeDisplayLabel(effectiveTrustMode)}
          </span>
        </div>
      </div>

      {configurationError !== null ? (
        <div className="form-error" role="alert">
          {configurationError}
        </div>
      ) : null}

      <div className="composer-role-menu__persist muted" data-testid="composer-config-persist-note">
        以上配置仅对当前会话生效并自动保存
      </div>
    </div>
  );
}
