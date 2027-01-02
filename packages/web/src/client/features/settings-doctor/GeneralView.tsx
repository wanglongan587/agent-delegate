import { Check, Copy, RefreshCw } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from 'react';
import { getStudioShortcuts } from '../../shared/lib/platform.js';
import { useAppStore } from '../../shared/state/app-store.js';
import type { ThemePreference } from '../../shared/state/types.js';
import { Button } from '../../shared/ui/index.js';

const THEME_OPTIONS: ReadonlyArray<{
  readonly value: ThemePreference;
  readonly label: string;
  readonly hint: string;
}> = [
  { value: 'system', label: '跟随系统', hint: '随系统外观切换' },
  { value: 'light', label: '亮色', hint: '始终使用亮色' },
  { value: 'dark', label: '暗色', hint: '始终使用暗色' },
];

function detectSystemThemeLabel(): string {
  if (
    typeof globalThis.window !== 'undefined' &&
    typeof globalThis.window.matchMedia === 'function'
  ) {
    return globalThis.window.matchMedia('(prefers-color-scheme: dark)').matches ? '暗色' : '亮色';
  }
  return '亮色';
}

export function GeneralView(): ReactElement {
  const themePreference = useAppStore((s) => s.themePreference);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const authStatus = useAppStore((s) => s.authStatus);
  const health = useAppStore((s) => s.health);
  const runtimeStatus = useAppStore((s) => s.runtimeStatus);
  const refreshRuntimeStatus = useAppStore((s) => s.refreshRuntimeStatus);
  const loading = useAppStore((s) => s.loading);
  const error = useAppStore((s) => s.error);
  const [refreshingRuntime, setRefreshingRuntime] = useState(false);
  const [copiedField, setCopiedField] = useState<'url' | 'code' | 'fingerprint' | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (authStatus !== 'authenticated' || runtimeStatus !== null) {
      return;
    }
    void refreshRuntimeStatus(false).catch(() => {});
  }, [authStatus, runtimeStatus, refreshRuntimeStatus]);

  const handleCopyMobileField = async (
    field: 'url' | 'code' | 'fingerprint',
    value: string,
  ): Promise<void> => {
    try {
      await globalThis.navigator?.clipboard?.writeText(value);
      setCopiedField(field);
      setTimeout(() => {
        if (mountedRef.current) {
          setCopiedField((prev) => (prev === field ? null : prev));
        }
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted/test environments.
    }
  };

  const handleRefreshMobileStatus = async (): Promise<void> => {
    if (refreshingRuntime) return;
    setRefreshingRuntime(true);
    try {
      await refreshRuntimeStatus(false);
    } catch {
      // Ignore refresh failures; status block keeps existing snapshot.
    } finally {
      if (mountedRef.current) {
        setRefreshingRuntime(false);
      }
    }
  };

  const mobileGateway = runtimeStatus?.mobileGateway ?? null;

  const shortcuts = getStudioShortcuts().map((row) =>
    row.id === 'escape'
      ? {
          ...row,
          label: '逐层关闭（对话框/抽屉 → 命令面板 → 快速打开 → 系统日志 → 全宽审阅，按打开逆序）',
        }
      : row,
  );

  const versionText =
    typeof health?.version === 'string' && health.version.trim().length > 0
      ? health.version
      : loading
        ? '正在读取…'
        : '未知（未获取到守护进程版本）';

  return (
    <div className="full-view">
      <div className="view-header">
        <div>
          <h2>通用</h2>
          <div className="view-subtitle">低频设置放这里，不占首屏。</div>
        </div>
      </div>

      <div className="scroller" style={{ flex: 1 }}>
        <div className="studio-content">
          <section className="studio-section" aria-label="外观">
            <div className="studio-section-head">
              <h3>主题</h3>
              <span className="muted text-xs">明暗双主题；语义色只承担语义，不承担身份</span>
            </div>
            <div className="general-theme-group" role="radiogroup" aria-label="主题">
              {THEME_OPTIONS.map((option, idx) => {
                const isSelected = themePreference === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    data-theme-option={option.value}
                    className={`general-theme-option${isSelected ? ' is-active' : ''}`}
                    onClick={() => setThemePreference(option.value)}
                    onKeyDown={(ev: ReactKeyboardEvent<HTMLButtonElement>) => {
                      let nextIdx: number | null = null;
                      if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') {
                        nextIdx = (idx + 1) % THEME_OPTIONS.length;
                      } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') {
                        nextIdx = (idx - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length;
                      } else if (ev.key === 'Home') {
                        nextIdx = 0;
                      } else if (ev.key === 'End') {
                        nextIdx = THEME_OPTIONS.length - 1;
                      }
                      if (nextIdx === null) return;
                      ev.preventDefault();
                      const nextOpt = THEME_OPTIONS[nextIdx]!;
                      setThemePreference(nextOpt.value);
                      const group = ev.currentTarget.closest('[role="radiogroup"]');
                      group
                        ?.querySelector<HTMLButtonElement>(`[data-theme-option="${nextOpt.value}"]`)
                        ?.focus();
                    }}
                  >
                    <span className="general-theme-label">
                      {option.value === 'system'
                        ? `${option.label}（当前${detectSystemThemeLabel()}）`
                        : option.label}
                    </span>
                    <span className="general-theme-hint">{option.hint}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="studio-section" aria-label="快捷键">
            <div className="studio-section-head">
              <h3>快捷键</h3>
              <span className="muted text-xs">只读清单：本轮不支持自定义</span>
            </div>
            <ul className="general-shortcuts">
              {shortcuts.map((row) => (
                <li key={row.id} className="general-shortcut-row" data-shortcut={row.keys}>
                  <kbd className="kbd">{row.keys}</kbd>
                  <span>{row.label}</span>
                </li>
              ))}
            </ul>
          </section>

          {mobileGateway?.enabled ? (
            <section
              className="studio-section"
              aria-label="移动端安全配对"
              data-testid="mobile-gateway-section"
            >
              <div className="studio-section-head">
                <h3>移动端安全配对（HTTPS）</h3>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={refreshingRuntime}
                  onClick={() => void handleRefreshMobileStatus()}
                >
                  <RefreshCw size={13} strokeWidth={1.6} />
                  <span>刷新状态</span>
                </Button>
              </div>
              <dl className="engine-details__list">
                <dt>入口地址</dt>
                <dd>
                  <span className="mono" data-testid="mobile-gateway-url">
                    {mobileGateway.url}
                  </span>{' '}
                  <button
                    type="button"
                    className="assets-doc__copy-path"
                    onClick={() => void handleCopyMobileField('url', mobileGateway.url)}
                  >
                    {copiedField === 'url' ? (
                      <>
                        <Check size={12} strokeWidth={1.7} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy size={12} strokeWidth={1.7} />
                        <span>复制</span>
                      </>
                    )}
                  </button>
                </dd>
                <dt>配对码</dt>
                <dd>
                  {mobileGateway.pairingCode ? (
                    <>
                      <strong className="mono" data-testid="mobile-pairing-code">
                        {mobileGateway.pairingCode}
                      </strong>{' '}
                      <button
                        type="button"
                        className="assets-doc__copy-path"
                        onClick={() =>
                          void handleCopyMobileField('code', mobileGateway.pairingCode!)
                        }
                      >
                        {copiedField === 'code' ? (
                          <>
                            <Check size={12} strokeWidth={1.7} />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy size={12} strokeWidth={1.7} />
                            <span>复制</span>
                          </>
                        )}
                      </button>
                      {mobileGateway.pairingExpiresAtMs > 0 ? (
                        <span className="muted">
                          {' '}
                          · 有效期至 {new Date(mobileGateway.pairingExpiresAtMs).toISOString()}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <span className="muted" data-testid="mobile-pairing-code">
                      配对码已使用或已过期
                    </span>
                  )}
                </dd>
                <dt>证书指纹</dt>
                <dd>
                  <code className="mono" data-testid="mobile-tls-fingerprint">
                    {mobileGateway.fingerprintSha256}
                  </code>{' '}
                  <button
                    type="button"
                    className="assets-doc__copy-path"
                    onClick={() =>
                      void handleCopyMobileField('fingerprint', mobileGateway.fingerprintSha256)
                    }
                  >
                    {copiedField === 'fingerprint' ? (
                      <>
                        <Check size={12} strokeWidth={1.7} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy size={12} strokeWidth={1.7} />
                        <span>复制</span>
                      </>
                    )}
                  </button>
                </dd>
              </dl>
            </section>
          ) : null}

          <section className="studio-section" aria-label="版本">
            <div className="studio-section-head">
              <h3>版本</h3>
              <span className="muted text-xs">来自本地守护进程</span>
            </div>
            <div className="general-version">
              <span className="mono" data-version title={error ?? undefined}>
                {versionText}
              </span>
              <span className="muted text-xs">本地运行 · 零云端上传</span>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
