import {
  ADAPTER_IDS,
  type AdapterId,
  type ReasoningEffort,
  TRUST_MODES,
} from '@agent-delegate/contracts';
import { AlertTriangle, Check } from 'lucide-react';
import type { ReactElement } from 'react';
import {
  engineAvailabilityDetail,
  engineAvailabilityLabel,
} from '../../shared/lib/engine-availability.js';
import { engineDisplayName } from '../../shared/lib/engine-consequences.js';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import { Button } from '../../shared/ui/index.js';
import { RosterAdvancedAndFooter } from './RosterAdvancedAndFooter.js';
import { CUSTOM_MODEL_OPTION, TRUST_MODE_SPECS } from './roster-specs.js';
import type { RosterEditorController } from './useRosterEditorController.js';

export function RosterEditorForm({
  ctrl,
}: {
  readonly ctrl: RosterEditorController;
}): ReactElement {
  const {
    selectedAgent,
    creatingRoster,
    rosterName,
    setRosterName,
    rosterAdapter,
    setRosterAdapter,
    rosterModel,
    setRosterModel,
    useCustomModelInput,
    setUseCustomModelInput,
    setRosterEffort,
    effectiveRosterEffort,
    supportedEfforts,
    probedModels,
    selectValue,
    rosterPrompt,
    setRosterPrompt,
    rosterTrustMode,
    setRosterTrustMode,
    rosterStance,
    setRosterStance,
    displaySkillItems,
    rosterMemo,
    setRosterMemo,
    memoUpdatedAt,
    memoLoading,
    memoError,
    memoExternalNotice,
    rosterBusy,
    rosterError,
    isDirty,
    engineProbe,
    engineAvailability,
    boundEngineUnavailable,
    fallbackEngine,
    requestGuardedAction,
    openSettings,
    handleToggleSkill,
    saveRosterCore,
    handleSaveRoster,
    handleToggleRosterEnabled,
  } = ctrl;

  return (
    <form
      id="roster-editor-form"
      className="stack-md roster-editor-form"
      aria-labelledby="roster-editor-heading"
      onSubmit={(e) => {
        void handleSaveRoster(e);
      }}
    >
      <div className="roster-editor-head">
        <div className="roster-editor-head__meta min-w-0">
          <h3 id="roster-editor-heading" className="roster-editor-head__title truncate">
            {creatingRoster ? '新建智能体角色' : selectedAgent?.displayName}
          </h3>
          <span id="roster-editor-subtitle" className="roster-editor-head__sub">
            {creatingRoster
              ? '填写角色配置与信任档位'
              : `${selectedAgent?.isBuiltinPreset ? '内置预置角色' : '自定义智能体角色'} · 当前档位：${TRUST_MODE_SPECS[rosterTrustMode].label}${isDirty ? '（草稿未保存）' : ''}`}
          </span>
        </div>

        {!creatingRoster && selectedAgent !== null ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={rosterBusy}
            onClick={() => {
              void handleToggleRosterEnabled(selectedAgent);
            }}
          >
            {selectedAgent.enabled ? '停用角色' : '启用角色'}
          </Button>
        ) : null}
      </div>

      {boundEngineUnavailable && engineProbe !== undefined ? (
        <div className="roster-engine-alert" role="status">
          <div className="stack-xs min-w-0">
            <strong className="text-sm">
              绑定引擎 {engineDisplayName(engineProbe.adapterId)} 当前不可用（
              {engineAvailabilityLabel(engineAvailability!.reason)}）
            </strong>
            <span className="secondary text-xs">{engineAvailabilityDetail(engineProbe)}</span>
          </div>
          <div className="row-xs shrink-0">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                requestGuardedAction(() => {
                  openSettings('engines', { adapterId: engineProbe.adapterId });
                });
              }}
            >
              前往引擎
            </Button>
            {fallbackEngine !== null ? (
              <Button
                size="sm"
                onClick={() => {
                  setRosterAdapter(fallbackEngine.adapterId);
                  setRosterModel('');
                  setUseCustomModelInput(false);
                }}
              >
                切至 {engineDisplayName(fallbackEngine.adapterId)}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {rosterError !== null ? (
        <div role="alert" className="form-error roster-error-bar">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{rosterError.message}</span>
          {rosterError.retryable ? (
            <Button
              id="btn-roster-retry-save"
              size="sm"
              variant="ghost"
              disabled={rosterBusy}
              onClick={() => {
                void saveRosterCore();
              }}
            >
              重试保存
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="form-grid">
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

        <div className="field">
          <label htmlFor="roster-adapter-select">绑定 CLI 引擎</label>
          <select
            id="roster-adapter-select"
            className="select"
            value={rosterAdapter}
            onChange={(e) => {
              const nextAdapter = e.target.value as AdapterId;
              if (nextAdapter !== rosterAdapter) {
                setRosterAdapter(nextAdapter);
                setRosterModel('');
                setUseCustomModelInput(false);
              }
            }}
          >
            {ADAPTER_IDS.map((id) => (
              <option key={id} value={id}>
                {engineDisplayName(id)}
              </option>
            ))}
          </select>
        </div>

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

        <div className="field">
          <label htmlFor="roster-effort-select">推理强度</label>
          <select
            id="roster-effort-select"
            className="select roster-effort-select"
            value={effectiveRosterEffort}
            onChange={(e) => setRosterEffort(e.target.value as ReasoningEffort)}
          >
            {supportedEfforts.map((ef) => (
              <option key={ef} value={ef}>
                {ef}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="field">
        <label>圆桌默认立场</label>
        <div
          className="segmented"
          role="group"
          aria-label="圆桌默认立场"
          style={{ justifySelf: 'start' }}
        >
          {(
            [
              ['pro', '正方'],
              ['con', '反方'],
              ['neutral', '中立'],
            ] as const
          ).map(([stanceValue, label]) => (
            <button
              key={stanceValue}
              type="button"
              className="segmented-btn"
              data-stance-option={stanceValue}
              aria-pressed={rosterStance === stanceValue}
              onClick={() => setRosterStance(stanceValue)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <label id="roster-trust-label">信任档位</label>
        <div className="trust-radios" role="radiogroup" aria-labelledby="roster-trust-label">
          {TRUST_MODES.map((mode) => {
            const spec = TRUST_MODE_SPECS[mode];
            return (
              <label key={mode} className={`trust-radio${rosterTrustMode === mode ? ' is-on' : ''}`}>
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
          只读由权限模式或子任务决定；越界统一在回合结束后校验。
        </div>
      </div>

      <div className="field">
        <label htmlFor="roster-prompt-input">人设（怎么说话、干什么）</label>
        <textarea
          id="roster-prompt-input"
          className="textarea textarea-tall"
          placeholder="含一句话职责简介与协作指令，例如：资深全栈工程师，负责代码实现与单元测试，确保改动简洁可靠。"
          value={rosterPrompt}
          onChange={(e) => setRosterPrompt(e.target.value)}
        />
      </div>

      <div className="field">
        <div className="roster-field-label-row">
          <label htmlFor="roster-memo-input">备忘（事实性偏好，会注入每轮上下文）</label>
          <span className="roster-field-meta">
            {memoLoading ? (
              <span>正在读取备忘…</span>
            ) : memoError !== null ? (
              <span className="text-danger">{memoError}</span>
            ) : memoExternalNotice !== null ? (
              <span className="text-secondary">{memoExternalNotice}</span>
            ) : memoUpdatedAt !== null ? (
              <span
                title={`最后修改：${formatFullTimestamp(memoUpdatedAt)} · 保存后下一轮起生效`}
              >
                更新于 {formatRelativeTime(memoUpdatedAt)}
              </span>
            ) : (
              <span>保存后下轮生效</span>
            )}
          </span>
        </div>
        <textarea
          id="roster-memo-input"
          rows={1}
          className="textarea roster-memo-input"
          readOnly={memoLoading}
          placeholder={memoLoading ? '正在读取角色备忘…' : '例如：任何网络写操作都必须显式授权。'}
          value={rosterMemo}
          onChange={(e) => setRosterMemo(e.target.value)}
        />
      </div>

      <div className="field" id="roster-skills-section">
        <label id="roster-skills-label">技能</label>
        <div className="roster-skill-chips" role="group" aria-labelledby="roster-skills-label">
          {displaySkillItems.length === 0 ? (
            <span className="muted text-xs">当前工作台还没有已登记的技能。</span>
          ) : (
            displaySkillItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`roster-skill-toggle${item.bound ? ' is-on' : ''}`}
                aria-pressed={item.bound}
                data-skill-id={item.id}
                data-bound-skill-id={item.bound ? item.id : undefined}
                data-unbind-skill-id={item.bound ? item.id : undefined}
                onClick={() => handleToggleSkill(item.id)}
              >
                {item.bound ? <Check size={12} strokeWidth={2.5} aria-hidden="true" /> : null}
                <span>{item.name}</span>
              </button>
            ))
          )}
        </div>
      </div>

      <RosterAdvancedAndFooter ctrl={ctrl} />
    </form>
  );
}
