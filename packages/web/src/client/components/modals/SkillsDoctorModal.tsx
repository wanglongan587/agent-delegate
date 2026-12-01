import { type DiscoveredLocalSkill } from '@agent-delegate/shared';
import { type FormEvent, type ReactElement, useEffect, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { Badge, Button, MarkdownView, Modal } from '../ui/index.js';

export type SkillsDoctorTab = 'library' | 'scan' | 'doctor';

export interface SkillsDoctorModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly initialTab?: SkillsDoctorTab;
}

function skillSourceLabel(source: string): string {
  switch (source) {
    case 'builtin':
      return '内置';
    case 'imported':
      return '已导入';
    case 'custom':
      return '自定义';
    default:
      return source;
  }
}

function authStatusLabel(status: string): string {
  switch (status) {
    case 'authenticated':
      return '已认证';
    case 'unauthenticated':
      return '未认证';
    case 'unknown':
      return '未知';
    default:
      return status;
  }
}

export function SkillsDoctorModal({
  open,
  onClose,
  initialTab = 'library',
}: SkillsDoctorModalProps): ReactElement | null {
  const skills = useAppStore((s) => s.skills);
  const skillDetails = useAppStore((s) => s.skillDetails);
  const scannedSkills = useAppStore((s) => s.scannedSkills);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const doctorScanning = useAppStore((s) => s.doctorScanning);

  const loadSkillDetail = useAppStore((s) => s.loadSkillDetail);
  const createSkill = useAppStore((s) => s.createSkill);
  const updateSkill = useAppStore((s) => s.updateSkill);
  const deleteSkill = useAppStore((s) => s.deleteSkill);
  const scanLocalSkills = useAppStore((s) => s.scanLocalSkills);
  const importLocalSkills = useAppStore((s) => s.importLocalSkills);
  const refreshDoctor = useAppStore((s) => s.refreshDoctor);

  const [tab, setTab] = useState<SkillsDoctorTab>(initialTab);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [skillName, setSkillName] = useState('');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillContent, setSkillContent] = useState('');
  const [previewSkill, setPreviewSkill] = useState(false);

  const [scanRootsInput, setScanRootsInput] = useState('');
  const [overwriteImport, setOverwriteImport] = useState(false);
  const [includeQuota, setIncludeQuota] = useState(true);

  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function resetSkillForm(): void {
    setSelectedSkillId(null);
    setSkillName('');
    setSkillDesc('');
    setSkillContent('');
    setPreviewSkill(false);
  }

  useEffect(() => {
    if (!open) {
      return;
    }
    setTab(initialTab);
    resetSkillForm();
    setStatusMessage(null);
    setError(null);
  }, [open, initialTab]);

  async function handleSelectSkill(skillId: string): Promise<void> {
    setSelectedSkillId(skillId);
    setError(null);
    try {
      await loadSkillDetail(skillId);
      const detail = useAppStore.getState().skillDetails[skillId];
      if (detail !== undefined) {
        setSkillName(detail.name);
        setSkillDesc(detail.description);
        setSkillContent(detail.contentMarkdown);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载技能详情失败。');
    }
  }

  async function handleSaveSkill(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = skillName.trim();
    if (trimmedName.length === 0 || skillContent.trim().length === 0) {
      setError('技能名称与 SKILL.md 内容为必填项。');
      return;
    }
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      if (selectedSkillId !== null) {
        await updateSkill(selectedSkillId, {
          name: trimmedName,
          description: skillDesc.trim(),
          contentMarkdown: skillContent,
        });
        setStatusMessage(`已更新技能「${trimmedName}」。`);
      } else {
        await createSkill({
          name: trimmedName,
          description: skillDesc.trim(),
          contentMarkdown: skillContent,
        });
        setStatusMessage(`已创建技能「${trimmedName}」。`);
        resetSkillForm();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存技能失败。');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteSkill(skillId: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await deleteSkill(skillId);
      if (selectedSkillId === skillId) {
        resetSkillForm();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除技能失败。');
    } finally {
      setBusy(false);
    }
  }

  async function handleScanSkills(): Promise<void> {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const roots = scanRootsInput
        .split(/[\n,]/)
        .map((r) => r.trim())
        .filter((r) => r.length > 0);
      await scanLocalSkills(roots.length > 0 ? { roots } : undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : '扫描本地技能失败。');
    } finally {
      setBusy(false);
    }
  }

  async function handleImportOne(candidate: DiscoveredLocalSkill): Promise<void> {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      await importLocalSkills({
        items: [
          {
            sourcePath: candidate.sourceDir,
            ...(candidate.safeNameCandidate ? { name: candidate.safeNameCandidate } : {}),
            overwrite: overwriteImport,
          },
        ],
      });
      setStatusMessage(`已导入技能「${candidate.name}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入技能失败。');
    } finally {
      setBusy(false);
    }
  }

  async function handleRunDoctor(): Promise<void> {
    setError(null);
    setStatusMessage(null);
    try {
      await refreshDoctor(includeQuota);
      setStatusMessage('环境体检扫描完成。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '环境体检扫描失败。');
    }
  }

  const activeDetail = selectedSkillId !== null ? skillDetails[selectedSkillId] : undefined;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="技能库与环境体检"
      subtitle="集中管理 SKILL.md 技能资产、本地发现导入与 CLI 适配器环境诊断。"
      maxWidth={880}
      footer={
        <Button variant="ghost" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="tabs-row" role="tablist" aria-label="技能与体检分栏">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'library'}
          className={`tab-pill${tab === 'library' ? ' active' : ''}`}
          onClick={() => setTab('library')}
        >
          技能库（{skills.length}）
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'scan'}
          className={`tab-pill${tab === 'scan' ? ' active' : ''}`}
          onClick={() => setTab('scan')}
        >
          扫描与导入
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'doctor'}
          className={`tab-pill${tab === 'doctor' ? ' active' : ''}`}
          onClick={() => setTab('doctor')}
        >
          环境体检
        </button>
      </div>

      {error !== null ? (
        <div role="alert" className="form-error">
          {error}
        </div>
      ) : null}

      {statusMessage !== null ? (
        <div>
          <Badge variant="success">{statusMessage}</Badge>
        </div>
      ) : null}

      {tab === 'library' ? (
        <div style={{ display: 'grid', gridTemplateColumns: '250px 1fr', gap: 14 }}>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              maxHeight: 420,
              overflowY: 'auto',
              borderRight: '1px solid var(--border-subtle)',
              paddingRight: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <strong style={{ fontSize: 12 }}>技能列表</strong>
              <Button size="sm" onClick={resetSkillForm}>
                + 新建技能
              </Button>
            </div>
            {skills.map((skill) => (
              <div
                key={skill.id}
                style={{
                  padding: 8,
                  borderRadius: 'var(--radius-md)',
                  border:
                    selectedSkillId === skill.id
                      ? '1px solid var(--accent-primary)'
                      : '1px solid var(--border-subtle)',
                  background:
                    selectedSkillId === skill.id ? 'var(--bg-active)' : 'var(--bg-elevated)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{
                      border: 'none',
                      padding: 0,
                      fontWeight: 600,
                      textAlign: 'left',
                    }}
                    onClick={() => {
                      void handleSelectSkill(skill.id);
                    }}
                  >
                    /{skill.name}
                  </button>
                  <Badge>{skillSourceLabel(skill.source)}</Badge>
                </div>
                {skill.description ? (
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{skill.description}</div>
                ) : null}
                <div style={{ display: 'flex', gap: 4 }}>
                  <Button
                    size="sm"
                    onClick={() => {
                      void handleSelectSkill(skill.id);
                    }}
                  >
                    查看
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => {
                      void handleDeleteSkill(skill.id);
                    }}
                  >
                    删除
                  </Button>
                </div>
              </div>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              void handleSaveSkill(e);
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <div className="form-field">
                <label htmlFor="skill-name-input" className="form-label">
                  技能名称
                </label>
                <input
                  id="skill-name-input"
                  className="input mono"
                  placeholder="例如：code-review"
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label htmlFor="skill-desc-input" className="form-label">
                  简介
                </label>
                <input
                  id="skill-desc-input"
                  className="input"
                  placeholder="简短说明该技能用途"
                  value={skillDesc}
                  onChange={(e) => setSkillDesc(e.target.value)}
                />
              </div>
            </div>

            {activeDetail !== undefined && activeDetail.templateFiles.length > 0 ? (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="form-hint">模板文件：</span>
                {activeDetail.templateFiles.map((file) => (
                  <Badge key={file} variant="info">
                    {file}
                  </Badge>
                ))}
              </div>
            ) : null}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label htmlFor="skill-content-input" className="form-label">
                SKILL.md 正文
              </label>
              <Button size="sm" onClick={() => setPreviewSkill((p) => !p)}>
                {previewSkill ? '编辑 Markdown' : '预览 Markdown'}
              </Button>
            </div>

            {previewSkill ? (
              <div
                style={{
                  padding: 10,
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-default)',
                  background: 'var(--bg-elevated)',
                  minHeight: 180,
                }}
              >
                <MarkdownView content={skillContent} />
              </div>
            ) : (
              <textarea
                id="skill-content-input"
                className="textarea mono"
                style={{ minHeight: 190 }}
                placeholder="# 技能使用说明..."
                value={skillContent}
                onChange={(e) => setSkillContent(e.target.value)}
                required
              />
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button type="submit" variant="primary" loading={busy}>
                {selectedSkillId !== null ? '更新技能' : '创建技能'}
              </Button>
            </div>
          </form>
        </div>
      ) : tab === 'scan' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, alignItems: 'end' }}>
            <div className="form-field">
              <label htmlFor="scan-roots-input" className="form-label">
                自定义扫描目录（选填，逗号或换行分隔；留空默认扫描 ~/.claude/skills、~/.agents/skills 等）
              </label>
              <input
                id="scan-roots-input"
                className="input mono"
                placeholder="~/.claude/skills, ~/.agents/skills"
                value={scanRootsInput}
                onChange={(e) => setScanRootsInput(e.target.value)}
              />
            </div>
            <Button
              variant="primary"
              loading={busy}
              onClick={() => {
                void handleScanSkills();
              }}
            >
              扫描本地技能
            </Button>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={overwriteImport}
              onChange={(e) => setOverwriteImport(e.target.checked)}
            />
            <span>名称冲突时覆盖已有技能</span>
          </label>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
            {scannedSkills.length === 0 ? (
              <span className="form-hint">点击「扫描本地技能」以发现本地 SKILL.md 目录。</span>
            ) : (
              scannedSkills.map((cand) => (
                <div
                  key={cand.skillMdPath}
                  style={{
                    padding: 10,
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--bg-elevated)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <strong>{cand.name}</strong>
                      <Badge>{cand.rootLabel}</Badge>
                      {cand.alreadyImported ? <Badge variant="warning">已导入</Badge> : null}
                      {!cand.valid ? (
                        <Badge variant="danger">{cand.validationError ?? '格式无效'}</Badge>
                      ) : null}
                    </div>
                    <span className="form-hint mono">{cand.sourceDir}</span>
                    {cand.description ? (
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        {cand.description}
                      </span>
                    ) : null}
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!cand.valid || busy}
                    onClick={() => {
                      void handleImportOne(cand);
                    }}
                  >
                    导入
                  </Button>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={includeQuota}
                onChange={(e) => setIncludeQuota(e.target.checked)}
              />
              <span>同时检测实时额度（includeQuota）</span>
            </label>
            <Button
              variant="primary"
              loading={doctorScanning}
              onClick={() => {
                void handleRunDoctor();
              }}
            >
              开始环境体检
            </Button>
          </div>

          {doctorReport === null ? (
            <span className="form-hint">暂无已缓存的环境体检报告。</span>
          ) : (
            <>
              <div
                style={{
                  padding: 10,
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-elevated)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 8,
                  alignItems: 'center',
                }}
              >
                <Badge variant={doctorReport.ok ? 'success' : 'warning'}>
                  体检状态：{doctorReport.ok ? '健康' : '发现异常'}
                </Badge>
                <Badge>
                  主机：{doctorReport.host.platform}/{doctorReport.host.arch}（
                  {doctorReport.host.nodeVersion}）
                </Badge>
                <Badge>进程托管：{doctorReport.supervisorBackend}</Badge>
                <Badge variant={doctorReport.sqliteWal ? 'success' : 'warning'}>
                  SQLite WAL：{doctorReport.sqliteWal ? '已开启' : '未开启'}
                </Badge>
                <Badge variant={doctorReport.git.installed ? 'success' : 'danger'}>
                  Git：{doctorReport.git.installed ? doctorReport.git.version ?? '已安装' : '未安装'}
                </Badge>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {doctorReport.adapters.map((adapter) => (
                  <div
                    key={adapter.adapterId}
                    style={{
                      padding: 10,
                      borderRadius: 'var(--radius-md)',
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-elevated)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <Badge adapterId={adapter.adapterId}>{adapter.adapterId}</Badge>
                        <Badge variant={adapter.installed ? 'success' : 'danger'}>
                          {adapter.installed ? adapter.version ?? '已安装' : '未安装'}
                        </Badge>
                        <Badge
                          variant={
                            adapter.authStatus === 'authenticated'
                              ? 'success'
                              : adapter.authStatus === 'unauthenticated'
                                ? 'warning'
                                : 'default'
                          }
                        >
                          {authStatusLabel(adapter.authStatus)}
                        </Badge>
                      </div>
                      {adapter.quota?.primary ? (
                        <Badge variant="info">
                          额度：已用 {adapter.quota.primary.usedPercent}%
                        </Badge>
                      ) : null}
                    </div>
                    {adapter.executablePath ? (
                      <div className="form-hint mono">路径：{adapter.executablePath}</div>
                    ) : null}
                    {adapter.availableModels.length > 0 ? (
                      <div className="form-hint">
                        可用模型：{adapter.availableModels.join(', ')}
                      </div>
                    ) : null}
                    {adapter.error ? (
                      <div style={{ fontSize: 12, color: 'var(--status-danger)' }}>
                        {adapter.error}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
