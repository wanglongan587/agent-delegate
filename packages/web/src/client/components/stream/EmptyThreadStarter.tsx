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

  const isRoom = channel.type === 'group';
  const starterPrompts = isRoom
    ? [
        {
          title: '讨论当前项目架构与重构方案',
          prompt: '请各位结合当前项目代码，给出结构优化与潜在风险建议。',
        },
        {
          title: '@所有人 协同评审技术方案',
          prompt: '@所有人 请各自从擅长视角评估当前方案的可行性与边界问题。',
        },
      ]
    : workspace.kind === 'git'
      ? [
          {
            title: '概览当前仓库结构与核心入口',
            prompt: '请阅读当前目录的关键模块与入口文件，总结整体结构并指出潜在风险。',
          },
          {
            title: '把需求拆成可并行的执行计划',
            prompt: '请阅读当前目录的关键模块与入口文件，把改动拆成独立子任务，先给我看执行计划。',
          },
        ]
      : [
          {
            title: '整理当前目录的核心文件与主题',
            prompt: '请先梳理当前工作目录的核心文档与文件结构，帮我总结重点与待办事项。',
          },
          {
            title: '把目标拆成清晰的执行计划',
            prompt: '请根据当前目录内容把本次任务拆成可并行推进的步骤，先给我看执行计划。',
          },
        ];

  return (
    <section
      className="empty-composer-state v6-start-state"
      aria-label={isRoom ? '群聊快速示例' : '空会话快速示例'}
    >
      <svg
        width="46"
        height="46"
        viewBox="0 0 32 32"
        aria-hidden="true"
        className="v6-start-logo"
      >
        <rect width="32" height="32" rx="9" fill="currentColor" />
        <path
          fill="var(--bg-surface)"
          d="M5 23 14 8h4L9 23zm7 0 7.5-12.5L27 23h-5l-2.5-4.5L17 23z"
        />
      </svg>
      <h2>{isRoom ? '这次圆桌要讨论什么？' : '想把什么任务交给团队？'}</h2>
      <p className="v6-start-desc">
        {isRoom
          ? '规划者、架构师和安全评审员将参与讨论。提炼需求卡后，可转交给新的规划线程。'
          : '描述目标、可修改的范围和验收方式。先审阅执行计划，批准后再动文件。'}
      </p>

      <div className="v6-start-actions">
        {starterPrompts.map((st) => (
          <button
            key={st.title}
            type="button"
            className="btn starter-item v6-start-btn"
            title={
              hasExistingDraft
                ? '草稿已有内容，点击不会覆盖现有草稿'
                : `填入草稿：${st.prompt}`
            }
            onClick={() => onSelectStarterPrompt(st.prompt)}
          >
            <span>{st.title}</span>
            <ArrowRight size={14} strokeWidth={1.6} className="v6-start-arrow shrink-0" />
          </button>
        ))}
      </div>
    </section>
  );
}
