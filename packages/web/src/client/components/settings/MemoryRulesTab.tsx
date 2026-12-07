import type {
  AssetSyncRecord,
  AssetTargetCliId,
  CreateMemoryAssetRequestInput,
  MemoryAssetBlock,
  MemoryAssetScope,
  MemoryGuardrailWarning,
  RosterAgent,
  UpdateMemoryAssetRequest,
  Workspace,
} from '@agent-delegate/shared';
import {
  AlertTriangle,
  ArrowDownToLine,
  BookOpen,
  Link2,
  Plus,
  Save,
  Trash2,
  Upload,
} from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { Badge, Button } from '../ui/index.js';
import { ASSET_CLI_COLUMNS } from './SkillsMatrixTab.js';

export interface MemoryRulesTabProps {
  readonly blocks: readonly MemoryAssetBlock[];
  readonly syncRecords: readonly AssetSyncRecord[];
  readonly warnings: readonly MemoryGuardrailWarning[];
  readonly workspaces: readonly Workspace[];
  readonly rosterAgents: readonly RosterAgent[];
  readonly syncing: boolean;
  readonly mutating: boolean;
  readonly onCreateBlock: (req: CreateMemoryAssetRequestInput) => Promise<MemoryAssetBlock>;
  readonly onUpdateBlock: (id: string, patch: UpdateMemoryAssetRequest) => Promise<MemoryAssetBlock>;
  readonly onDeleteBlock: (id: string) => Promise<void>;
  readonly onSyncBlocks: (opts: {
    readonly blockIds?: readonly string[];
    readonly targetClis: readonly AssetTargetCliId[];
    readonly injectAgentsBridge?: boolean;
    readonly bridgeTargetDir?: string;
    readonly forceOverwrite?: boolean;
  }) => Promise<void>;
  readonly onAbsorbMemory: (memoryBlockId: string, targetCli: AssetTargetCliId) => Promise<void>;
  readonly onOpenMemoryDrawer?: () => void;
}

const CODEX_LIMIT_BYTES = 32 * 1024;
const CLAUDE_LIMIT_LINES = 200;

function computeUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function computeLineCount(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split(/\r?\n/).length;
}

function hasCursorFrontmatter(text: string): boolean {
  return /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(text);
}

function scopeLabel(scope: MemoryAssetScope): string {
  switch (scope) {
    case 'global':
      return '全局 Global';
    case 'workspace':
      return '工作区 Workspace';
    case 'role':
      return '角色 Role';
  }
}

