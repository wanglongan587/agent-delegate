import { Search } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { Modal } from '../ui/index.js';

interface PaletteCommand {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly run: () => void;
}

export function CommandPalette(): ReactElement | null {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const workspaces = useAppStore((s) => s.workspaces);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);

  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const openSettings = useAppStore((s) => s.openSettings);
  const cycleThemePreference = useAppStore((s) => s.cycleThemePreference);
  const setWorkspaceImportOpen = useAppStore((s) => s.setWorkspaceImportOpen);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const selectChannel = useChatStore((s) => s.selectChannel);

  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setTimeout(() => {
        inputRef.current?.focus();
      }, 0);
    }
  }, [open]);

  const commands = useMemo<readonly PaletteCommand[]>(() => {
    const base: PaletteCommand[] = [
      {
        id: 'go-workspaces',
        label: '返回 工作区对话',
        hint: 'Ctrl+1',
        run: () => setActiveView('workspaces'),
      },
      {
        id: 'go-sessions',
        label: '打开 外部会话库',
        hint: 'Ctrl+2',
        run: () => setActiveView('sessions'),
      },
      {
        id: 'settings-scenarios',
        label: '设置 → 业务场景动态装配',
        hint: 'Ctrl+3',
        run: () => openSettings('scenarios'),
      },
      {
        id: 'settings-assets',
        label: '设置 → 资产同步中心 (Skills · 记忆与规则)',
        hint: '设置',
        run: () => openSettings('assets'),
      },
      {
        id: 'settings-roster',
        label: '设置 → 角色工坊',
        hint: 'Ctrl+4',
        run: () => openSettings('roster'),
      },
      {
        id: 'settings-engines',
        label: '设置 → 本地引擎体检',
        hint: 'Doctor',
        run: () => openSettings('engines'),
      },
      {
        id: 'toggle-theme',
        label: '切换外观模式 (跟随系统 / 亮色 / 暗色)',
        hint: 'Theme',
        run: () => cycleThemePreference(),
      },
      {
        id: 'import-workspace',
        label: '零配置导入本地项目或文档目录',
        hint: 'Import',
        run: () => setWorkspaceImportOpen(true),
      },
    ];

    const workspaceItems: PaletteCommand[] = [];
    for (const ws of workspaces) {
      const wsChannels = channelsByWorkspace[ws.id] ?? [];
      for (const ch of wsChannels) {
        workspaceItems.push({
          id: `ch-${ch.id}`,
          label: `切换对话：${ws.name} / ${ch.title}`,
          hint: ch.type === 'group' ? '评审室' : '对话',
          run: () => {
            selectWorkspace(ws.id);
            setActiveView('workspaces');
            void selectChannel(ch.id);
          },
        });
      }
    }

    return [...base, ...workspaceItems];
  }, [
    workspaces,
    channelsByWorkspace,
    setActiveView,
    openSettings,
    cycleThemePreference,
    setWorkspaceImportOpen,
    selectWorkspace,
    selectChannel,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) {
      return commands;
    }
    return commands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) || cmd.hint.toLowerCase().includes(q),
    );
  }, [commands, query]);

  return (
    <Modal
      open={open}
      onClose={() => setCommandPaletteOpen(false)}
      title="命令面板"
      maxWidth={560}
    >
      <div className="search-box">
        <Search size={14} strokeWidth={1.5} />
        <input
          ref={inputRef}
          id="cmd-palette-input"
          className="search-input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setCommandPaletteOpen(false);
            }
          }}
          placeholder="输入命令、工作空间、对话或设置名称…"
          aria-label="搜索命令"
        />
      </div>

      <div id="cmd-palette-list" className="stack-xs">
        {filtered.length === 0 ? (
          <div className="muted text-base" style={{ padding: '16px 8px', textAlign: 'center' }}>
            没有匹配的命令
          </div>
        ) : (
          filtered.map((cmd) => (
            <button
              key={cmd.id}
              type="button"
              className="pop-item"
              onClick={() => {
                setCommandPaletteOpen(false);
                cmd.run();
              }}
            >
              <span>{cmd.label}</span>
              <kbd className="kbd">{cmd.hint}</kbd>
            </button>
          ))
        )}
      </div>
    </Modal>
  );
}
