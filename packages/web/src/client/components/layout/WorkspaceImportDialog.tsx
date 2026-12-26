import type { Workspace } from '@agent-delegate/contracts';
import { FolderOpen } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { isTauriDesktop, pickLocalFolder } from '../../shared/api/desktop-bridge.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { Button, Modal } from '../../shared/ui/index.js';

type ImportPhase = 'idle' | 'creating' | 'loading_content' | 'load_failed';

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
  const [phase, setPhase] = useState<ImportPhase>('idle');
  const [createdWorkspace, setCreatedWorkspace] = useState<Workspace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const tauriMode = isTauriDesktop();
  const busy = phase === 'creating' || phase === 'loading_content';
  const inputsLocked = busy || createdWorkspace !== null;

  useEffect(() => {
    if (open) {
      inFlightRef.current = false;
      setMode('local');
      setLocalPath('');
      setNameOverride('');
      setPhase('idle');
      setCreatedWorkspace(null);
      setError(null);
    }
  }, [open]);

  async function handleBrowseFolder(): Promise<void> {
    if (inputsLocked) {
      return;
    }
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

  async function loadCreatedWorkspaceContent(ws: Workspace): Promise<void> {
    setPhase('loading_content');
    setError(null);
    try {
      await Promise.all([
        loadWorkspaceChannels(ws.id),
        loadWorkspacePlans(ws.id),
      ]);
      await selectChannel(null);
      setPhase('idle');
      setCreatedWorkspace(null);
      setWorkspaceImportOpen(false);
      if (ws.kind === 'virtual') {
        pushNotification('success', '自由空间已创建', `已创建无目录自由空间「${ws.name}」。`);
      } else {
        pushNotification(
          'success',
          '工作空间已导入',
          ws.kind === 'folder'
            ? `已导入本地目录「${ws.name}」。`
            : `已按 Git 仓库导入「${ws.name}」${ws.defaultBranch ? `（${ws.defaultBranch}）` : ''}。`,
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : '无法加载工作区内容。';
      setPhase('load_failed');
      setError(`工作区「${ws.name}」已创建，内容加载失败：${reason}`);
    }
  }

  async function submitImport(): Promise<void> {
    if (inFlightRef.current || busy) {
      return;
    }
    // Idempotent recovery: once created, retrying only reloads channels/plans and never re-creates.
    if (createdWorkspace !== null) {
      inFlightRef.current = true;
      try {
        await loadCreatedWorkspaceContent(createdWorkspace);
      } finally {
        inFlightRef.current = false;
      }
      return;
    }

    setError(null);

    if (mode === 'local') {
      const trimmedPath = localPath.trim();
      if (trimmedPath.length === 0) {
        setError('请选择或输入本地项目/文档目录路径。');
        return;
      }
      inFlightRef.current = true;
      setPhase('creating');
      let ws: Workspace;
      try {
        ws = await importWorkspace({
          path: trimmedPath,
          ...(nameOverride.trim().length > 0 ? { name: nameOverride.trim() } : {}),
        });
      } catch (err) {
        setPhase('idle');
        setError(err instanceof Error ? err.message : '导入目录失败，请确认路径存在且可访问。');
        inFlightRef.current = false;
        return;
      }
      setCreatedWorkspace(ws);
      try {
        await loadCreatedWorkspaceContent(ws);
      } finally {
        inFlightRef.current = false;
      }
      return;
    }

    const virtualName = nameOverride.trim();
    if (virtualName.length === 0) {
      setError('请输入自由空间名称。');
      return;
    }
    inFlightRef.current = true;
    setPhase('creating');
    let ws: Workspace;
    try {
      ws = await importWorkspace({
        name: virtualName,
        kind: 'virtual',
      });
    } catch (err) {
      setPhase('idle');
      setError(err instanceof Error ? err.message : '创建自由空间失败。');
      inFlightRef.current = false;
      return;
    }
    setCreatedWorkspace(ws);
    try {
      await loadCreatedWorkspaceContent(ws);
    } finally {
      inFlightRef.current = false;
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
        createdWorkspace !== null
          ? `工作区「${createdWorkspace.name}」已创建，正在完成频道与计划加载；重试不会重复创建工作区。`
          : mode === 'local'
            ? '自动探测 .git 分支、AGENTS.md / CLAUDE.md 与 .worktreeinclude；非 Git 目录可直接原地协作读写。'
            : '适用于纯构思讨论或跨项目方案推演，不绑定本地磁盘目录。'
      }
      maxWidth={540}
      footer={
        <>
          <Button variant="ghost" onClick={() => setWorkspaceImportOpen(false)} disabled={busy}>
            {createdWorkspace !== null ? '关闭' : '取消'}
          </Button>
          <Button
            type="submit"
            form="workspace-import-form"
            variant="primary"
            data-act={createdWorkspace !== null ? 'workspace-import-retry-load' : 'workspace-import-submit'}
            loading={busy}
            onClick={(e) => {
              e.preventDefault();
              void submitImport();
            }}
          >
            {createdWorkspace !== null
              ? '重试加载'
              : mode === 'local'
                ? '自动探测并导入'
                : '创建自由空间'}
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
          <div
            role="alert"
            className="form-error"
            data-testid={
              phase === 'load_failed'
                ? 'workspace-import-partial-error'
                : 'workspace-import-error'
            }
          >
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
                  disabled={inputsLocked}
                />
                {tauriMode ? (
                  <Button
                    size="sm"
                    disabled={inputsLocked}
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
                disabled={inputsLocked}
              />
            </div>

            <div className="row-between">
              <span className="muted text-xs">无本地代码或文档目录？</span>
              <button
                type="button"
                className="btn btn--ghost btn--sm accent-text"
                disabled={inputsLocked}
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
                disabled={inputsLocked}
              />
            </div>

            <div className="row-between">
              <span className="muted text-xs">需要绑定本地 Git 仓库或文档文件夹？</span>
              <button
                type="button"
                className="btn btn--ghost btn--sm accent-text"
                disabled={inputsLocked}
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
