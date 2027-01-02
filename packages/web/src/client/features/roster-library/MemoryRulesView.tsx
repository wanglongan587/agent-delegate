import { RefreshCw } from 'lucide-react';
import type { ReactElement } from 'react';
import { Button, EmptyState, SegmentedTabs } from '../../shared/ui/index.js';
import { MemoryDocCard, MemoryReadonlyDisclosures } from './MemoryDocCard.js';
import { DelegationSettings } from './DelegationSettings.js';
import { useMemoryRulesController } from './useMemoryRulesController.js';

import { useState } from 'react';
import { useAppStore } from '../../shared/state/app-store.js';
import { AutomaticMemory } from './AutomaticMemory.js';

export function MemoryRulesView(): ReactElement {
  const tab = useAppStore((s) => s.assetsInitialTab);
  const workspaceId = useAppStore(
    (s) => s.workspaces.find((w) => w.id === s.selectedWorkspaceId)?.id ?? null,
  );
  return (
    <div className="assets-view" id="assets-view" key={tab + workspaceId}>
      <div className="assets-head">
        <SegmentedTabs<'routing' | 'memory'>
          value={tab}
          ariaLabel="委派与记忆"
          items={[
            { value: 'routing', label: '委派' },
            { value: 'memory', label: '记忆' },
          ]}
          onChange={(next) => {
            const app = useAppStore.getState();
            if (next === 'routing') app.openRoutingStudio();
            else app.openMemoryStudio();
          }}
        />
      </div>
      {workspaceId === null ? (
        <EmptyState
          title="先选择一个工作区"
          description="选择工作区后查看委派分工、项目记忆与角色备忘。"
        />
      ) : tab === 'routing' ? (
        <DelegationSettings workspaceId={workspaceId} />
      ) : (
        <MemorySettings workspaceId={workspaceId} />
      )}
    </div>
  );
}
function MemorySettings({ workspaceId }: { workspaceId: string }) {
  const [manual, setManual] = useState(false);
  return (
    <>
      <div className="assets-list" data-workspace-id={workspaceId}>
        {!manual && <AutomaticMemory workspaceId={workspaceId} />}
        <Button
          variant="ghost"
          aria-expanded={manual}
          size="sm"
          data-act="manual-memory"
          onClick={() => useAppStore.getState().requestGuardedAction(() => setManual(!manual))}
        >
          {manual ? '收起手写文档' : '工作区记忆与角色备忘'}
        </Button>
      </div>
      {manual && <ManualMemory />}
    </>
  );
}
function ManualMemory() {
  const ctrl = useMemoryRulesController();
  const {
    workspace,
    workspaceId,
    memory,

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

    draftValidation,
    requiresEmptyConfirm,
    editorRef,
    fetchWorkspaceMemoryForId,
    fetchAgentMemos,

    startEdit,
    cancelEdit,
    handleSave,
    handleCopyPath,
    acceptExternalConflict,
  } = ctrl;

  if (!workspace) return null;
  const isLoadingInitial = (memoryLoading || memosLoading) && entries.length === 0;
  return (
    <>
      <div className="assets-head">
        <details className="assets-honesty-disclosure">
          <summary className="assets-honesty-summary">审计字段缺口说明</summary>
          <p className="assets-honesty" id="assets-audit-note">
            审计字段目前只有「最后修改时间」与来源文件：修改者、影响回合数、谁在用都还没有后端记录，
            所以不显示；「注入范围」只按注入机制推导，不是使用记录。
          </p>
        </details>
      </div>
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
  );
}
