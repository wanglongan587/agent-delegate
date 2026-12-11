import type { ModelProbeEngineEntry, ReadonlyEngineProbe } from '@agent-delegate/shared';
import { getEngineAvailability } from '@agent-delegate/shared';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';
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
  const wsStatus = useAppStore((s) => s.wsStatus);

  const refreshDoctor = useAppStore((s) => s.refreshDoctor);
  const loadDriversModels = useAppStore((s) => s.loadDriversModels);
  const refreshRuntimeStatus = useAppStore((s) => s.refreshRuntimeStatus);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const [quotaRefreshing, setQuotaRefreshing] = useState(false);

  useEffect(() => {
    if (driversModels === null && authStatus === 'authenticated') {
      void loadDriversModels(false).catch(() => {});
    }
  }, [driversModels, authStatus, loadDriversModels]);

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

  const activeRuns = runtimeStatus?.activeRuns ?? 0;
  const globalMaxParallel = runtimeStatus?.globalMaxParallel ?? 0;
  const codexQuota =
    driversModels?.engines.find((e) => e.adapterId === 'codex')?.quota ??
    runtimeStatus?.codexQuota ??
    null;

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
            复用本机已有订阅（BYOS/BYOK），探测本地 CLI 引擎状态、可用模型与推理强度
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
          <section className="studio-section">
            <div className="studio-section-head">
              <h3>运行态总览</h3>
              <span className="muted mono text-xs">
                WebSocket: {wsStatus} · 并发 {activeRuns} / {globalMaxParallel} · 轮次{' '}
                {runtimeStatus?.usage.turns ?? 0} · Token {runtimeStatus?.usage.totalTokens ?? 0}
              </span>
            </div>
            {doctorReport !== null ? (
              <div className="row-wrap text-xs secondary mono">
                <span>
                  Host: {doctorReport.host.platform}/{doctorReport.host.arch} (Node{' '}
                  {doctorReport.host.nodeVersion})
                </span>
                <span className="meta-dot">
                  Git: {doctorReport.git.installed ? (doctorReport.git.version ?? '可用') : '未安装'}
                </span>
                <span className="meta-dot">
                  SQLite WAL: {doctorReport.sqliteWal ? '已启用' : '未启用'}
                </span>
                {codexQuota?.primary ? (
                  <span className="meta-dot">
                    Codex 5h 窗口已用: {Math.round(codexQuota.primary.usedPercent)}%
                  </span>
                ) : null}
                {codexQuota?.secondary ? (
                  <span className="meta-dot">
                    Codex 周窗口已用: {Math.round(codexQuota.secondary.usedPercent)}%
                  </span>
                ) : null}
              </div>
            ) : null}
          </section>

          <section className="studio-section">
            <div className="studio-section-head">
              <h3>本地 CLI 引擎与模型探测</h3>
              <span className="muted mono text-xs">
                Claude Code · Codex · OpenCode · Pi
              </span>
            </div>

            <div className="runtime-layout">
              <div className="runtime-primary-grid">
                {probedEngines.length === 0 ? (
                  <div className="runtime-cell">
                    <span className="muted text-base">
                      尚未获取环境体检报告，请点击上方「重新扫描本地环境」。
                    </span>
                  </div>
                ) : (
                  probedEngines.map((engine) => {
                    const availability = getEngineAvailability(engine);
                    const ready = availability.usable;
                    const variantCount = Object.keys(engine.modelVariants).length;
                    const ollamaCount = engine.models.filter((m) => m.startsWith('ollama/')).length;
                    const lmStudioCount = engine.models.filter((m) =>
                      m.startsWith('lmstudio/'),
                    ).length;
                    const doctorAdapter = doctorReport?.adapters.find(
                      (a) => a.adapterId === engine.adapterId,
                    );
                    const capabilities =
                      doctorAdapter !== undefined ? doctorAdapter.capabilities : null;
                    const chips = capabilities !== null ? engineConsequenceChips(capabilities) : null;

                    return (
                      <div key={engine.adapterId} className="runtime-cell">
                        <div className="flex-between">
                          <strong style={{ fontSize: '15px' }}>{engine.displayName}</strong>
                          <span className="row-xs mono text-xs secondary">
                            <span
                              className={`status-dot ${ready ? 'status-dot--ok' : engine.installed ? 'status-dot--warn' : 'status-dot--err'}`}
                            />
                            <span>
                              {engine.version ?? (engine.installed ? '已安装' : '未安装')}
                            </span>
                          </span>
                        </div>

                        <div className="secondary text-base">
                          {ready ? '可接受新任务' : engineAvailabilityLabel(availability.reason)}
                          {' · '}
                          {authLabel(engine.authStatus)}
                          {engine.credentialSource ? ` (${engine.credentialSource})` : ''}
                        </div>

                        {engine.quota?.primary ? (
                          <div className="engine-quota" data-quota="primary">
                            <div className="engine-quota__bar">
                              <i style={{ width: `${Math.round(engine.quota.primary.usedPercent)}%` }} />
                            </div>
                            <div className="engine-quota__label">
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

                        {/* M3 C6-A：两条后果 chip（按事实；未扫描到能力时不画，不猜） */}
                        {capabilities !== null ? (
                          <div className="engine-chips" id={`engine-chips-${engine.adapterId}`}>
                            <span className="chip chip--wrap" data-chip="can-suspend">
                              {chips!.canSuspend}
                            </span>
                            <span className="chip chip--wrap" data-chip="on-escape">
                              {chips!.onEscape}
                            </span>
                          </div>
                        ) : (
                          <div className="muted text-xs" data-chip="unknown">
                            能力信息未扫描：点「重新扫描本地环境」后显示后果说明。
                          </div>
                        )}

                        {!ready ? (
                          <div className="text-danger text-xs" role="status">
                            {engineAvailabilityDetail(engine)}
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

              <div className="runtime-secondary-col">
                {readonlyIntegrations.map((ro) => (
                  <div key={ro.source} className="runtime-secondary-item">
                    <div className="flex-between">
                      <strong style={{ fontSize: '15px' }}>{ro.displayName}</strong>
                      <span className="row-xs mono text-xs muted">
                        <span
                          className={`status-dot ${ro.detected ? 'status-dot--ok' : 'status-dot--muted'}`}
                        />
                        <span>{ro.version ?? (ro.detected ? '已检测到' : '未检测到')}</span>
                      </span>
                    </div>
                    <div className="secondary text-xs">
                      本地配置探测（只读）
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
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
