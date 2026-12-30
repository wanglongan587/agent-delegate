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
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  Lightbulb,
  Search,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import {
  type CSSProperties,
  type RefObject,
  type ReactElement,
  type KeyboardEvent,
  useState,
  useRef,
  useEffect,
} from 'react';
import { effortDisplayLabel, trustModeDisplayLabel } from './composer-picker-helpers.js';
import { clearModel, type Selection } from './composer-selection.js';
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
  readonly choice: Selection;
  readonly onChange: (choice: Selection) => void;
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly configurationSaving: boolean;
  readonly configurationError: string | null;
  readonly onUpdateConfiguration: (patch: UpdateChannelRequest) => Promise<boolean>;
  readonly onOpenRosterSettings: () => void;
  readonly routingGroupPersisted?: boolean;
  readonly isAutoRoutingActive?: boolean;
  readonly routingGroupName?: string;
  readonly leaders?: readonly string[];
  readonly hasActiveRun?: boolean;
  readonly routingMainPlanner?: RosterAgent | undefined;
  readonly onOpenRoutingStudio?: () => void;
  readonly onOpenQuickRoleDrawer?: () => void;
}

type View = 'roles' | 'models' | 'effort' | 'custom';
export function ComposerAgentModelPopover(props: ComposerAgentModelPopoverProps): ReactElement {
  const {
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
    driversModels,
    activeEngineProbe,
    activeAdapterId,
    supportedEfforts,
    choice,
    onChange,
    configurationSaving,
    configurationError,
    onUpdateConfiguration,
    onOpenRosterSettings,
    routingGroupPersisted,
    isAutoRoutingActive,
    routingGroupName,
    routingMainPlanner,
    onOpenRoutingStudio,
    onOpenQuickRoleDrawer,
  } = props;
  const [view, setView] = useState<View>('roles');
  const [query, setQuery] = useState('');
  const focusTarget = useRef<string | null>(null);
  function navigate(to: View, back = false) {
    focusTarget.current = back
      ? '[data-picker-target="' + view + '"]'
      : to === 'effort'
        ? '[aria-checked="true"]'
        : 'input';
    setView(to);
    setQuery('');
  }
  useEffect(() => {
    if (focusTarget.current) {
      menuRef.current?.querySelector<HTMLElement>(focusTarget.current)?.focus();
      focusTarget.current = null;
    }
  }, [view, menuRef]);
  const back = () => navigate(view === 'models' ? 'roles' : 'models', true);
  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const input = (event.target as HTMLElement).tagName === 'INPUT';
    if (event.key === 'Enter' && input) {
      event.preventDefault();
      const matches = event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[data-candidate]:not(:disabled)',
      );
      if (query.trim() && matches.length === 1 && view !== 'custom') matches[0]?.click();
      return;
    }
    if (event.key === 'ArrowLeft' && !input && view !== 'roles') {
      event.preventDefault();
      back();
      return;
    }
    if (
      event.key === 'ArrowRight' &&
      !input &&
      (event.target as HTMLElement).hasAttribute('data-picker-target')
    ) {
      event.preventDefault();
      (event.target as HTMLButtonElement).click();
      return;
    }
    const edge = !input && (event.key === 'Home' || event.key === 'End');
    if (!edge && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const nodes = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not(:disabled),input:not(:disabled),summary',
      ),
    ).filter((el) => !el.closest('details:not([open])') || el.tagName === 'SUMMARY');
    event.preventDefault();
    if (edge) {
      nodes.at(event.key === 'Home' ? 0 : -1)?.focus();
      return;
    }
    const i = nodes.indexOf(event.target as HTMLElement);
    nodes[(i + (event.key === 'ArrowDown' ? 1 : -1) + nodes.length) % nodes.length]?.focus();
  }
  const currentEffort = choice.effort ?? (choice.model ? null : channel.sessionEffortOverride);
  const selectEffort = async (effort: ReasoningEffort | null) => {
    const rest: Selection = {
      ...(choice.role ? { role: choice.role } : {}),
      ...(choice.model ? { model: choice.model } : {}),
    };
    if (
      !effort &&
      !choice.model &&
      channel.sessionEffortOverride &&
      !(await onUpdateConfiguration({ sessionEffortOverride: null }))
    )
      return;
    onChange(effort ? { ...rest, effort } : rest);
  };
  const reset = async () => {
    if (
      channel.defaultRoleId !== null ||
      channel.sessionAdapterOverride ||
      channel.sessionModelOverride ||
      channel.sessionEffortOverride
    ) {
      if (
        !(await onUpdateConfiguration({
          defaultRoleId: null,
          ...clearModel,
          ...(routingGroupPersisted && routingMainPlanner
            ? { plannerAgentId: routingMainPlanner.id }
            : {}),
        }))
      )
        return;
    }
    onChange({});
  };
  const title = {
    roles: '选择角色',
    models: '选择模型',
    effort: '推理强度',
    custom: '自定义模型 ID',
  }[view];
  const hint =
    view === 'roles' ? '搜索角色' : view === 'custom' ? '输入完整模型 ID' : '搜索模型或引擎';
  return (
    <div
      ref={menuRef}
      className="mention-popover composer-role-menu composer-picker-popover"
      role="menu"
      aria-label="选择角色与模型"
      data-side={side}
      data-align={align}
      data-picker-view={view}
      style={style}
      onKeyDown={keyboard}
    >
      {view !== 'roles' && (
        <button
          type="button"
          role="menuitem"
          data-picker-back
          className="pop-item composer-picker-back-btn"
          onClick={back}
        >
          <ChevronLeft size={16} />
          {title}
        </button>
      )}
      {view !== 'effort' && (
        <div className="composer-model-search-wrap">
          <Search className="composer-model-search__icon" size={15} aria-hidden="true" />
          <input
            type="text"
            className="composer-model-search"
            autoComplete="off"
            placeholder={hint}
            aria-label={hint}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={configurationSaving}
          />
        </div>
      )}
      {view === 'roles' ? (
        <>
          {channel.type === 'planner' && channel.recoveryHold && (
            <div className="pop-item">
              <span role="status">
                {channel.recoveryHold}。请检查文件差异，确认后保留已有修改并放行排队任务。
              </span>
              <button
                type="button"
                disabled={configurationSaving}
                onClick={() => void onUpdateConfiguration({ acknowledgeRecovery: true })}
              >
                确认已核对现场
              </button>
            </div>
          )}
          {channel.type === 'planner' && channel.pendingLead && (
            <div className="pop-item">
              <span role="status">
                {enabledAgents.find((a) => a.id === channel.pendingLead?.roleId)?.displayName} ·{' '}
                {channel.pendingLead.waitingReason ??
                  (channel.pendingLead.timing === 'now' ? '等待原进程退出' : '当前步骤结束后接手')}
              </span>
              {channel.pendingLead.timing !== 'now' && (
                <button
                  type="button"
                  className="pop-item"
                  disabled={configurationSaving}
                  title="暂停正在进行的执行，确认退出后接手。保留待办。"
                  onClick={() =>
                    void onUpdateConfiguration({
                      plannerAgentId: channel.pendingLead?.roleId,
                      defaultRoleId: channel.pendingLead?.roleId,
                      handoff: 'now',
                      ...clearModel,
                    })
                  }
                >
                  立即接管
                </button>
              )}
              <button
                type="button"
                className="pop-item"
                disabled={configurationSaving}
                onClick={() => void onUpdateConfiguration({ handoff: 'cancel' })}
              >
                取消交接
              </button>
            </div>
          )}
          {routingGroupPersisted &&
            enabledAgents
              .filter(
                (a) =>
                  a.canDelegate &&
                  (!props.leaders || props.leaders.includes(a.id)) &&
                  (!query || a.displayName.toLowerCase().includes(query.toLowerCase())),
              )
              .map((a) => (
                <button
                  data-candidate=""
                  key={a.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={
                    channel.type === 'planner' &&
                    channel.plannerAgentId === a.id &&
                    channel.defaultRoleId === a.id
                  }
                  className="pop-item composer-picker-role-trigger"
                  disabled={configurationSaving}
                  onClick={async () => {
                    if (
                      await onUpdateConfiguration({
                        handoff: 'after_step',
                        plannerAgentId: a.id,
                        defaultRoleId: a.id,
                        ...clearModel,
                      })
                    )
                      onChange({});
                  }}
                >
                  {a.displayName} 主导 · {props.hasActiveRun ? '当前步骤结束后接手' : '可委派'}
                </button>
              ))}
          <ComposerPickerRolesView
            agents={enabledAgents}
            query={query}
            drivers={driversModels}
            selected={choice.role ?? (isAutoRoutingActive ? undefined : activeRole?.id)}
            pinned={channel.defaultRoleId}
            auto={routingGroupPersisted === true}
            group={routingGroupName}
            busy={configurationSaving}
            onReset={() => void reset()}
            onPick={(id) => onChange({ ...choice, role: id })}
            channel={channel}
          />
          <hr className="composer-picker-divider" />
          <button
            type="button"
            role="menuitem"
            data-picker-target="models"
            className="pop-item composer-picker-role-trigger"
            onClick={() => navigate('models')}
          >
            <span className="composer-picker-row-main">
              <Box size={16} />
              指定模型
            </span>
            <ChevronRight size={15} />
          </button>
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
                会话 ·{' '}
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
              固定项仅对当前会话生效。临时选择在发送成功后清除。
            </div>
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
          </details>
        </>
      ) : view === 'effort' ? (
        <div role="group" aria-label="推理强度" className="composer-picker-role-list">
          {[null, ...supportedEfforts].map((e) => (
            <button
              type="button"
              key={e ?? 'default'}
              data-effort={e ?? 'default'}
              role="menuitemradio"
              aria-checked={e === currentEffort}
              className="pop-item composer-model-item"
              disabled={configurationSaving}
              onClick={() => void selectEffort(e)}
            >
              {effortDisplayLabel(e) || '默认'}
              {e === currentEffort && <Check size={15} />}
            </button>
          ))}
        </div>
      ) : (
        <>
          <ComposerPickerModelList
            query={query}
            auto={isAutoRoutingActive === true && !choice.role}
            custom={view === 'custom'}
            drivers={driversModels}
            role={activeRole}
            adapterId={activeAdapterId}
            channel={channel}
            choice={choice}
            busy={configurationSaving}
            onChange={onChange}
            onSave={onUpdateConfiguration}
          />
          {view === 'models' && (
            <>
              <hr className="composer-picker-divider" />
              {supportedEfforts.length > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  data-picker-target="effort"
                  className="pop-item composer-picker-role-trigger"
                  onClick={() => navigate('effort')}
                >
                  <span className="composer-picker-row-main">
                    <Lightbulb size={16} />
                    推理强度
                  </span>
                  <span className="composer-picker-row-tail">
                    {effortDisplayLabel(currentEffort) || '默认'}
                    <ChevronRight size={15} />
                  </span>
                </button>
              )}
              {(activeEngineProbe?.supportsManualModel ||
                driversModels?.engines.some((e) => e.supportsManualModel !== false)) && (
                <button
                  type="button"
                  role="menuitem"
                  className="composer-picker-footer-action"
                  data-picker-target="custom"
                  onClick={() => navigate('custom')}
                >
                  自定义模型 ID
                </button>
              )}
            </>
          )}
        </>
      )}
      {configurationError && (
        <span className="composer-picker-error" role="alert">
          {configurationError}
        </span>
      )}
    </div>
  );
}
