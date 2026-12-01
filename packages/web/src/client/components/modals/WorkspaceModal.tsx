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

function trustModeLabel(mode: TrustMode): string {
  switch (mode) {
    case 'strict':
      return '严格模式';
    case 'sandbox_smart':
      return '智能沙箱';
    case 'full_trust':
      return '全信任';
  }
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
      setError('请填写工作空间名称。');
      return;
    }
    if (gitBound && repoPath.trim().length === 0) {
      setError('Git 仓库空间必须填写本地仓库路径。');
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
      setError(err instanceof Error ? err.message : '保存工作空间失败。');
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
      setError(err instanceof Error ? err.message : '删除工作空间失败。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? `编辑工作空间：${workspace?.name ?? ''}` : '新建工作空间'}
      subtitle="配置绑定 Git 仓库的研发工作空间，或无仓库自由空间。"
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
              删除工作空间
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" form="workspace-modal-form" variant="primary" loading={saving}>
            {isEdit ? '保存更改' : '创建工作空间'}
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
            工作空间名称
          </label>
          <input
            id="ws-name-input"
            className="input"
            placeholder="例如：agent-delegate 或 架构头脑风暴"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>

        <div className="form-field">
          <span className="form-label">工作空间类型</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              variant={gitBound ? 'primary' : 'default'}
              size="sm"
              aria-pressed={gitBound}
              onClick={() => setGitBound(true)}
            >
              Git 仓库空间
            </Button>
            <Button
              variant={!gitBound ? 'primary' : 'default'}
              size="sm"
              aria-pressed={!gitBound}
              onClick={() => setGitBound(false)}
            >
              无仓库自由空间
            </Button>
          </div>
          <span className="form-hint">
            {gitBound
              ? '在群聊房间启用只读代码检索，并在规划频道启用双层 Git 工作树隔离开发。'
              : '禁用本地文件系统工具与 Git 工作树，适用于纯粹头脑风暴或角色扮演讨论。'}
          </span>
        </div>

        {gitBound ? (
          <>
            <div className="form-field">
              <label htmlFor="ws-repo-path-input" className="form-label">
                仓库路径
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
                  默认分支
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
                  默认信任模式
                </label>
                <select
                  id="ws-trust-select"
                  className="select"
                  value={defaultTrustMode}
                  onChange={(e) => setDefaultTrustMode(e.target.value as TrustMode)}
                >
                  {TRUST_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {trustModeLabel(mode)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="ws-hook-input" className="form-label">
                工作树初始化钩子（选填）
              </label>
              <input
                id="ws-hook-input"
                className="input mono"
                placeholder="例如：ln -s /path/node_modules node_modules"
                value={worktreeInitHook}
                onChange={(e) => setWorktreeInitHook(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label htmlFor="ws-linked-docs-input" className="form-label">
                关联仓库文档路径（每行一条或逗号分隔）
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
              默认信任模式
            </label>
            <select
              id="ws-trust-select"
              className="select"
              value={defaultTrustMode}
              onChange={(e) => setDefaultTrustMode(e.target.value as TrustMode)}
            >
              {TRUST_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {trustModeLabel(mode)}
                </option>
              ))}
            </select>
          </div>
        )}
      </form>
    </Modal>
  );
}