export function MemoryRulesTab({
  blocks,
  syncRecords,
  warnings,
  workspaces,
  rosterAgents,
  syncing,
  mutating,
  onCreateBlock,
  onUpdateBlock,
  onDeleteBlock,
  onSyncBlocks,
  onAbsorbMemory,
  onOpenMemoryDrawer,
}: MemoryRulesTabProps): ReactElement {
  const [scopeFilter, setScopeFilter] = useState<'all' | MemoryAssetScope>('all');
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);

  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [scope, setScope] = useState<MemoryAssetScope>('global');
  const [targetId, setTargetId] = useState<string>('');
  const [priority, setPriority] = useState(100);
  const [enabled, setEnabled] = useState(true);
  const [contentMd, setContentMd] = useState('');
  const [injectAgentsBridge, setInjectAgentsBridge] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const filteredBlocks = useMemo(() => {
    if (scopeFilter === 'all') {
      return blocks;
    }
    return blocks.filter((b) => b.scope === scopeFilter);
  }, [blocks, scopeFilter]);

  const activeBlock = useMemo(() => {
    if (creatingNew) {
      return null;
    }
    if (selectedBlockId !== null) {
      const found = filteredBlocks.find((b) => b.id === selectedBlockId);
      if (found !== undefined) {
        return found;
      }
    }
    return filteredBlocks[0] ?? null;
  }, [creatingNew, selectedBlockId, filteredBlocks]);

  useEffect(() => {
    if (creatingNew) {
      return;
    }
    if (activeBlock !== null) {
      setName(activeBlock.name);
      setTitle(activeBlock.title);
      setScope(activeBlock.scope);
      setTargetId(activeBlock.targetId ?? '');
      setPriority(activeBlock.priority);
      setEnabled(activeBlock.enabled);
      setContentMd(activeBlock.contentMd);
      setConfirmDelete(false);
      setFormError(null);
    } else {
      setName('');
      setTitle('');
      setContentMd('');
      setTargetId('');
    }
  }, [activeBlock?.id, activeBlock?.updatedAt, creatingNew]);

  const syncByBlockAndCli = useMemo(() => {
    const map = new Map<string, AssetSyncRecord>();
    for (const rec of syncRecords) {
      if (rec.assetKind === 'memory_block') {
        map.set(`${rec.assetId}:${rec.targetCli}`, rec);
      }
    }
    return map;
  }, [syncRecords]);

  const liveBytes = computeUtf8Bytes(contentMd);
  const liveLines = computeLineCount(contentMd);
  const missingCursorFrontmatter = contentMd.trim().length > 0 && !hasCursorFrontmatter(contentMd);
  const exceedsCodexLimit = liveBytes > CODEX_LIMIT_BYTES;
  const exceedsClaudeLimit = liveLines > CLAUDE_LIMIT_LINES;

  const totalEnabledBytes = useMemo(
    () =>
      blocks
        .filter((b) => b.enabled)
        .reduce((acc, b) => acc + computeUtf8Bytes(b.contentMd), 0),
    [blocks],
  );
  const codexPct = Math.min(100, Math.round((totalEnabledBytes / CODEX_LIMIT_BYTES) * 100));

  function startNewBlock(): void {
    setCreatingNew(true);
    setSelectedBlockId(null);
    setName('');
    setTitle('');
    setScope(scopeFilter === 'all' ? 'global' : scopeFilter);
    setTargetId('');
    setPriority(100);
    setEnabled(true);
    setContentMd('# Rule Title\n\n');
    setConfirmDelete(false);
    setFormError(null);
  }

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFormError(null);
    const cleanName = name.trim();
    const cleanTitle = title.trim();
    if (cleanName.length === 0 || cleanTitle.length === 0) {
      setFormError('标识名（name）与标题（title）不能为空。');
      return;
    }

    try {
      if (creatingNew || activeBlock === null) {
        const created = await onCreateBlock({
          name: cleanName,
          title: cleanTitle,
          scope,
          targetId: scope === 'global' || targetId.trim().length === 0 ? null : targetId.trim(),
          contentMd,
          priority: Number.isFinite(priority) ? Math.trunc(priority) : 100,
          enabled,
        });
        setCreatingNew(false);
        setSelectedBlockId(created.id);
      } else {
        const updated = await onUpdateBlock(activeBlock.id, {
          name: cleanName,
          title: cleanTitle,
          scope,
          targetId: scope === 'global' || targetId.trim().length === 0 ? null : targetId.trim(),
          contentMd,
          priority: Number.isFinite(priority) ? Math.trunc(priority) : 100,
          enabled,
        });
        setSelectedBlockId(updated.id);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存记忆规则块失败。');
    }
  }

  const busy = syncing || mutating;
  const activeWsRepoPath = workspaces.find((w) => w.repoPath !== null)?.repoPath ?? undefined;

  return (
    <div className="studio-content">
      <section className="studio-section">
        <div className="studio-section-head">
          <div>
            <h3>跨端记忆与规则护栏 ({blocks.length})</h3>
            <div className="secondary text-base" style={{ marginTop: '2px' }}>
              实时计算 UTF-8 字节与行数，自动检测 Codex 32 KiB、Claude 200 行与 Cursor .mdc frontmatter 护栏
            </div>
          </div>
          <div className="row-wrap">
            {onOpenMemoryDrawer ? (
              <Button size="sm" onClick={onOpenMemoryDrawer}>
                <BookOpen size={14} strokeWidth={1.5} />
                <span>打开工作区/角色记忆抽屉</span>
              </Button>
            ) : null}
            <Button size="sm" variant="primary" onClick={startNewBlock}>
              <Plus size={14} strokeWidth={1.5} />
              <span>新建记忆块</span>
            </Button>
          </div>
        </div>

        <div className="guardrail-grid">
          <div className="stack-xs">
            <div className="row-between text-xs">
              <span>Codex 启用总量上限 (32 KiB)</span>
              <span className="mono">
                {(totalEnabledBytes / 1024).toFixed(1)} / 32.0 KiB
              </span>
            </div>
            <div className="meter-bar">
              <div
                className={`meter-fill${codexPct > 85 ? ' meter-fill--warn' : ''}`}
                style={{ width: `${codexPct}%` }}
              />
            </div>
          </div>

          <div className="stack-xs">
            <div className="row-between text-xs">
              <span>当前编辑草稿字节 / 行数</span>
              <span className="mono">
                {liveBytes} B ({(liveBytes / 1024).toFixed(1)} KiB) · {liveLines} 行
              </span>
            </div>
            <div className="row-wrap">
              {exceedsCodexLimit ? (
                <Badge variant="warning" className="mono">
                  <AlertTriangle size={14} strokeWidth={1.5} />
                  <span>CODEX_32KIB_LIMIT</span>
                </Badge>
              ) : null}
              {exceedsClaudeLimit ? (
                <Badge variant="warning" className="mono">
                  <AlertTriangle size={14} strokeWidth={1.5} />
                  <span>CLAUDE_200_LINES_LIMIT</span>
                </Badge>
              ) : null}
              {missingCursorFrontmatter ? (
                <Badge variant="info" className="mono">
                  <span>CURSOR_MDC_FRONTMATTER</span>
                </Badge>
              ) : null}
              {!exceedsCodexLimit && !exceedsClaudeLimit && !missingCursorFrontmatter ? (
                <Badge variant="success">全部平台护栏通过</Badge>
              ) : null}
            </div>
          </div>
        </div>

        {warnings.length > 0 ? (
          <div className="status-banner warning">
            <div className="row-wrap">
              <AlertTriangle size={14} strokeWidth={1.5} className="text-warning shrink-0" />
              {warnings.map((w, idx) => (
                <Badge key={`${w.targetCli}-${w.code}-${idx}`} variant="warning" className="mono">
                  {w.targetCli} · {w.code} ({w.actualValue}/{w.thresholdValue})
                </Badge>
              ))}
            </div>
          </div>
        ) : null}

        <div className="row-between-wrap">
          <div className="tabs-row" role="tablist" aria-label="记忆作用域筛选" style={{ borderBottom: 'none', paddingBottom: 0 }}>
            {(
              [
                { id: 'all', label: `全部 (${blocks.length})` },
                { id: 'global', label: '全局 Global' },
                { id: 'workspace', label: '工作区 Workspace' },
                { id: 'role', label: '角色 Role' },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={scopeFilter === f.id}
                className={`tab-pill${scopeFilter === f.id ? ' active' : ''}`}
                onClick={() => setScopeFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="row-wrap">
            <label className="checkbox-label">
              <input
                type="checkbox"
                className="matrix-check"
                checked={injectAgentsBridge}
                onChange={(e) => setInjectAgentsBridge(e.target.checked)}
              />
              <span>同步时注入 @AGENTS.md 桥接</span>
            </label>
            <Button
              size="sm"
              loading={syncing}
              disabled={busy || blocks.length === 0}
              onClick={() => {
                void onSyncBlocks({
                  ...(activeBlock !== null ? { blockIds: [activeBlock.id] } : {}),
                  targetClis: ASSET_CLI_COLUMNS.map((c) => c.id),
                  injectAgentsBridge,
                  ...(activeWsRepoPath !== undefined ? { bridgeTargetDir: activeWsRepoPath } : {}),
                });
              }}
            >
              <Link2 size={14} strokeWidth={1.5} />
              <span>同步当前规则至 6 端</span>
            </Button>
          </div>
        </div>
      </section>

      <div className="memory-split-grid">
        <div className="memory-list-col">
          {filteredBlocks.length === 0 ? (
            <div className="muted text-base" style={{ padding: '16px' }}>
              当前筛选下暂无记忆规则块。
            </div>
          ) : (
            filteredBlocks.map((block) => {
              const isSelected = !creatingNew && activeBlock?.id === block.id;
              const blockBytes = computeUtf8Bytes(block.contentMd);
              const blockLines = computeLineCount(block.contentMd);
              return (
                <button
                  key={block.id}
                  type="button"
                  className={`session-row${isSelected ? ' is-active' : ''}`}
                  onClick={() => {
                    setCreatingNew(false);
                    setSelectedBlockId(block.id);
                  }}
                >
                  <div className="row-between">
                    <strong className="text-base">{block.title}</strong>
                    <Badge>{scopeLabel(block.scope)}</Badge>
                  </div>
                  <div className="muted mono text-xs">
                    {block.name} · {blockBytes} B · {blockLines} 行
                    {!block.enabled ? ' · 已停用' : ''}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="memory-editor-col">
          {!creatingNew && activeBlock === null ? (
            <div className="muted text-base" style={{ padding: '24px' }}>
              从左侧选择一个记忆规则块，或点击「新建记忆块」创建。
            </div>
          ) : (
            <form
              className="stack-md"
              onSubmit={(e) => {
                void handleSave(e);
              }}
            >
              {formError !== null ? (
                <div role="alert" className="form-error">
                  {formError}
                </div>
              ) : null}

              <div className="form-grid">
                <div className="field">
                  <label htmlFor="mem-block-name">规则标识 (name)</label>
                  <input
                    id="mem-block-name"
                    className="input mono"
                    placeholder="coding-standards"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="mem-block-title">显示标题 (title)</label>
                  <input
                    id="mem-block-title"
                    className="input"
                    placeholder="全栈编码与安全基线"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="form-grid">
                <div className="field">
                  <label htmlFor="mem-block-scope">作用域 (scope)</label>
                  <select
                    id="mem-block-scope"
                    className="select"
                    value={scope}
                    onChange={(e) => {
                      const nextScope = e.target.value as MemoryAssetScope;
                      setScope(nextScope);
                      if (nextScope === 'global') {
                        setTargetId('');
                      }
                    }}
                  >
                    <option value="global">全局 Global</option>
                    <option value="workspace">工作区 Workspace</option>
                    <option value="role">角色 Role</option>
                  </select>
                </div>

                {scope !== 'global' ? (
                  <div className="field">
                    <label htmlFor="mem-block-target">
                      {scope === 'workspace' ? '绑定工作空间' : '绑定花名册角色'}
                    </label>
                    <select
                      id="mem-block-target"
                      className="select"
                      value={targetId}
                      onChange={(e) => setTargetId(e.target.value)}
                    >
                      <option value="">不限 / 未指定</option>
                      {scope === 'workspace'
                        ? workspaces.map((w) => (
                            <option key={w.id} value={w.id}>
                              {w.name}
                            </option>
                          ))
                        : rosterAgents.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.displayName}
                            </option>
                          ))}
                    </select>
                  </div>
                ) : (
                  <div className="field">
                    <label htmlFor="mem-block-priority">注入优先级 (priority)</label>
                    <input
                      id="mem-block-priority"
                      type="number"
                      className="input mono"
                      value={priority}
                      onChange={(e) => setPriority(Number(e.target.value) || 100)}
                    />
                  </div>
                )}
              </div>

              <div className="field">
                <div className="row-between">
                  <label htmlFor="mem-block-content">Markdown 规则正文</label>
                  <span className="muted mono text-xs">
                    UTF-8: {liveBytes} B · {liveLines} 行
                  </span>
                </div>
                <textarea
                  id="mem-block-content"
                  aria-label="记忆规则 Markdown 正文"
                  className="textarea mono textarea-tall"
                  value={contentMd}
                  onChange={(e) => setContentMd(e.target.value)}
                />
              </div>

              <div className="row-between-wrap">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    className="matrix-check"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                  />
                  <span>启用该记忆规则块</span>
                </label>

                <div className="row-wrap">
                  {activeBlock !== null && !creatingNew ? (
                    confirmDelete ? (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setConfirmDelete(false)}
                        >
                          取消
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={busy}
                          onClick={() => {
                            void onDeleteBlock(activeBlock.id).then(() => {
                              setConfirmDelete(false);
                              setSelectedBlockId(null);
                            });
                          }}
                        >
                          确认删除
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2 size={14} strokeWidth={1.5} />
                        <span>删除</span>
                      </Button>
                    )
                  ) : null}
                  <Button type="submit" size="sm" variant="primary" loading={mutating}>
                    <Save size={14} strokeWidth={1.5} />
                    <span>{creatingNew ? '创建记忆块' : '保存规则'}</span>
                  </Button>
                </div>
              </div>

              {activeBlock !== null && !creatingNew ? (
                <div className="surface-card">
                  <div className="row-between-wrap">
                    <strong className="text-base">6 端同步与漂移处理</strong>
                    <span className="muted text-xs">
                      点击「同步」覆盖或触发冲突比对，「吸收」从外部文件更新中央库
                    </span>
                  </div>
                  <div className="memory-cli-grid">
                    {ASSET_CLI_COLUMNS.map((col) => {
                      const rec = syncByBlockAndCli.get(`${activeBlock.id}:${col.id}`);
                      const status = rec?.status ?? 'unlinked';
                      return (
                        <div key={col.id} className="memory-cli-row">
                          <div className="row-sm min-w-0">
                            <span className={`matrix-pill matrix-pill--${status}`}>{col.label}</span>
                            <span className="muted mono text-xs truncate">
                              {rec?.targetPath ?? status}
                            </span>
                          </div>
                          <div className="row-xs shrink-0">
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => {
                                void onSyncBlocks({
                                  blockIds: [activeBlock.id],
                                  targetClis: [col.id],
                                  injectAgentsBridge,
                                  ...(activeWsRepoPath !== undefined
                                    ? { bridgeTargetDir: activeWsRepoPath }
                                    : {}),
                                });
                              }}
                            >
                              <Upload size={14} strokeWidth={1.5} />
                              <span>同步</span>
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => {
                                void onAbsorbMemory(activeBlock.id, col.id);
                              }}
                            >
                              <ArrowDownToLine size={14} strokeWidth={1.5} />
                              <span>吸收</span>
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
