import { type ReactElement, useEffect, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { Badge, Button, Drawer, MarkdownView } from '../ui/index.js';

export type MemoryTab = 'workspace' | 'agent';

export interface MemoryDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly initialTab?: MemoryTab;
  readonly initialAgentId?: string | null;
}

export function MemoryDrawer({
  open,
  onClose,
  initialTab = 'workspace',
  initialAgentId = null,
}: MemoryDrawerProps): ReactElement | null {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const workspaceMemories = useAppStore((s) => s.workspaceMemories);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const agentMemos = useAppStore((s) => s.agentMemos);

  const loadWorkspaceMemory = useAppStore((s) => s.loadWorkspaceMemory);
  const saveWorkspaceMemory = useAppStore((s) => s.saveWorkspaceMemory);
  const syncWorkspaceMemory = useAppStore((s) => s.syncWorkspaceMemory);
  const loadAgentMemo = useAppStore((s) => s.loadAgentMemo);
  const saveAgentMemo = useAppStore((s) => s.saveAgentMemo);

  const selectedWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId) ?? null;

  const [tab, setTab] = useState<MemoryTab>(initialTab);
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [wsDraft, setWsDraft] = useState('');
  const [wsPreview, setWsPreview] = useState(false);
  const [repoDocPath, setRepoDocPath] = useState('AGENTS.md');
  const [linkPath, setLinkPath] = useState(true);
  const [agentDraft, setAgentDraft] = useState('');
  const [agentPreview, setAgentPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmClearWs, setConfirmClearWs] = useState(false);
  const [confirmClearAgent, setConfirmClearAgent] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    setTab(initialTab);
    const nextAgent = initialAgentId ?? rosterAgents[0]?.id ?? '';
    setSelectedAgentId(nextAgent);
    setConfirmClearWs(false);
    setConfirmClearAgent(false);
    setStatusMessage(null);
    setError(null);
  }, [open, initialTab, initialAgentId]);

  useEffect(() => {
    setConfirmClearWs(false);
    setConfirmClearAgent(false);
  }, [tab, selectedWorkspaceId, selectedAgentId]);

  useEffect(() => {
    if (!open || selectedWorkspaceId === null) {
      return;
    }
    let active = true;
    void loadWorkspaceMemory(selectedWorkspaceId)
      .then((mem) => {
        if (!active) return;
        setWsDraft(mem.contentMarkdown);
        setRepoDocPath(
          mem.syncedRepoDocPath ?? selectedWorkspace?.linkedRepoDocPaths[0] ?? 'AGENTS.md',
        );
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : '加载工作空间记忆失败。');
      });
    return () => {
      active = false;
    };
  }, [open, selectedWorkspaceId]);

  useEffect(() => {
    if (!open || selectedAgentId.length === 0) {
      return;
    }
    let active = true;
    void loadAgentMemo(selectedAgentId)
      .then((memo) => {
        if (!active) return;
        setAgentDraft(memo.contentMarkdown);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : '加载角色个人记忆失败。');
      });
    return () => {
      active = false;
    };
  }, [open, selectedAgentId]);

  async function handleSaveWorkspaceMemory(): Promise<void> {
    if (selectedWorkspaceId === null) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    setConfirmClearWs(false);
    try {
      const saved = await saveWorkspaceMemory(selectedWorkspaceId, {
        contentMarkdown: wsDraft,
      });
      setWsDraft(saved.contentMarkdown);
      setStatusMessage('工作空间记忆已保存。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存工作空间记忆失败。');
    } finally {
      setBusy(false);
    }
  }

  async function handleClearWorkspaceMemory(): Promise<void> {
    if (selectedWorkspaceId === null) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const saved = await saveWorkspaceMemory(selectedWorkspaceId, {
        contentMarkdown: '',
      });
      setWsDraft(saved.contentMarkdown);
      setConfirmClearWs(false);
      setStatusMessage('工作空间记忆已清空。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '清空工作空间记忆失败。');
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncWorkspaceMemory(direction: 'from_repo' | 'to_repo'): Promise<void> {
    if (selectedWorkspaceId === null) return;
    const trimmedPath = repoDocPath.trim();
    if (trimmedPath.length === 0) {
      setError('同步记忆前请填写仓库文档路径。');
      return;
    }
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const synced = await syncWorkspaceMemory(selectedWorkspaceId, {
        direction,
        repoDocPath: trimmedPath,
        linkPath,
      });
      setWsDraft(synced.contentMarkdown);
      setStatusMessage(
        direction === 'from_repo'
          ? `已从 ${trimmedPath} 拉取记忆。`
          : `已将记忆推送至 ${trimmedPath}。`,
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : `同步失败（${direction === 'from_repo' ? '从仓库拉取' : '推送到仓库'}）。`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAgentMemo(): Promise<void> {
    if (selectedAgentId.length === 0) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    setConfirmClearAgent(false);
    try {
      const saved = await saveAgentMemo(selectedAgentId, {
        contentMarkdown: agentDraft,
      });
      setAgentDraft(saved.contentMarkdown);
      setStatusMessage('角色个人记忆已保存。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存角色个人记忆失败。');
    } finally {
      setBusy(false);
    }
  }

  async function handleClearAgentMemo(): Promise<void> {
    if (selectedAgentId.length === 0) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const saved = await saveAgentMemo(selectedAgentId, {
        contentMarkdown: '',
      });
      setAgentDraft(saved.contentMarkdown);
      setConfirmClearAgent(false);
      setStatusMessage('角色个人记忆已清空。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '清空角色个人记忆失败。');
    } finally {
      setBusy(false);
    }
  }

  const currentWsMemory =
    selectedWorkspaceId !== null ? workspaceMemories[selectedWorkspaceId] : undefined;
  const currentAgentMemo = selectedAgentId ? agentMemos[selectedAgentId] : undefined;
  const isWsEmpty =
    wsDraft.length === 0 && (currentWsMemory?.contentMarkdown.length ?? 0) === 0;
  const isAgentMemoEmpty =
    agentDraft.length === 0 && (currentAgentMemo?.contentMarkdown.length ?? 0) === 0;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="透明 Markdown 记忆管理"
      subtitle="双层纯文本 Markdown 记忆：工作空间约定规范与角色个人偏好。"
    >
      <div className="tabs-row" role="tablist" aria-label="记忆层级">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'workspace'}
          className={`tab-pill${tab === 'workspace' ? ' active' : ''}`}
          onClick={() => setTab('workspace')}
        >
          工作空间记忆
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'agent'}
          className={`tab-pill${tab === 'agent' ? ' active' : ''}`}
          onClick={() => setTab('agent')}
        >
          角色个人记忆
        </button>
      </div>

      {error !== null ? (
        <div role="alert" className="form-error">
          {error}
        </div>
      ) : null}

      {statusMessage !== null ? (
        <div>
          <Badge variant="success">{statusMessage}</Badge>
        </div>
      ) : null}

      {tab === 'workspace' ? (
        selectedWorkspace === null ? (
          <div style={{ color: 'var(--text-muted)' }}>尚未选择工作空间。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <strong>{selectedWorkspace.name}</strong>
                {currentWsMemory?.syncedRepoDocPath ? (
                  <Badge variant="info">已同步：{currentWsMemory.syncedRepoDocPath}</Badge>
                ) : null}
              </div>
              <Button size="sm" onClick={() => setWsPreview((p) => !p)}>
                {wsPreview ? '编辑 Markdown' : '预览 Markdown'}
              </Button>
            </div>

            {currentWsMemory?.filePath ? (
              <div className="form-hint mono">文件：{currentWsMemory.filePath}</div>
            ) : null}

            {wsPreview ? (
              <div
                style={{
                  padding: 12,
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-default)',
                  background: 'var(--bg-elevated)',
                  minHeight: 200,
                }}
              >
                <MarkdownView content={wsDraft} />
              </div>
            ) : (
              <textarea
                aria-label="工作空间记忆 Markdown"
                className="textarea mono"
                style={{ minHeight: 220 }}
                value={wsDraft}
                onChange={(e) => setWsDraft(e.target.value)}
              />
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
              {confirmClearWs ? (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirmClearWs(false)}
                  >
                    取消
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    aria-label="确认清空工作空间记忆"
                    loading={busy}
                    onClick={() => {
                      void handleClearWorkspaceMemory();
                    }}
                  >
                    确认清空
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="danger"
                  aria-label="清空工作空间记忆"
                  disabled={busy || selectedWorkspaceId === null || isWsEmpty}
                  onClick={() => setConfirmClearWs(true)}
                >
                  清空
                </Button>
              )}
              <Button
                variant="primary"
                loading={busy}
                onClick={() => {
                  void handleSaveWorkspaceMemory();
                }}
              >
                保存工作空间记忆
              </Button>
            </div>

            {selectedWorkspace.repoPath !== null ? (
              <div
                style={{
                  padding: 12,
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-elevated)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <strong style={{ fontSize: 12 }}>仓库 Markdown 文档同步</strong>
                <div className="form-field">
                  <label htmlFor="memory-repo-doc-input" className="form-label">
                    仓库文档路径
                  </label>
                  <input
                    id="memory-repo-doc-input"
                    className="input mono"
                    value={repoDocPath}
                    onChange={(e) => setRepoDocPath(e.target.value)}
                    placeholder="AGENTS.md"
                  />
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={linkPath}
                    onChange={(e) => setLinkPath(e.target.checked)}
                  />
                  <span>将该路径关联到此工作空间</span>
                </label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      void handleSyncWorkspaceMemory('from_repo');
                    }}
                  >
                    从仓库拉取（from_repo）
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      void handleSyncWorkspaceMemory('to_repo');
                    }}
                  >
                    推送到仓库（to_repo）
                  </Button>
                </div>
              </div>
            ) : (
              <div className="form-hint">
                无仓库自由空间不支持仓库文档同步。
              </div>
            )}
          </div>
        )
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-field">
            <label htmlFor="memo-agent-select" className="form-label">
              花名册角色
            </label>
            <select
              id="memo-agent-select"
              className="select"
              value={selectedAgentId}
              onChange={(e) => setSelectedAgentId(e.target.value)}
            >
              {rosterAgents.length === 0 ? (
                <option value="">暂无可用角色</option>
              ) : (
                rosterAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.displayName} ({agent.adapterId})
                  </option>
                ))
              )}
            </select>
          </div>

          {currentAgentMemo?.filePath ? (
            <div className="form-hint mono">文件：{currentAgentMemo.filePath}</div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button size="sm" onClick={() => setAgentPreview((p) => !p)}>
              {agentPreview ? '编辑 Markdown' : '预览 Markdown'}
            </Button>
          </div>

          {agentPreview ? (
            <div
              style={{
                padding: 12,
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-default)',
                background: 'var(--bg-elevated)',
                minHeight: 200,
              }}
            >
              <MarkdownView content={agentDraft} />
            </div>
          ) : (
            <textarea
              aria-label="角色个人记忆 Markdown"
              className="textarea mono"
              style={{ minHeight: 220 }}
              value={agentDraft}
              onChange={(e) => setAgentDraft(e.target.value)}
              disabled={selectedAgentId.length === 0}
            />
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
            {confirmClearAgent ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmClearAgent(false)}
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  aria-label="确认清空角色个人记忆"
                  loading={busy}
                  onClick={() => {
                    void handleClearAgentMemo();
                  }}
                >
                  确认清空
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="danger"
                aria-label="清空角色个人记忆"
                disabled={busy || selectedAgentId.length === 0 || isAgentMemoEmpty}
                onClick={() => setConfirmClearAgent(true)}
              >
                清空
              </Button>
            )}
            <Button
              variant="primary"
              loading={busy}
              disabled={selectedAgentId.length === 0}
              onClick={() => {
                void handleSaveAgentMemo();
              }}
            >
              保存角色个人记忆
            </Button>
          </div>
        </div>
      )}
    </Drawer>
  );
}
