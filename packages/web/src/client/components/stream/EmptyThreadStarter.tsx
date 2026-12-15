import type { Channel, Workspace } from '@agent-delegate/shared';
import { ArrowRight, FolderOpen } from 'lucide-react';
import type { ReactElement } from 'react';
import { getVocab } from '../../lib/vocab.js';
import { Button } from '../ui/index.js';

export interface EmptyThreadStarterProps {
  readonly workspace: Workspace | null;
  readonly channel: Channel | null;
  readonly creatingChannel: boolean;
  readonly hasExistingDraft?: boolean;
  readonly onOpenWorkspaceImport: () => void;
  readonly onOpenEnginesSettings: () => void;
  readonly onQuickCreateChannel: (type: 'planner' | 'group', isolationMode?: 'local' | 'worktree') => void;
  readonly onSelectStarterPrompt: (prompt: string) => void;
}

export function EmptyThreadStarter({
  workspace,
  channel,
  creatingChannel,
  hasExistingDraft = false,
  onOpenWorkspaceImport,
  onOpenEnginesSettings,
  onQuickCreateChannel,
  onSelectStarterPrompt,
}: EmptyThreadStarterProps): ReactElement {
  const vocab = getVocab(workspace);

  if (workspace === null) {
    return (
      <section className="empty-composer-state" aria-label="导入工作目录引导">
        <h2>导入本地项目或目录</h2>
        <p className="empty-composer-lead secondary">
          选定一个本地文件夹即可开始与多引擎智能体协作。
        </p>
        <div className="row-wrap">
          <Button variant="primary" onClick={onOpenWorkspaceImport}>
            <FolderOpen size={14} strokeWidth={1.5} />
            <span>导入本地项目或目录</span>
          </Button>
          <Button onClick={onOpenEnginesSettings}>
            <span>检查引擎管理</span>
          </Button>
        </div>
      </section>
    );
  }

  if (channel === null) {
    return (
      <div className="empty-composer-state">
        <div>
          <h2>开始新协作</h2>
          <p className="empty-composer-sub secondary">
            当前工作空间：<strong>{workspace.name}</strong>（{vocab.envMeta}）
          </p>
        </div>
        <div className="starter-grid">
          <button
            type="button"
            className="starter-item"
            disabled={creatingChannel}
            onClick={() => onQuickCreateChannel('planner', 'local')}
          >
            <span>新建对话 · 直接在项目目录下协作</span>
            <ArrowRight size={14} strokeWidth={1.5} className="muted" />
          </button>
          {workspace.kind === 'git' ? (
            <button
              type="button"
              className="starter-item"
              disabled={creatingChannel}
              onClick={() => onQuickCreateChannel('planner', 'worktree')}
            >
              <span>新建工作树 · 独立 Git Worktree 隔离开发</span>
              <ArrowRight size={14} strokeWidth={1.5} className="muted" />
            </button>
          ) : null}
          <button
            type="button"
            className="starter-item"
            disabled={creatingChannel}
            onClick={() => onQuickCreateChannel('group')}
          >
            <span>新建群聊 · 多位智能体协同问答</span>
            <ArrowRight size={14} strokeWidth={1.5} className="muted" />
          </button>
        </div>
      </div>
    );
  }

  const starterPrompts =
    channel.type === 'group'
      ? [
          {
            title: '分析当前项目模块结构与改进方向',
            prompt: '请各位结合当前项目代码，给出结构优化与潜在风险建议。',
          },
          {
            title: '@所有人 协同评审技术方案',
            prompt: '@所有人 请各自从擅长视角评估当前方案的可行性与边界问题。',
          },
        ]
      : [
          {
            title: '概览当前仓库结构与核心入口',
            prompt: '请阅读当前目录的关键模块与入口文件，简要总结架构与运行方式。',
          },
          {
            title: '定位并修复指定模块的边界缺陷',
            prompt: '请检查相关实现并补齐单元测试，保持改动范围收敛与类型安全。',
          },
        ];

  return (
    <section
      className="empty-composer-state empty-composer-state--docked"
      aria-label={channel.type === 'group' ? '群聊快速示例' : '空会话快速示例'}
    >
      <div className="empty-composer-heading">
        <span className="empty-composer-kicker muted">
          {channel.type === 'group' ? '选一条示例填入草稿，或直接开始群聊' : '选一条示例填入草稿，或直接输入指令'}
        </span>
      </div>

      <div className="starter-grid starter-grid--compact">
        {starterPrompts.map((st) => (
          <button
            key={st.title}
            type="button"
            className="starter-item starter-item--light"
            title={
              hasExistingDraft
                ? '草稿已有内容，点击不会覆盖现有草稿'
                : `填入草稿：${st.prompt}`
            }
            onClick={() => onSelectStarterPrompt(st.prompt)}
          >
            <span>{st.title}</span>
            <ArrowRight size={14} strokeWidth={1.5} className="muted shrink-0" />
          </button>
        ))}
      </div>
    </section>
  );
}
