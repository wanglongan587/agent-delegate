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
import { ChevronRight, GitBranch, Sparkles } from 'lucide-react';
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
import {
  computeSharedProviderPrefix,
  roleMonogram,
  shortEngineTabLabel,
} from './composer-picker-helpers.js';
import { ComposerPickerModelList } from './ComposerPickerModelList.js';
import { ComposerPickerRolesView } from './ComposerPickerRolesView.js';

interface ComposerAgentModelPopoverProps {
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
  const hasAutoRoutingManualOverride =
    isAutoRoutingActive &&
    (channel.sessionAdapterOverride !== null ||
      channel.sessionModelOverride !== null ||
      channel.sessionEffortOverride !== null);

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
          {
            ...(isAutoRoutingActive &&
            activeAdapterId !== null &&
            channel.sessionAdapterOverride === null
              ? { sessionAdapterOverride: activeAdapterId }
              : {}),
            sessionModelOverride: filteredModels[0],
          },
          { closeAfter: true },
        );
      } else if (filteredModels.length === 0 && canApplyCustomModel) {
        event.preventDefault();
        event.stopPropagation();
        void onUpdateConfiguration(
          {
            ...(isAutoRoutingActive &&
            activeAdapterId !== null &&
            channel.sessionAdapterOverride === null
              ? { sessionAdapterOverride: activeAdapterId }
              : {}),
            sessionModelOverride: trimmedQuery,
          },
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

          {(hasAutoRoutingManualOverride || (isAdapterOverridden && activeRole !== undefined)) ? (
            <div className="composer-picker-override-bar">
              <span
                className="composer-picker-override-text"
                title={
                  hasAutoRoutingManualOverride
                    ? '本轮发送将优先按你手选的引擎/模型执行，并在回执与委派拓扑中标明'
                    : `当前临时覆盖了原默认引擎 ${adapterDisplayName(activeRole!.adapterId)}`
                }
              >
                {hasAutoRoutingManualOverride ? '本轮手选模型' : '临时覆盖'}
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
                {hasAutoRoutingManualOverride ? '恢复自动' : '恢复默认'}
              </button>
            </div>
          ) : null}

          <ComposerPickerModelList
            showListSection={activeAdapterId !== null || activeRole !== undefined}
            showModelSearch={showModelSearch}
            isAutoRoutingActive={isAutoRoutingActive}
            activeAdapterId={activeAdapterId}
            modelQuery={modelQuery}
            trimmedQuery={trimmedQuery}
            modelListRef={modelListRef}
            channel={channel}
            workspace={workspace}
            contextKindPrefix={contextKindPrefix}
            resolvedBranchLabel={resolvedBranchLabel}
            isHeadError={isHeadError}
            headDetail={headDetail}
            boundaryChipLabel={boundaryChipLabel}
            effectiveTrustMode={effectiveTrustMode}
            summaryEngineLabel={summaryEngineLabel}
            defaultDisplayModel={defaultDisplayModel}
            defaultDisplayShort={defaultDisplayShort}
            engineDefaultModel={engineDefaultModel}
            sharedProviderPrefix={sharedProviderPrefix}
            filteredModels={filteredModels}
            canApplyCustomModel={canApplyCustomModel}
            supportedEfforts={supportedEfforts}
            effectiveEffort={effectiveEffort}
            configurationSaving={configurationSaving}
            onChangeModelQuery={setModelQuery}
            onSearchKeyDown={handleSearchKeyDown}
            onUpdateConfiguration={onUpdateConfiguration}
          />
        </>
      ) : (
        <ComposerPickerRolesView
          routingGroupPersisted={routingGroupPersisted}
          isAutoRoutingActive={isAutoRoutingActive}
          routingGroupName={routingGroupName}
          routingMainPlanner={routingMainPlanner}
          routingGroupRulesEnabledCount={routingGroupRulesEnabledCount}
          enabledAgents={enabledAgents}
          activeRole={activeRole}
          driversModels={driversModels}
          configurationSaving={configurationSaving}
          onReturnToMainView={returnToMainView}
          onUpdateConfiguration={onUpdateConfiguration}
          onOpenRoutingStudio={onOpenRoutingStudio}
          onOpenQuickRoleDrawer={onOpenQuickRoleDrawer}
          onOpenRosterSettings={onOpenRosterSettings}
        />
      )}

      {configurationError !== null ? (
        <div className="form-error composer-picker-error" role="alert">
          {configurationError}
        </div>
      ) : null}
    </div>
  );
}
