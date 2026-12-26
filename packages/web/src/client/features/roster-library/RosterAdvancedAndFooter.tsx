import type { RoleExecutionTarget } from '@agent-delegate/contracts';
import { AlertTriangle, Check, ChevronRight, RotateCcw, Trash2 } from 'lucide-react';
import type { ReactElement } from 'react';
import { Button } from '../../shared/ui/index.js';
import { plannerIncompatibleMessage } from './roster-specs.js';
import type { RosterEditorController } from './useRosterEditorController.js';

export function RosterAdvancedAndFooter({
  ctrl,
}: {
  readonly ctrl: RosterEditorController;
}): ReactElement {
  const {
    selectedAgent,
    creatingRoster,
    setCreatingRoster,
    rosterAdapter,
    rosterCanDelegate,
    setRosterCanDelegate,
    rosterSpecialty,
    setRosterSpecialty,
    rosterPermissionMode,
    setRosterPermissionMode,
    rosterExecutionTarget,
    setRosterExecutionTarget,
    advancedOpen,
    setAdvancedOpen,
    effectiveAdvancedOpen,
    forceAdvancedOpen,
    plannerCapabilityChecking,
    plannerIncompatible,
    partialMemoWarning,
    setPartialMemoWarning,
    savedFeedback,
    setSavedFeedback,
    setRosterError,
    isDirty,
    rosterBusy,
    memoRetrying,
    confirmDeleteRosterId,
    setConfirmDeleteRosterId,
    requestGuardedAction,
    hydrateFormFromAgent,
    openNewRosterFormUnchecked,
    handleResetDraft,
    handleRetryMemoOnly,
    handleConfirmDeleteRoster,
  } = ctrl;

  return (
    <>
      <details
        className="roster-advanced-details"
        open={effectiveAdvancedOpen}
        onToggle={(e) => {
          if (forceAdvancedOpen) {
            return;
          }
          const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
          if (nextOpen !== advancedOpen) {
            setAdvancedOpen(nextOpen);
          }
        }}
      >
        <summary className="roster-advanced-summary">
          <span className="roster-advanced-summary__lead">
            <ChevronRight
              size={14}
              strokeWidth={1.7}
              className="roster-advanced-summary__chevron"
              aria-hidden="true"
            />
            <span className="roster-advanced-summary__title">委派与高级配置</span>
          </span>
          <span className="roster-advanced-summary__meta">
            {rosterCanDelegate ? '可担任 Planner' : '仅专家/群聊'} ·{' '}
            {rosterPermissionMode === 'readonly_review' ? '只读设计/审核' : '代码读写开发'} ·{' '}
            {rosterExecutionTarget === 'antigravity_ide' ? 'Antigravity IDE' : '无头 CLI'}
          </span>
        </summary>
        <div className="roster-advanced-body">
          <div className="field roster-planner-field">
            <label className="checkbox-label roster-checkbox-label" htmlFor="roster-can-delegate">
              <input
                id="roster-can-delegate"
                type="checkbox"
                checked={rosterCanDelegate}
                onChange={(e) => setRosterCanDelegate(e.target.checked)}
              />
              <span>可担任 Planner（可委派）</span>
            </label>
            {plannerCapabilityChecking ? (
              <div className="field-hint" role="status">
                正在检测本地引擎的 Planner MCP 能力…
              </div>
            ) : plannerIncompatible ? (
              <div id="roster-planner-incompat-warning" role="alert" className="form-error">
                {plannerIncompatibleMessage(rosterAdapter)}
              </div>
            ) : (
              <div className="field-hint">
                Planner 角色需要支持 MCP 工具的引擎（Google Antigravity / Claude Code / OpenAI Codex / OpenCode / 支持内置 MCP 的 Pi Coding Agent）。取消勾选后该角色仅作为专家或群聊成员执行，可选任意引擎。
              </div>
            )}
          </div>

          <div className="field">
            <label htmlFor="roster-specialty-input">适用任务范围（whenToUse）</label>
            <input
              id="roster-specialty-input"
              className="input"
              placeholder="例如：负责前端页面开发、组件样式与交互体验，或高难方案审核"
              value={rosterSpecialty}
              onChange={(e) => setRosterSpecialty(e.target.value)}
            />
          </div>

          <div className="field">
            <label>权限模式</label>
            <div className="segmented" role="radiogroup" aria-label="角色权限模式">
              <button
                type="button"
                role="radio"
                aria-checked={rosterPermissionMode === 'readonly_review'}
                className="segmented-btn"
                onClick={() => setRosterPermissionMode('readonly_review')}
              >
                只读设计 / 审核
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={rosterPermissionMode === 'workspace_write'}
                className="segmented-btn"
                onClick={() => setRosterPermissionMode('workspace_write')}
              >
                代码读写开发
              </button>
            </div>
          </div>

          <div className="field">
            <label htmlFor="roster-exec-target-select">执行通道</label>
            <select
              id="roster-exec-target-select"
              className="select"
              value={rosterExecutionTarget}
              onChange={(e) => setRosterExecutionTarget(e.target.value as RoleExecutionTarget)}
            >
              <option value="headless_cli">无头 CLI 模型执行（支持并发工作树）</option>
              <option value="antigravity_ide">唤起 Antigravity IDE 伴生窗口</option>
            </select>
          </div>
        </div>
      </details>

      <div className="roster-save-bar">
        <div className="roster-save-bar__status">
          {partialMemoWarning !== null ? (
            <div
              className="roster-partial-warning"
              role="alert"
              data-roster-save-status="partial"
            >
              <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>{partialMemoWarning}</span>
              {selectedAgent !== null ? (
                <Button
                  id="btn-roster-retry-memo"
                  size="sm"
                  variant="ghost"
                  loading={memoRetrying}
                  disabled={rosterBusy || memoRetrying}
                  onClick={() => {
                    void handleRetryMemoOnly(selectedAgent.id);
                  }}
                >
                  仅重试保存备忘
                </Button>
              ) : null}
            </div>
          ) : savedFeedback !== null && !isDirty ? (
            <span
              className="roster-save-feedback roster-save-feedback--saved"
              role="status"
              data-roster-save-status="saved"
            >
              <Check size={14} strokeWidth={1.8} aria-hidden="true" />
              <span>{savedFeedback}</span>
            </span>
          ) : isDirty ? (
            <span
              className="roster-save-feedback roster-save-feedback--dirty"
              role="status"
              data-roster-save-status="dirty"
            >
              有未保存修改
            </span>
          ) : null}
        </div>

        <div className="row-between" style={{ width: '100%', flexWrap: 'wrap', gap: '10px' }}>
          <div>
            {!creatingRoster && selectedAgent !== null ? (
              confirmDeleteRosterId === selectedAgent.id ? (
                <div className="roster-delete-confirm">
                  <span className="text-danger text-xs">
                    确认删除「{selectedAgent.displayName}」？角色配置与备忘文件将永久移除且不可恢复（若仍被历史对话、计划或子任务引用则无法删除，可改用停用）。
                  </span>
                  <div className="row-xs">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={rosterBusy}
                      onClick={() => setConfirmDeleteRosterId(null)}
                    >
                      取消
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      loading={rosterBusy}
                      onClick={() => {
                        void handleConfirmDeleteRoster(selectedAgent);
                      }}
                    >
                      确认删除
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={rosterBusy}
                  onClick={() => setConfirmDeleteRosterId(selectedAgent.id)}
                >
                  <Trash2 size={14} strokeWidth={1.5} />
                  <span>删除角色</span>
                </Button>
              )
            ) : null}
          </div>

          <div className="row-sm">
            {isDirty ? (
              <Button
                id="btn-roster-reset-draft"
                size="sm"
                variant="ghost"
                disabled={rosterBusy}
                onClick={handleResetDraft}
              >
                <RotateCcw size={13} strokeWidth={1.5} />
                <span>还原修改</span>
              </Button>
            ) : null}
            {creatingRoster ? (
              <Button
                id="btn-roster-cancel-create"
                size="sm"
                disabled={rosterBusy}
                onClick={() => {
                  requestGuardedAction(() => {
                    setCreatingRoster(false);
                    setRosterError(null);
                    setSavedFeedback(null);
                    setPartialMemoWarning(null);
                    if (selectedAgent !== null) {
                      hydrateFormFromAgent(selectedAgent);
                    } else {
                      openNewRosterFormUnchecked();
                      setCreatingRoster(false);
                    }
                  });
                }}
              >
                取消
              </Button>
            ) : null}
            <Button
              id="btn-roster-save"
              type="submit"
              size="sm"
              variant="primary"
              loading={rosterBusy}
              disabled={rosterBusy || plannerIncompatible || plannerCapabilityChecking}
            >
              {creatingRoster ? '创建角色' : '保存修改'}
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
