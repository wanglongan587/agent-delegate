import type { Channel, DoctorReport, ScenarioProfile, Workspace } from '@agent-delegate/shared';
import { ArrowRight, FolderOpen } from 'lucide-react';
import type { ReactElement } from 'react';
import { getVocab } from '../../lib/vocab.js';
import { Button } from '../ui/index.js';

export interface EmptyThreadStarterProps {
  readonly workspace: Workspace | null;
  readonly channel: Channel | null;
  readonly activeScenario: ScenarioProfile | null;
  readonly doctorReport: DoctorReport | null;
  readonly creatingChannel: boolean;
  readonly onOpenWorkspaceImport: () => void;
  readonly onOpenEnginesSettings: () => void;
  readonly onQuickCreateChannel: (type: 'planner' | 'group') => void;
  readonly onSwitchEmptyMode: (mode: 'thread' | 'rfc') => void;
  readonly onSelectStarterPrompt: (prompt: string) => void;
}

export function EmptyThreadStarter({
  workspace,
  channel,
  activeScenario,
  doctorReport,
  creatingChannel,
  onOpenWorkspaceImport,
  onOpenEnginesSettings,
  onQuickCreateChannel,
  onSwitchEmptyMode,
  onSelectStarterPrompt,
}: EmptyThreadStarterProps): ReactElement {
  const vocab = getVocab(workspace);
  const readyAdapterCount =
    doctorReport?.readyAdapterCount ??
    doctorReport?.adapters.filter((a) => a.installed && a.authStatus === 'authenticated').length ??
    0;
  const totalAdapterCount = doctorReport?.totalAdapterCount ?? doctorReport?.adapters.length ?? 0;

  if (workspace === null) {
    return (
      <section className="empty-composer-state" aria-label="导入工作目录引导">
        <h2>导入本地项目或文档目录</h2>
        <p className="secondary" style={{ margin: 0, fontSize: '15px' }}>
          选定一个本地文件夹即可开始多智能体协作。Git 仓库自动启用双层工作树隔离与 Diff 审阅；普通文档目录自动启用原地读写与文档修订对比。
        </p>
        <div className="row-wrap">
          <Button variant="primary" onClick={onOpenWorkspaceImport}>
            <FolderOpen size={14} strokeWidth={1.5} />
            <span>导入本地项目或文档目录</span>
          </Button>
          <Button onClick={onOpenEnginesSettings}>
            <span>检查本地引擎体检</span>
          </Button>
        </div>
        <div className="muted text-xs mono">
          {doctorReport !== null
            ? `本地引擎状态：${readyAdapterCount} / ${totalAdapterCount} 驱动就绪 · Git ${doctorReport.git.installed ? '已就绪' : '未安装'}`
            : '正在读取本地引擎体检报告…'}
        </div>
      </section>
    );
  }

  if (channel === null) {
    return (
      <div className="empty-composer-state">
        <div className="flex-between" style={{ flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <h2>{vocab.isOffice ? '开始文档协同或方案评审' : '开始研发对话或方案评审'}</h2>
            <p className="secondary" style={{ margin: '6px 0 0', fontSize: '14px' }}>
              当前工作空间：<strong>{workspace.name}</strong>（{vocab.envMeta}）
            </p>
          </div>
        </div>
        <div className="starter-grid">
          <button
            type="button"
            className="starter-item"
            disabled={creatingChannel}
            onClick={() => onQuickCreateChannel('planner')}
          >
            <span>普通任务 · 新建主控对话</span>
            <ArrowRight size={14} strokeWidth={1.5} className="muted" />
          </button>
          <button
            type="button"
            className="starter-item"
            disabled={creatingChannel}
            onClick={() => onQuickCreateChannel('group')}
          >
            <span>方案评审室 · 多角色讨论与共识提炼</span>
            <ArrowRight size={14} strokeWidth={1.5} className="muted" />
          </button>
        </div>
      </div>
    );
  }

  const starterPrompts =
    channel.type === 'group'
      ? vocab.isOffice
        ? [
            {
              title: '发起红蓝评审：企业版定价与隐私边界审查',
              prompt: '请蓝军、红军与风险边界角色围绕当前方案展开首轮红蓝对抗，指出不可验证或存在合规歧义的条款。',
            },
            {
              title: '收敛当前文档评审分歧并形成结构化决议',
              prompt: '请明确列出已达成共识、明确排除范围及关联文档路径，便于后续转交主控执行。',
            },
          ]
        : [
            {
              title: '对当前方案进行红蓝对抗与风险边界审查',
              prompt: '请各位席位围绕当前核心目标开展首轮方案评审，指出潜在约束与可验证边界。',
            },
            {
              title: '收敛当前关键技术分歧并形成架构决议',
              prompt: '请明确列出已达成共识、明确排除范围及关联文件路径，便于后续转交执行。',
            },
          ]
      : vocab.isOffice
        ? [
            {
              title: '审阅并修订当前目录核心文档条款',
              prompt: '请先只读检查当前目录的文档结构，列出需要修订的章节与修改建议。',
            },
            {
              title: '整理目录文档一页纸摘要（严格基于现有事实）',
              prompt: '基于当前目录现有文档提炼关键结论与待确认事项，不虚构任何未实测数据。',
            },
          ]
        : [
            {
              title: '调研仓库结构并制定可验证的实施计划',
              prompt: '请先阅读当前仓库关键模块与测试结构，提出拆解方案与验收命令。',
            },
            {
              title: '定位并修复指定模块的边界缺陷',
              prompt: '请检查相关实现并补齐单元测试，保持改动范围收敛与类型安全。',
            },
          ];

  return (
    <div className="empty-composer-state">
      <div className="flex-between" style={{ flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h2>
            {channel.type === 'group'
              ? '准备开启新一轮多视角评审'
              : vocab.isOffice
                ? '直接开始协作修订文档'
                : '直接下达研发任务'}
          </h2>
          <p className="secondary" style={{ margin: '6px 0 0', fontSize: '14px' }}>
            当前工作空间：<strong>{workspace.name}</strong>
            {activeScenario !== null ? (
              <>
                {' '}
                · 已热挂载场景 <strong className="accent-text">{activeScenario.name}</strong>
                （运行态配置叠加）
              </>
            ) : (
              ' · 未挂载业务场景（仅基线规则）'
            )}
          </p>
        </div>

        <div className="segmented" role="group" aria-label="切换对话模式">
          <button
            type="button"
            className="segmented-btn"
            aria-pressed={channel.type === 'planner'}
            disabled={creatingChannel}
            onClick={() => onSwitchEmptyMode('thread')}
          >
            普通任务
          </button>
          <button
            type="button"
            className="segmented-btn"
            aria-pressed={channel.type === 'group'}
            disabled={creatingChannel}
            onClick={() => onSwitchEmptyMode('rfc')}
          >
            红蓝评审室
          </button>
        </div>
      </div>

      <div className="starter-grid">
        {starterPrompts.map((st) => (
          <button
            key={st.title}
            type="button"
            className="starter-item"
            onClick={() => onSelectStarterPrompt(st.prompt)}
          >
            <span>{st.title}</span>
            <ArrowRight size={14} strokeWidth={1.5} className="muted" />
          </button>
        ))}
      </div>
    </div>
  );
}
