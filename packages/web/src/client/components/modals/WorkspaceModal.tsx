import {
  DEFAULT_TRUST_MODE,
  TRUST_MODES,
  type TrustMode,
  type Workspace,
} from '@agent-delegate/shared';
import { type FormEvent, type ReactElement, useEffect, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { Button, Modal } from '../ui/index.js';

export interface WorkspaceModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly workspace?: Workspace | null;
  readonly onSaved?: (workspace: Workspace) => void;
  readonly onDeleted?: (workspaceId: string) => void;
}

export function WorkspaceModal({
  open,
  onClose,
  workspace = null,
  onSaved,
  onDeleted,
}: WorkspaceModalProps): ReactElement | null {
  const createWorkspace = useAppStore((s) => s.createWorkspace);
  const updateWorkspace = useAppStore((s) => s.updateWorkspace);
  const deleteWorkspace = useAppStore((s) => s.deleteWorkspace);

  const isEdit = workspace !== null;

  const [name, setName] = useState('');
  const [gitBound, setGitBound] = useState(true);
  const [repoPath, setRepoPath] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [defaultTrustMode, setDefaultTrustMode] = useState<TrustMode>(DEFAULT_TRUST_MODE);
  const [worktreeInitHook, setWorktreeInitHook] = useState('');
  const [linkedDocsText, setLinkedDocsText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    if (workspace !== null) {
      setName(workspace.name);
      const hasRepo = workspace.repoPath !== null;
      setGitBound(hasRepo);
      setRepoPath(workspace.repoPath ?? '');
      setDefaultBranch(workspace.defaultBranch ?? 'main');
      setDefaultTrustMode(workspace.defaultTrustMode);
      setWorktreeInitHook(workspace.worktreeInitHook ?? '');
      setLinkedDocsText(workspace.linkedRepoDocPaths.join('\n'));
    } else {
      setName('');
      setGitBound(true);
      setRepoPath('');
      setDefaultBranch('main');
      setDefaultTrustMode(DEFAULT_TRUST_MODE);
      setWorktreeInitHook('');
      setLinkedDocsText('');
    }
    setError(null);
    setSaving(false);
  }, [open, workspace]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setError('Workspace name is required.');
      return;
    }
    if (gitBound && repoPath.trim().length === 0) {
      setError('Repository path is required for a Git-bound workspace.');
      return;
    }

    const linkedRepoDocPaths = gitBound
      ? linkedDocsText
          .split(/[\n,]/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [];

    setSaving(true);
    setError(null);
    try {
      let saved: Workspace;
      if (isEdit && workspace !== null) {
        saved = await updateWorkspace(workspace.id, {
          name: trimmedName,
          repoPath: gitBound ? repoPath.trim() : null,
          defaultBranch: gitBound ? (defaultBranch.trim() || null) : null,
          defaultTrustMode,
          worktreeInitHook: gitBound ? (worktreeInitHook.trim() || null) : null,
          linkedRepoDocPaths,
        });
      } else {
        saved = await createWorkspace({
          name: trimmedName,
          repoPath: gitBound ? repoPath.trim() : null,
          defaultBranch: gitBound ? (defaultBranch.trim() || null) : null,
          defaultTrustMode,
          worktreeInitHook: gitBound ? (worktreeInitHook.trim() || null) : null,
          linkedRepoDocPaths,
        });
      }
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save workspace.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (workspace === null) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await deleteWorkspace(workspace.id);
      onDeleted?.(workspace.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete workspace.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? `Edit Workspace: ${workspace?.name ?? ''}` : 'Create Workspace'}
      subtitle="Configure a Git-bound engineering workspace or a repo-less discussion space."
      footer={
        <>
          {isEdit ? (
            <Button
              variant="danger"
              onClick={() => {
                void handleDelete();
              }}
              disabled={saving}
              style={{ marginRight: 'auto' }}
            >
              Delete Workspace
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form="workspace-modal-form" variant="primary" loading={saving}>
            {isEdit ? 'Save Changes' : 'Create Workspace'}
          </Button>
        </>
      }
    >
      <form
        id="workspace-modal-form"
        onSubmit={(e) => {
          void handleSubmit(e);
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        {error !== null ? (
          <div role="alert" className="form-error">
            {error}
          </div>
        ) : null}

        <div className="form-field">
          <label htmlFor="ws-name-input" className="form-label">
            Workspace Name
          </label>
          <input
            id="ws-name-input"
            className="input"
            placeholder="e.g. agent-delegate or Architecture Brainstorm"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>

        <div className="form-field">
          <span className="form-label">Workspace Mode</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              variant={gitBound ? 'primary' : 'default'}
              size="sm"
              aria-pressed={gitBound}
              onClick={() => setGitBound(true)}
            >
              Git-Bound Repository
            </Button>
            <Button
              variant={!gitBound ? 'primary' : 'default'}
              size="sm"
              aria-pressed={!gitBound}
              onClick={() => setGitBound(false)}
            >
              Repo-less Discussion Space
            </Button>
          </div>
          <span className="form-hint">
            {gitBound
              ? 'Enables read-only code inspection in Group Rooms and two-tier Git worktrees in Planner Channels.'
              : 'Disables local filesystem tools and Git worktrees for pure ideation or roleplay.'}
          </span>
        </div>

        {gitBound ? (
          <>
            <div className="form-field">
              <label htmlFor="ws-repo-path-input" className="form-label">
                Repository Path
              </label>
              <input
                id="ws-repo-path-input"
                className="input mono"
                placeholder="/home/user/project"
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="form-field">
                <label htmlFor="ws-branch-input" className="form-label">
                  Default Branch
                </label>
                <input
                  id="ws-branch-input"
                  className="input mono"
                  placeholder="main"
                  value={defaultBranch}
                  onChange={(e) => setDefaultBranch(e.target.value)}
                />
              </div>

              <div className="form-field">
                <label htmlFor="ws-trust-select" className="form-label">
                  Default Trust Mode
                </label>
                <select
                  id="ws-trust-select"
                  className="select"
                  value={defaultTrustMode}
                  onChange={(e) => setDefaultTrustMode(e.target.value as TrustMode)}
                >
                  {TRUST_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {mode}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="ws-hook-input" className="form-label">
                Worktree Init Hook (optional)
              </label>
              <input
                id="ws-hook-input"
                className="input mono"
                placeholder="e.g. ln -s /path/node_modules node_modules"
                value={worktreeInitHook}
                onChange={(e) => setWorktreeInitHook(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label htmlFor="ws-linked-docs-input" className="form-label">
                Linked Repo Doc Paths (one per line or comma-separated)
              </label>
              <textarea
                id="ws-linked-docs-input"
                className="textarea mono"
                placeholder={'AGENTS.md\nCLAUDE.md\nGLOSSARY.md'}
                value={linkedDocsText}
                onChange={(e) => setLinkedDocsText(e.target.value)}
              />
            </div>
          </>
        ) : (
          <div className="form-field">
            <label htmlFor="ws-trust-select" className="form-label">
              Default Trust Mode
            </label>
            <select
              id="ws-trust-select"
              className="select"
              value={defaultTrustMode}
              onChange={(e) => setDefaultTrustMode(e.target.value as TrustMode)}
            >
              {TRUST_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {mode}
                </option>
              ))}
            </select>
          </div>
        )}
      </form>
    </Modal>
  );
}
