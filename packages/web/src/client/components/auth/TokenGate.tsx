import { Eye, EyeOff, KeyRound, ShieldAlert, Terminal } from 'lucide-react';
import { type FormEvent, type ReactElement, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { Badge, Button } from '../ui/index.js';

export interface TokenGateProps {
  readonly onAuthenticated?: () => void;
  readonly onSubmitToken?: (token: string) => Promise<boolean>;
}

export function TokenGate({ onAuthenticated, onSubmitToken }: TokenGateProps): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const authError = useAppStore((s) => s.authError);
  const loginWithToken = useAppStore((s) => s.loginWithToken);

  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const isChecking = authStatus === 'checking';
  const displayError = localError ?? authError;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = tokenInput.trim();
    if (trimmed.length === 0) {
      setLocalError('Daemon token cannot be empty.');
      return;
    }
    setLocalError(null);
    const submit = onSubmitToken ?? loginWithToken;
    const ok = await submit(trimmed);
    if (ok) {
      onAuthenticated?.();
    }
  }

  return (
    <div className="token-gate">
      <div className="token-gate-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <KeyRound size={20} style={{ color: 'var(--accent-primary)' }} />
            <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>Agent Delegate</h1>
          </div>
          <Badge variant={authStatus === 'invalid_token' ? 'danger' : 'info'}>
            {authStatus === 'checking'
              ? 'Verifying...'
              : authStatus === 'invalid_token'
                ? '401 Unauthorized'
                : 'Auth Required'}
          </Badge>
        </div>

        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 13 }}>
          Enter your local daemon bearer token to unlock the workbench. Tokens are stored in{' '}
          <code>sessionStorage</code> only and scrubbed from the URL bar.
        </p>

        {displayError !== null ? (
          <div
            role="alert"
            className="form-error"
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              color: 'var(--status-danger)',
              background: 'var(--status-danger-bg)',
              border: '1px solid rgba(248, 113, 113, 0.35)',
              borderRadius: 'var(--radius-md)',
              padding: '8px 10px',
              fontSize: 12,
            }}
          >
            <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{displayError}</span>
          </div>
        ) : null}

        <form
          onSubmit={(e) => {
            void handleSubmit(e);
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          <div className="form-field" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label htmlFor="daemon-token-input" className="form-label">
              Daemon Token
            </label>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                id="daemon-token-input"
                type={showToken ? 'text' : 'password'}
                className="input mono"
                placeholder="Paste daemon_token..."
                value={tokenInput}
                onChange={(e) => {
                  setTokenInput(e.target.value);
                  if (localError !== null) {
                    setLocalError(null);
                  }
                }}
                autoComplete="off"
                spellCheck={false}
              />
              <Button
                variant="default"
                size="sm"
                aria-label={showToken ? 'Hide token' : 'Show token'}
                onClick={() => setShowToken((prev) => !prev)}
              >
                {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
              </Button>
            </div>
          </div>

          <Button type="submit" variant="primary" loading={isChecking} disabled={isChecking}>
            {isChecking ? 'Authenticating...' : 'Connect to Daemon'}
          </Button>
        </form>

        <div
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
            fontSize: 12,
            color: 'var(--text-secondary)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
            <Terminal size={14} />
            <span>Quick Launch Tip</span>
          </div>
          <div>
            Run <code className="mono">agent-delegate ui</code> in your terminal to open the browser
            with <code className="mono">#token=&lt;daemon_token&gt;</code> pre-filled automatically.
          </div>
        </div>
      </div>
    </div>
  );
}
