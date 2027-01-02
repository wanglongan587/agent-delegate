import { RefreshCw } from 'lucide-react';
import type { ReactElement } from 'react';
import { Button, EmptyState, SegmentedTabs } from '../../shared/ui/index.js';
import { MemoryDocCard, MemoryReadonlyDisclosures } from './MemoryDocCard.js';
import { RoutingGroupEditor } from './RoutingGroupEditor.js';
import { useMemoryRulesController } from './useMemoryRulesController.js';
import { WorkspaceLessonsSection } from './WorkspaceLessonsSection.js';

export function MemoryRulesView(): ReactElement {
  const ctrl = useMemoryRulesController();
  const {
    workspace,
    workspaceId,
    memory,
    assetsInitialTab,
    rosterAgents,
    skills,
    entries,
    uniqueMcpRefs,
    memoErrors,
    memoryLoading,
    memosLoading,
    editingKey,
    draft,
    setDraft,
    savingKey,
    savedKey,
    loadError,
    copiedPathKey,
    confirmEmptySaveKey,
    setConfirmEmptySaveKey,
    externalConflict,
    setIsRoutingDirty,
    showRoutingSection,
    showMemorySection,
    showLessonsSection,
    draftValidation,
    requiresEmptyConfirm,
    editorRef,
    fetchWorkspaceMemoryForId,
    fetchAgentMemos,
    handleTabChange,
    startEdit,
    cancelEdit,
    handleSave,
    handleCopyPath,
    acceptExternalConflict,
  } = ctrl;

  if (workspace === null) {
    return (
      <div className="assets-view" id="assets-view">
        <div className="assets-head">
          <h1>记忆与规则</h1>
          <p className="assets-sub">
            改这里的任何一条，都会改变 agent 下一次的行为。全部是明文 Markdown，没有向量黑盒。
          </p>
        </div>
        <EmptyState
          title="先选择一个工作区"
          description="记忆与规则按工作区保存：左侧选中一个工作区后，这里会出现它的工作区记忆与角色备忘。"
        />
      </div>
    );
  }

  const isLoadingInitial = (memoryLoading || memosLoading) && entries.length === 0;

  return (
    <div className="assets-view" id="assets-view">
      <div className="assets-head">
        <h1>记忆与规则</h1>
        <p className="assets-sub">
          在这里配置跨引擎任务委派路由组，并编辑工作区记忆与角色备忘；所有规则立即或下一轮起生效。
        </p>
        <div className="assets-tabs-bar">
          <SegmentedTabs<'all' | 'routing' | 'memory' | 'lessons'>
            value={assetsInitialTab}
            ariaLabel="记忆与规则视图切换"
            items={[
              { value: 'all', label: '路由与记忆' },
              { value: 'routing', label: '委派路由组' },
              { value: 'memory', label: '记忆与备忘' },
              { value: 'lessons', label: '错题晋升' },
            ]}
            onChange={handleTabChange}
          />
        </div>
        {showMemorySection ? (
          <details className="assets-honesty-disclosure">
            <summary className="assets-honesty-summary">审计字段缺口说明</summary>
            <p className="assets-honesty" id="assets-audit-note">
              审计字段目前只有「最后修改时间」与来源文件：修改者、影响回合数、谁在用都还没有后端记录，
              所以不显示；「注入范围」只按注入机制推导，不是使用记录。
            </p>
          </details>
        ) : null}
      </div>

      {showLessonsSection ? <WorkspaceLessonsSection workspaceId={workspaceId} /> : null}

      {showRoutingSection ? (
        <RoutingGroupEditor workspaceId={workspaceId} onDirtyChange={setIsRoutingDirty} />
      ) : null}

      {showMemorySection ? (
        <>
          {loadError !== null ? (
            <div className="assets-error" role="alert">
              <span>{loadError}</span>
              <Button
                size="sm"
                variant="ghost"
                loading={memoryLoading}
                onClick={() => {
                  if (workspaceId !== null) {
                    void fetchWorkspaceMemoryForId(workspaceId);
                  }
                }}
              >
                <RefreshCw size={13} strokeWidth={1.6} />
                <span>重试</span>
              </Button>
            </div>
          ) : null}

          <div className="assets-list" id="assets-list">
            {entries.map((entry) => {
              const isEditing = editingKey === entry.key;
              const isThisSaving = savingKey === entry.key;
              const otherSaving = savingKey !== null && savingKey !== entry.key;
              const conflictHere =
                isEditing && externalConflict !== null && externalConflict.key === entry.key
                  ? externalConflict
                  : null;
              return (
                <MemoryDocCard
                  key={entry.key}
                  entry={entry}
                  isEditing={isEditing}
                  isThisSaving={isThisSaving}
                  otherSaving={otherSaving}
                  conflictHere={conflictHere}
                  draft={draft}
                  draftValidation={draftValidation}
                  requiresEmptyConfirm={requiresEmptyConfirm}
                  confirmEmptySaveKey={confirmEmptySaveKey}
                  copiedPathKey={copiedPathKey}
                  savedKey={savedKey}
                  editorRef={editorRef}
                  onChangeDraft={(val) => {
                    setDraft(val);
                    if (confirmEmptySaveKey !== null) setConfirmEmptySaveKey(null);
                  }}
                  onStartEdit={startEdit}
                  onCancelEdit={cancelEdit}
                  onSave={(e) => void handleSave(e)}
                  onCopyPath={(k, p) => void handleCopyPath(k, p)}
                  onAcceptConflict={acceptExternalConflict}
                />
              );
            })}

            {isLoadingInitial ? (
              <div className="assets-loading">正在读取记忆与备忘…</div>
            ) : entries.length === 0 && loadError === null ? (
              <EmptyState
                title="当前还没有可显示的记忆文档"
                description="未能获取到工作区记忆或角色备忘，可点击下方重新读取。"
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      if (workspaceId !== null) {
                        void fetchWorkspaceMemoryForId(workspaceId);
                        void fetchAgentMemos(rosterAgents);
                      }
                    }}
                  >
                    <RefreshCw size={13} strokeWidth={1.6} />
                    <span>重新读取</span>
                  </Button>
                }
              />
            ) : null}
          </div>

          <MemoryReadonlyDisclosures
            workspace={workspace}
            memory={memory}
            skills={skills}
            uniqueMcpRefs={uniqueMcpRefs}
          />

          {Object.keys(memoErrors).length > 0 ? (
            <div className="assets-error" role="alert">
              <span>
                部分角色备忘读取失败：
                {Object.entries(memoErrors)
                  .map(
                    ([agentId, message]) =>
                      `${rosterAgents.find((a) => a.id === agentId)?.displayName ?? agentId}：${message}`,
                  )
                  .join('；')}
              </span>
              <Button
                size="sm"
                variant="ghost"
                loading={memosLoading}
                onClick={() => {
                  const failedAgents = rosterAgents.filter((a) => a.id in memoErrors);
                  void fetchAgentMemos(failedAgents.length > 0 ? failedAgents : rosterAgents);
                }}
              >
                <RefreshCw size={13} strokeWidth={1.6} />
                <span>重试</span>
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
