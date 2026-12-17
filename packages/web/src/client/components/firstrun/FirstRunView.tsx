import { FolderOpen, Inbox, ListChecks, Shield, Users } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';
import { isTauriDesktop, pickLocalFolder } from '../../lib/desktop-bridge.js';
import { getAgentAvailability } from '../../lib/engine-availability.js';
import { INBOX_PROMISES } from '../../lib/inbox-kinds.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { useInboxStore } from '../../stores/inbox-store.js';

type Stage = 'pick' | 'found';
type Intent = 'review' | 'plan' | 'ask';

const INTENT_DRAFTS: Readonly<Record<Exclude<Intent, 'review'>, { readonly title: string; readonly draft: string }>> = {
  plan: {
    title: '新任务',
    draft: '把这次改动拆成可并行的子任务，出一份执行计划。',
  },
  ask: {
    title: '新问题',
    draft: '先只读探查并回答这个问题，不要改文件。',
  },
};

/**
 * 真首启（07 §4 S8）：无侧栏、无仓库、无引擎数。
 * 三句承诺里的「只在这些时候叫你」由收件箱 kind 注册表派生（承诺枚举 === kind 集合）。
 * 意图入口出现在选完项目之后，落到新建的空线程 / 空圆桌。
 */
export function FirstRunView(): ReactElement {
  const workspaces = useAppStore((s) => s.workspaces);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const driversModels = useAppStore((s) => s.driversModels);
  const importWorkspace = useAppStore((s) => s.importWorkspace);
  const refreshDoctor = useAppStore((s) => s.refreshDoctor);
  const findOrCreatePlannerAgent = useAppStore((s) => s.findOrCreatePlannerAgent);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const createChannel = useChatStore((s) => s.createChannel);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const setChannelDraft = useChatStore((s) => s.setChannelDraft);
  const exitFirstRun = useInboxStore((s) => s.exitFirstRun);

  const [stage, setStage] = useState<Stage>(workspaces.length > 0 ? 'found' : 'pick');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const [pickNote, setPickNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const importedWorkspace = workspaces[workspaces.length - 1] ?? null;

  useEffect(() => {
    if (stage === 'found') {
      void refreshDoctor().catch(() => {});
    }
  }, [stage, refreshDoctor]);

  async function handleImport(path: string): Promise<void> {
    const trimmed = path.trim();
    if (trimmed.length === 0 || busy) {
      return;
    }
    setBusy(true);
    try {
      await importWorkspace({ path: trimmed });
      setStage('found');
      setPasteOpen(false);
      setPathDraft('');
      setPickNote(null);
    } catch (err) {
      pushNotification('error', '导入失败', err instanceof Error ? err.message : '无法导入该路径。');
    } finally {
      setBusy(false);
    }
  }

  async function handlePickFolder(): Promise<void> {
    if (busy) {
      return;
    }
    if (!isTauriDesktop()) {
      // 浏览器里没有系统文件夹选择器：如实说明并打开粘贴路径，不假装选到了目录。
      setPickNote('当前环境无法打开系统文件夹选择器，请粘贴项目路径。');
      setPasteOpen(true);
      return;
    }
    setPickNote(null);
    let picked: string | null;
    try {
      picked = await pickLocalFolder();
    } catch (err) {
      const reason =
        err instanceof Error
          ? err.message.trim()
          : typeof err === 'string'
            ? err.trim()
            : '';
      setPickNote(
        reason.length > 0
          ? `打开系统文件夹选择器失败：${reason}。你也可以改用「或粘贴路径」。`
          : '打开系统文件夹选择器失败，你也可以改用「或粘贴路径」。',
      );
      return;
    }
    if (picked === null) {
      // Tauri 桌面壳里用户按 Esc 或取消原生对话框：静默 no-op，不误报无法打开、不展开粘贴输入。
      return;
    }
    await handleImport(picked);
  }

  async function handleCreateVirtual(): Promise<void> {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await importWorkspace({ kind: 'virtual', name: '自由空间' });
      setStage('found');
    } catch (err) {
      pushNotification('error', '创建自由空间失败', err instanceof Error ? err.message : '无法创建自由空间。');
    } finally {
      setBusy(false);
    }
  }

  async function handleIntent(intent: Intent): Promise<void> {
    if (importedWorkspace === null || busy) {
      return;
    }
    setBusy(true);
    try {
      if (intent === 'review') {
        const enabled = rosterAgents.filter((a) => a.enabled);
        const members = enabled
          .filter((a) => getAgentAvailability(a, driversModels).available)
          .slice(0, 3);
        if (members.length < 2) {
          const unavailable = enabled.filter(
            (a) => !getAgentAvailability(a, driversModels).available,
          );
          pushNotification(
            'warning',
            '还不能开圆桌',
            unavailable.length > 0
              ? `圆桌至少需要 2 个可用角色；当前不可用：${unavailable
                  .map((a) => `${a.displayName}（${getAgentAvailability(a, driversModels).label}）`)
                  .join('、')}。`
              : '圆桌至少需要 2 个可用角色，请先到设置里启用角色。',
          );
          return;
        }
        const channel = await createChannel(importedWorkspace.id, {
          type: 'group',
          title: '新圆桌',
          isolationMode: 'local',
          defaultResponderMode: 'auto',
          members: members.map((a) => ({ rosterAgentId: a.id })),
        });
        selectWorkspace(importedWorkspace.id);
        exitFirstRun();
        setActiveView('workspaces');
        await selectChannel(channel.id);
        return;
      }

      const planner = await findOrCreatePlannerAgent();
      const spec = INTENT_DRAFTS[intent];
      const channel = await createChannel(importedWorkspace.id, {
        type: 'planner',
        title: spec.title,
        isolationMode: 'local',
        plannerAgentId: planner.id,
      });
      selectWorkspace(importedWorkspace.id);
      exitFirstRun();
      setActiveView('workspaces');
      await selectChannel(channel.id);
      setChannelDraft(channel.id, spec.draft);
    } catch (err) {
      pushNotification('error', '创建失败', err instanceof Error ? err.message : '无法创建对话。');
    } finally {
      setBusy(false);
    }
  }

  const totalAdapters = doctorReport?.totalAdapterCount ?? doctorReport?.adapters.length ?? 0;
  const readyAdapters =
    doctorReport?.readyAdapterCount ??
    doctorReport?.adapters.filter((a) => a.installed && a.authStatus === 'authenticated').length ??
    0;
  const enabledAgents = rosterAgents.filter((a) => a.enabled).length;

  return (
    <div id="first-run" className="firstrun">
      <div className="firstrun-card">
        <div className="brand-mark">
          <span className="brand-square">AD</span>
        </div>
        <h1>把一个项目交给你的 AI 团队</h1>

        <ul className="firstrun-promises">
          <li>
            <Shield size={16} strokeWidth={1.5} aria-hidden="true" />
            <div>
              <b>本地优先</b>
              文件不出你的机器，额度用你自己已订阅的 CLI。
            </div>
          </li>
          <li>
            <ListChecks size={16} strokeWidth={1.5} aria-hidden="true" />
            <div>
              <b>先计划后动手</b>
              规划者拆任务、声明允许路径，你批准后才创建工作树。
            </div>
          </li>
          <li>
            <Inbox size={16} strokeWidth={1.5} aria-hidden="true" />
            <div>
              <b>只在这些时候叫你</b>
              <ul className="firstrun-promise-kinds">
                {INBOX_PROMISES.map((promise) => (
                  <li key={promise.kind} data-promise-kind={promise.kind}>
                    {promise.text}
                  </li>
                ))}
              </ul>
            </div>
          </li>
        </ul>

        {stage === 'pick' ? (
          <div className="firstrun-actions">
            <button
              type="button"
              id="btn-firstrun-pick"
              className="btn btn-primary"
              data-act="firstrun-pick"
              disabled={busy}
              onClick={() => { void handlePickFolder(); }}
            >
              <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>选择项目文件夹</span>
            </button>
            <button
              type="button"
              id="btn-firstrun-paste"
              className="btn btn-ghost"
              data-act="firstrun-paste"
              disabled={busy}
              onClick={() => setPasteOpen(true)}
            >
              或粘贴路径
            </button>
            <button
              type="button"
              id="btn-firstrun-virtual"
              className="btn btn-ghost"
              data-act="firstrun-virtual"
              disabled={busy}
              onClick={() => { void handleCreateVirtual(); }}
            >
              新建自由空间
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              data-act="firstrun-skip"
              onClick={exitFirstRun}
            >
              先进入工作台
            </button>
          </div>
        ) : null}

        {pickNote !== null ? (
          <div className="firstrun-note" role="status" data-act="firstrun-pick-note">
            {pickNote}
          </div>
        ) : null}

        {stage === 'pick' && pasteOpen ? (
          <form
            id="firstrun-paste-form"
            className="firstrun-paste"
            onSubmit={(e) => {
              e.preventDefault();
              void handleImport(pathDraft);
            }}
          >
            <input
              id="firstrun-path"
              className="input mono"
              aria-label="项目路径"
              placeholder="例如 D:\\project\\my-repo"
              value={pathDraft}
              autoFocus
              onChange={(e) => setPathDraft(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" data-act="firstrun-import" disabled={busy || pathDraft.trim().length === 0}>
              {busy ? '导入中…' : '导入'}
            </button>
          </form>
        ) : null}

        {stage === 'found' && importedWorkspace !== null ? (
          <div id="firstrun-found" className="firstrun-found">
            <h2>我们发现了什么</h2>
            <ul className="firstrun-found-list">
              <li>
                {importedWorkspace.kind === 'git'
                  ? `git 仓库 · ${importedWorkspace.defaultBranch ?? '未知分支'} 分支`
                  : importedWorkspace.kind === 'folder'
                    ? '非 Git 目录（folder 模式：文档修订对比 / 保留 / 还原）'
                    : '自由空间（无目录）'}
              </li>
              <li>
                {doctorReport === null
                  ? '正在读取本机 CLI…'
                  : `发现 ${totalAdapters} 个 CLI（${readyAdapters} 个已登录，可接受新任务）`}
              </li>
              <li>{`${enabledAgents} 个角色可用`}</li>
            </ul>

            <div className="firstrun-intents">
              <button
                type="button"
                className="intent"
                data-intent="review"
                disabled={busy || enabledAgents < 2}
                onClick={() => { void handleIntent('review'); }}
              >
                <Users size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="intent-title">让团队评审一个方案</span>
                <span className="intent-desc">
                  {enabledAgents >= 2 ? '开一个圆桌，让几位角色各自表态。' : '需要至少 2 个可用角色才能开圆桌。'}
                </span>
              </button>
              <button
                type="button"
                className="intent"
                data-intent="plan"
                disabled={busy}
                onClick={() => { void handleIntent('plan'); }}
              >
                <ListChecks size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="intent-title">把改动拆成并行任务</span>
                <span className="intent-desc">规划者出计划，你批准后才会派工、才会动文件。</span>
              </button>
              <button
                type="button"
                className="intent"
                data-intent="ask"
                disabled={busy}
                onClick={() => { void handleIntent('ask'); }}
              >
                <Inbox size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="intent-title">问一个问题</span>
                <span className="intent-desc">规划者先回答；要改文件仍然需要你批准。</span>
              </button>
            </div>

            <button type="button" className="btn btn-ghost btn-sm" data-act="firstrun-skip" onClick={exitFirstRun}>
              先进入工作台
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
