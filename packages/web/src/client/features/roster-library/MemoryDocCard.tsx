import type { Skill, Workspace, WorkspaceMemory } from '@agent-delegate/contracts';
import { AlertTriangle, BookOpen, Check, Copy, FileText, Pencil, Save, Undo2 } from 'lucide-react';
import type { ReactElement, RefObject } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import {
  formatMemoryByteCount,
  type MemoryMarkdownValidation,
} from '../../shared/lib/workspace-memory.js';
import { Button } from '../../shared/ui/index.js';
import {
  type AggregatedMcpRef,
  type DocEntry,
  editorDomId,
  type ExternalConflict,
  formatShortDocPath,
} from './memory-rules-helpers.js';

interface MemoryDocCardProps {
  readonly entry: DocEntry;
  readonly isEditing: boolean;
  readonly isThisSaving: boolean;
  readonly otherSaving: boolean;
  readonly conflictHere: ExternalConflict | null;
  readonly draft: string;
  readonly draftValidation: MemoryMarkdownValidation;
  readonly requiresEmptyConfirm: boolean;
  readonly confirmEmptySaveKey: string | null;
  readonly copiedPathKey: string | null;
  readonly savedKey: string | null;
  readonly editorRef: RefObject<HTMLTextAreaElement | null>;
  readonly onChangeDraft: (val: string) => void;
  readonly onStartEdit: (entry: DocEntry) => void;
  readonly onCancelEdit: () => void;
  readonly onSave: (entry: DocEntry) => void;
  readonly onCopyPath: (entryKey: string, fullPath: string) => void;
  readonly onAcceptConflict: (conflict: ExternalConflict) => void;
}

export function MemoryDocCard({
  entry,
  isEditing,
  isThisSaving,
  otherSaving,
  conflictHere,
  draft,
  draftValidation,
  requiresEmptyConfirm,
  confirmEmptySaveKey,
  copiedPathKey,
  savedKey,
  editorRef,
  onChangeDraft,
  onStartEdit,
  onCancelEdit,
  onSave,
  onCopyPath,
  onAcceptConflict,
}: MemoryDocCardProps): ReactElement {
  const shortPath = formatShortDocPath(entry.filePath);

  return (
    <section
      className={`assets-doc${entry.agentDisabled ? ' assets-doc--disabled' : ''}`}
      data-doc-key={entry.key}
      aria-label={entry.title}
    >
      <header className="assets-doc__head">
        {entry.monogram !== undefined ? (
          <span className="desk-mono-badge" aria-hidden="true">
            {entry.monogram}
          </span>
        ) : (
          <BookOpen size={14} strokeWidth={1.5} aria-hidden="true" />
        )}
        <span className="assets-doc__title">{entry.title}</span>
        {entry.title.startsWith(entry.sourceLabel) ? null : (
          <span className="chip">{entry.sourceLabel}</span>
        )}
        {entry.agentDisabled ? <span className="chip">角色已禁用</span> : null}

        <div className="assets-doc__head-actions">
          {isEditing ? (
            <>
              <Button
                size="sm"
                variant="primary"
                data-save-key={entry.key}
                loading={isThisSaving}
                disabled={isThisSaving || draftValidation.exceedsLimit}
                onClick={() => onSave(entry)}
              >
                <Save size={14} strokeWidth={1.5} />
                <span>{confirmEmptySaveKey === entry.key ? '确认清空并保存' : '保存'}</span>
              </Button>
              <Button size="sm" variant="ghost" disabled={isThisSaving} onClick={onCancelEdit}>
                <Undo2 size={14} strokeWidth={1.5} />
                <span>取消</span>
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              data-edit-key={entry.key}
              disabled={otherSaving}
              onClick={() => onStartEdit(entry)}
            >
              <Pencil size={14} strokeWidth={1.5} />
              <span>编辑</span>
            </Button>
          )}
        </div>
      </header>

      {isEditing ? (
        <div className="stack-xs">
          {conflictHere !== null ? (
            <div className="assets-conflict" role="alert" data-assets-conflict={entry.key}>
              <div className="row-xs">
                <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>
                  外部已更新此文档（{formatRelativeTime(conflictHere.latestUpdatedAt)}
                  ），你的草稿已保留。
                </span>
              </div>
              <div className="row-xs">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isThisSaving}
                  onClick={() => onAcceptConflict(conflictHere)}
                >
                  加载最新版本（放弃草稿）
                </Button>
              </div>
            </div>
          ) : null}

          <textarea
            ref={editorRef}
            className="assets-doc__editor"
            id={editorDomId(entry.key)}
            data-editor-key={entry.key}
            aria-label={`编辑 ${entry.title}`}
            value={draft}
            onChange={(e) => onChangeDraft(e.target.value)}
            rows={8}
          />

          <div className="assets-doc__editor-meta">
            <span
              className={`mono text-xs${draftValidation.exceedsLimit ? ' text-danger' : ' muted'}`}
              data-byte-count={draftValidation.bytes}
            >
              {formatMemoryByteCount(draftValidation.bytes)} / 1 MiB
            </span>
            {draftValidation.exceedsLimit ? (
              <span className="text-danger text-xs" role="alert">
                超出 1 MiB（{draftValidation.maxBytes} 字节）上限，请精简后再保存。
              </span>
            ) : requiresEmptyConfirm ? (
              <span className="text-danger text-xs" role="status">
                {confirmEmptySaveKey === entry.key
                  ? '再次点击「确认清空并保存」将覆盖并清空原文档。'
                  : '当前内容为空，保存后将清空原文档内容。'}
              </span>
            ) : null}
          </div>
        </div>
      ) : entry.content.trim().length > 0 ? (
        <pre className="assets-doc__body">{entry.content}</pre>
      ) : (
        <p className="assets-doc__empty">（空）</p>
      )}

      <div className="assets-doc__meta">
        <span className="assets-doc__used" data-field="injection-scope">
          注入范围（按注入机制推导，非使用记录）：{entry.usedByLabel}
        </span>
        <span
          className="assets-doc__updated"
          data-updated-at={entry.updatedAt}
          title={formatFullTimestamp(entry.updatedAt)}
        >
          最后修改：{formatRelativeTime(entry.updatedAt)}
        </span>
        <span className="assets-doc__path-wrap">
          <span className="assets-doc__path mono" title={entry.filePath}>
            来源：{shortPath}
          </span>
          <button
            type="button"
            className="assets-doc__copy-path"
            title={`复制完整路径：${entry.filePath}`}
            aria-label={`复制 ${entry.title} 的完整文件路径`}
            onClick={() => onCopyPath(entry.key, entry.filePath)}
          >
            {copiedPathKey === entry.key ? (
              <Check size={12} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
            )}
            <span>{copiedPathKey === entry.key ? '已复制' : '复制路径'}</span>
          </button>
        </span>
      </div>

      {savedKey === entry.key ? (
        <footer className="assets-doc__foot">
          <span className="assets-doc__saved" data-saved-key={entry.key}>
            已保存，下一轮起生效
          </span>
        </footer>
      ) : null}
    </section>
  );
}

