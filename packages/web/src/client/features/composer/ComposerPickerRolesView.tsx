import type {
  DriversModelsResponse,
  RosterAgent,
  UpdateChannelRequest,
} from '@agent-delegate/contracts';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type { ReactElement } from 'react';
import {
  adapterDisplayName,
  engineAvailabilityDetail,
  getEngineAvailability,
} from '../../shared/lib/engine-availability.js';
import {
  roleMonogram,
  shortEngineTabLabel,
  trustModeDisplayLabel,
} from './composer-picker-helpers.js';

interface ComposerPickerRolesViewProps {
  readonly routingGroupPersisted: boolean;
  readonly isAutoRoutingActive: boolean;
  readonly routingGroupName: string | undefined;
  readonly routingMainPlanner: RosterAgent | undefined;
  readonly routingGroupRulesEnabledCount: number;
  readonly enabledAgents: readonly RosterAgent[];
  readonly activeRole: RosterAgent | undefined;
  readonly driversModels: DriversModelsResponse | null;
  readonly configurationSaving: boolean;
  readonly onReturnToMainView: (restoreTriggerFocus: boolean) => void;
  readonly onUpdateConfiguration: (
    patch: UpdateChannelRequest,
    options?: { readonly closeAfter?: boolean },
  ) => Promise<boolean>;
  readonly onOpenRoutingStudio?: () => void;
  readonly onOpenQuickRoleDrawer?: () => void;
  readonly onOpenRosterSettings: () => void;
}

export function ComposerPickerRolesView({
  routingGroupPersisted,
  isAutoRoutingActive,
  routingGroupName,
  routingMainPlanner,
  routingGroupRulesEnabledCount,
  enabledAgents,
  activeRole,
  driversModels,
  configurationSaving,
  onReturnToMainView,
  onUpdateConfiguration,
  onOpenRoutingStudio,
  onOpenQuickRoleDrawer,
  onOpenRosterSettings,
}: ComposerPickerRolesViewProps): ReactElement {
  return (
    <>
      <button
        type="button"
        role="menuitem"
        data-testid="composer-role-view-back"
        className="pop-item composer-picker-back-btn"
        onClick={(event) => {
          onReturnToMainView(event.detail === 0);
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
                onReturnToMainView(false);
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
                  onReturnToMainView(false);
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
  );
}
