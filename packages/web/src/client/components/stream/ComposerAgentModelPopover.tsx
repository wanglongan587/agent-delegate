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
} from '@agent-delegate/contracts';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { shortModelLabel } from '../../shared/lib/composer-parser.js';
import {
  adapterDisplayName,
  defaultModelForEngine,
  engineAvailabilityDetail,
  engineAvailabilityLabel,
  getEngineAvailability,
} from '../../shared/lib/engine-availability.js';
import { EngineBrandIcon } from '../../shared/ui/index.js';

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
    case 'antigravity':
      return 'Antigravity';
  }
}

function computeSharedProviderPrefix(models: readonly string[]): string | null {
  if (models.length === 0) {
    return null;
  }
  let shared: string | null = null;
  for (const modelId of models) {
    const slashIdx = modelId.indexOf('/');
    if (slashIdx <= 0 || slashIdx >= modelId.length - 1) {
      return null;
    }
    const prefix = modelId.slice(0, slashIdx);
    if (shared === null) {
      shared = prefix;
    } else if (shared !== prefix) {
      return null;
    }
  }
  return shared;
}

function formatModelRowDisplay(
  modelId: string,
  sharedProviderPrefix: string | null,
): {
  readonly primary: string;
  readonly routeMeta: string | null;
} {
  const segments = modelId.split('/').filter((segment) => segment.length > 0);
  if (segments.length <= 1) {
    return {
      primary: shortModelLabel(modelId) ?? modelId,
      routeMeta: null,
    };
  }
  const leaf = segments[segments.length - 1] ?? modelId;
  const routeSegments = segments.slice(0, -1);
  if (sharedProviderPrefix !== null && routeSegments[0] === sharedProviderPrefix) {
    routeSegments.shift();
  }
  return {
    primary: shortModelLabel(leaf) ?? leaf,
    routeMeta: routeSegments.length > 0 ? routeSegments.join('/') : null,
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
  const [activeView, setActiveView] = useState<'main' | 'roles'>('main');
  const [modelQuery, setModelQuery] = useState('');
  const roleViewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelListRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusTargetRef = useRef<'roles-first' | 'role-trigger' | null>(null);

  useEffect(() => {
    setActiveView('main');
    setModelQuery('');
  }, [channel.id]);

  useEffect(() => {
    setModelQuery('');
  }, [activeAdapterId]);

  useEffect(() => {
    const target = pendingFocusTargetRef.current;
    if (target === null) {
      return;
    }
    pendingFocusTargetRef.current = null;
    if (target === 'roles-first' && activeView === 'roles') {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    } else if (target === 'role-trigger' && activeView === 'main') {
      roleViewTriggerRef.current?.focus();
    }
  }, [activeView, menuRef]);

  const trimmedQuery = modelQuery.trim();
  const engineDefaultModel = defaultModelForEngine(activeEngineProbe);
  const showModelSearch = availableModels.length >= 6 || modelQuery.length > 0;
  const isAdapterOverridden =
    activeRole !== undefined &&
    activeAdapterId !== null &&
    activeAdapterId !== activeRole.adapterId;

  const activeRoleEngine =
    activeRole !== undefined
      ? driversModels?.engines.find((e) => e.adapterId === activeRole.adapterId)
      : undefined;
  const activeRoleAvailability =
    activeRoleEngine !== undefined ? getEngineAvailability(activeRoleEngine) : null;
  const activeRoleEngineUnavailable =
    activeRoleAvailability !== null && !activeRoleAvailability.usable;

  const sharedProviderPrefix = useMemo(
    () => computeSharedProviderPrefix(availableModels),
    [availableModels],
  );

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
  const defaultDisplayShort = shortModelLabel(defaultDisplayModel) ?? defaultDisplayModel;

  const roleTriggerLabel = isAutoRoutingActive
    ? '自动派工'
    : (activeRole?.displayName ?? '选择智能体');
  const roleTriggerMeta = isAutoRoutingActive
    ? (routingGroupName ?? '动态路由')
    : routingGroupPersisted && activeRole !== undefined
      ? '直连'
      : null;
  const roleTriggerTitleParts: string[] = [];
  if (isAutoRoutingActive) {
    roleTriggerTitleParts.push(
      `自动派工 · ${routingGroupName ?? '动态路由'}（${routingGroupRulesEnabledCount} 条规则）`,
    );
    if (routingMainPlanner !== undefined) {
      roleTriggerTitleParts.push(`主规划器：${routingMainPlanner.displayName}`);
    }
  } else if (activeRole !== undefined) {
    roleTriggerTitleParts.push(
      routingGroupPersisted ? `直连角色：${activeRole.displayName}` : activeRole.displayName,
    );
    if (activeRole.specialtySummary) {
      roleTriggerTitleParts.push(activeRole.specialtySummary);
    }
    roleTriggerTitleParts.push(
      `默认引擎：${adapterDisplayName(activeRole.adapterId)}${activeRole.model ? ` · ${activeRole.model}` : ''}`,
    );
  } else {
    roleTriggerTitleParts.push('选择智能体角色或派工模式');
  }
  const roleTriggerTitle = roleTriggerTitleParts.join('\n');

  function openRolesView(focusFirst: boolean): void {
    if (focusFirst) {
      pendingFocusTargetRef.current = 'roles-first';
    }
    setActiveView('roles');
  }

  function returnToMainView(restoreTriggerFocus: boolean): void {
    if (restoreTriggerFocus) {
      pendingFocusTargetRef.current = 'role-trigger';
    }
    setActiveView('main');
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const target = event.target as HTMLElement | null;
    const isInputFocused =
      target !== null &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    if (isInputFocused) {
      return;
    }
    if (activeView === 'roles' && event.key === 'ArrowLeft') {
      event.preventDefault();
      returnToMainView(true);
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

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      modelListRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.stopPropagation();
      return;
    }
    if (event.key === 'Enter' && trimmedQuery.length > 0 && !configurationSaving) {
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }
      if (filteredModels.length === 1 && filteredModels[0] !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        void onUpdateConfiguration(
          { sessionModelOverride: filteredModels[0] },
          { closeAfter: true },
        );
      } else if (filteredModels.length === 0 && canApplyCustomModel) {
        event.preventDefault();
        event.stopPropagation();
        void onUpdateConfiguration(
          { sessionModelOverride: trimmedQuery },
          { closeAfter: true },
        );
      }
    }
  }

  const engines = driversModels?.engines ?? [];

  return (
    <div
      ref={menuRef}
      className="mention-popover composer-role-menu composer-picker-popover"
      role="menu"
      aria-label="选择智能体与本会话模型"
      data-side={side}
      data-align={align}
      data-picker-view={activeView}
      style={style}
      onKeyDown={handleMenuKeyDown}
    >
      {activeView === 'main' ? (
        <>
          {/* Top single-line Mode / Role drill-down row */}
          <button
            ref={roleViewTriggerRef}
            type="button"
            role="menuitem"
            data-testid="composer-role-view-trigger"
            className="pop-item composer-picker-role-trigger"
            title={roleTriggerTitle}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight') {
                event.preventDefault();
                openRolesView(true);
              }
            }}
            onClick={(event) => {
              openRolesView(event.detail === 0);
            }}
          >
            <span className="composer-picker-row-main">
              {isAutoRoutingActive ? (
                <GitBranch
                  size={14}
                  strokeWidth={1.6}
                  className="composer-picker-row-icon"
                  aria-hidden="true"
                />
              ) : activeRole !== undefined ? (
                <span className="composer-picker-mono" aria-hidden="true">
                  {roleMonogram(activeRole)}
                </span>
              ) : (
                <Sparkles
                  size={14}
                  strokeWidth={1.6}
                  className="composer-picker-row-icon"
                  aria-hidden="true"
                />
              )}
              <span className="composer-picker-row-label">{roleTriggerLabel}</span>
            </span>
            <span className="composer-picker-row-tail">
              {roleTriggerMeta !== null ? (
                <span className="composer-picker-row-meta">{roleTriggerMeta}</span>
              ) : null}
              {!isAdapterOverridden && activeRoleEngineUnavailable ? (
                <span className="composer-role-chip__alert-dot" aria-label="默认引擎不可用" />
              ) : null}
              <ChevronRight
                size={14}
                strokeWidth={1.6}
                className="composer-picker-chevron"
                aria-hidden="true"
              />
            </span>
          </button>

          <hr className="composer-picker-divider" aria-hidden="true" />

          {/* Single-row horizontal engine switcher */}
          {engines.length > 0 ? (
            <div
              role="group"
              aria-label="选择执行引擎"
              className="engine-choice-list composer-engine-tabs"
            >
              {engines.map((engine) => {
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
                    <EngineBrandIcon adapterId={engine.adapterId} size={14} />
                    <span className="composer-engine-tab__name">
                      {shortEngineTabLabel(engine.adapterId)}
                    </span>
                    {!availability.usable ? (
                      <span className="visually-hidden">
                        （{engineAvailabilityLabel(availability.reason)}）
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* Conditional temporary adapter override notice */}
          {isAdapterOverridden && activeRole !== undefined ? (
            <div className="composer-picker-override-bar">
              <span
                className="composer-picker-override-text"
                title={`当前临时覆盖了原默认引擎 ${adapterDisplayName(activeRole.adapterId)}`}
              >
                临时覆盖
              </span>
              <button
                type="button"
                className="composer-picker-inline-action"
                data-testid="composer-reset-adapter-override"
                disabled={configurationSaving}
                onClick={() => {
                  setModelQuery('');
                  void onUpdateConfiguration(
                    {
                      sessionAdapterOverride: null,
                      sessionModelOverride: null,
                      sessionEffortOverride: null,
                    },
                    { closeAfter: false },
                  );
                }}
              >
                恢复默认
              </button>
            </div>
          ) : null}

          {/* Searchable single scrollable model list */}
          {activeAdapterId !== null || activeRole !== undefined ? (
            <>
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
                    onKeyDown={handleSearchKeyDown}
                    placeholder="搜索或输入模型 ID…"
                    aria-label="筛选或输入模型"
                    disabled={configurationSaving}
                  />
                </div>
              ) : null}

              <div
                ref={modelListRef}
                role="group"
                aria-label="本会话模型覆盖"
                className="composer-model-list composer-picker-list"
              >
                {trimmedQuery.length === 0 ? (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={channel.sessionModelOverride === null}
                    data-model-id=""
                    disabled={configurationSaving}
                    title={`跟随 ${summaryEngineLabel} 默认模型：${defaultDisplayModel}`}
                    className={`pop-item composer-model-item${channel.sessionModelOverride === null ? ' is-selected' : ''}`}
                    onClick={() => {
                      void onUpdateConfiguration(
                        { sessionModelOverride: null },
                        { closeAfter: true },
                      );
                    }}
                  >
                    <span className="composer-model-item__main">
                      <span className="composer-model-item__name">跟随引擎默认</span>
                      <span className="composer-model-item__meta">{defaultDisplayShort}</span>
                    </span>
                    <span className="composer-picker-check-slot" aria-hidden="true">
                      {channel.sessionModelOverride === null ? (
                        <Check size={14} strokeWidth={1.9} />
                      ) : null}
                    </span>
                  </button>
                ) : null}

                {filteredModels.map((modelId) => {
                  const selected = channel.sessionModelOverride === modelId;
                  const { primary, routeMeta } = formatModelRowDisplay(
                    modelId,
                    sharedProviderPrefix,
                  );
                  const isDefault = modelId === engineDefaultModel;
                  const metaParts: string[] = [];
                  if (isDefault) {
                    metaParts.push('默认');
                  }
                  if (routeMeta !== null) {
                    metaParts.push(routeMeta);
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
                        <span className="composer-model-item__name">{primary}</span>
                        {metaParts.length > 0 ? (
                          <span className="composer-model-item__meta">
                            {metaParts.join(' · ')}
                          </span>
                        ) : null}
                      </span>
                      <span className="composer-picker-check-slot" aria-hidden="true">
                        {selected ? <Check size={14} strokeWidth={1.9} /> : null}
                      </span>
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
                    <span className="composer-picker-check-slot" aria-hidden="true" />
                  </button>
                ) : null}

                {trimmedQuery.length > 0 && filteredModels.length === 0 && !canApplyCustomModel ? (
                  <div className="composer-role-menu__empty muted">
                    当前筛选条件下没有探测到的模型，请清空关键词重新筛选。
                  </div>
                ) : null}
              </div>
            </>
          ) : null}

          {/* Pinned reasoning effort segmented row */}
          {supportedEfforts.length > 0 ? (
            <>
              <hr className="composer-picker-divider" aria-hidden="true" />
              <div className="composer-effort-row">
                <span className="composer-effort-row__label">推理强度</span>
                <div className="composer-effort-inline" role="group" aria-label="本会话推理强度覆盖">
                  {supportedEfforts.map((ef) => (
                    <button
                      key={ef}
                      type="button"
                      data-effort={ef}
                      className={`composer-effort-btn${effectiveEffort === ef ? ' is-active' : ''}`}
                      aria-pressed={effectiveEffort === ef}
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

          {/* Collapsed 1-line session context disclosure footer */}
          <hr className="composer-picker-divider" aria-hidden="true" />
          <details
            className="composer-context-disclosure"
            data-composer-readonly="true"
            aria-label="当前会话上下文详情"
          >
            <summary className="composer-context-disclosure__summary" title={headDetail}>
              <ChevronRight
                size={12}
                strokeWidth={1.8}
                className="composer-context-disclosure__chev"
                aria-hidden="true"
              />
              <span className="composer-context-disclosure__line">
                仅当前会话 ·{' '}
                <span className={isHeadError ? 'text-danger' : undefined}>
                  {resolvedBranchLabel}
                </span>{' '}
                · {trustModeDisplayLabel(effectiveTrustMode)}
              </span>
            </summary>
            <div className="composer-context-summary">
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
            <div
              className="composer-role-menu__persist muted"
              data-testid="composer-config-persist-note"
            >
              以上配置仅对当前会话生效并自动保存
            </div>
          </details>
        </>
      ) : (
        <>
          {/* Roles & Dispatch Sub-View */}
          <button
            type="button"
            role="menuitem"
            data-testid="composer-role-view-back"
            className="pop-item composer-picker-back-btn"
            onClick={(event) => {
              returnToMainView(event.detail === 0);
            }}
          >
            <ChevronLeft size={14} strokeWidth={1.7} aria-hidden="true" />
            <span>{routingGroupPersisted ? '派工模式与角色' : '智能体角色'}</span>
          </button>

          <hr className="composer-picker-divider" aria-hidden="true" />

          {routingGroupPersisted ? (
            <>
              <div role="group" aria-label="派工模式">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={isAutoRoutingActive}
                  className={`pop-item composer-role-row${isAutoRoutingActive ? ' is-selected' : ''}`}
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
                    returnToMainView(false);
                  }}
                >
                  <span className="composer-picker-row-main">
                    <GitBranch
                      size={14}
                      strokeWidth={1.6}
                      className="composer-picker-row-icon"
                      aria-hidden="true"
                    />
                    <span className="composer-role-row__name">自动派工</span>
                  </span>
                  <span className="composer-picker-row-tail">
                    <span className="composer-role-row__meta">
                      {routingGroupName ?? '动态路由'} · {routingGroupRulesEnabledCount} 条
                    </span>
                    <span className="composer-picker-check-slot" aria-hidden="true">
                      {isAutoRoutingActive ? <Check size={14} strokeWidth={1.9} /> : null}
                    </span>
                  </span>
                </button>
              </div>
              <hr className="composer-picker-divider" aria-hidden="true" />
            </>
          ) : null}

          {enabledAgents.length === 0 ? (
            <div className="composer-role-menu__empty muted">
              当前没有已启用的智能体，请先前往角色工坊启用或创建角色。
            </div>
          ) : (
            <div className="composer-picker-role-list" role="group" aria-label="选择智能体角色">
              {enabledAgents.map((agent) => {
                const selected = routingGroupPersisted
                  ? !isAutoRoutingActive && activeRole?.id === agent.id
                  : activeRole?.id === agent.id;
                const agentEngine = driversModels?.engines.find(
                  (e) => e.adapterId === agent.adapterId,
                );
                const agentAvailability =
                  agentEngine !== undefined ? getEngineAvailability(agentEngine) : null;
                const agentUnavailable =
                  agentAvailability !== null && !agentAvailability.usable;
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
                    data-role-id={agent.id}
                    className={`pop-item composer-role-row${selected ? ' is-selected' : ''}${agentUnavailable ? ' is-unavailable' : ''}`}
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
                      returnToMainView(false);
                    }}
                  >
                    <span className="composer-picker-row-main">
                      <span className="composer-picker-mono" aria-hidden="true">
                        {roleMonogram(agent)}
                      </span>
                      <span className="composer-role-row__name">{agent.displayName}</span>
                    </span>
                    <span className="composer-picker-row-tail">
                      <span className="composer-role-row__meta">
                        {shortEngineTabLabel(agent.adapterId)}
                      </span>
                      {agentUnavailable ? (
                        <span
                          className="composer-role-chip__alert-dot"
                          aria-label="默认引擎不可用"
                        />
                      ) : null}
                      <span className="composer-picker-check-slot" aria-hidden="true">
                        {selected ? <Check size={14} strokeWidth={1.9} /> : null}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <hr className="composer-picker-divider" aria-hidden="true" />

          <div className="composer-picker-roles-footer">
            {onOpenRoutingStudio !== undefined ? (
              <button
                type="button"
                role="menuitem"
                className="composer-picker-footer-action"
                onClick={onOpenRoutingStudio}
              >
                <SlidersHorizontal size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>路由组</span>
              </button>
            ) : null}
            {onOpenQuickRoleDrawer !== undefined ? (
              <button
                type="button"
                role="menuitem"
                className="composer-picker-footer-action"
                onClick={onOpenQuickRoleDrawer}
              >
                <Sparkles size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>新建</span>
              </button>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className="composer-picker-manage-link"
              onClick={onOpenRosterSettings}
            >
              <span>角色工坊</span>
              <ChevronRight size={13} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </div>
        </>
      )}

      {configurationError !== null ? (
        <div className="form-error composer-picker-error" role="alert">
          {configurationError}
        </div>
      ) : null}
    </div>
  );
}
