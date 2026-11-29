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
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    setTab(initialTab);
    const nextAgent = initialAgentId ?? rosterAgents[0]?.id ?? '';
    setSelectedAgentId(nextAgent);
    setStatusMessage(null);
    setError(null);
  }, [open, initialTab, initialAgentId]);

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
        setError(err instanceof Error ? err.message : 'Failed to load workspace memory.');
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
        setError(err instanceof Error ? err.message : 'Failed to load agent memo.');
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
    try {
      const saved = await saveWorkspaceMemory(selectedWorkspaceId, {
        contentMarkdown: wsDraft,
      });
      setWsDraft(saved.contentMarkdown);
      setStatusMessage('Workspace memory saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save workspace memory.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncWorkspaceMemory(direction: 'from_repo' | 'to_repo'): Promise<void> {
    if (selectedWorkspaceId === null) return;
    const trimmedPath = repoDocPath.trim();
    if (trimmedPath.length === 0) {
      setError('Repo doc path is required for sync.');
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
          ? `Pulled memory from ${trimmedPath}.`
          : `Pushed memory to ${trimmedPath}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to sync (${direction}).`);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAgentMemo(): Promise<void> {
    if (selectedAgentId.length === 0) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const saved = await saveAgentMemo(selectedAgentId, {
        contentMarkdown: agentDraft,
      });
      setAgentDraft(saved.contentMarkdown);
      setStatusMessage('Agent memo saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save agent memo.');
    } finally {
      setBusy(false);
    }
  }

  const currentWsMemory =
    selectedWorkspaceId !== null ? workspaceMemories[selectedWorkspaceId] : undefined;
  const currentAgentMemo = selectedAgentId ? agentMemos[selectedAgentId] : undefined;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Transparent Markdown Memory"
      subtitle="Two-tier plain Markdown memory: Workspace conventions and per-Agent preferences."
    >
      <div className="tabs-row" role="tablist" aria-label="Memory tier">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'workspace'}
          className={`tab-pill${tab === 'workspace' ? ' active' : ''}`}
          onClick={() => setTab('workspace')}
        >
          Workspace Memory
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'agent'}
          className={`tab-pill${tab === 'agent' ? ' active' : ''}`}
          onClick={() => setTab('agent')}
        >
          Agent Memo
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
          <div style={{ color: 'var(--text-muted)' }}>No workspace selected.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <strong>{selectedWorkspace.name}</strong>
                {currentWsMemory?.syncedRepoDocPath ? (
                  <Badge variant="info">Synced: {currentWsMemory.syncedRepoDocPath}</Badge>
                ) : null}
              </div>
              <Button size="sm" onClick={() => setWsPreview((p) => !p)}>
                {wsPreview ? 'Edit Markdown' : 'Preview Markdown'}
              </Button>
            </div>

            {currentWsMemory?.filePath ? (
              <div className="form-hint mono">File: {currentWsMemory.filePath}</div>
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
                aria-label="Workspace Memory Markdown"
                className="textarea mono"
                style={{ minHeight: 220 }}
                value={wsDraft}
                onChange={(e) => setWsDraft(e.target.value)}
              />
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button
                variant="primary"
                loading={busy}
                onClick={() => {
                  void handleSaveWorkspaceMemory();
                }}
              >
                Save Workspace Memory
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
                <strong style={{ fontSize: 12 }}>Repository Markdown Sync</strong>
                <div className="form-field">
                  <label htmlFor="memory-repo-doc-input" className="form-label">
                    Repo Document Path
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
                  <span>Link path to workspace</span>
                </label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      void handleSyncWorkspaceMemory('from_repo');
                    }}
                  >
                    Pull from Repo (from_repo)
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      void handleSyncWorkspaceMemory('to_repo');
                    }}
                  >
                    Push to Repo (to_repo)
                  </Button>
                </div>
              </div>
            ) : (
              <div className="form-hint">
                Repo sync is unavailable for repo-less workspaces.
              </div>
            )}
          </div>
        )
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-field">
            <label htmlFor="memo-agent-select" className="form-label">
              Roster Agent
            </label>
            <select
              id="memo-agent-select"
              className="select"
              value={selectedAgentId}
              onChange={(e) => setSelectedAgentId(e.target.value)}
            >
              {rosterAgents.length === 0 ? (
                <option value="">No roster agents available</option>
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
            <div className="form-hint mono">File: {currentAgentMemo.filePath}</div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button size="sm" onClick={() => setAgentPreview((p) => !p)}>
              {agentPreview ? 'Edit Markdown' : 'Preview Markdown'}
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
              aria-label="Agent Memo Markdown"
              className="textarea mono"
              style={{ minHeight: 220 }}
              value={agentDraft}
              onChange={(e) => setAgentDraft(e.target.value)}
              disabled={selectedAgentId.length === 0}
            />
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button
              variant="primary"
              loading={busy}
              disabled={selectedAgentId.length === 0}
              onClick={() => {
                void handleSaveAgentMemo();
              }}
            >
              Save Agent Memo
            </Button>
          </div>
        </div>
      )}
    </Drawer>
  );
}
