import { ArrowLeft, Plus } from 'lucide-react';
import type { ReactElement } from 'react';
import { Button } from '../../shared/ui/index.js';
import { RosterEditorForm } from './RosterEditorForm.js';
import { RosterRoleListColumn } from './RosterRoleListColumn.js';
import { useRosterEditorController } from './useRosterEditorController.js';

export function RosterView(): ReactElement {
  const ctrl = useRosterEditorController();
  const {
    isNarrowViewport,
    narrowView,
    rosterBusy,
    rosterAgents,
    creatingRoster,
    selectedAgent,
    engineProbeByAdapter,
    listScrollerRef,
    detailScrollerRef,
    startNewRosterForm,
    handleSelectRoleRow,
    handleNarrowBackToList,
  } = ctrl;

  const showListColumn = !isNarrowViewport || narrowView === 'list';
  const showDetailColumn = !isNarrowViewport || narrowView === 'detail';

  return (
    <div
      className={`full-view roster-shell${isNarrowViewport ? (narrowView === 'list' ? ' is-narrow-list' : ' is-narrow-detail') : ''}`}
      data-narrow-mode={isNarrowViewport ? narrowView : 'desktop'}
    >
      <div className="view-header v6-settings-view-header">
        <div className="v6-settings-head-row">
          <h2>角色工坊</h2>
          <div className="row-sm shrink-0">
            <Button
              id="btn-roster-create"
              size="sm"
              variant="primary"
              disabled={rosterBusy}
              onClick={startNewRosterForm}
            >
              <Plus size={14} strokeWidth={1.5} />
              <span>新建角色</span>
            </Button>
          </div>
        </div>
        <div className="view-subtitle">
          角色 = 人设（怎么说话、干什么）+ 备忘（事实性偏好）+ 引擎 + 技能 + 信任档 + 默认立场。
        </div>
      </div>

      <div className="split-view roster-split-view" style={{ flex: 1, minHeight: 0 }}>
        {showListColumn ? (
          <RosterRoleListColumn
            listScrollerRef={listScrollerRef}
            rosterAgents={rosterAgents}
            creatingRoster={creatingRoster}
            selectedAgent={selectedAgent}
            engineProbeByAdapter={engineProbeByAdapter}
            onSelectRoleRow={handleSelectRoleRow}
          />
        ) : null}

        {showDetailColumn ? (
          <div ref={detailScrollerRef} className="detail-column scroller roster-detail-column">
            {isNarrowViewport ? (
              <div className="roster-narrow-bar">
                <Button
                  id="btn-roster-back-list"
                  size="sm"
                  variant="ghost"
                  disabled={rosterBusy}
                  onClick={handleNarrowBackToList}
                >
                  <ArrowLeft size={14} strokeWidth={1.5} />
                  <span>返回角色列表</span>
                </Button>
              </div>
            ) : null}

            {!creatingRoster && selectedAgent === null ? (
              <div className="muted text-base">请选择左侧角色，或点击「新建角色」。</div>
            ) : (
              <RosterEditorForm ctrl={ctrl} />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
