import type {
  AdapterId,
  Channel,
  ReasoningEffort,
  TrustMode,
  UpdateChannelRequest,
  Workspace,
} from '@agent-delegate/contracts';
import { Check, ChevronRight, Plus, Search } from 'lucide-react';
import type { KeyboardEvent, ReactElement, RefObject } from 'react';
import {
  effortDisplayLabel,
  formatModelRowDisplay,
  trustModeDisplayLabel,
} from './composer-picker-helpers.js';

interface ComposerPickerModelListProps {
  readonly showListSection: boolean;
  readonly showModelSearch: boolean;
  readonly isAutoRoutingActive?: boolean;
  readonly activeAdapterId?: AdapterId | null;
  readonly modelQuery: string;
  readonly trimmedQuery: string;
  readonly modelListRef: RefObject<HTMLDivElement | null>;
  readonly channel: Channel;
  readonly workspace: Workspace | null;
  readonly contextKindPrefix: string;
  readonly resolvedBranchLabel: string;
  readonly isHeadError: boolean;
  readonly headDetail: string;
  readonly boundaryChipLabel: string;
  readonly effectiveTrustMode: TrustMode;
  readonly summaryEngineLabel: string;
  readonly defaultDisplayModel: string;
  readonly defaultDisplayShort: string;
  readonly engineDefaultModel: string | null;
  readonly sharedProviderPrefix: string | null;
  readonly filteredModels: readonly string[];
  readonly canApplyCustomModel: boolean;
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly effectiveEffort: ReasoningEffort | null;
  readonly configurationSaving: boolean;
  readonly onChangeModelQuery: (next: string) => void;
  readonly onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly onUpdateConfiguration: (
    patch: UpdateChannelRequest,
    options?: { readonly closeAfter?: boolean },
  ) => Promise<boolean>;
}

export function ComposerPickerModelList({
  showListSection,
  showModelSearch,
  isAutoRoutingActive = false,
  activeAdapterId = null,
  modelQuery,
  trimmedQuery,
  modelListRef,
  channel,
  workspace,
  contextKindPrefix,
  resolvedBranchLabel,
  isHeadError,
  headDetail,
  boundaryChipLabel,
  effectiveTrustMode,
  summaryEngineLabel,
  defaultDisplayModel,
  defaultDisplayShort,
  engineDefaultModel,
  sharedProviderPrefix,
  filteredModels,
  canApplyCustomModel,
  supportedEfforts,
  effectiveEffort,
  configurationSaving,
  onChangeModelQuery,
  onSearchKeyDown,
  onUpdateConfiguration,
}: ComposerPickerModelListProps): ReactElement {
  return (
    <>
      {showListSection ? (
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
                onChange={(e) => onChangeModelQuery(e.target.value)}
                onKeyDown={onSearchKeyDown}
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
              const { primary, routeMeta } = formatModelRowDisplay(modelId, sharedProviderPrefix);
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
                      {
                        ...(isAutoRoutingActive &&
                        activeAdapterId !== null &&
                        channel.sessionAdapterOverride === null
                          ? { sessionAdapterOverride: activeAdapterId }
                          : {}),
                        sessionModelOverride: modelId,
                      },
                      { closeAfter: true },
                    );
                  }}
                >
                  <span className="composer-model-item__main">
                    <span className="composer-model-item__name">{primary}</span>
                    {metaParts.length > 0 ? (
                      <span className="composer-model-item__meta">{metaParts.join(' · ')}</span>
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
            <span className={isHeadError ? 'text-danger' : undefined}>{resolvedBranchLabel}</span> ·{' '}
            {trustModeDisplayLabel(effectiveTrustMode)}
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
  );
}
