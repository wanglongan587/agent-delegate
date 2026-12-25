import type {
  AdapterId,
  ModelProbeEngineEntry,
  QuotaSnapshot,
  QuotaWindow,
  ReadonlyEngineProbe,
} from '@agent-delegate/shared';
import { getEngineAvailability } from '@agent-delegate/shared';
import { AlertTriangle, Check, RefreshCw, ShieldCheck } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import {
  engineConsequenceChips,
  engineConsequenceDetailLines,
  engineConsequenceShortChips,
  engineDisplayName,
} from '../../lib/engine-consequences.js';
import {
  engineAvailabilityDetail,
  engineAvailabilityLabel,
} from '../../lib/engine-availability.js';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { useAppStore } from '../../stores/app-store.js';
import { Button, EngineBrandIcon } from '../ui/index.js';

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
      <div
        className="engine-quota__bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={`${windowLabel}已用 ${pct}%`}
        data-level={pct >= 90 ? 'critical' : 'normal'}
      >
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
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());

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

  const readyCount = probedEngines.filter((engine) => getEngineAvailability(engine).usable).length;
  const probedAt = driversModels?.probedAt ?? doctorReport?.scannedAt ?? null;

  return (
    <div className="full-view v6-settings-view">
      <div className="view-header v6-settings-view-header">
        <div className="v6-settings-head-row">
          <h2>本地引擎</h2>
          <div className="v6-settings-head-actions">
            <Button
              size="sm"
              variant="secondary"
              loading={quotaRefreshing}
              onClick={() => {
                void handleRefreshQuota();
              }}
            >
              <RefreshCw size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>刷新运行态</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              loading={doctorScanning || modelsLoading}
              onClick={() => {
                void handleScanAll();
              }}
            >
              <ShieldCheck size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>重新扫描本地环境</span>
            </Button>
          </div>
        </div>
        <p className="view-subtitle">
          用已装好并登录的 CLI 派活：只有「可接受新任务」的引擎会被激活；权限模型与边界能力因引擎而异。
        </p>
      </div>

      <section className="v6-set-section" aria-label="本地 CLI 引擎与模型探测">
        <div className="v6-set-section__head">
          <h3 className="v6-set-section__title">本地 CLI 引擎</h3>
          <span className="v6-set-section__hint" data-engines-overview="true">
            {probedEngines.length === 0
              ? '尚未探测'
              : `${readyCount} / ${probedEngines.length} 可接受新任务`}
            {probedAt !== null && probedAt.length > 0
              ? ` · 最近探测 ${formatRelativeTime(probedAt)}`
              : ''}
          </span>
        </div>

        <div className="v6-set-group">
          <div className="engine-list" role="list">
          {probedEngines.length === 0 ? (
            <div className="v6-set-row" role="listitem">
              <div className="v6-set-row__label">
                <span className="v6-set-row__title">还没有探测结果</span>
                <span className="v6-set-row__hint">
                  点右上角「重新扫描本地环境」后，这里会列出本机已安装的 CLI 引擎、登录状态与额度窗口。
                </span>
              </div>
              <div className="v6-set-row__control" />
            </div>
          ) : (
            probedEngines.map((engine) => {
              const availability = getEngineAvailability(engine);
              const ready = availability.usable;
              const models = engine.models ?? [];
              const variantCount = Object.keys(engine.modelVariants ?? {}).length;
              const ollamaCount = models.filter((m) => m.startsWith('ollama/')).length;
              const lmStudioCount = models.filter((m) => m.startsWith('lmstudio/')).length;
              const doctorAdapter = doctorReport?.adapters.find(
                (a) => a.adapterId === engine.adapterId,
              );
              const capabilities =
                doctorAdapter !== undefined ? doctorAdapter.capabilities : null;
              const capabilityFacts =
                capabilities !== null
                  ? {
                      interactiveApproval: capabilities.interactiveApproval,
                      adapterId: engine.adapterId,
                    }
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
                  : selectLatestValidQuota(engine.adapterId, engine.quota, null, null, false);
              const effectiveQuota = quotaResolution.quota;
              const recoverySummary =
                availability.reason === 'probe_error'
                  ? '本地引擎探测失败，请展开下方「详情」查看诊断信息或重新探测'
                  : engineAvailabilityDetail(engine);
              const activeRunCount = activeRunsByAdapter[engine.adapterId] ?? 0;
              const primaryUsedPercent =
                effectiveQuota?.primary != null ? clampPercent(effectiveQuota.primary.usedPercent) : null;
              const quotaContradiction =
                availability.reason === 'quota_blocked' &&
                primaryUsedPercent !== null &&
                primaryUsedPercent < 100;

              return (
                <article
                  key={engine.adapterId}
                  ref={(el) => {
                    if (el !== null) {
                      rowRefs.current.set(engine.adapterId, el);
                    } else {
                      rowRefs.current.delete(engine.adapterId);
                    }
                  }}
                  role="listitem"
                  data-engine-row={engine.adapterId}
                  data-engine-status={availability.reason}
                  className={`engine-row v6-engine-card${isHighlighted ? ' is-highlighted' : ''}${isNoSuspend ? ' v6-engine-card--no-suspend' : ''}`}
                >
                  <div className="v6-engine-card-top">
                    <div className="v6-engine-id">
                      <EngineBrandIcon adapterId={engine.adapterId} size={20} />
                      <div className="v6-engine-id__text">
                        <strong className="v6-engine-name">{displayName}</strong>
                        <div className="v6-engine-cap">
                          <span>{authLabel(engine.authStatus)}</span>
                          {activeRunCount > 0 ? (
                            <>
                              <span className="muted"> · </span>
                              <span>运行中 {activeRunCount} 个回合</span>
                            </>
                          ) : null}
                          {engine.version ? (
                            <>
                              <span className="muted"> · </span>
                              <span className="mono">{engine.version}</span>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <div className="v6-engine-card__actions">
                      <span
                        className={`v6-status-pill ${ready ? 'v6-status-pill--ok' : 'v6-status-pill--bad'}`}
                        data-engine-pill={availability.reason}
                      >
                        {ready ? (
                          <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                        ) : (
                          <AlertTriangle size={13} strokeWidth={1.9} aria-hidden="true" />
                        )}
                        <span>{ready ? '可接受新任务' : engineAvailabilityLabel(availability.reason)}</span>
                      </span>
                    </div>
                  </div>

                  <dl className="v6-engine-facts">
                    <div className="v6-engine-fact">
                      <dt>模型</dt>
                      <dd>
                        已探测 {engine.models.length} 个
                        {engine.defaultModel ? ` · 默认 ${engine.defaultModel}` : ''}
                      </dd>
                    </div>
                    <div className="v6-engine-fact">
                      <dt>推理强度</dt>
                      <dd>{engine.supportedEfforts.join(' / ')}</dd>
                    </div>
                    <div className="v6-engine-fact">
                      <dt>路径</dt>
                      <dd>{engine.executablePath ?? '未检测到可执行文件'}</dd>
                    </div>
                  </dl>

                  {effectiveQuota?.primary ? (
                    <div className="engine-quota-group">
                      {renderQuotaWindowRow(effectiveQuota.primary, 'primary', '主额度窗口')}
                      {quotaContradiction ? (
                        <p className="v6-quota-note" data-quota-contradiction="true">
                          读数显示已用 {primaryUsedPercent}%，与「额度耗尽」状态不一致：可能是订阅级限流或账号级限制，请以引擎返回的状态为准。
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <p className="v6-quota-note">
                      {quotaResolution.stale
                        ? '最近一次刷新失败，尚未获取到可用的额度快照'
                        : '该引擎不提供额度窗口'}
                    </p>
                  )}

                  {capabilities !== null ? (
                    <div
                      className="engine-consequence-list engine-chips v6-cap-chips"
                      id={`engine-chips-${engine.adapterId}`}
                    >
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
                    <p className="v6-quota-note" data-chip="unknown">
                      能力信息未扫描：点「重新扫描本地环境」后显示后果说明。
                    </p>
                  )}

                  {!ready ? (
                    <div className="engine-recovery-row" role="status">
                      <div className="engine-recovery-row__body">
                        <AlertTriangle size={14} strokeWidth={1.8} aria-hidden="true" />
                        <span>{recoverySummary}</span>
                      </div>
                      <div className="engine-recovery-row__actions">
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={doctorScanning || modelsLoading}
                          onClick={() => {
                            void handleScanAll();
                          }}
                        >
                          重新探测
                        </Button>
                      </div>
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
                          <div className="v6-quota-note" data-quota-stale="true">
                            最近一次刷新失败，当前显示 {formatRelativeTime(effectiveQuota.fetchedAt)} 的有效读数
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                    {isNoSuspend ? (
                      <div className="engine-nosuspend-note" data-nosuspend-warning={engine.adapterId}>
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
                </article>
              );
            })
          )}
          </div>
        </div>

        <p className="v6-set-note" data-engines-shared-note="true">
          能力标签因引擎而异：能否挂起等你裁决、越界（超出子任务允许路径）如何处理，以每行标签与「详情」里的后果说明为准。
        </p>
      </section>

      <details className="v6-engines-readonly-details" aria-label="本地只读集成探测">
        <summary className="v6-engines-readonly-summary">
          本地集成探测（只读） · Cursor / Antigravity
        </summary>
        <div className="v6-set-group">
          <div className="engine-list v6-engines-readonly-list" role="list">
          {readonlyIntegrations.map((ro) => (
            <div
              key={ro.source}
              role="listitem"
              data-integration-row={ro.source}
              className="engine-row engine-row--compact"
            >
              <div className="v6-integration-row__head">
                <span className="v6-integration-row__id">
                  <span
                    className={`status-dot ${ro.detected ? 'status-dot--ok' : 'status-dot--muted'}`}
                    aria-hidden="true"
                  />
                  <span>{ro.displayName}</span>
                  {ro.version ? <span className="mono v6-set-row__hint">{ro.version}</span> : null}
                  <span className="v6-set-row__hint">本地配置探测（只读）</span>
                </span>
                <span
                  className={`v6-status-pill ${ro.detected ? 'v6-status-pill--ok' : 'v6-status-pill--muted'}`}
                >
                  {ro.detected ? '已检测到' : '未检测到'}
                </span>
              </div>
              <div className="v6-integration-row__path">
                {ro.configPath
                  ? `${ro.configPath}（${ro.configExists ? '配置存在' : '未配置'}）`
                  : '配置路径：待扫描'}
              </div>
              {ro.dbPath ? (
                <div className="v6-integration-row__path">
                  {ro.dbPath}（{ro.dbExists ? '索引库就绪' : '未发现'}）
                </div>
              ) : null}
            </div>
          ))}
          </div>
        </div>
      </details>
    </div>
  );
}
