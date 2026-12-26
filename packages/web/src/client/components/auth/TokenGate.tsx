import { Eye, EyeOff, KeyRound, ShieldAlert, Terminal } from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../../shared/state/app-store.js';
import { Badge, Button } from '../../shared/ui/index.js';

export interface TokenGateProps {
  readonly onAuthenticated?: () => void;
  readonly onSubmitToken?: (token: string) => Promise<boolean>;
}

export function TokenGate({ onAuthenticated, onSubmitToken }: TokenGateProps): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const authError = useAppStore((s) => s.authError);
  const loginWithToken = useAppStore((s) => s.loginWithToken);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const isChecking = authStatus === 'checking';
  const displayError = localError ?? authError;
  const errorId = displayError !== null ? 'daemon-token-error' : undefined;

  useEffect(() => {
    if (authStatus === 'invalid_token') {
      inputRef.current?.focus();
    }
  }, [authStatus]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = tokenInput.trim();
    if (trimmed.length === 0) {
      setLocalError('守护进程令牌不能为空。');
      inputRef.current?.focus();
      return;
    }
    setLocalError(null);
    const submit = onSubmitToken ?? loginWithToken;
    const ok = await submit(trimmed);
    if (ok) {
      onAuthenticated?.();
    } else {
      inputRef.current?.focus();
    }
  }

  return (
    <div className="token-gate">
      <div className="token-gate-card">
        <div className="row-between">
          <div className="row-md">
            <KeyRound size={20} className="text-accent" />
            <h1 className="token-gate-title">Agent Delegate</h1>
          </div>
          <Badge variant={authStatus === 'invalid_token' ? 'danger' : 'info'}>
            {authStatus === 'checking'
              ? '验证中...'
              : authStatus === 'invalid_token'
                ? '401 未授权'
                : '需要认证'}
          </Badge>
        </div>

        <p className="text-base text-secondary">
          请输入本地守护进程访问令牌（Bearer Token）以解锁工作台。令牌仅保存在{' '}
          <code>sessionStorage</code> 中，并会自动从浏览器地址栏清除。
        </p>

        {displayError !== null ? (
          <div id="daemon-token-error" role="alert" className="form-error">
            <ShieldAlert size={16} className="shrink-0" />
            <span>{displayError}</span>
          </div>
        ) : null}

        <form
          onSubmit={(e) => {
            void handleSubmit(e);
          }}
          className="stack-lg"
        >
          <div className="form-field">
            <label htmlFor="daemon-token-input" className="form-label">
              守护进程令牌
            </label>
            <div className="row-sm">
              <input
                ref={inputRef}
                id="daemon-token-input"
                type={showToken ? 'text' : 'password'}
                className="input mono"
                placeholder="粘贴 daemon_token..."
                aria-invalid={displayError !== null ? 'true' : undefined}
                aria-describedby={errorId}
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
                aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                onClick={() => setShowToken((prev) => !prev)}
              >
                {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
              </Button>
            </div>
          </div>

          <Button type="submit" variant="primary" loading={isChecking} disabled={isChecking}>
            {isChecking ? '正在认证...' : '连接到守护进程'}
          </Button>
        </form>

        <div className="surface-card text-sm text-secondary">
          <div className="row-sm font-semibold">
            <Terminal size={14} />
            <span>快速启动提示</span>
          </div>
          <div>
            在终端运行 <code className="mono">agent-delegate ui</code> 即可打开浏览器并自动填充{' '}
            <code className="mono">#token=&lt;daemon_token&gt;</code>。
          </div>
        </div>
      </div>
    </div>
  );
}
