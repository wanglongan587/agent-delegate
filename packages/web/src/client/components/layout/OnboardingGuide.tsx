import type { ChannelType } from '@agent-delegate/shared';
import {
  CheckCircle2,
  FolderPlus,
  MessageSquarePlus,
  Sparkles,
  Stethoscope,
  Users,
} from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { ChannelModal } from '../modals/ChannelModal.js';
import { RosterModal } from '../modals/RosterModal.js';
import { SkillsDoctorModal } from '../modals/SkillsDoctorModal.js';
import { WorkspaceModal } from '../modals/WorkspaceModal.js';
import { Badge, Button } from '../ui/index.js';

export function OnboardingGuide(): ReactElement {
  const doctorReport = useAppStore((s) => s.doctorReport);
  const doctorScanning = useAppStore((s) => s.doctorScanning);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);

  const refreshDoctor = useAppStore((s) => s.refreshDoctor);
  const initPresets = useAppStore((s) => s.initPresets);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);
  const loadRequirementCards = useChatStore((s) => s.loadRequirementCards);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);

  const [rebindBusy, setRebindBusy] = useState(false);
  const [doctorModalOpen, setDoctorModalOpen] = useState(false);
  const [rosterModalOpen, setRosterModalOpen] = useState(false);
  const [wsModalOpen, setWsModalOpen] = useState(false);
  const [channelModalOpen, setChannelModalOpen] = useState(false);
  const [channelModalType, setChannelModalType] = useState<ChannelType>('group');

  const readyAdapterCount =
    doctorReport?.readyAdapterCount ??
    doctorReport?.adapters.filter((a) => a.installed && a.authStatus === 'authenticated').length ??
    0;
  const totalAdapterCount = doctorReport?.totalAdapterCount ?? doctorReport?.adapters.length ?? 0;
  const step1Done = doctorReport !== null && doctorReport.ok && readyAdapterCount > 0;

  const enabledAgents = rosterAgents.filter((a) => a.enabled);
  const disabledPresetsCount = rosterAgents.filter((a) => a.isBuiltinPreset && !a.enabled).length;
  const step2Done = enabledAgents.length > 0;

  const activeWorkspaceChannels =
    selectedWorkspaceId !== null ? (channelsByWorkspace[selectedWorkspaceId] ?? []) : [];
  const step3Done = workspaces.length > 0 && activeWorkspaceChannels.length > 0;

  async function handleRunDoctor(): Promise<void> {
    try {
      await refreshDoctor(true);
      pushNotification('success', '环境体检已完成', '已刷新本机 Git 与智能体 CLI 状态。');
    } catch (err) {
      pushNotification(
        'error',
        '环境体检失败',
        err instanceof Error ? err.message : '无法执行环境体检。',
      );
    }
  }

  async function handleRebindPresets(): Promise<void> {
    setRebindBusy(true);
    try {
      await initPresets({ forceRefreshAdapters: true, rebindDisabledPresets: true });
      pushNotification(
        'success',
        '预置角色已就绪',
        '已按当前可用 CLI 自动重新绑定并启用预置角色阵容。',
      );
    } catch (err) {
      pushNotification(
        'error',
        '启用预置角色失败',
        err instanceof Error ? err.message : '无法初始化或重新绑定预置角色。',
      );
    } finally {
      setRebindBusy(false);
    }
  }

  return (
    <section className="onboarding-card" aria-label="首次开箱引导">
      <div className="stack-xs">
        <div className="row-between-wrap">
          <div className="row-sm">
            <Sparkles size={18} className="text-accent" />
            <h2 className="modal-title">欢迎使用 Agent Delegate 协同工作台</h2>
          </div>
          <Badge variant={step1Done && step2Done && step3Done ? 'success' : 'info'}>
            开箱向导
          </Badge>
        </div>
        <p className="text-sm text-secondary">
          只需三步完成本地 CLI 体检、预置角色绑定与首个工作空间初始化，即可立即开启多角色群聊或自动化规划执行。
        </p>
      </div>

      {/* Step 1: Doctor */}
      <div className={`onboarding-step${step1Done ? ' done' : ''}`}>
        <div className="row-md flex-1">
          <span className="onboarding-step-num" aria-hidden="true">
            {step1Done ? <CheckCircle2 size={14} /> : '1'}
          </span>
          <div className="stack-xs min-w-0">
            <div className="row-wrap">
              <strong className="text-base">环境体检（Doctor）</strong>
              {doctorReport !== null ? (
                <>
                  <Badge variant={doctorReport.ok ? 'success' : 'warning'}>
                    {doctorReport.ok ? '环境就绪' : '需要检查'}
                  </Badge>
                  <Badge variant={readyAdapterCount > 0 ? 'info' : 'warning'}>
                    可用 CLI：{readyAdapterCount} / {totalAdapterCount}
                  </Badge>
                </>
              ) : (
                <Badge>未检测</Badge>
              )}
            </div>
            <span className="text-sm text-secondary">
              检测本机 Git 及 Claude Code / Codex / OpenCode / Pi 的安装与登录状态（Git 就绪且至少 1 个 CLI 可用即可开工）。
            </span>
          </div>
        </div>
        <div className="row-sm shrink-0">
          <Button
            size="sm"
            variant={step1Done ? 'default' : 'primary'}
            loading={doctorScanning}
            onClick={() => {
              void handleRunDoctor();
            }}
          >
            <Stethoscope size={13} />
            <span>一键环境体检</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setDoctorModalOpen(true)}>
            查看详情
          </Button>
        </div>
      </div>

      {/* Step 2: Rebind & Enable Presets */}
      <div className={`onboarding-step${step2Done ? ' done' : ''}`}>
        <div className="row-md flex-1">
          <span className="onboarding-step-num" aria-hidden="true">
            {step2Done ? <CheckCircle2 size={14} /> : '2'}
          </span>
          <div className="stack-xs min-w-0">
            <div className="row-wrap">
              <strong className="text-base">启用并绑定预置角色阵容</strong>
              <Badge variant={step2Done ? 'success' : 'warning'}>
                已启用 {enabledAgents.length} / {rosterAgents.length}
              </Badge>
              {disabledPresetsCount > 0 ? (
                <Badge variant="warning">{disabledPresetsCount} 个内置角色待重新绑定</Badge>
              ) : null}
            </div>
            <span className="text-sm text-secondary">
              按本机已点亮的 CLI 自动重新绑定并启用被禁用的内置预置角色（保留你的自定义配置）。
            </span>
          </div>
        </div>
        <div className="row-sm shrink-0">
          <Button
            size="sm"
            variant={!step2Done ? 'primary' : 'default'}
            loading={rebindBusy}
            onClick={() => {
              void handleRebindPresets();
            }}
          >
            <Sparkles size={13} />
            <span>一键启用/重新绑定预置角色</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setRosterModalOpen(true)}>
            <Users size={13} />
            <span>花名册</span>
          </Button>
        </div>
      </div>

      {/* Step 3: Workspace & Channel */}
      <div className={`onboarding-step${step3Done ? ' done' : ''}`}>
        <div className="row-md flex-1">
          <span className="onboarding-step-num" aria-hidden="true">
            {step3Done ? <CheckCircle2 size={14} /> : '3'}
          </span>
          <div className="stack-xs min-w-0">
            <div className="row-wrap">
              <strong className="text-base">创建首个仓库空间与频道</strong>
              <Badge variant={workspaces.length > 0 ? 'success' : 'default'}>
                工作空间：{workspaces.length}
              </Badge>
              {workspaces.length > 0 ? (
                <Badge variant={activeWorkspaceChannels.length > 0 ? 'success' : 'default'}>
                  当前频道：{activeWorkspaceChannels.length}
                </Badge>
              ) : null}
            </div>
            <span className="text-sm text-secondary">
              绑定本地 Git 仓库开启双层 Worktree 开发闭环，或创建无仓库自由空间进行头脑风暴与角色扮演。
            </span>
          </div>
        </div>
        <div className="row-wrap shrink-0">
          <Button
            size="sm"
            variant={workspaces.length === 0 ? 'primary' : 'default'}
            onClick={() => setWsModalOpen(true)}
          >
            <FolderPlus size={13} />
            <span>创建工作空间</span>
          </Button>
          {selectedWorkspaceId !== null ? (
            <>
              <Button
                size="sm"
                variant={activeWorkspaceChannels.length === 0 ? 'primary' : 'default'}
                onClick={() => {
                  setChannelModalType('group');
                  setChannelModalOpen(true);
                }}
              >
                <MessageSquarePlus size={13} />
                <span>新建群聊房间</span>
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setChannelModalType('planner');
                  setChannelModalOpen(true);
                }}
              >
                <span>新建规划频道</span>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      <SkillsDoctorModal
        open={doctorModalOpen}
        onClose={() => setDoctorModalOpen(false)}
        initialTab="doctor"
      />

      <RosterModal open={rosterModalOpen} onClose={() => setRosterModalOpen(false)} />

      <WorkspaceModal
        open={wsModalOpen}
        onClose={() => setWsModalOpen(false)}
        onSaved={(ws) => {
          selectWorkspace(ws.id);
          void Promise.all([
            loadWorkspaceChannels(ws.id),
            loadWorkspacePlans(ws.id),
            loadRequirementCards(ws.id),
          ]).catch(() => undefined);
        }}
      />

      <ChannelModal
        open={channelModalOpen}
        onClose={() => setChannelModalOpen(false)}
        workspaceId={selectedWorkspaceId}
        initialType={channelModalType}
      />
    </section>
  );
}
