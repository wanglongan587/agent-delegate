import type { AgentMemo, RosterAgent, Workspace, WorkspaceMemory } from '@agent-delegate/shared';
import { BookOpen, FileText, Pencil, Save, Undo2 } from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { getSharedApiClient, useAppStore } from '../../stores/app-store.js';
import { Button, EmptyState } from '../ui/index.js';

/**
 * M3 记忆与规则（07 §4 S6；M3-WORKNOTES §4 C5-A）。
 *
 * 诚实边界（每一条都由真实契约支撑）：
 * - 条目 = 三份真实文档：工作区记忆 / 各角色备忘 / 仓库文档同步状态。
 * - 可编辑：走既有 PUT 契约；保存后「下一轮起生效」（每轮 run 现读文件注入）。
 * - 审计字段**只显示真实存在的**：最后修改时间（updatedAt）、来源、谁在用（推导）。
 *   修改者 / 影响回合数 / 本轮是否注入**没有后端记录，因此不显示**（不假装）。
 * - 停用 / 启用 / 新增**不画**：没有规则实体契约（新增 = 直接在文档里写）。
 */

interface DocEntry {
  readonly key: string;
  readonly kind: 'workspace' | 'memo';
  readonly title: string;
  readonly sourceLabel: string;
  readonly usedByLabel: string;
  readonly content: string;
  readonly updatedAt: string;
  readonly filePath: string;
  readonly save: (content: string) => Promise<void>;
}

