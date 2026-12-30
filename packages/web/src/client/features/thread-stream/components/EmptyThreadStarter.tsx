import type { Channel, Workspace } from '@agent-delegate/contracts';
import { ArrowRight, FolderOpen, ListChecks, Users } from 'lucide-react';
import type { ReactElement } from 'react';
import { getThreadStarterPrompts } from '../../../shared/lib/starter-intents.js';
import { getVocab } from '../../../shared/lib/vocab.js';
import { TeamQuickSetupCard } from '../../roster-library/index.js';
import { BrandMark, Button } from '../../../shared/ui/index.js';

interface EmptyThreadStarterProps {
  readonly workspace: Workspace | null;
  readonly channel: Channel | null;
  readonly creatingChannel: boolean;
  readonly hasExistingDraft?: boolean;
  readonly onOpenWorkspaceImport: () => void;
  readonly onOpenEnginesSettings: () => void;
  readonly onQuickCreateChannel: (
    type: 'planner' | 'group',
    isolationMode?: 'local' | 'worktree',
  ) => void;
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
            <span>检查引擎</span>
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
        <TeamQuickSetupCard workspaceId={workspace.id} />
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
  const starterPrompts = getThreadStarterPrompts(isRoom, workspace.kind);

  return (
    <section
      className="empty-composer-state v6-start-state"
      aria-label={isRoom ? '群聊快速示例' : '空会话快速示例'}
    >
      <BrandMark size={46} className="v6-start-logo" />
      <h2>{isRoom ? '这次圆桌要讨论什么？' : '想把什么任务交给团队？'}</h2>
      <p className="v6-start-desc">
        {isRoom
          ? '规划者、架构师和安全评审员将参与讨论。提炼需求卡后，可转交给新的规划线程。'
          : '说明目标、可修改的范围和验收方式。简单任务可直接执行，需要审批的计划会先请你确认。'}
      </p>

      <div className="v6-start-actions">
        {starterPrompts.map((st) => (
          <button
            key={st.title}
            type="button"
            className="btn starter-item v6-start-btn"
            title={
              hasExistingDraft ? '草稿已有内容，点击不会覆盖现有草稿' : `填入草稿：${st.prompt}`
            }
            onClick={() => onSelectStarterPrompt(st.prompt)}
          >
            {isRoom ? (
              <Users size={15} strokeWidth={1.6} className="muted shrink-0" aria-hidden="true" />
            ) : (
              <ListChecks
                size={15}
                strokeWidth={1.6}
                className="muted shrink-0"
                aria-hidden="true"
              />
            )}
            <span>{st.title}</span>
            <ArrowRight size={14} strokeWidth={1.6} className="v6-start-arrow shrink-0" />
          </button>
        ))}
      </div>
      <p className="v6-start-hint" data-testid="starter-draft-hint">
        {hasExistingDraft
          ? '当前输入框已有草稿，点击示例不会覆盖现有内容，也不会自动发送。'
          : '点击示例仅填入下方输入框，不会自动发送。'}
      </p>
    </section>
  );
}
