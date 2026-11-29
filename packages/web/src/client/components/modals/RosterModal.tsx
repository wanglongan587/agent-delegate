import {
  ADAPTER_IDS,
  type AdapterId,
  DEFAULT_TRUST_MODE,
  type McpServerRef,
  type RosterAgent,
  TRUST_MODES,
  type TrustMode,
} from '@agent-delegate/shared';
import { type FormEvent, type ReactElement, useEffect, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { Badge, Button, Modal } from '../ui/index.js';

export interface RosterModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onOpenAgentMemo?: (agentId: string) => void;
}

export function RosterModal({
  open,
  onClose,
  onOpenAgentMemo,
}: RosterModalProps): ReactElement | null {
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const createRosterAgent = useAppStore((s) => s.createRosterAgent);
  const updateRosterAgent = useAppStore((s) => s.updateRosterAgent);
  const deleteRosterAgent = useAppStore((s) => s.deleteRosterAgent);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [avatar, setAvatar] = useState('🤖');
  const [specialtySummary, setSpecialtySummary] = useState('');
  const [adapterId, setAdapterId] = useState<AdapterId>('claude-code');
  const [model, setModel] = useState('');
  const [personaPrompt, setPersonaPrompt] = useState('');
  const [selectedSkillIds, setSelectedSkillIds] = useState<readonly string[]>([]);
  const [mcpRefs, setMcpRefs] = useState<readonly McpServerRef[]>([]);
  const [newMcpId, setNewMcpId] = useState('');
  const [newMcpUrl, setNewMcpUrl] = useState('');
  const [defaultTrustMode, setDefaultTrustMode] = useState<TrustMode>(DEFAULT_TRUST_MODE);
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function loadAgentIntoForm(agent: RosterAgent | null): void {
    if (agent === null) {
      setEditingId(null);
      setDisplayName('');
      setAvatar('🤖');
      setSpecialtySummary('');
      setAdapterId('claude-code');
      setModel('');
      setPersonaPrompt('');
      setSelectedSkillIds([]);
      setMcpRefs([]);
      setDefaultTrustMode(DEFAULT_TRUST_MODE);
      setEnabled(true);
    } else {
      setEditingId(agent.id);
      setDisplayName(agent.displayName);
      setAvatar(agent.avatar ?? '🤖');
      setSpecialtySummary(agent.specialtySummary);
      setAdapterId(agent.adapterId);
      setModel(agent.model ?? '');
      setPersonaPrompt(agent.personaPrompt);
      setSelectedSkillIds(agent.skillIds);
      setMcpRefs(agent.mcpRefs);
      setDefaultTrustMode(agent.defaultTrustMode);
      setEnabled(agent.enabled);
    }
    setError(null);
  }

  useEffect(() => {
    if (open) {
      loadAgentIntoForm(null);
    }
  }, [open]);

  const adapterModels =
    doctorReport?.adapters.find((a) => a.adapterId === adapterId)?.availableModels ?? [];

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedName = displayName.trim();
    if (trimmedName.length === 0) {
      setError('Display name is required.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const payload = {
        displayName: trimmedName,
        avatar: avatar.trim() || null,
        specialtySummary: specialtySummary.trim(),
        adapterId,
        model: model.trim() || null,
        personaPrompt,
        skillIds: [...selectedSkillIds],
        mcpRefs: [...mcpRefs],
        defaultTrustMode,
        enabled,
      };
      if (editingId !== null) {
        await updateRosterAgent(editingId, payload);
      } else {
        await createRosterAgent(payload);
      }
      loadAgentIntoForm(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save roster agent.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(agentId: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await deleteRosterAgent(agentId);
      if (editingId === agentId) {
        loadAgentIntoForm(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete roster agent.');
    } finally {
      setBusy(false);
    }
  }

  function toggleSkill(skillId: string): void {
    setSelectedSkillIds((prev) =>
      prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
    );
  }

  function addHttpMcpRef(): void {
    const id = newMcpId.trim();
    const url = newMcpUrl.trim();
    if (id.length === 0 || url.length === 0) {
      return;
    }
    setMcpRefs((prev) => [...prev, { id, transport: 'streamable_http', url }]);
    setNewMcpId('');
    setNewMcpUrl('');
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Global Agent Roster"
      subtitle="Manage reusable specialist agents, adapters, models, skills, and personal memos."
      maxWidth={860}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          {editingId !== null ? (
            <Button onClick={() => loadAgentIntoForm(null)} disabled={busy}>
              New Agent Form
            </Button>
          ) : null}
          <Button type="submit" form="roster-agent-form" variant="primary" loading={busy}>
            {editingId !== null ? 'Update Agent' : 'Create Agent'}
          </Button>
        </>
      }
    >
      {error !== null ? (
        <div role="alert" className="form-error">
          {error}
        </div>
      ) : null}

      <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 16 }}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            maxHeight: 440,
            overflowY: 'auto',
            borderRight: '1px solid var(--border-subtle)',
            paddingRight: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <strong style={{ fontSize: 12 }}>Roster ({rosterAgents.length})</strong>
            <Button size="sm" onClick={() => loadAgentIntoForm(null)}>
              + New
            </Button>
          </div>
          {rosterAgents.map((agent) => (
            <div
              key={agent.id}
              style={{
                padding: 8,
                borderRadius: 'var(--radius-md)',
                border:
                  editingId === agent.id
                    ? '1px solid var(--accent-primary)'
                    : '1px solid var(--border-subtle)',
                background: editingId === agent.id ? 'var(--bg-active)' : 'var(--bg-elevated)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <span style={{ fontWeight: 600 }}>
                  {agent.avatar ?? '🤖'} {agent.displayName}
                </span>
                <Badge adapterId={agent.adapterId}>{agent.adapterId}</Badge>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {agent.model ?? 'default model'} · {agent.defaultTrustMode}
                {!agent.enabled ? ' · disabled' : ''}
              </div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <Button size="sm" onClick={() => loadAgentIntoForm(agent)}>
                  Edit
                </Button>
                {onOpenAgentMemo ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      onOpenAgentMemo(agent.id);
                    }}
                  >
                    Memo
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() => {
                    void handleDelete(agent.id);
                  }}
                >
                  Delete
                </Button>
              </div>
            </div>
          ))}
        </div>

        <form
          id="roster-agent-form"
          onSubmit={(e) => {
            void handleSubmit(e);
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 80px', gap: 8 }}>
            <div className="form-field">
              <label htmlFor="roster-name-input" className="form-label">
                Display Name
              </label>
              <input
                id="roster-name-input"
                className="input"
                placeholder="e.g. Backend Architect"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                required
              />
            </div>
            <div className="form-field">
              <label htmlFor="roster-avatar-input" className="form-label">
                Avatar
              </label>
              <input
                id="roster-avatar-input"
                className="input"
                value={avatar}
                onChange={(e) => setAvatar(e.target.value)}
              />
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="roster-specialty-input" className="form-label">
              Specialty Summary
            </label>
            <input
              id="roster-specialty-input"
              className="input"
              placeholder="e.g. API contracts, SQLite persistence, concurrency safety"
              value={specialtySummary}
              onChange={(e) => setSpecialtySummary(e.target.value)}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
            <div className="form-field">
              <label htmlFor="roster-adapter-select" className="form-label">
                Adapter
              </label>
              <select
                id="roster-adapter-select"
                className="select"
                value={adapterId}
                onChange={(e) => setAdapterId(e.target.value as AdapterId)}
              >
                {ADAPTER_IDS.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-field">
              <label htmlFor="roster-model-input" className="form-label">
                Model (optional)
              </label>
              <input
                id="roster-model-input"
                className="input mono"
                list="roster-model-suggestions"
                placeholder="default"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
              <datalist id="roster-model-suggestions">
                {adapterModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>

            <div className="form-field">
              <label htmlFor="roster-trust-select" className="form-label">
                Trust Mode
              </label>
              <select
                id="roster-trust-select"
                className="select"
                value={defaultTrustMode}
                onChange={(e) => setDefaultTrustMode(e.target.value as TrustMode)}
              >
                {TRUST_MODES.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="roster-persona-input" className="form-label">
              Persona & Responsibility Prompt
            </label>
            <textarea
              id="roster-persona-input"
              className="textarea"
              placeholder="System persona and engineering boundaries..."
              value={personaPrompt}
              onChange={(e) => setPersonaPrompt(e.target.value)}
            />
          </div>

          <div className="form-field">
            <span className="form-label">Mounted Skills ({selectedSkillIds.length})</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {skills.length === 0 ? (
                <span className="form-hint">No skills in library yet.</span>
              ) : (
                skills.map((skill) => (
                  <label
                    key={skill.id}
                    className="badge"
                    style={{ cursor: 'pointer', userSelect: 'none' }}
                  >
                    <input
                      type="checkbox"
                      checked={selectedSkillIds.includes(skill.id)}
                      onChange={() => toggleSkill(skill.id)}
                    />
                    <span>{skill.name}</span>
                  </label>
                ))
              )}
            </div>
          </div>

          <div className="form-field">
            <span className="form-label">MCP Refs ({mcpRefs.length})</span>
            {mcpRefs.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {mcpRefs.map((ref) => (
                  <Badge key={ref.id} variant="info">
                    {ref.id} ({ref.transport})
                    <button
                      type="button"
                      aria-label={`Remove MCP ${ref.id}`}
                      onClick={() => setMcpRefs((prev) => prev.filter((r) => r.id !== ref.id))}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        padding: 0,
                        marginLeft: 4,
                      }}
                    >
                      ×
                    </button>
                  </Badge>
                ))}
              </div>
            ) : null}
            <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr auto', gap: 6 }}>
              <input
                className="input mono"
                placeholder="mcp-id"
                value={newMcpId}
                onChange={(e) => setNewMcpId(e.target.value)}
              />
              <input
                className="input mono"
                placeholder="https://127.0.0.1:8080/mcp"
                value={newMcpUrl}
                onChange={(e) => setNewMcpUrl(e.target.value)}
              />
              <Button size="sm" onClick={addHttpMcpRef}>
                Add MCP
              </Button>
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>Agent enabled</span>
          </label>
        </form>
      </div>
    </Modal>
  );
}
