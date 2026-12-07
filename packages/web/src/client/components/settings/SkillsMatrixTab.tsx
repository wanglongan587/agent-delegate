import type {
  AssetSyncMode,
  AssetSyncSettings,
  AssetTargetCliId,
  DiscoveredLocalSkill,
  Skill,
  SkillDetail,
  SkillMatrixRow,
  SkillToolMatrixCell,
} from '@agent-delegate/shared';
import {
  AlertTriangle,
  ArrowDownToLine,
  Check,
  Eye,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { type FormEvent, type ReactElement, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { Badge, Button } from '../ui/index.js';

export const ASSET_CLI_COLUMNS: ReadonlyArray<{
  readonly id: AssetTargetCliId;
  readonly label: string;
}> = [
  { id: 'claude-code', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'pi', label: 'Pi' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'antigravity', label: 'Antigravity' },
];

export interface SkillsMatrixTabProps {
  readonly rows: readonly SkillMatrixRow[];
  readonly skills: readonly Skill[];
  readonly skillDetails: Readonly<Record<string, SkillDetail>>;
  readonly scannedSkills: readonly DiscoveredLocalSkill[];
  readonly toolSyncSettings: readonly AssetSyncSettings[];
  readonly guardrails: readonly string[];
  readonly loading: boolean;
  readonly syncing: boolean;
  readonly mutating: boolean;
  readonly onSyncSkills: (opts: {
    readonly skillIds?: readonly string[];
    readonly targetClis: readonly AssetTargetCliId[];
    readonly mode: AssetSyncMode;
    readonly forceOverwrite?: boolean;
  }) => Promise<void>;
  readonly onToggleAutoReceive: (
    targetCli: AssetTargetCliId,
    autoSyncSkills: boolean,
  ) => Promise<void>;
  readonly onAbsorbSkill: (skillId: string, targetCli: AssetTargetCliId) => Promise<void>;
  readonly onInspectSkill: (skillId: string) => Promise<void>;
  readonly onCreateSkill: (input: {
    readonly name: string;
    readonly description: string;
    readonly contentMarkdown: string;
  }) => Promise<void>;
  readonly onToggleSkillEnabled?: (skillId: string, enabled: boolean) => Promise<void>;
  readonly onDeleteSkill: (skillId: string) => Promise<void>;
  readonly onScanLocalSkills: () => Promise<void>;
  readonly onImportSkill: (sourcePath: string, name?: string) => Promise<void>;
}

function pillClass(status: SkillToolMatrixCell['status']): string {
  switch (status) {
    case 'synced':
      return 'matrix-pill matrix-pill--synced';
    case 'drifted':
      return 'matrix-pill matrix-pill--drifted';
    case 'error':
      return 'matrix-pill matrix-pill--error';
    case 'unlinked':
      return 'matrix-pill matrix-pill--unlinked';
  }
}

function statusLabel(status: SkillToolMatrixCell['status']): string {
  switch (status) {
    case 'synced':
      return '已同步';
    case 'drifted':
      return '已漂移';
    case 'error':
      return '错误';
    case 'unlinked':
      return '未关联';
  }
}

export function SkillsMatrixTab({
  rows,
  skills,
  skillDetails,
  scannedSkills,
  toolSyncSettings,
  guardrails,
  loading,
  syncing,
  mutating,
  onSyncSkills,
  onToggleAutoReceive,
  onAbsorbSkill,
  onInspectSkill,
  onCreateSkill,
  onToggleSkillEnabled,
  onDeleteSkill,
  onScanLocalSkills,
  onImportSkill,
}: SkillsMatrixTabProps): ReactElement {
  const updateSkill = useAppStore((s) => s.updateSkill);
  const [syncMode, setSyncMode] = useState<AssetSyncMode>('auto_symlink');
  const [skillFormOpen, setSkillFormOpen] = useState(false);
  const [skillName, setSkillName] = useState('');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillContent, setSkillContent] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [confirmDeleteSkillId, setConfirmDeleteSkillId] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);

  const settingsByCli = useMemo(() => {
    const map = new Map<AssetTargetCliId, AssetSyncSettings>();
    for (const s of toolSyncSettings) {
      map.set(s.targetCli, s);
    }
    return map;
  }, [toolSyncSettings]);

  const skillMetaById = useMemo(() => {
    const map = new Map<string, Skill>();
    for (const sk of skills) {
      map.set(sk.id, sk);
    }
    return map;
  }, [skills]);

  const effectiveRows: readonly SkillMatrixRow[] = useMemo(() => {
    const byId = new Map<string, SkillMatrixRow>();
    for (const r of rows) {
      byId.set(r.skillId, r);
    }
    const merged: SkillMatrixRow[] = [...rows];
    for (const sk of skills) {
      if (!byId.has(sk.id)) {
        merged.push({
          skillId: sk.id,
          name: sk.name,
          description: sk.description,
          sourceSha256: 'pending',
          frontmatterFields: [],
          cells: ASSET_CLI_COLUMNS.map((col) => ({
            targetCli: col.id,
            targetPath: `~/.${col.id}/skills/${sk.name}`,
            syncMode: 'manual',
            status: 'unlinked',
            sanitizedFields: [],
            lastSyncedSha256: null,
            lastSyncedAt: null,
            errorMessage: null,
          })),
        });
      }
    }
    return merged;
  }, [rows, skills]);

  const inspectedSkill = selectedSkillId !== null ? skillDetails[selectedSkillId] : undefined;
  const busy = syncing || mutating || localBusy;

  async function handleCreateSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (skillName.trim().length === 0 || skillContent.trim().length === 0) {
      setFormError('技能名称与 SKILL.md 正文不能为空。');
      return;
    }
    setLocalBusy(true);
    setFormError(null);
    try {
      await onCreateSkill({
        name: skillName.trim(),
        description: skillDesc.trim(),
        contentMarkdown: skillContent,
      });
      setSkillFormOpen(false);
      setSkillName('');
      setSkillDesc('');
      setSkillContent('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '创建技能失败。');
    } finally {
      setLocalBusy(false);
    }
  }

  return (
    <div className="studio-content">
      <section className="studio-section">
        <div className="studio-section-head">
          <div>
            <h3>跨 6 类本地工具技能分发矩阵 ({effectiveRows.length})</h3>
            <div className="secondary text-base" style={{ marginTop: '2px' }}>
              单一真源 ~/.agent-delegate/skills/ · 非 Claude 目标自动清洗专有 frontmatter 字段（allowed-tools / hooks）
            </div>
          </div>
          <div className="row-wrap">
            <select
              aria-label="技能同步方式"
              className="select select-compact"
              value={syncMode}
              onChange={(e) => setSyncMode(e.target.value as AssetSyncMode)}
              disabled={busy}
            >
              <option value="auto_symlink">Junction / Symlink</option>
              <option value="auto_copy">双向安全复制</option>
              <option value="manual">仅手动推送</option>
            </select>
            <Button
              size="sm"
              loading={syncing}
              disabled={busy || effectiveRows.length === 0}
              onClick={() => {
                void onSyncSkills({
                  targetClis: ASSET_CLI_COLUMNS.map((c) => c.id),
                  mode: syncMode,
                });
              }}
            >
              <Upload size={14} strokeWidth={1.5} />
              <span>全部同步</span>
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setLocalBusy(true);
                void onScanLocalSkills().finally(() => setLocalBusy(false));
              }}
            >
              <RefreshCw size={14} strokeWidth={1.5} />
              <span>扫描本机技能</span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setFormError(null);
                setSkillFormOpen((v) => !v);
              }}
            >
              <Plus size={14} strokeWidth={1.5} />
              <span>{skillFormOpen ? '收起表单' : '新建技能'}</span>
            </Button>
          </div>
        </div>

        <div className="matrix-auto-receive" role="group" aria-label="默认接收新技能开关">
          <span className="muted text-xs shrink-0">默认自动接收新资产：</span>
          {ASSET_CLI_COLUMNS.map((col) => {
            const setting = settingsByCli.get(col.id);
            const checked = setting?.autoSyncSkills ?? false;
            return (
              <label key={col.id} className="checkbox-label">
                <input
                  type="checkbox"
                  className="matrix-check"
                  aria-label={`${col.label} 默认接收技能`}
                  checked={checked}
                  disabled={busy}
                  onChange={() => {
                    void onToggleAutoReceive(col.id, !checked);
                  }}
                />
                <span>{col.label}</span>
              </label>
            );
          })}
        </div>

        {guardrails.length > 0 ? (
          <div className="status-banner">
            <div className="row-wrap">
              <ShieldCheck size={14} strokeWidth={1.5} className="text-accent shrink-0" />
              {guardrails.map((g, idx) => (
                <span key={idx} className="text-xs text-secondary">
                  {g}
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {skillFormOpen ? (
          <form
            className="surface-card"
            onSubmit={(e) => {
              void handleCreateSubmit(e);
            }}
          >
            {formError !== null ? (
              <div role="alert" className="form-error">
                {formError}
              </div>
            ) : null}
            <div className="form-grid">
              <div className="field">
                <label htmlFor="skill-name-input">技能名称 (kebab-case)</label>
                <input
                  id="skill-name-input"
                  className="input mono"
                  placeholder="例如：release-checklist"
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="skill-desc-input">简短描述</label>
                <input
                  id="skill-desc-input"
                  className="input"
                  placeholder="说明触发时机与用途"
                  value={skillDesc}
                  onChange={(e) => setSkillDesc(e.target.value)}
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="skill-md-input">SKILL.md 正文</label>
              <textarea
                id="skill-md-input"
                className="textarea mono"
                placeholder="# Checklist..."
                value={skillContent}
                onChange={(e) => setSkillContent(e.target.value)}
                required
              />
            </div>
            <div className="row-end">
              <Button size="sm" onClick={() => setSkillFormOpen(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" variant="primary" loading={localBusy}>
                保存技能
              </Button>
            </div>
          </form>
        ) : null}

        <div className="matrix-table-scroll">
          <table className="data-table matrix-table">
            <thead>
              <tr>
                <th>技能与操作</th>
                {ASSET_CLI_COLUMNS.map((col) => (
                  <th key={col.id}>{col.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {loading && effectiveRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted text-base">
                    正在加载技能分发矩阵…
                  </td>
                </tr>
              ) : effectiveRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted text-base">
                    暂无技能资产，可点击「扫描本机技能」或「新建技能」添加。
                  </td>
                </tr>
              ) : (
                effectiveRows.map((row) => {
                  const meta = skillMetaById.get(row.skillId);
                  const cellByCli = new Map<AssetTargetCliId, SkillToolMatrixCell>();
                  for (const c of row.cells) {
                    cellByCli.set(c.targetCli, c);
                  }
                  const canDelete = meta !== undefined && meta.source !== 'builtin';
                  const confirmingDelete = confirmDeleteSkillId === row.skillId;
                  const isEnabled = meta?.enabled !== false;

                  return (
                    <tr key={row.skillId}>
                      <td className="matrix-skill-col">
                        <div className="stack-xs min-w-0">
                          <div className="row-wrap">
                            <strong className="mono text-xs">{row.name}</strong>
                            {meta ? (
                              <span className="muted mono text-xs">{meta.source}</span>
                            ) : null}
                            <label className="checkbox-label text-xs">
                              <input
                                type="checkbox"
                                role="switch"
                                aria-label={`启用技能 ${row.name}`}
                                checked={isEnabled}
                                disabled={mutating || localBusy}
                                onChange={(e) => {
                                  const nextEnabled = e.target.checked;
                                  setLocalBusy(true);
                                  const promise =
                                    onToggleSkillEnabled !== undefined
                                      ? onToggleSkillEnabled(row.skillId, nextEnabled)
                                      : updateSkill(row.skillId, { enabled: nextEnabled }).then(
                                          () => undefined,
                                        );
                                  void promise
                                    .catch((err) => {
                                      setFormError(
                                        err instanceof Error ? err.message : '切换技能启用状态失败。',
                                      );
                                    })
                                    .finally(() => setLocalBusy(false));
                                }}
                              />
                              <span>{isEnabled ? '已启用' : '已停用'}</span>
                            </label>
                          </div>
                          {row.description ? (
                            <span className="secondary text-xs matrix-desc">{row.description}</span>
                          ) : null}
                          <div className="row-xs">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setSelectedSkillId(row.skillId);
                                void onInspectSkill(row.skillId);
                              }}
                            >
                              <Eye size={14} strokeWidth={1.5} />
                              <span>查看</span>
                            </Button>
                            {canDelete ? (
                              confirmingDelete ? (
                                <>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => setConfirmDeleteSkillId(null)}
                                  >
                                    取消
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="danger"
                                    onClick={() => {
                                      setLocalBusy(true);
                                      void onDeleteSkill(row.skillId)
                                        .then(() => {
                                          setConfirmDeleteSkillId(null);
                                          if (selectedSkillId === row.skillId) {
                                            setSelectedSkillId(null);
                                          }
                                        })
                                        .finally(() => setLocalBusy(false));
                                    }}
                                  >
                                    确认删除
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => setConfirmDeleteSkillId(row.skillId)}
                                >
                                  <Trash2 size={14} strokeWidth={1.5} />
                                  <span>删除</span>
                                </Button>
                              )
                            ) : null}
                          </div>
                        </div>
                      </td>

                      {ASSET_CLI_COLUMNS.map((col) => {
                        const cell = cellByCli.get(col.id);
                        const status = cell?.status ?? 'unlinked';
                        const sanitized = cell?.sanitizedFields ?? [];

                        return (
                          <td key={col.id} className="matrix-cell">
                            <div className="stack-xs">
                              <span
                                className={pillClass(status)}
                                title={cell?.errorMessage ?? cell?.targetPath ?? ''}
                              >
                                {status === 'synced' ? (
                                  <Check size={14} strokeWidth={1.5} />
                                ) : status === 'drifted' || status === 'error' ? (
                                  <AlertTriangle size={14} strokeWidth={1.5} />
                                ) : null}
                                <span>{statusLabel(status)}</span>
                              </span>

                              {sanitized.length > 0 ? (
                                <span
                                  className="badge badge-info badge-wrap"
                                  title={`已自动清洗 Claude 专有字段: ${sanitized.join(', ')}`}
                                >
                                  <Sparkles size={14} strokeWidth={1.5} />
                                  <span>已清洗: {sanitized.join(', ')}</span>
                                </span>
                              ) : null}

                              {status === 'drifted' ? (
                                <div className="row-xs">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy}
                                    aria-label={`吸纳 ${row.name} (${col.label})`}
                                    onClick={() => {
                                      void onAbsorbSkill(row.skillId, col.id);
                                    }}
                                  >
                                    <ArrowDownToLine size={14} strokeWidth={1.5} />
                                    <span>吸收</span>
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy}
                                    aria-label={`对比 ${row.name} (${col.label})`}
                                    onClick={() => {
                                      void onSyncSkills({
                                        skillIds: [row.skillId],
                                        targetClis: [col.id],
                                        mode: syncMode,
                                        forceOverwrite: false,
                                      });
                                    }}
                                  >
                                    <span>对比</span>
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy}
                                    aria-label={`覆盖 ${row.name} (${col.label})`}
                                    onClick={() => {
                                      void onSyncSkills({
                                        skillIds: [row.skillId],
                                        targetClis: [col.id],
                                        mode: syncMode,
                                        forceOverwrite: true,
                                      });
                                    }}
                                  >
                                    <span>覆盖</span>
                                  </Button>
                                </div>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy}
                                  aria-label={`同步 ${row.name} 至 ${col.label}`}
                                  onClick={() => {
                                    void onSyncSkills({
                                      skillIds: [row.skillId],
                                      targetClis: [col.id],
                                      mode: syncMode,
                                    });
                                  }}
                                >
                                  <span>{status === 'synced' ? '重推' : '同步'}</span>
                                </Button>
                              )}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {inspectedSkill !== undefined ? (
        <section className="studio-section">
          <div className="studio-section-head">
            <h3>技能正文：{inspectedSkill.name}</h3>
            <span className="muted mono text-xs">{inspectedSkill.skillMdPath}</span>
          </div>
          <pre className="code-block">{inspectedSkill.contentMarkdown}</pre>
        </section>
      ) : null}

      {scannedSkills.length > 0 ? (
        <section className="studio-section">
          <div className="studio-section-head">
            <h3>本机可导入技能 ({scannedSkills.length})</h3>
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>技能</th>
                <th>来源目录</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {scannedSkills.map((cand) => (
                <tr key={cand.sourceDir}>
                  <td className="mono text-xs">{cand.name}</td>
                  <td className="mono muted text-xs">{cand.rootLabel}</td>
                  <td className="text-xs">
                    {cand.alreadyImported
                      ? '已导入'
                      : cand.valid
                        ? '可导入'
                        : (cand.validationError ?? '无效')}
                  </td>
                  <td>
                    {!cand.alreadyImported && cand.valid ? (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setLocalBusy(true);
                          void onImportSkill(
                            cand.sourceDir,
                            cand.safeNameCandidate ?? undefined,
                          ).finally(() => setLocalBusy(false));
                        }}
                      >
                        导入
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}
