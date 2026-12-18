import type { ModelProbeEngineEntry, ReadonlyEngineProbe } from '@agent-delegate/shared';
import { getEngineAvailability } from '@agent-delegate/shared';
import { Check, RefreshCw, ShieldCheck } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import {
  engineConsequenceChips,
  engineConsequenceDetailLines,
} from '../../lib/engine-consequences.js';
import {
  adapterDisplayName,
  engineAvailabilityDetail,
  engineAvailabilityLabel,
} from '../../lib/engine-availability.js';
import { useAppStore } from '../../stores/app-store.js';
import { Button } from '../ui/index.js';

function adapterMonogram(adapterId: string): string {
  switch (adapterId) {
    case 'claude-code':
    case 'claude':
      return 'CC';
    case 'codex':
      return 'CX';
    case 'opencode':
      return 'OC';
    case 'pi':
      return 'PI';
    default:
      return adapterId.slice(0, 2).toUpperCase();
  }
}

function authLabel(status: ModelProbeEngineEntry['authStatus']): string {
  switch (status) {
    case 'authenticated':
      return '已认证就绪';
    case 'unauthenticated':
      return '未登录或缺少凭证';
    case 'unknown':
      return '认证状态未知';
  }
}

export function EnginesView(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const doctorScanning = useAppStore((s) => s.doctorScanning);
  const driversModels = useAppStore((s) => s.driversModels);
  const modelsLoading = useAppStore((s) => s.modelsLoading);
  const runtimeStatus = useAppStore((s) => s.runtimeStatus);
  const pendingEngineAdapterId = useAppStore((s) => s.pendingEngineAdapterId);

  const refreshDoctor = useAppStore((s) => s.refreshDoctor);
  const loadDriversModels = useAppStore((s) => s.loadDriversModels);
  const refreshRuntimeStatus = useAppStore((s) => s.refreshRuntimeStatus);
  const setPendingEngineAdapterId = useAppStore((s) => s.setPendingEngineAdapterId);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const [quotaRefreshing, setQuotaRefreshing] = useState(false);
  const [highlightedAdapter, setHighlightedAdapter] = useState<string | null>(
    () => pendingEngineAdapterId,
  );
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    if (driversModels === null && authStatus === 'authenticated') {
      void loadDriversModels(false).catch(() => {});
    }
  }, [driversModels, authStatus, loadDriversModels]);

  useEffect(() => {
    if (pendingEngineAdapterId === null) {
      return;
    }
    setHighlightedAdapter(pendingEngineAdapterId);
    const el = rowRefs.current.get(pendingEngineAdapterId);
    if (el !== undefined && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
    setPendingEngineAdapterId(null);
  }, [pendingEngineAdapterId, setPendingEngineAdapterId]);

  async function handleScanAll(): Promise<void> {
    const [doctorResult, modelsResult] = await Promise.allSettled([
      refreshDoctor(true),
      loadDriversModels(true),
    ]);
    if (doctorResult.status === 'fulfilled' || modelsResult.status === 'fulfilled') {
      pushNotification('success', '环境与模型探测已刷新', '本地 CLI 驱动与模型目录已更新。');
    } else {
      const err = doctorResult.reason ?? modelsResult.reason;
      pushNotification(
        'error',
        '环境体检失败',
        err instanceof Error ? err.message : '无法完成本地引擎扫描。',
      );
    }
  }

  async function handleRefreshQuota(): Promise<void> {
    setQuotaRefreshing(true);
    try {
      await refreshRuntimeStatus(true);
    } catch (err) {
      pushNotification(
        'warning',
        '刷新状态失败',
        err instanceof Error ? err.message : '无法获取实时运行态。',
      );
    } finally {
      setQuotaRefreshing(false);
    }
  }

  const activeRunsByAdapter: Readonly<Partial<Record<string, number>>> =
    runtimeStatus?.perAdapterActive ?? {};

  const probedEngines: readonly ModelProbeEngineEntry[] =
    driversModels?.engines ??
    (doctorReport?.adapters ?? []).map((a) => ({
      adapterId: a.adapterId,
      displayName: adapterDisplayName(a.adapterId),
      executable: true as const,
      installed: a.installed,
      executablePath: a.executablePath,
      version: a.version,
      authStatus: a.authStatus,
      credentialSource: a.credentialSource ?? null,
      models: a.availableModels,
      defaultModel: a.availableModels[0] ?? null,
      modelVariants: {},
      supportedEfforts:
        a.adapterId === 'codex' || a.adapterId === 'pi'
          ? (['low', 'medium', 'high', 'xhigh'] as const)
          : (['low', 'medium', 'high'] as const),
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: a.quota ?? null,
      probedAt: doctorReport?.scannedAt ?? new Date().toISOString(),
      error: a.error ?? null,
    }));

  const readonlyIntegrations: readonly ReadonlyEngineProbe[] =
    driversModels?.readonlyIntegrations ?? [
      {
        source: 'cursor',
        displayName: 'Cursor IDE',
        executable: false,
        detected: false,
        version: null,
        binaryAvailable: false,
        executablePath: null,
        configPath: null,
        configExists: false,
        dbPath: null,
        dbExists: false,
        probedAt: doctorReport?.scannedAt ?? '',
        error: null,
      },
      {
        source: 'antigravity',
        displayName: 'Google Antigravity',
        executable: false,
        detected: false,
        version: null,
        binaryAvailable: false,
        executablePath: null,
        configPath: null,
        configExists: false,
        dbPath: null,
        dbExists: false,
        probedAt: doctorReport?.scannedAt ?? '',
        error: null,
      },
    ];

  return (
    <div className="full-view">
      <div className="view-header">
        <div>
          <h2>引擎管理</h2>
          <div className="view-subtitle">
            复用本机已有订阅（BYOS/BYOK），查看本地 CLI 引擎连接状态、配额、并发与异常恢复
          </div>
        </div>
        <div className="row-sm">
          <Button
            size="sm"
            loading={quotaRefreshing}
            onClick={() => {
              void handleRefreshQuota();
            }}
          >
            <RefreshCw size={14} strokeWidth={1.5} />
            <span>刷新运行态</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={doctorScanning || modelsLoading}
            onClick={() => {
              void handleScanAll();
            }}
          >
            <ShieldCheck size={14} strokeWidth={1.5} />
            <span>重新扫描本地环境</span>
          </Button>
        </div>
      </div>

      <div className="scroller" style={{ flex: 1 }}>
        <div className="studio-content">
          <section className="studio-section" aria-label="本地 CLI 引擎与模型探测">
            <div className="studio-section-head">
              <h3>本地 CLI 引擎与模型探测</h3>
              <span className="muted mono text-xs">Claude Code · Codex · OpenCode · Pi</span>
            </div>

            <div className="engine-list">
              {probedEngines.length === 0 ? (
                <div className="engine-row">
                  <span className="muted text-base">
                    尚未获取环境体检报告，请点击上方「重新扫描本地环境」。
                  </span>
                </div>
              ) : (
                probedEngines.map((engine) => {
                  const availability = getEngineAvailability(engine);
                  const ready = availability.usable;
                  const models = engine.models ?? [];
                  const variantCount = Object.keys(engine.modelVariants ?? {}).length;
                  const ollamaCount = models.filter((m) => m.startsWith('ollama/')).length;
                  const lmStudioCount = models.filter((m) =>
                    m.startsWith('lmstudio/'),
                  ).length;
                  const doctorAdapter = doctorReport?.adapters.find(
                    (a) => a.adapterId === engine.adapterId,
                  );
                  const capabilities =
                    doctorAdapter !== undefined ? doctorAdapter.capabilities : null;
                  const chips = capabilities !== null ? engineConsequenceChips(capabilities) : null;
                  const isHighlighted = highlightedAdapter === engine.adapterId;
                  const displayName =
                    engine.displayName || adapterDisplayName(engine.adapterId) || engine.adapterId;

                  return (
                    <div
                      key={engine.adapterId}
                      ref={(el) => {
                        if (el !== null) {
                          rowRefs.current.set(engine.adapterId, el);
                        } else {
                          rowRefs.current.delete(engine.adapterId);
                        }
                      }}
                      data-engine-row={engine.adapterId}
                      className={`engine-row v6-engine-card${isHighlighted ? ' is-highlighted' : ''}`}
                    >
                      <div className="engine-row__head v6-engine-card-top">
                        <div className="row-sm min-w-0">
                          <span className="desk-mono-badge v6-engine-mono" aria-hidden="true">
                            {adapterMonogram(engine.adapterId)}
                          </span>
                          <strong className="v6-engine-name truncate">{displayName}</strong>
                        </div>
                        <div className="row-sm shrink-0">
                          {ready ? (
                            <Check size={16} strokeWidth={2} className="v6-engine-check" aria-label="可接受新任务" />
                          ) : (
                            <span
                              className={`status-dot ${engine.installed ? 'status-dot--warn' : 'status-dot--err'}`}
                              aria-label={engineAvailabilityLabel(availability.reason)}
                            />
                          )}
                        </div>
                      </div>

                      <div className="v6-engine-cap">
                        <span>
                          {ready ? '可接受新任务' : engineAvailabilityLabel(availability.reason)}
                        </span>
                        <span className="muted"> · </span>
                        <span>
                          {authLabel(engine.authStatus)}
                          {engine.credentialSource ? ` (${engine.credentialSource})` : ''}
                        </span>
                      </div>

                      <div className="engine-row__meta secondary text-xs mono tabular-nums">
                        <span>{engine.version ?? (engine.installed ? '已安装' : '未安装')}</span>
                        <span data-engine-concurrency={engine.adapterId}>
                          当前并发 {activeRunsByAdapter[engine.adapterId] ?? 0} 个回合
                        </span>
                        {engine.defaultModel ? <span>{engine.defaultModel}</span> : null}
                      </div>

                      {engine.quota?.primary ? (
                        <div className="engine-quota" data-quota="primary">
                          <div className="engine-quota__bar">
                            <i style={{ width: `${Math.round(engine.quota.primary.usedPercent)}%` }} />
                          </div>
                          <div className="engine-quota__label tabular-nums">
                            <span>额度窗口</span>
                            <span className="mono">
                              已用 {Math.round(engine.quota.primary.usedPercent)}%
                              {engine.quota.secondary
                                ? ` · 次窗口 ${Math.round(engine.quota.secondary.usedPercent)}%`
                                : ''}
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="muted text-xs">该引擎不提供额度窗口</div>
                      )}

                      {capabilities !== null ? (
                        <div className="engine-consequence-list v6-cap-chips" id={`engine-chips-${engine.adapterId}`}>
                          {/* 卡面只放短 chip：完整诚实句子在 title 与下方「详情」里，避免四条卡面各重复一遍长句。 */}
                          <span
                            className="chip engine-consequence-item"
                            data-chip="can-suspend"
                            title={chips!.canSuspend}
                          >
                            {capabilities.interactiveApproval ? '能挂起等你裁决' : '不能挂起'}
                          </span>
                          <span
                            className="chip engine-consequence-item"
                            data-chip="on-escape"
                            title={chips!.onEscape}
                          >
                            越界不事前拦 · 回合后校验
                          </span>
                        </div>
                      ) : (
                        <div className="muted text-xs" data-chip="unknown">
                          能力信息未扫描：点「重新扫描本地环境」后显示后果说明。
                        </div>
                      )}

                      {!ready ? (
                        <div className="engine-recovery-row" role="status">
                          <span className="text-danger text-xs">
                            {engineAvailabilityDetail(engine)}
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={doctorScanning || modelsLoading}
                            onClick={() => {
                              void handleScanAll();
                            }}
                          >
                            重新探测
                          </Button>
                        </div>
                      ) : null}

                      {engine.error ? (
                        <div className="text-danger text-xs">{engine.error}</div>
                      ) : null}

                      <details className="engine-details">
                        <summary>详情</summary>
                        <dl className="engine-details__list">
                          <dt>版本</dt>
                          <dd className="mono">{engine.version ?? '未检测到'}</dd>
                          <dt>模型</dt>
                          <dd className="mono">
                            已探测 {engine.models.length} 个
                            {engine.defaultModel ? ` · 默认 ${engine.defaultModel}` : ''}
                          </dd>
                          <dt>推理强度</dt>
                          <dd className="mono">{engine.supportedEfforts.join(' / ')}</dd>
                          <dt>路径</dt>
                          <dd className="mono">{engine.executablePath ?? '未检测到可执行文件'}</dd>
                          {engine.adapterId === 'opencode' &&
                          (variantCount > 0 || ollamaCount > 0 || lmStudioCount > 0) ? (
                            <>
                              <dt>模型来源</dt>
                              <dd className="mono">
                                {`变体 ${variantCount} 组 · Ollama ${ollamaCount} · LM Studio ${lmStudioCount}`}
                              </dd>
                            </>
                          ) : null}
                          <dt>探测时间</dt>
                          <dd className="mono">{engine.probedAt}</dd>
                          {capabilities !== null ? (
                            <>
                              <dt>后果</dt>
                              <dd>
                                <div>{chips!.canSuspend}</div>
                                <div>{chips!.onEscape}</div>
                              </dd>
                              <dt>备注</dt>
                              <dd>
                                {engineConsequenceDetailLines(capabilities).map((line) => (
                                  <div key={line}>{line}</div>
                                ))}
                              </dd>
                            </>
                          ) : null}
                        </dl>
                      </details>
                    </div>
                  );
                })
              )}
            </div>
          </section>

          <section className="studio-section" aria-label="本地只读集成探测">
            <div className="studio-section-head">
              <h3>本地集成探测（只读）</h3>
              <span className="muted mono text-xs">Cursor · Antigravity</span>
            </div>
            <div className="engine-list">
              {readonlyIntegrations.map((ro) => (
                <div key={ro.source} className="engine-row engine-row--compact">
                  <div className="engine-row__head">
                    <div className="row-sm">
                      <span
                        className={`status-dot ${ro.detected ? 'status-dot--ok' : 'status-dot--muted'}`}
                      />
                      <strong style={{ fontSize: '14px' }}>{ro.displayName}</strong>
                      <span className="secondary text-xs">本地配置探测（只读）</span>
                    </div>
                    <span className="mono text-xs muted">
                      {ro.version ?? (ro.detected ? '已检测到' : '未检测到')}
                    </span>
                  </div>
                  <div
                    className="muted mono text-xs"
                    style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
                  >
                    {ro.configPath
                      ? `${ro.configPath} (${ro.configExists ? '配置存在' : '未配置'})`
                      : '配置路径：待扫描'}
                  </div>
                  {ro.dbPath ? (
                    <div
                      className="muted mono text-xs"
                      style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
                    >
                      {ro.dbPath} ({ro.dbExists ? '索引库就绪' : '未发现'})
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
