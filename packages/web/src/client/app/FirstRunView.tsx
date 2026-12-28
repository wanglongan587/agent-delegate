import { FolderOpen, Inbox, ListChecks, RefreshCw, Shield, Users } from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TeamQuickSetupCard } from '../features/roster-library/index.js';
import { isTauriDesktop, pickLocalFolder } from '../shared/api/desktop-bridge.js';
import { adapterDisplayName, getAgentAvailability } from '../shared/lib/engine-availability.js';
import {
  INBOX_BLOCKING_PROMISES,
  INBOX_KIND_SPECS,
  INBOX_LATER_PROMISES,
  INBOX_PROMISES,
} from '../shared/lib/inbox-kinds.js';
import { pickDefaultRoomMembers } from '../shared/lib/room-model.js';
import { FIRST_RUN_INTENTS, type StarterIntentKind } from '../shared/lib/starter-intents.js';
import { getVocab } from '../shared/lib/vocab.js';
import { useAppStore } from '../shared/state/app-store.js';
import { BrandMark } from '../shared/ui/index.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { useInboxStore } from './inbox/inbox-store.js';

type Stage = 'pick' | 'found';
type Intent = StarterIntentKind;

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
  const skills = useAppStore((s) => s.skills);
  const scannedSkills = useAppStore((s) => s.scannedSkills);
  const importWorkspace = useAppStore((s) => s.importWorkspace);
  const refreshDoctor = useAppStore((s) => s.refreshDoctor);
  const createRosterAgent = useAppStore((s) => s.createRosterAgent);
  const openSettings = useAppStore((s) => s.openSettings);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const createChannel = useChatStore((s) => s.createChannel);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const setChannelDraft = useChatStore((s) => s.setChannelDraft);
  const exitFirstRun = useInboxStore((s) => s.exitFirstRun);

  const [stage, setStage] = useState<Stage>(workspaces.length > 0 ? 'found' : 'pick');
  const [importedWorkspaceId, setImportedWorkspaceId] = useState<string | null>(
    workspaces[workspaces.length - 1]?.id ?? null,
  );
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const [pickNote, setPickNote] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pasteTriggerRef = useRef<HTMLButtonElement | null>(null);

  const closePasteFormAndRestoreFocus = useCallback((): void => {
    setPasteOpen(false);
    setImportError(null);
    const restore = (): void => {
      pasteTriggerRef.current?.focus();
    };
    if (typeof globalThis.requestAnimationFrame === 'function') {
      globalThis.requestAnimationFrame(restore);
    } else {
      setTimeout(restore, 0);
    }
  }, []);

  const importedWorkspace = useMemo(() => {
    if (importedWorkspaceId !== null) {
      const matched = workspaces.find((w) => w.id === importedWorkspaceId);
      if (matched !== undefined) {
        return matched;
      }
    }
    return workspaces[workspaces.length - 1] ?? null;
  }, [importedWorkspaceId, workspaces]);

  const effectiveStage: Stage = stage === 'found' && importedWorkspace !== null ? 'found' : 'pick';

  const runDoctorProbe = useCallback(async (): Promise<void> => {
    setDoctorLoading(true);
    setDoctorError(null);
    try {
      await refreshDoctor();
    } catch (err) {
      setDoctorError(err instanceof Error ? err.message : '本机引擎探测失败，请检查守护进程连接。');
    } finally {
      setDoctorLoading(false);
    }
  }, [refreshDoctor]);

  useEffect(() => {
    if (effectiveStage === 'found') {
      void runDoctorProbe();
      if (!Array.isArray(useAppStore.getState().driversModels?.engines)) {
        void useAppStore
          .getState()
          .loadDriversModels(false)
          .catch(() => {});
      }
      void useAppStore
        .getState()
        .scanLocalSkills()
        .catch(() => {});
    }
  }, [effectiveStage, runDoctorProbe]);

  async function handleImport(path: string): Promise<void> {
    const trimmed = path.trim();
    if (trimmed.length === 0 || busy) {
      return;
    }
    setBusy(true);
    setImportError(null);
    try {
      const workspace = await importWorkspace({ path: trimmed });
      setImportedWorkspaceId(workspace.id);
      setStage('found');
      setPasteOpen(false);
      setPathDraft('');
      setPickNote(null);
      setImportError(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '无法导入该路径。';
      setImportError(msg);
      pushNotification('error', '导入失败', msg);
    } finally {
      setBusy(false);
    }
  }

  async function handlePickFolder(): Promise<void> {
    if (busy) {
      return;
    }
    if (!isTauriDesktop()) {
      setPickNote('当前环境无法打开系统文件夹选择器，请粘贴项目路径。');
      setImportError(null);
      setPasteOpen(true);
      return;
    }
    setPickNote(null);
    setImportError(null);
    let picked: string | null;
    try {
      picked = await pickLocalFolder();
    } catch (err) {
      const reason =
        err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : '';
      setPickNote(
        reason.length > 0
          ? `打开系统文件夹选择器失败：${reason}。你也可以改用「或粘贴路径」。`
          : '打开系统文件夹选择器失败，你也可以改用「或粘贴路径」。',
      );
      return;
    }
    if (picked === null) {
      return;
    }
    await handleImport(picked);
  }

  async function handleCreateVirtual(): Promise<void> {
    if (busy) {
      return;
    }
    setBusy(true);
    setImportError(null);
    try {
      const workspace = await importWorkspace({ kind: 'virtual', name: '自由空间' });
      setImportedWorkspaceId(workspace.id);
      setStage('found');
      setPasteOpen(false);
      setPathDraft('');
      setPickNote(null);
      setImportError(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '无法创建自由空间。';
      setPickNote(msg);
      pushNotification('error', '创建自由空间失败', msg);
    } finally {
      setBusy(false);
    }
  }

  const validDriversModels = Array.isArray(driversModels?.engines) ? driversModels : null;
  const enabledAgents = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);
  const availableAgents = useMemo(
    () => enabledAgents.filter((a) => getAgentAvailability(a, validDriversModels).available),
    [enabledAgents, validDriversModels],
  );

  const totalAdapters =
    doctorReport?.totalAdapterCount ??
    (Array.isArray(doctorReport?.adapters) ? doctorReport.adapters.length : 0);
  const readyAdaptersList = useMemo(
    () =>
      Array.isArray(doctorReport?.adapters)
        ? doctorReport.adapters.filter((a) => a.installed && a.authStatus === 'authenticated')
        : [],
    [doctorReport],
  );
  const readyAdapters = doctorReport?.readyAdapterCount ?? readyAdaptersList.length;
  const noEngineReady =
    doctorReport !== null && readyAdapters === 0 && availableAgents.length === 0;

  async function resolvePlannerForFirstRun() {
    const existing =
      availableAgents.find((a) => a.canDelegate) ??
      availableAgents[0] ??
      enabledAgents.find((a) => a.canDelegate) ??
      enabledAgents[0];
    if (existing !== undefined) {
      return existing;
    }
    const report = doctorReport ?? (await refreshDoctor());
    const adapters = Array.isArray(report?.adapters) ? report.adapters : [];
    const ready = adapters.filter(
      (adapter) => adapter.installed && adapter.authStatus === 'authenticated',
    );
    const adapter = ready[0];
    if (adapter === undefined) {
      throw new Error('未检测到已登录的本地 CLI 引擎。请在「设置 → 引擎」检查连接状态。');
    }
    return createRosterAgent({
      displayName: `主规划者（${adapterDisplayName(adapter.adapterId)}）`,
      adapterId: adapter.adapterId,
      canDelegate: true,
      defaultTrustMode: 'sandbox_smart',
    });
  }

  async function handleIntent(intent: Intent): Promise<void> {
    if (importedWorkspace === null || busy) {
      return;
    }
    setBusy(true);
    try {
      if (intent === 'review') {
        const { members, unavailableEnabled: unavailable } = pickDefaultRoomMembers(
          rosterAgents,
          validDriversModels,
          3,
        );
        if (members.length < 2) {
          pushNotification(
            'warning',
            '还不能开圆桌',
            unavailable.length > 0
              ? `圆桌至少需要 2 个可用角色；当前不可用：${unavailable
                  .map(
                    (a) =>
                      `${a.displayName}（${getAgentAvailability(a, validDriversModels).label}）`,
                  )
                  .join('、')}。`
              : '圆桌至少需要 2 个可用角色，请先到设置里启用角色。',
          );
          return;
        }
        const channel = await createChannel(importedWorkspace.id, {
          type: 'group',
          title: FIRST_RUN_INTENTS.review.channelTitle,
          isolationMode: 'local',
          defaultResponderMode: 'auto',
          members: members.map((a) => ({ rosterAgentId: a.id })),
        });
        selectWorkspace(importedWorkspace.id);
        await selectChannel(channel.id);
        exitFirstRun();
        setActiveView('workspaces');
        return;
      }

      const planner = await resolvePlannerForFirstRun();
      const spec = FIRST_RUN_INTENTS[intent];
      const channel = await createChannel(importedWorkspace.id, {
        type: 'planner',
        title: spec.channelTitle,
        isolationMode: 'local',
        plannerAgentId: planner.id,
      });
      selectWorkspace(importedWorkspace.id);
      setChannelDraft(channel.id, spec.draftPrompt);
      await selectChannel(channel.id);
      exitFirstRun();
      setActiveView('workspaces');
    } catch (err) {
      pushNotification('error', '创建失败', err instanceof Error ? err.message : '无法创建对话。');
    } finally {
      setBusy(false);
    }
  }

  const linkedDocs = Array.isArray(importedWorkspace?.linkedRepoDocPaths)
    ? importedWorkspace.linkedRepoDocPaths
    : [];
  const loadedSkillCount = Array.isArray(skills) ? skills.length : 0;
  const scannedSkillCount = Array.isArray(scannedSkills) ? scannedSkills.length : 0;

  const cliSummaryText = (() => {
    if (doctorReport === null) {
      if (doctorError !== null) {
        return `本机引擎探测失败：${doctorError}`;
      }
      return doctorLoading ? '正在读取本机引擎状态…' : '等待探测本机引擎状态…';
    }
    if (totalAdapters === 0) {
      return '未检测到本机 CLI 引擎，请先安装或前往设置检查。';
    }
    if (readyAdapters === 0) {
      return `发现 ${totalAdapters} 个 CLI（均未登录，请前往设置完成登录）`;
    }
    if (readyAdapters === totalAdapters) {
      return `发现 ${totalAdapters} 个可用引擎（均已登录，可接受新任务）`;
    }
    return `发现 ${totalAdapters} 个 CLI（其中 ${readyAdapters} 个已登录，可接受新任务）`;
  })();

  return (
    <div id="first-run" className="firstrun">
      <svg className="firstrun-grid-bg" aria-hidden="true">
        <defs>
          <pattern id="firstrun-grid" width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M 24 0 L 0 0 0 24" fill="none" stroke="currentColor" strokeWidth="1" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#firstrun-grid)" />
      </svg>
      <div className="firstrun-card" data-stage={effectiveStage}>
        <div className="brand-mark">
          <BrandMark size={36} />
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
              <span className="firstrun-promise-summary">
                {INBOX_BLOCKING_PROMISES.map((p) => INBOX_KIND_SPECS[p.kind].cardTitle).join('、')}
                等 {INBOX_BLOCKING_PROMISES.length} 类阻塞需你裁决；
                {INBOX_LATER_PROMISES.map((p) => INBOX_KIND_SPECS[p.kind].cardTitle).join(
                  '、',
                )}等 {INBOX_LATER_PROMISES.length} 类仅稍后提醒。
              </span>
              <details className="firstrun-promise-details">
                <summary>查看全部 {INBOX_PROMISES.length} 类详情</summary>
                <ul className="firstrun-promise-kinds">
                  {INBOX_PROMISES.map((promise) => (
                    <li
                      key={promise.kind}
                      data-promise-kind={promise.kind}
                      data-blocking={INBOX_KIND_SPECS[promise.kind].blocking ? 'true' : 'false'}
                    >
                      {promise.text}
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          </li>
        </ul>

        {effectiveStage === 'pick' ? (
          <div className="firstrun-actions">
            <button
              type="button"
              id="btn-firstrun-pick"
              className="btn btn-primary"
              data-act="firstrun-pick"
              disabled={busy}
              onClick={() => {
                void handlePickFolder();
              }}
            >
              <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>选择项目文件夹</span>
            </button>
            <button
              ref={pasteTriggerRef}
              type="button"
              id="btn-firstrun-paste"
              className="btn btn-ghost"
              data-act="firstrun-paste"
              disabled={busy}
              onClick={() => {
                setImportError(null);
                setPasteOpen(true);
              }}
            >
              或粘贴路径
            </button>
            <button
              type="button"
              id="btn-firstrun-virtual"
              className="btn btn-ghost"
              data-act="firstrun-virtual"
              disabled={busy}
              onClick={() => {
                void handleCreateVirtual();
              }}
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

        {effectiveStage === 'pick' && pasteOpen ? (
          <div className="stack-xs">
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
                placeholder="例如：D:\project\my-repo"
                value={pathDraft}
                autoFocus
                onChange={(e) => {
                  setPathDraft(e.target.value);
                  if (importError !== null) {
                    setImportError(null);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    e.stopPropagation();
                    closePasteFormAndRestoreFocus();
                  }
                }}
              />
              <button
                type="submit"
                className="btn btn-primary"
                data-act="firstrun-import"
                disabled={busy || pathDraft.trim().length === 0}
              >
                {busy ? '导入中…' : '导入'}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                data-act="firstrun-paste-cancel"
                disabled={busy}
                onClick={closePasteFormAndRestoreFocus}
              >
                取消
              </button>
            </form>
            {importError !== null ? (
              <div className="form-error" role="alert" data-testid="firstrun-import-error">
                {importError}
              </div>
            ) : null}
          </div>
        ) : null}

        {effectiveStage === 'found' && importedWorkspace !== null ? (
          <div id="firstrun-found" className="firstrun-found">
            <div className="firstrun-found-head">
              <h2>我们发现了什么</h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                data-act="firstrun-repick"
                disabled={busy}
                onClick={() => {
                  setStage('pick');
                  setPickNote(null);
                  setImportError(null);
                }}
              >
                更换目录
              </button>
            </div>
            <ul className="firstrun-found-list">
              <li>
                {importedWorkspace.kind === 'git'
                  ? `${getVocab(importedWorkspace).workspaceModeLabel} · ${importedWorkspace.defaultBranch ?? '未知分支'} 分支`
                  : getVocab(importedWorkspace).workspaceModeLabel}
              </li>
              {importedWorkspace.kind !== 'virtual' ? (
                <li>
                  {linkedDocs.length > 0
                    ? `${linkedDocs.join(' / ')}（已识别并关联为规则文档）`
                    : '未发现 AGENTS.md / CLAUDE.md（可在「记忆与规则」中补充）'}
                </li>
              ) : null}
              {scannedSkillCount > 0 || loadedSkillCount > 0 ? (
                <li>
                  {scannedSkillCount > 0 && loadedSkillCount > 0
                    ? `已加载 ${loadedSkillCount} 个技能，另有 ${scannedSkillCount} 个本机技能可导入`
                    : scannedSkillCount > 0
                      ? `${scannedSkillCount} 个本机技能可导入`
                      : `已加载 ${loadedSkillCount} 个技能`}
                </li>
              ) : null}
              <li>
                <span>{cliSummaryText}</span>
                {doctorReport === null && doctorError !== null ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    data-act="firstrun-retry-doctor"
                    disabled={doctorLoading}
                    onClick={() => {
                      void runDoctorProbe();
                    }}
                  >
                    <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
                    <span>重试探测</span>
                  </button>
                ) : null}
              </li>
              <li>{`${availableAgents.length} 个角色可用`}</li>
            </ul>

            {noEngineReady ? (
              <div className="firstrun-note" role="alert" data-testid="firstrun-no-engine-note">
                <span>当前没有已登录的本地 CLI 引擎，请先前往「设置 → 引擎」完成安装或登录。</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  data-act="firstrun-open-engines"
                  onClick={() => {
                    exitFirstRun();
                    openSettings('engines');
                  }}
                >
                  前往引擎设置
                </button>
              </div>
            ) : (
              <TeamQuickSetupCard workspaceId={importedWorkspace.id} />
            )}

            <div className="firstrun-intents">
              <button
                type="button"
                className="intent"
                data-intent="review"
                disabled={busy || availableAgents.length < 2 || noEngineReady}
                onClick={() => {
                  void handleIntent('review');
                }}
              >
                <Users size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="intent-title">{FIRST_RUN_INTENTS.review.title}</span>
                <span className="intent-desc">
                  {availableAgents.length >= 2 && !noEngineReady
                    ? FIRST_RUN_INTENTS.review.description
                    : '需要至少 2 个可用角色（且引擎已就绪）才能开圆桌。'}
                </span>
              </button>
              <button
                type="button"
                className="intent"
                data-intent="plan"
                disabled={busy || noEngineReady}
                onClick={() => {
                  void handleIntent('plan');
                }}
              >
                <ListChecks size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="intent-title">{FIRST_RUN_INTENTS.plan.title}</span>
                <span className="intent-desc">
                  {noEngineReady
                    ? '需至少 1 个已登录引擎后可用。'
                    : FIRST_RUN_INTENTS.plan.description}
                </span>
              </button>
              <button
                type="button"
                className="intent"
                data-intent="ask"
                disabled={busy || noEngineReady}
                onClick={() => {
                  void handleIntent('ask');
                }}
              >
                <Inbox size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="intent-title">{FIRST_RUN_INTENTS.ask.title}</span>
                <span className="intent-desc">
                  {noEngineReady
                    ? '需至少 1 个已登录引擎后可用。'
                    : FIRST_RUN_INTENTS.ask.description}
                </span>
              </button>
            </div>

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
      </div>
    </div>
  );
}