export function MemoryRulesView(): ReactElement {
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const workspaceMemories = useAppStore((s) => s.workspaceMemories);
  const loadWorkspaceMemory = useAppStore((s) => s.loadWorkspaceMemory);
  const saveWorkspaceMemory = useAppStore((s) => s.saveWorkspaceMemory);
  const setUnsavedDraftSource = useAppStore((s) => s.setUnsavedDraftSource);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const workspace: Workspace | null = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );

  const [memos, setMemos] = useState<Readonly<Record<string, AgentMemo>>>({});
  const [memoErrors, setMemoErrors] = useState<Readonly<Record<string, string>>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState<string>('');
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const memory: WorkspaceMemory | null =
    workspace !== null ? (workspaceMemories[workspace.id] ?? null) : null;

  useEffect(() => {
    setEditingKey(null);
    setDraft('');
    setSavedKey(null);
  }, [selectedWorkspaceId]);

  useEffect(() => {
    if (workspace === null) {
      return;
    }
    let cancelled = false;
    setLoadError(null);
    void (async () => {
      try {
        await loadWorkspaceMemory(workspace.id);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : '读取工作区记忆失败。');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspace, loadWorkspaceMemory]);

  useEffect(() => {
    if (workspace === null) {
      return;
    }
    let cancelled = false;
    const api = getSharedApiClient();
    void (async () => {
      for (const agent of rosterAgents) {
        try {
          const res = await api.getAgentMemo(agent.id);
          if (!cancelled) {
            setMemos((prev) => ({ ...prev, [agent.id]: res.memo }));
          }
        } catch (err) {
          if (!cancelled) {
            setMemoErrors((prev) => ({
              ...prev,
              [agent.id]: err instanceof Error ? err.message : '读取角色备忘失败。',
            }));
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspace, rosterAgents]);

  const entries: DocEntry[] = useMemo(() => {
    if (workspace === null) {
      return [];
    }
    const list: DocEntry[] = [];
    if (memory !== null) {
      list.push({
        key: `ws:${workspace.id}`,
        kind: 'workspace',
        title: `工作区记忆 · ${workspace.name}`,
        sourceLabel: '工作区记忆',
        // 复核 P2-3：没有「谁在用」的后端记录；这里只写**注入机制**本身（每轮 run 按 memoryPath 现读注入），
        // 不把全局名册说成「该工作区的角色」。
        usedByLabel: '在这个工作区里跑的每个回合都会注入（与具体角色无关）',
        content: memory.contentMarkdown,
        updatedAt: memory.updatedAt,
        filePath: memory.filePath,
        save: async (content: string) => {
          await saveWorkspaceMemory(workspace.id, { contentMarkdown: content });
        },
      });
    }
    for (const agent of rosterAgents) {
      const memo = memos[agent.id];
      if (memo === undefined) {
        continue;
      }
      list.push({
        key: `memo:${agent.id}`,
        kind: 'memo',
        title: `角色备忘 · ${agent.displayName}`,
        sourceLabel: '角色备忘',
        usedByLabel: `${agent.displayName} 的每个回合都会注入`,
        content: memo.contentMarkdown,
        updatedAt: memo.updatedAt,
        filePath: memo.filePath,
        save: async (content: string) => {
          const res = await getSharedApiClient().updateAgentMemo(agent.id, {
            contentMarkdown: content,
          });
          setMemos((prev) => ({ ...prev, [agent.id]: res.memo }));
        },
      });
    }
    return list;
  }, [workspace, memory, rosterAgents, memos, saveWorkspaceMemory]);

  const editingEntry = useMemo(
    () => (editingKey !== null ? (entries.find((e) => e.key === editingKey) ?? null) : null),
    [entries, editingKey],
  );
  const isMemoryDirty = editingEntry !== null && draft !== editingEntry.content;

  useEffect(() => {
    setUnsavedDraftSource(isMemoryDirty ? 'assets' : null);
    return () => {
      setUnsavedDraftSource(null);
    };
  }, [isMemoryDirty, setUnsavedDraftSource]);

  const startEdit = useCallback(
    (entry: DocEntry) => {
      if (editingKey === entry.key) {
        return;
      }
      const openDoc = (): void => {
        setEditingKey(entry.key);
        setDraft(entry.content);
        setSavedKey(null);
      };
      if (isMemoryDirty) {
        requestGuardedAction(openDoc);
      } else {
        openDoc();
      }
    },
    [editingKey, isMemoryDirty, requestGuardedAction],
  );

  const cancelEdit = useCallback(() => {
    setEditingKey(null);
    setDraft('');
  }, []);

  const handleSave = useCallback(
    async (entry: DocEntry) => {
      setSavingKey(entry.key);
      try {
        await entry.save(draft);
        setEditingKey(null);
        setDraft('');
        setSavedKey(entry.key);
        pushNotification('success', '已保存', '下一轮起生效。');
      } catch (err) {
        pushNotification(
          'error',
          '保存失败',
          err instanceof Error ? err.message : '保存失败，内容未改动。',
        );
      } finally {
        setSavingKey(null);
      }
    },
    [draft, pushNotification],
  );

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
          title="先选择一个项目"
          description="记忆与规则按项目保存：左侧选中一个项目后，这里会出现它的工作区记忆与角色备忘。"
        />
      </div>
    );
  }

  return (
    <div className="assets-view" id="assets-view">
      <div className="assets-head">
        <h1>记忆与规则</h1>
        <p className="assets-sub">
          改这里的任何一条，都会改变 agent 下一次的行为。全部是明文 Markdown，没有向量黑盒。
        </p>
        <p className="assets-honesty" id="assets-audit-note">
          审计字段目前只有「最后修改时间」与来源文件：修改者、影响回合数、谁在用都还没有后端记录，
          所以不显示；「注入范围」只按注入机制推导，不是使用记录。
        </p>
      </div>

      {loadError !== null ? (
        <div className="assets-error" role="alert">
          {loadError}
        </div>
      ) : null}

      <div className="assets-list" id="assets-list">
        {entries.map((entry) => {
          const isEditing = editingKey === entry.key;
          return (
            <section
              key={entry.key}
              className="assets-doc"
              data-doc-key={entry.key}
              aria-label={entry.title}
            >
              <header className="assets-doc__head">
                <BookOpen size={14} strokeWidth={1.5} />
                <span className="assets-doc__title">{entry.title}</span>
                <span className="chip">{entry.sourceLabel}</span>
              </header>

              {isEditing ? (
                <textarea
                  className="assets-doc__editor"
                  id={`assets-editor-${entry.key}`}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  rows={10}
                />
              ) : entry.content.trim().length > 0 ? (
                <pre className="assets-doc__body">{entry.content}</pre>
              ) : (
                /* 空文档不画带边框的 <pre> 盒子（否则整页都是「卡里套框」）：只留一行静音文字。 */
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
                <span className="assets-doc__path mono" title={entry.filePath}>
                  来源文件：{entry.filePath}
                </span>
              </div>

              <footer className="assets-doc__foot">
                {isEditing ? (
                  <>
                    <Button
                      size="sm"
                      variant="primary"
                      data-save-key={entry.key}
                      loading={savingKey === entry.key}
                      onClick={() => {
                        void handleSave(entry);
                      }}
                    >
                      <Save size={14} strokeWidth={1.5} />
                      <span>保存</span>
                    </Button>
                    <Button size="sm" variant="ghost" onClick={cancelEdit}>
                      <Undo2 size={14} strokeWidth={1.5} />
                      <span>取消</span>
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    data-edit-key={entry.key}
                    onClick={() => startEdit(entry)}
                  >
                    <Pencil size={14} strokeWidth={1.5} />
                    <span>编辑</span>
                  </Button>
                )}
                {savedKey === entry.key ? (
                  <span className="assets-doc__saved" data-saved-key={entry.key}>
                    已保存，下一轮起生效
                  </span>
                ) : null}
              </footer>
            </section>
          );
        })}
        {entries.length === 0 && loadError === null ? (
          <div className="assets-loading">正在读取记忆与备忘…</div>
        ) : null}
      </div>

      <section className="assets-doc assets-doc--readonly" aria-label="仓库文档同步">
        <header className="assets-doc__head">
          <FileText size={14} strokeWidth={1.5} />
          <span className="assets-doc__title">仓库文档同步</span>
          <span className="chip">只读</span>
        </header>
        <p className="assets-doc__note">
          AGENTS.md / CLAUDE.md 通过记忆同步参与上下文，不在这里单独编辑。
        </p>
        <div className="assets-doc__meta">
          <span>
            已链接的仓库文档：
            {workspace.linkedRepoDocPaths.length > 0 ? workspace.linkedRepoDocPaths.join('、') : '（无）'}
          </span>
          <span>
            记忆同步来源：{memory?.syncedRepoDocPath ?? '（未同步）'}
          </span>
        </div>
      </section>

      <details className="assets-doc assets-doc--readonly">
        <summary className="assets-doc__summary">技能与 MCP（本轮只读，不做管理）</summary>
        <div className="assets-skills">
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
      </details>

      {Object.keys(memoErrors).length > 0 ? (
        <div className="assets-error" role="status">
          部分角色备忘读取失败：
          {Object.entries(memoErrors)
            .map(([agentId, message]) => `${rosterAgents.find((a) => a.id === agentId)?.displayName ?? agentId}：${message}`)
            .join('；')}
        </div>
      ) : null}
    </div>
  );
}

