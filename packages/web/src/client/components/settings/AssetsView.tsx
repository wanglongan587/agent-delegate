import type { AssetTargetCliId } from '@agent-delegate/shared';
import { BookOpen, History, Layers, RefreshCw, Server, Unlink } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';
import { ApiClientError } from '../../lib/api-client.js';
import { useAppStore } from '../../stores/app-store.js';
import { useAssetScenarioStore } from '../../stores/asset-scenario-store.js';
import { Button } from '../ui/index.js';
import { BackupsPopover } from './BackupsPopover.js';
import { ConflictMergeDialog } from './ConflictMergeDialog.js';
import { McpHubTab } from './McpHubTab.js';
import { MemoryRulesTab } from './MemoryRulesTab.js';
import { ASSET_CLI_COLUMNS, SkillsMatrixTab } from './SkillsMatrixTab.js';

export type AssetsTabId = 'skills' | 'mcp' | 'memory';

export interface AssetsViewProps {
  readonly initialTab?: AssetsTabId;
  readonly onOpenMemoryDrawer?: () => void;
}

export function AssetsView({
  initialTab = 'skills',
  onOpenMemoryDrawer,
}: AssetsViewProps): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const skills = useAppStore((s) => s.skills);
  const skillDetails = useAppStore((s) => s.skillDetails);
  const scannedSkills = useAppStore((s) => s.scannedSkills);
  const workspaces = useAppStore((s) => s.workspaces);
  const rosterAgents = useAppStore((s) => s.rosterAgents);

  const createSkill = useAppStore((s) => s.createSkill);
  const deleteSkill = useAppStore((s) => s.deleteSkill);
  const loadSkillDetail = useAppStore((s) => s.loadSkillDetail);
  const scanLocalSkills = useAppStore((s) => s.scanLocalSkills);
  const importLocalSkills = useAppStore((s) => s.importLocalSkills);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const skillsMatrix = useAssetScenarioStore((s) => s.skillsMatrix);
  const skillsGuardrails = useAssetScenarioStore((s) => s.skillsGuardrails);
  const toolSyncSettings = useAssetScenarioStore((s) => s.toolSyncSettings);
  const mcpServers = useAssetScenarioStore((s) => s.mcpServers);
  const mcpStatuses = useAssetScenarioStore((s) => s.mcpStatuses);
  const mcpSyncRecords = useAssetScenarioStore((s) => s.mcpSyncRecords);
  const memoryBlocks = useAssetScenarioStore((s) => s.memoryBlocks);
  const memorySyncRecords = useAssetScenarioStore((s) => s.memorySyncRecords);
  const memoryWarnings = useAssetScenarioStore((s) => s.memoryWarnings);
  const backups = useAssetScenarioStore((s) => s.backups);
  const pendingConflicts = useAssetScenarioStore((s) => s.pendingConflicts);
  const loadingOverview = useAssetScenarioStore((s) => s.loadingOverview);
  const loadingMatrix = useAssetScenarioStore((s) => s.loadingMatrix);
  const loadingBackups = useAssetScenarioStore((s) => s.loadingBackups);
  const syncing = useAssetScenarioStore((s) => s.syncing);
  const mutating = useAssetScenarioStore((s) => s.mutating);
  const syncStale = useAssetScenarioStore((s) => s.syncStale);

  const setAssetsMounted = useAssetScenarioStore((s) => s.setAssetsMounted);
  const loadOverview = useAssetScenarioStore((s) => s.loadOverview);
  const loadSkillsMatrix = useAssetScenarioStore((s) => s.loadSkillsMatrix);
  const loadBackups = useAssetScenarioStore((s) => s.loadBackups);
  const syncSkills = useAssetScenarioStore((s) => s.syncSkills);
  const withdrawSkills = useAssetScenarioStore((s) => s.withdrawSkills);
  const toggleToolDefault = useAssetScenarioStore((s) => s.toggleToolDefault);
  const createMcpServer = useAssetScenarioStore((s) => s.createMcpServer);
  const updateMcpServer = useAssetScenarioStore((s) => s.updateMcpServer);
  const deleteMcpServer = useAssetScenarioStore((s) => s.deleteMcpServer);
  const previewMcpSync = useAssetScenarioStore((s) => s.previewMcpSync);
  const syncMcpServers = useAssetScenarioStore((s) => s.syncMcpServers);
  const createMemoryBlock = useAssetScenarioStore((s) => s.createMemoryBlock);
  const updateMemoryBlock = useAssetScenarioStore((s) => s.updateMemoryBlock);
  const deleteMemoryBlock = useAssetScenarioStore((s) => s.deleteMemoryBlock);
  const syncMemoryBlocks = useAssetScenarioStore((s) => s.syncMemoryBlocks);
  const absorbExternal = useAssetScenarioStore((s) => s.absorbExternal);
  const resolveConflict = useAssetScenarioStore((s) => s.resolveConflict);
  const dismissConflicts = useAssetScenarioStore((s) => s.dismissConflicts);
  const rollbackBackup = useAssetScenarioStore((s) => s.rollbackBackup);

  const [activeTab, setActiveTab] = useState<AssetsTabId>(initialTab);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [withdrawSkillId, setWithdrawSkillId] = useState<string>('ALL');
  const [withdrawTargetCli, setWithdrawTargetCli] = useState<AssetTargetCliId | 'ALL'>('ALL');

  useEffect(() => {
    setAssetsMounted(true);
    void loadOverview().catch((err) => {
      if (err instanceof ApiClientError && authStatus === 'authenticated') {
        setActionError(err.message);
      }
    });
    return () => {
      setAssetsMounted(false);
    };
  }, [setAssetsMounted, loadOverview, authStatus]);

  useEffect(() => {
    if (syncStale) {
      void loadOverview().catch(() => undefined);
    }
  }, [syncStale, loadOverview]);

  const activeConflict = pendingConflicts[0] ?? null;
  const skillCount = Math.max(skillsMatrix.length, skills.length);

  async function runAction<T>(fn: () => Promise<T>, fallbackMsg: string): Promise<T | undefined> {
    setActionError(null);
    try {
      return await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : fallbackMsg);
      return undefined;
    }
  }

  return (
    <div id="view-assets" className="full-view">
      <div className="view-header">
        <div className="min-w-0">
          <h2>资产同步中心</h2>
          <div className="view-subtitle">
            本地单一真源 · 保留注释 AST 双向同步 · 6 工具防覆盖冲突合并与 30 份快照回滚
          </div>
        </div>
        <div className="row-wrap shrink-0" style={{ position: 'relative' }}>
          <Button
            size="sm"
            loading={loadingOverview}
            onClick={() => {
              void runAction(() => loadOverview(), '刷新资产总览失败。');
            }}
          >
            <RefreshCw size={14} strokeWidth={1.5} />
            <span>刷新矩阵</span>
          </Button>
          {onOpenMemoryDrawer ? (
            <Button size="sm" onClick={onOpenMemoryDrawer}>
              <BookOpen size={14} strokeWidth={1.5} />
              <span>打开记忆管理</span>
            </Button>
          ) : null}
          <Button
            size="sm"
            aria-expanded={backupsOpen}
            onClick={() => {
              const next = !backupsOpen;
              setBackupsOpen(next);
              if (next) {
                void loadBackups().catch(() => undefined);
              }
            }}
          >
            <History size={14} strokeWidth={1.5} />
            <span>回滚快照 ({backups.length}/30)</span>
          </Button>

          <BackupsPopover
            open={backupsOpen}
            backups={backups}
            loading={loadingBackups}
            mutating={mutating}
            onRestore={async (backupId) => {
              const res = await runAction(() => rollbackBackup(backupId), '恢复快照失败。');
              if (res !== undefined) {
                pushNotification(
                  'success',
                  '已恢复资产快照',
                  `已回滚 ${res.restoredPath}。`,
                );
              }
            }}
            onClose={() => setBackupsOpen(false)}
          />
        </div>
      </div>

      <div className="subtabs" role="tablist" aria-label="资产同步中心分类">
        <button
          type="button"
          className="subtab"
          role="tab"
          aria-selected={activeTab === 'skills'}
          onClick={() => setActiveTab('skills')}
        >
          <Layers size={14} strokeWidth={1.5} />
          <span>技能矩阵 Skills ({skillCount})</span>
        </button>
        <button
          type="button"
          className="subtab"
          role="tab"
          aria-selected={activeTab === 'mcp'}
          onClick={() => setActiveTab('mcp')}
        >
          <Server size={14} strokeWidth={1.5} />
          <span>MCP Hub ({mcpServers.length})</span>
        </button>
        <button
          type="button"
          className="subtab"
          role="tab"
          aria-selected={activeTab === 'memory'}
          onClick={() => setActiveTab('memory')}
        >
          <BookOpen size={14} strokeWidth={1.5} />
          <span>记忆与规则 ({memoryBlocks.length})</span>
        </button>
      </div>

      {actionError !== null ? (
        <div style={{ padding: '10px 24px 0' }}>
          <div role="alert" className="form-error">
            {actionError}
          </div>
        </div>
      ) : null}

      <div className="scroller" style={{ flex: 1 }}>
        {activeTab === 'skills' ? (
          <>
            <SkillsMatrixTab
              rows={skillsMatrix}
              skills={skills}
              skillDetails={skillDetails}
              scannedSkills={scannedSkills}
              toolSyncSettings={toolSyncSettings}
              guardrails={skillsGuardrails}
              loading={loadingOverview || loadingMatrix}
              syncing={syncing}
              mutating={mutating}
              onSyncSkills={async (opts) => {
                const res = await runAction(
                  () =>
                    syncSkills({
                      ...(opts.skillIds ? { skillIds: [...opts.skillIds] } : {}),
                      targetClis: [...opts.targetClis],
                      mode: opts.mode,
                      ...(opts.forceOverwrite !== undefined
                        ? { forceOverwrite: opts.forceOverwrite }
                        : {}),
                    }),
                  '同步技能失败。',
                );
                if (res !== undefined) {
                  if (res.conflicts.length > 0) {
                    pushNotification(
                      'warning',
                      '检测到同步冲突',
                      `有 ${res.conflicts.length} 项外部文件存在本地修改，请在合并弹窗确认。`,
                    );
                  } else {
                    pushNotification('success', '技能同步完成', `已处理 ${res.results.length} 项映射。`);
                  }
                }
              }}
              onToggleAutoReceive={async (targetCli, autoSyncSkills) => {
                await runAction(
                  () => toggleToolDefault(targetCli, { autoSyncSkills }),
                  '更新自动接收开关失败。',
                );
              }}
              onAbsorbSkill={async (skillId, targetCli) => {
                const res = await runAction(
                  () => absorbExternal({ assetKind: 'skill', skillId, targetCli }),
                  '吸纳外部技能失败。',
                );
                if (res !== undefined) {
                  pushNotification('success', '已吸纳入中央技能库', `已更新 ${res.absorbedCount} 项。`);
                }
              }}
              onInspectSkill={async (skillId) => {
                await runAction(() => loadSkillDetail(skillId), '读取技能正文失败。');
              }}
              onCreateSkill={async (input) => {
                await createSkill(input);
                await loadSkillsMatrix().catch(() => undefined);
                pushNotification('success', '技能已创建', `已写入中央技能库：${input.name}`);
              }}
              onDeleteSkill={async (skillId) => {
                await deleteSkill(skillId);
                await loadSkillsMatrix().catch(() => undefined);
                pushNotification('info', '技能已删除', '已从中央技能库移除。');
              }}
              onScanLocalSkills={async () => {
                await runAction(() => scanLocalSkills(), '扫描本机技能失败。');
              }}
              onImportSkill={async (sourcePath, name) => {
                const res = await runAction(
                  () => importLocalSkills({ items: [{ sourcePath, ...(name ? { name } : {}) }] }),
                  '导入技能失败。',
                );
                if (res !== undefined) {
                  await loadSkillsMatrix().catch(() => undefined);
                  pushNotification('success', '技能已导入', '已导入至中央技能库。');
                }
              }}
            />
            {skills.length > 0 ? (
              <div className="studio-content" style={{ paddingTop: 0 }}>
                <div className="status-banner">
                  <div className="row-sm min-w-0">
                    <Unlink size={14} strokeWidth={1.5} className="text-accent shrink-0" />
                    <span className="text-base">
                      从外部工具目录撤回同步挂载（严格保留 ~/.agent-delegate/skills/ 中央源文件）
                    </span>
                  </div>
                  <div className="row-xs">
                    <select
                      aria-label="选择要撤回的技能"
                      className="select select-compact"
                      value={withdrawSkillId}
                      onChange={(e) => setWithdrawSkillId(e.target.value)}
                      disabled={syncing || mutating}
                    >
                      <option value="ALL">全部技能</option>
                      {skills.map((sk) => (
                        <option key={sk.id} value={sk.id}>
                          {sk.name}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="选择撤回目标工具"
                      className="select select-compact"
                      value={withdrawTargetCli}
                      onChange={(e) =>
                        setWithdrawTargetCli(e.target.value as AssetTargetCliId | 'ALL')
                      }
                      disabled={syncing || mutating}
                    >
                      <option value="ALL">全部 6 端</option>
                      {ASSET_CLI_COLUMNS.map((col) => (
                        <option key={col.id} value={col.id}>
                          {col.label}
                        </option>
                      ))}
                    </select>
                    <Button
                      size="sm"
                      disabled={syncing || mutating}
                      onClick={() => {
                        const targetClis =
                          withdrawTargetCli === 'ALL'
                            ? ASSET_CLI_COLUMNS.map((c) => c.id)
                            : [withdrawTargetCli];
                        void runAction(
                          () =>
                            withdrawSkills({
                              ...(withdrawSkillId !== 'ALL' ? { skillIds: [withdrawSkillId] } : {}),
                              targetClis,
                            }),
                          '撤回技能同步失败。',
                        ).then((res) => {
                          if (res !== undefined) {
                            const count = res.results.filter((r) => r.status === 'withdrawn').length;
                            pushNotification(
                              'success',
                              '已撤回外部技能挂载',
                              `已安全清理 ${count} 处目标挂载，中央技能库保持完整。`,
                            );
                          }
                        });
                      }}
                    >
                      <Unlink size={14} strokeWidth={1.5} />
                      <span>撤回外部挂载</span>
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        ) : activeTab === 'mcp' ? (
          <McpHubTab
            servers={mcpServers}
            statuses={mcpStatuses}
            syncRecords={mcpSyncRecords}
            syncing={syncing}
            mutating={mutating}
            onCreateServer={async (req) => {
              await createMcpServer(req);
              pushNotification('success', 'MCP 服务已创建', `已注册 ${req.name}（零明文密钥）。`);
            }}
            onUpdateServer={async (id, patch) => {
              await updateMcpServer(id, patch);
              pushNotification('success', 'MCP 服务已更新', '配置已保存。');
            }}
            onDeleteServer={async (id) => {
              await runAction(() => deleteMcpServer(id), '删除 MCP 服务失败。');
            }}
            onPreviewSync={async (opts) =>
              runAction(
                () =>
                  previewMcpSync({
                    ...(opts.serverIds ? { serverIds: [...opts.serverIds] } : {}),
                    targetClis: [...opts.targetClis],
                    ...(opts.forceOverwrite !== undefined
                      ? { forceOverwrite: opts.forceOverwrite }
                      : {}),
                  }),
                '预览 MCP 同步失败。',
              )
            }
            onSyncServers={async (opts) => {
              const res = await runAction(
                () =>
                  syncMcpServers({
                    ...(opts.serverIds ? { serverIds: [...opts.serverIds] } : {}),
                    targetClis: [...opts.targetClis],
                    ...(opts.forceOverwrite !== undefined
                      ? { forceOverwrite: opts.forceOverwrite }
                      : {}),
                  }),
                '同步 MCP 配置失败。',
              );
              if (res !== undefined && res.conflicts.length === 0) {
                pushNotification('success', 'MCP AST 同步完成', `已写入 ${res.results.length} 项配置。`);
              }
            }}
            onAbsorbMcp={async (targetCli, serverId) => {
              const res = await runAction(
                () =>
                  absorbExternal({
                    assetKind: 'mcp_server',
                    targetCli,
                    ...(serverId !== undefined ? { serverId } : {}),
                  }),
                '吸纳外部 MCP 配置失败。',
              );
              if (res !== undefined) {
                pushNotification(
                  'success',
                  '已吸纳外部 MCP 配置',
                  `已导入/更新 ${res.absorbedCount} 个服务。`,
                );
              }
            }}
          />
        ) : (
          <MemoryRulesTab
            blocks={memoryBlocks}
            syncRecords={memorySyncRecords}
            warnings={memoryWarnings}
            workspaces={workspaces}
            rosterAgents={rosterAgents}
            syncing={syncing}
            mutating={mutating}
            onCreateBlock={async (req) => {
              const block = await createMemoryBlock(req);
              pushNotification('success', '记忆规则块已创建', block.title);
              return block;
            }}
            onUpdateBlock={async (id, patch) => {
              const block = await updateMemoryBlock(id, patch);
              pushNotification('success', '记忆规则块已保存', block.title);
              return block;
            }}
            onDeleteBlock={async (id) => {
              await runAction(() => deleteMemoryBlock(id), '删除记忆规则块失败。');
            }}
            onSyncBlocks={async (opts) => {
              const res = await runAction(
                () =>
                  syncMemoryBlocks({
                    ...(opts.blockIds ? { blockIds: [...opts.blockIds] } : {}),
                    targetClis: [...opts.targetClis],
                    ...(opts.injectAgentsBridge !== undefined
                      ? { injectAgentsBridge: opts.injectAgentsBridge }
                      : {}),
                    ...(opts.bridgeTargetDir !== undefined
                      ? { bridgeTargetDir: opts.bridgeTargetDir }
                      : {}),
                    ...(opts.forceOverwrite !== undefined
                      ? { forceOverwrite: opts.forceOverwrite }
                      : {}),
                  }),
                '同步记忆规则失败。',
              );
              if (res !== undefined && res.conflicts.length === 0) {
                pushNotification('success', '记忆规则同步完成', `已同步 ${res.results.length} 项。`);
              }
            }}
            onAbsorbMemory={async (memoryBlockId, targetCli) => {
              const res = await runAction(
                () => absorbExternal({ assetKind: 'memory_block', memoryBlockId, targetCli }),
                '吸纳外部记忆文件失败。',
              );
              if (res !== undefined) {
                pushNotification('success', '已吸纳外部规则文件', `已更新 ${res.absorbedCount} 项。`);
              }
            }}
            onOpenMemoryDrawer={onOpenMemoryDrawer}
          />
        )}
      </div>

      <ConflictMergeDialog
        conflict={activeConflict}
        busy={syncing}
        error={actionError}
        onResolve={async (req) => {
          const resolved = await runAction(() => resolveConflict(req), '解决同步冲突失败。');
          if (resolved !== undefined) {
            pushNotification('success', '冲突已解决', `${resolved.targetCli} · ${resolved.status}`);
          }
        }}
        onDismiss={dismissConflicts}
      />
    </div>
  );
}