export function MemoryReadonlyDisclosures({
  workspace,
  memory,
  skills,
  uniqueMcpRefs,
}: {
  readonly workspace: Workspace;
  readonly memory: WorkspaceMemory | null;
  readonly skills: readonly Skill[];
  readonly uniqueMcpRefs: readonly AggregatedMcpRef[];
}): ReactElement {
  return (
    <>
      {workspace.repoPath !== null ? (
        <section className="assets-doc assets-doc--readonly" aria-label="仓库文档同步">
          <header className="assets-doc__head">
            <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
            <span className="assets-doc__title">仓库文档同步</span>
            <span className="chip">只读</span>
          </header>
          <p className="assets-doc__note">
            AGENTS.md / CLAUDE.md 通过记忆同步参与上下文，不在这里单独编辑。
          </p>
          <div className="assets-doc__meta">
            <span>
              已链接的仓库文档：
              {workspace.linkedRepoDocPaths.length > 0 ? (
                <span className="mono">{workspace.linkedRepoDocPaths.join('、')}</span>
              ) : (
                '（无）'
              )}
            </span>
            <span>
              记忆同步来源：
              {memory?.syncedRepoDocPath ? (
                <span className="mono">{memory.syncedRepoDocPath}</span>
              ) : (
                '（未同步）'
              )}
            </span>
          </div>
        </section>
      ) : null}

      <details className="assets-doc assets-doc--readonly">
        <summary className="assets-doc__summary">技能与 MCP（本轮只读，不做管理）</summary>
        <div className="assets-skills">
          <div className="assets-skills__group">
            <span className="assets-doc__note">技能包</span>
            {skills.length === 0 ? (
              <span className="assets-doc__note">当前没有已登记的技能。</span>
            ) : (
              skills.map((skill) => (
                <div key={skill.id} className="assets-skill">
                  <span className="assets-skill__name mono">{skill.name}</span>
                  <span className="assets-skill__desc">{skill.description}</span>
                </div>
              ))
            )}
          </div>
          <div className="assets-skills__group" data-assets-mcp-list>
            <span className="assets-doc__note">MCP 服务（按角色挂载汇总，只读）</span>
            {uniqueMcpRefs.length === 0 ? (
              <span className="assets-doc__note">当前没有任何角色挂载外部 MCP 服务。</span>
            ) : (
              uniqueMcpRefs.map((mcp) => (
                <div key={mcp.key} className="assets-skill">
                  <span className="assets-skill__name mono">{mcp.id}</span>
                  <span className="chip">{mcp.transport}</span>
                  <span className="assets-skill__desc mono">{mcp.endpoint}</span>
                  <span className="assets-doc__note">（{mcp.agentNames.join('、')}）</span>
                </div>
              ))
            )}
          </div>
        </div>
      </details>
    </>
  );
}
