import type {
  AdapterId,
  ModelProbeEngineEntry,
  QuotaSnapshot,
  QuotaWindow,
  ReadonlyEngineProbe,
} from '@agent-delegate/contracts';
import { getEngineAvailability } from '@agent-delegate/contracts';
import { AlertTriangle, Check, RefreshCw, ShieldCheck } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import {
  engineConsequenceChips,
  engineConsequenceDetailLines,
  engineConsequenceShortChips,
  engineDisplayName,
} from '../../shared/lib/engine-consequences.js';
import {
  engineAvailabilityDetail,
  engineAvailabilityLabel,
} from '../../shared/lib/engine-availability.js';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button } from '../../shared/ui/index.js';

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
    case 'antigravity':
      return 'AG';
    default:
      return adapterId.slice(0, 2).toUpperCase();
  }
}

function authLabel(status: ModelProbeEngineEntry['authStatus']): string {
  switch (status) {
    case 'authenticated':
      return '已登录';
    case 'unauthenticated':
      return '未登录或缺少凭证';
    case 'unknown':
      return '认证状态未知';
  }
}

function formatCredentialSource(raw: string): string {
  const normalized = raw.replace(/\\/g, '/');
  const homeMatch = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(\/.*)$/.exec(
    normalized,
  );
  if (homeMatch !== null && homeMatch[1] !== undefined) {
    return `~${homeMatch[1]}`;
  }
  return raw;
}

function isValidQuotaSnapshot(quota: QuotaSnapshot | null | undefined): quota is QuotaSnapshot {
  return (
    quota !== null &&
    quota !== undefined &&
    quota.primary !== null &&
    typeof quota.primary.usedPercent === 'number' &&
    Number.isFinite(quota.primary.usedPercent)
  );
}

function selectLatestValidQuota(
  adapterId: AdapterId,
  engineQuota: QuotaSnapshot | null | undefined,
  runtimeCodexQuota: QuotaSnapshot | null | undefined,
  lastValidCodexQuota: QuotaSnapshot | null,
  quotaRefreshFailed: boolean,
): { readonly quota: QuotaSnapshot | null; readonly stale: boolean } {
  const engineValid = isValidQuotaSnapshot(engineQuota) ? engineQuota : null;
  if (adapterId !== 'codex') {
    return { quota: engineValid, stale: false };
  }
  const runtimeValid = isValidQuotaSnapshot(runtimeCodexQuota) ? runtimeCodexQuota : null;

  let chosen: QuotaSnapshot | null = null;
  if (engineValid !== null && runtimeValid !== null) {
    const engineMs = Date.parse(engineValid.fetchedAt);
    const runtimeMs = Date.parse(runtimeValid.fetchedAt);
    if (Number.isFinite(runtimeMs) && Number.isFinite(engineMs)) {
      chosen = runtimeMs >= engineMs ? runtimeValid : engineValid;
    } else {
      chosen = runtimeValid;
    }
  } else {
    chosen = runtimeValid ?? engineValid;
  }

  if (chosen === null && quotaRefreshFailed && lastValidCodexQuota !== null) {
    return { quota: lastValidCodexQuota, stale: true };
  }
  return { quota: chosen, stale: quotaRefreshFailed && chosen !== null };
}

function formatQuotaWindowLabel(mins: number | null, fallback: string): string {
  if (mins === null || !Number.isFinite(mins) || mins <= 0) {
    return fallback;
  }
  if (mins === 300) {
    return '5 小时窗口';
  }
  if (mins === 10080) {
    return '周窗口';
  }
  if (mins % 1440 === 0) {
    return `${mins / 1440} 天窗口`;
  }
  if (mins % 60 === 0) {
    return `${mins / 60} 小时窗口`;
  }
  return `${mins} 分钟窗口`;
}

function formatQuotaResetLabel(resetsAt: string | null): string | null {
  if (resetsAt === null || resetsAt.trim().length === 0) {
    return null;
  }
  return formatRelativeTime(resetsAt);
}

function clampPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(usedPercent)));
}

