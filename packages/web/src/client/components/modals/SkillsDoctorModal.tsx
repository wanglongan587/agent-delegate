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
      setError(err instanceof Error ? err.message : 'Failed to load skill detail.');
    }
  }

  async function handleSaveSkill(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = skillName.trim();
    if (trimmedName.length === 0 || skillContent.trim().length === 0) {
      setError('Skill name and SKILL.md content are required.');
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
        setStatusMessage(`Updated skill "${trimmedName}".`);
      } else {
        await createSkill({
          name: trimmedName,
          description: skillDesc.trim(),
          contentMarkdown: skillContent,
        });
        setStatusMessage(`Created skill "${trimmedName}".`);
        resetSkillForm();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save skill.');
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
      setError(err instanceof Error ? err.message : 'Failed to delete skill.');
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
      setError(err instanceof Error ? err.message : 'Failed to scan local skills.');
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
      setStatusMessage(`Imported "${candidate.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import skill.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRunDoctor(): Promise<void> {
    setError(null);
    setStatusMessage(null);
    try {
      await refreshDoctor(includeQuota);
      setStatusMessage('Doctor scan completed.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Doctor scan failed.');
    }
  }

  const activeDetail = selectedSkillId !== null ? skillDetails[selectedSkillId] : undefined;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Skills Library & Environment Doctor"
      subtitle="Centralized SKILL.md assets, local discovery import, and CLI adapter diagnostics."
      maxWidth={880}
      footer={
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="tabs-row" role="tablist" aria-label="Skills and doctor sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'library'}
          className={`tab-pill${tab === 'library' ? ' active' : ''}`}
          onClick={() => setTab('library')}
        >
          Skill Library ({skills.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'scan'}
          className={`tab-pill${tab === 'scan' ? ' active' : ''}`}
          onClick={() => setTab('scan')}
        >
          Scan &amp; Import
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'doctor'}
          className={`tab-pill${tab === 'doctor' ? ' active' : ''}`}
          onClick={() => setTab('doctor')}
        >
          Environment Doctor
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
              <strong style={{ fontSize: 12 }}>Skills</strong>
              <Button size="sm" onClick={resetSkillForm}>
                + New Skill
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
                  <Badge>{skill.source}</Badge>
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
                    Inspect
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => {
                      void handleDeleteSkill(skill.id);
                    }}
                  >
                    Delete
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
                  Skill Name
                </label>
                <input
                  id="skill-name-input"
                  className="input mono"
                  placeholder="e.g. code-review"
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label htmlFor="skill-desc-input" className="form-label">
                  Description
                </label>
                <input
                  id="skill-desc-input"
                  className="input"
                  placeholder="Short description"
                  value={skillDesc}
                  onChange={(e) => setSkillDesc(e.target.value)}
                />
              </div>
            </div>

            {activeDetail !== undefined && activeDetail.templateFiles.length > 0 ? (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="form-hint">Templates:</span>
                {activeDetail.templateFiles.map((file) => (
                  <Badge key={file} variant="info">
                    {file}
                  </Badge>
                ))}
              </div>
            ) : null}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label htmlFor="skill-content-input" className="form-label">
                SKILL.md Content
              </label>
              <Button size="sm" onClick={() => setPreviewSkill((p) => !p)}>
                {previewSkill ? 'Edit Markdown' : 'Preview Markdown'}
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
                placeholder="# Skill Instructions..."
                value={skillContent}
                onChange={(e) => setSkillContent(e.target.value)}
                required
              />
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button type="submit" variant="primary" loading={busy}>
                {selectedSkillId !== null ? 'Update Skill' : 'Create Skill'}
              </Button>
            </div>
          </form>
        </div>
      ) : tab === 'scan' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, alignItems: 'end' }}>
            <div className="form-field">
              <label htmlFor="scan-roots-input" className="form-label">
                Custom Scan Roots (optional, comma/newline separated; blank uses ~/.claude/skills, ~/.agents/skills, etc.)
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
              Scan Local Skills
            </Button>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={overwriteImport}
              onChange={(e) => setOverwriteImport(e.target.checked)}
            />
            <span>Overwrite existing skill on name conflict</span>
          </label>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
            {scannedSkills.length === 0 ? (
              <span className="form-hint">Click "Scan Local Skills" to discover local SKILL.md directories.</span>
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
                      {cand.alreadyImported ? <Badge variant="warning">Already Imported</Badge> : null}
                      {!cand.valid ? (
                        <Badge variant="danger">{cand.validationError ?? 'Invalid'}</Badge>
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
                    Import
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
              <span>Include live quota check (includeQuota)</span>
            </label>
            <Button
              variant="primary"
              loading={doctorScanning}
              onClick={() => {
                void handleRunDoctor();
              }}
            >
              Run Doctor Scan
            </Button>
          </div>

          {doctorReport === null ? (
            <span className="form-hint">No Doctor report cached yet.</span>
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
                  Doctor: {doctorReport.ok ? 'Healthy' : 'Issues Detected'}
                </Badge>
                <Badge>
                  Host: {doctorReport.host.platform}/{doctorReport.host.arch} (
                  {doctorReport.host.nodeVersion})
                </Badge>
                <Badge>Supervisor: {doctorReport.supervisorBackend}</Badge>
                <Badge variant={doctorReport.sqliteWal ? 'success' : 'warning'}>
                  SQLite WAL: {doctorReport.sqliteWal ? 'ON' : 'OFF'}
                </Badge>
                <Badge variant={doctorReport.git.installed ? 'success' : 'danger'}>
                  Git: {doctorReport.git.installed ? doctorReport.git.version ?? 'installed' : 'missing'}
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
                          {adapter.installed ? adapter.version ?? 'installed' : 'not installed'}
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
                          {adapter.authStatus}
                        </Badge>
                      </div>
                      {adapter.quota?.primary ? (
                        <Badge variant="info">
                          Quota: {adapter.quota.primary.usedPercent}% used
                        </Badge>
                      ) : null}
                    </div>
                    {adapter.executablePath ? (
                      <div className="form-hint mono">Path: {adapter.executablePath}</div>
                    ) : null}
                    {adapter.availableModels.length > 0 ? (
                      <div className="form-hint">
                        Models: {adapter.availableModels.join(', ')}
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
