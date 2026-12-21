import { FolderOpen } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';
import { isTauriDesktop, pickLocalFolder } from '../../lib/desktop-bridge.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { Button, Modal } from '../ui/index.js';

export function WorkspaceImportDialog(): ReactElement | null {
  const open = useAppStore((s) => s.workspaceImportOpen);
  const setWorkspaceImportOpen = useAppStore((s) => s.setWorkspaceImportOpen);
  const importWorkspace = useAppStore((s) => s.importWorkspace);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);

  const [mode, setMode] = useState<'local' | 'virtual'>('local');
  const [localPath, setLocalPath] = useState('');
  const [nameOverride, setNameOverride] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tauriMode = isTauriDesktop();

  useEffect(() => {
    if (open) {
      setMode('local');
      setLocalPath('');
      setNameOverride('');
      setBusy(false);
      setError(null);
    }
  }, [open]);

  async function handleBrowseFolder(): Promise<void> {
    setError(null);
    try {
      const selected = await pickLocalFolder();
      if (selected !== null) {
        setLocalPath(selected);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '打开系统文件夹选择器失败。');
    }
  }

  async function submitImport(): Promise<void> {
    if (busy) {
      return;
    }
    setError(null);

    if (mode === 'local') {
      const trimmedPath = localPath.trim();
      if (trimmedPath.length === 0) {
        setError('请选择或输入本地项目/文档目录路径。');
        return;
      }
      setBusy(true);
      try {
        const ws = await importWorkspace({
          path: trimmedPath,
          ...(nameOverride.trim().length > 0 ? { name: nameOverride.trim() } : {}),
        });
        await Promise.all([
          loadWorkspaceChannels(ws.id),
          loadWorkspacePlans(ws.id),
        ]);
        await selectChannel(null);
        setWorkspaceImportOpen(false);
        pushNotification(
          'success',
          '工作空间已导入',
          ws.kind === 'folder'
            ? `已导入本地目录「${ws.name}」。`
            : `已按 Git 仓库导入「${ws.name}」${ws.defaultBranch ? `（${ws.defaultBranch}）` : ''}。`,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '导入目录失败，请确认路径存在且可访问。');
      } finally {
        setBusy(false);
      }
      return;
    }

    const virtualName = nameOverride.trim();
    if (virtualName.length === 0) {
      setError('请输入自由空间名称。');
      return;
    }
    setBusy(true);
    try {
      const ws = await importWorkspace({
        name: virtualName,
        kind: 'virtual',
      });
      await Promise.all([
        loadWorkspaceChannels(ws.id),
        loadWorkspacePlans(ws.id),
      ]);
      await selectChannel(null);
      setWorkspaceImportOpen(false);
      pushNotification('success', '自由空间已创建', `已创建无目录自由空间「${ws.name}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建自由空间失败。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) {
          setWorkspaceImportOpen(false);
        }
      }}
      closeOnBackdrop={!busy}
      title={mode === 'local' ? '导入本地工作目录' : '新建无目录自由空间'}
      subtitle={
        mode === 'local'
          ? '自动探测 .git 分支、AGENTS.md / CLAUDE.md 与 .worktreeinclude；非 Git 目录可直接原地协作读写。'
          : '适用于纯构思讨论或跨项目方案推演，不绑定本地磁盘目录。'
      }
      maxWidth={540}
      footer={
        <>
          <Button variant="ghost" onClick={() => setWorkspaceImportOpen(false)} disabled={busy}>
            取消
          </Button>
          <Button
            type="submit"
            form="workspace-import-form"
            variant="primary"
            loading={busy}
            onClick={(e) => {
              e.preventDefault();
              void submitImport();
            }}
          >
            {mode === 'local' ? '自动探测并导入' : '创建自由空间'}
          </Button>
        </>
      }
    >
      <form
        id="workspace-import-form"
        className="stack-md"
        onSubmit={(e) => {
          e.preventDefault();
          void submitImport();
        }}
      >
        {error !== null ? (
          <div role="alert" className="form-error">
            {error}
          </div>
        ) : null}

        {mode === 'local' ? (
          <>
            <div className="field">
              <label htmlFor="input-import-path">本地目录路径</label>
              <div className="row-sm">
                <input
                  id="input-import-path"
                  className="input mono"
                  type="text"
                  placeholder="例如：D:\project\my-repo 或 D:\Documents\Q4-PRD"
                  value={localPath}
                  onChange={(e) => setLocalPath(e.target.value)}
                  disabled={busy}
                />
                {tauriMode ? (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      void handleBrowseFolder();
                    }}
                  >
                    <FolderOpen size={14} strokeWidth={1.5} />
                    <span>选择目录</span>
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="field">
              <label htmlFor="input-import-name">显示名称（可选，默认取目录名）</label>
              <input
                id="input-import-name"
                className="input"
                type="text"
                placeholder="留空则自动使用目录名"
                value={nameOverride}
                onChange={(e) => setNameOverride(e.target.value)}
                disabled={busy}
              />
            </div>

            <div className="row-between">
              <span className="muted text-xs">无本地代码或文档目录？</span>
              <button
                type="button"
                className="btn btn--ghost btn--sm accent-text"
                disabled={busy}
                onClick={() => {
                  setMode('virtual');
                  setError(null);
                }}
              >
                新建无目录自由空间
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="field">
              <label htmlFor="input-virtual-name">自由空间名称</label>
              <input
                id="input-virtual-name"
                className="input"
                type="text"
                placeholder="例如：架构灵感推演 / 跨产品需求探讨"
                value={nameOverride}
                onChange={(e) => setNameOverride(e.target.value)}
                disabled={busy}
              />
            </div>

            <div className="row-between">
              <span className="muted text-xs">需要绑定本地 Git 仓库或文档文件夹？</span>
              <button
                type="button"
                className="btn btn--ghost btn--sm accent-text"
                disabled={busy}
                onClick={() => {
                  setMode('local');
                  setError(null);
                }}
              >
                返回导入本地目录
              </button>
            </div>
          </>
        )}
      </form>
    </Modal>
  );
}