function renderQuotaWindowRow(
  win: QuotaWindow,
  kind: 'primary' | 'secondary',
  fallbackLabel: string,
): ReactElement {
  const pct = clampPercent(win.usedPercent);
  const windowLabel = formatQuotaWindowLabel(win.windowDurationMins, fallbackLabel);
  const resetLabel = formatQuotaResetLabel(win.resetsAt);
  return (
    <div key={kind} className="engine-quota" data-quota={kind}>
      <div className="engine-quota__bar">
        <i style={{ width: `${pct}%` }} />
      </div>
      <div className="engine-quota__label tabular-nums">
        <span>{windowLabel}</span>
        <span className="mono">
          已用 {pct}%
          {resetLabel !== null ? (
            <span title={win.resetsAt ? formatFullTimestamp(win.resetsAt) : undefined}>
              {` · 重置 ${resetLabel}`}
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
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
  const [quotaRefreshFailed, setQuotaRefreshFailed] = useState(false);
  const lastValidCodexQuotaRef = useRef<QuotaSnapshot | null>(null);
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
      setQuotaRefreshFailed(false);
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
      setQuotaRefreshFailed(false);
    } catch (err) {
      setQuotaRefreshFailed(true);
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
      displayName: engineDisplayName(a.adapterId),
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
        a.adapterId === 'antigravity'
          ? (['low', 'medium', 'high', 'xhigh', 'max'] as const)
          : a.adapterId === 'codex' || a.adapterId === 'pi'
            ? (['low', 'medium', 'high', 'xhigh'] as const)
            : (['low', 'medium', 'high'] as const),
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: a.quota ?? null,
      probedAt: doctorReport?.scannedAt ?? new Date().toISOString(),
      error: a.error ?? null,
    }));

  const codexEngineEntry = probedEngines.find((e) => e.adapterId === 'codex');
  const codexQuotaResolution = selectLatestValidQuota(
    'codex',
    codexEngineEntry?.quota,
    runtimeStatus?.codexQuota,
    lastValidCodexQuotaRef.current,
    quotaRefreshFailed,
  );
  if (codexQuotaResolution.quota !== null && !codexQuotaResolution.stale) {
    lastValidCodexQuotaRef.current = codexQuotaResolution.quota;
  }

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
      <div className="view-header v6-settings-view-header">
        <div className="v6-settings-head-row">
          <h2>本地引擎</h2>
          <div className="row-sm shrink-0">
            <Button
              size="sm"
              variant="ghost"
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
              variant="ghost"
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
        <div className="view-subtitle">
          用你已经装好并登录的 CLI。只有“可接受新任务”的引擎会被派活。四个 CLI 的权限模型不同，边界能力也不同。
        </div>
      </div>

      <div className="scroller" style={{ flex: 1 }}>
        <div className="studio-content">
          <section className="studio-section" aria-label="本地 CLI 引擎与模型探测">
            <div className="studio-section-head">
              <h3>本地 CLI 引擎与模型探测</h3>
              <span className="muted mono text-xs">
                Claude Code · OpenAI Codex · OpenCode · Pi Coding Agent · Google Antigravity
              </span>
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
                  const capabilityFacts =
                    capabilities !== null
                      ? { interactiveApproval: capabilities.interactiveApproval, adapterId: engine.adapterId }
                      : null;
                  const chips = capabilityFacts !== null ? engineConsequenceChips(capabilityFacts) : null;
                  const shortChips =
                    capabilityFacts !== null ? engineConsequenceShortChips(capabilityFacts) : null;
                  const isNoSuspend = capabilities !== null && !capabilities.interactiveApproval;
                  const isHighlighted = highlightedAdapter === engine.adapterId;
                  const displayName =
                    engine.displayName || engineDisplayName(engine.adapterId) || engine.adapterId;
                  const quotaResolution =
                    engine.adapterId === 'codex'
                      ? codexQuotaResolution
                      : selectLatestValidQuota(
                          engine.adapterId,
                          engine.quota,
                          null,
                          null,
                          false,
                        );
                  const effectiveQuota = quotaResolution.quota;
                  const recoverySummary =
                    availability.reason === 'probe_error'
                      ? '本地引擎探测失败，请展开下方「详情」查看诊断信息或重新探测'
                      : engineAvailabilityDetail(engine);

                  const activeRunCount = activeRunsByAdapter[engine.adapterId] ?? 0;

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
                      className={`engine-row v6-engine-card${isHighlighted ? ' is-highlighted' : ''}${isNoSuspend ? ' v6-engine-card--no-suspend' : ''}`}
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
                        <span>{authLabel(engine.authStatus)}</span>
                        {activeRunCount > 0 ? (
                          <>
                            <span className="muted"> · </span>
                            <span>运行中 {activeRunCount}</span>
                          </>
                        ) : null}
                      </div>

                      {effectiveQuota?.primary ? (
                        <div className="engine-quota-group">
                          {renderQuotaWindowRow(effectiveQuota.primary, 'primary', '主额度窗口')}
                        </div>
                      ) : (
                        <div className="muted text-xs">
                          {quotaResolution.stale
                            ? '最近一次刷新失败，尚未获取到可用的额度快照'
                            : '该引擎不提供额度窗口'}
                        </div>
                      )}

                      {capabilities !== null ? (
                        <div className="engine-consequence-list engine-chips v6-cap-chips" id={`engine-chips-${engine.adapterId}`}>
                          {/* 卡面只放短 chip：完整诚实句子与长风险说明在 title 与下方「详情」里。 */}
                          <span
                            className={`chip engine-consequence-item${isNoSuspend ? ' engine-consequence-item--warn-neutral' : ''}`}
                            data-chip="can-suspend"
                            title={chips!.canSuspend}
                          >
                            {isNoSuspend ? (
                              <AlertTriangle size={13} strokeWidth={1.7} aria-hidden="true" />
                            ) : null}
                            <span>{shortChips!.canSuspend}</span>
                          </span>
                          <span
                            className="chip engine-consequence-item"
                            data-chip="on-escape"
                            title={chips!.onEscape}
                          >
                            {shortChips!.onEscape}
                          </span>
                        </div>
                      ) : (
                        <div className="muted text-xs" data-chip="unknown">
                          能力信息未扫描：点「重新扫描本地环境」后显示后果说明。
                        </div>
                      )}

                      {!ready ? (
                        <div className="engine-recovery-row" role="status">
                          <span className="text-danger text-xs">{recoverySummary}</span>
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

                      <details className="engine-details">
                        <summary>详情</summary>
                        {effectiveQuota?.secondary || quotaResolution.stale ? (
                          <div className="engine-details__quota">
                            {effectiveQuota?.secondary
                              ? renderQuotaWindowRow(effectiveQuota.secondary, 'secondary', '次额度窗口')
                              : null}
                            {quotaResolution.stale && effectiveQuota?.primary ? (
                              <div className="muted text-xs" data-quota-stale="true">
                                最近一次刷新失败，当前显示 {formatRelativeTime(effectiveQuota.fetchedAt)} 的有效读数
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {isNoSuspend ? (
                          <div className="engine-nosuspend-note text-xs" data-nosuspend-warning={engine.adapterId}>
                            风险提示：该引擎无执行前裁决，无法在运行前挂起等你批准高危操作。
                          </div>
                        ) : null}
                        <dl className="engine-details__list">
                          <dt>版本</dt>
                          <dd className="mono">{engine.version ?? '未检测到'}</dd>
                          <dt>当前并发</dt>
                          <dd className="mono" data-engine-concurrency={engine.adapterId}>
                            当前并发 {activeRunCount} 个回合
                          </dd>
                          <dt>模型</dt>
                          <dd className="mono">
                            已探测 {engine.models.length} 个
                            {engine.defaultModel ? ` · 默认 ${engine.defaultModel}` : ''}
                          </dd>
                          <dt>推理强度</dt>
                          <dd className="mono">{engine.supportedEfforts.join(' / ')}</dd>
                          {engine.credentialSource ? (
                            <>
                              <dt>凭证来源</dt>
                              <dd className="mono" title={engine.credentialSource}>
                                {formatCredentialSource(engine.credentialSource)}
                              </dd>
                            </>
                          ) : null}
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
                          {engine.error ? (
                            <>
                              <dt>诊断信息</dt>
                              <dd className="mono text-danger">{engine.error}</dd>
                            </>
                          ) : null}
                          {capabilities !== null ? (
                            <>
                              <dt>Planner MCP</dt>
                              <dd>
                                {capabilities.mcpStreamableHttp || capabilities.mcpStdio
                                  ? '支持（Streamable HTTP / stdio）'
                                  : '不支持'}
                              </dd>
                              <dt>后果</dt>
                              <dd>
                                <div>{chips!.canSuspend}</div>
                                <div>{chips!.onEscape}</div>
                              </dd>
                              <dt>备注</dt>
                              <dd>
                                {engineConsequenceDetailLines(capabilityFacts!).map((line) => (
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

          <details className="v6-engines-readonly-details" aria-label="本地只读集成探测">
            <summary className="v6-engines-readonly-summary">
              本地集成探测（只读） · Cursor / Antigravity
            </summary>
            <div className="engine-list v6-engines-readonly-list">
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
          </details>
        </div>
      </div>
    </div>
  );
}
