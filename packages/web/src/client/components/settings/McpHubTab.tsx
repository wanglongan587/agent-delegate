import {
  ENV_VAR_NAME_REGEX,
  type AssetSyncRecord,
  type AssetTargetCliId,
  type CreateMcpAssetRequestInput,
  type McpAssetLifecycle,
  type McpAssetScope,
  type McpAssetServer,
  type McpAssetTransport,
  type McpHubServerRuntimeStatus,
  type PreviewMcpSyncRequest,
  type PreviewMcpSyncResponse,
  type UpdateMcpAssetRequest,
} from '@agent-delegate/shared';
import {
  ArrowDownToLine,
  Eye,
  KeyRound,
  Pencil,
  Plus,
  Server,
  Trash2,
  Upload,
} from 'lucide-react';
import { type FormEvent, type ReactElement, useMemo, useState } from 'react';
import { Badge, Button, Modal } from '../ui/index.js';
import { ASSET_CLI_COLUMNS } from './SkillsMatrixTab.js';

export interface McpHubTabProps {
  readonly servers: readonly McpAssetServer[];
  readonly statuses: readonly McpHubServerRuntimeStatus[];
  readonly syncRecords: readonly AssetSyncRecord[];
  readonly syncing: boolean;
  readonly mutating: boolean;
  readonly onCreateServer: (req: CreateMcpAssetRequestInput) => Promise<void>;
  readonly onUpdateServer: (id: string, patch: UpdateMcpAssetRequest) => Promise<void>;
  readonly onDeleteServer: (id: string) => Promise<void>;
  readonly onSyncServers: (opts: {
    readonly serverIds?: readonly string[];
    readonly targetClis: readonly AssetTargetCliId[];
    readonly forceOverwrite?: boolean;
  }) => Promise<void>;
  readonly onPreviewSync?: (opts: PreviewMcpSyncRequest) => Promise<PreviewMcpSyncResponse | undefined>;
  readonly onAbsorbMcp: (targetCli: AssetTargetCliId, serverId?: string) => Promise<void>;
}

const PLAINTEXT_SECRET_REGEX =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+(?!\{?env:|\$\{)[A-Za-z0-9._-]{12,})/i;

function runtimeStatusVariant(
  state: McpHubServerRuntimeStatus['state'],
): 'success' | 'info' | 'danger' | 'default' {
  switch (state) {
    case 'running':
      return 'success';
    case 'idle':
      return 'info';
    case 'error':
      return 'danger';
    case 'disabled':
      return 'default';
  }
}

function runtimeStatusLabel(state: McpHubServerRuntimeStatus['state']): string {
  switch (state) {
    case 'running':
      return '运行中';
    case 'idle':
      return '空闲待命';
    case 'error':
      return '异常';
    case 'disabled':
      return '已停用';
  }
}

export function McpHubTab({
  servers,
  statuses,
  syncRecords,
  syncing,
  mutating,
  onCreateServer,
  onUpdateServer,
  onDeleteServer,
  onSyncServers,
  onPreviewSync,
  onAbsorbMcp,
}: McpHubTabProps): ReactElement {
  const [modalOpen, setModalOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<McpAssetServer | null>(null);
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<McpAssetTransport>('stdio');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [url, setUrl] = useState('');
  const [envKeysText, setEnvKeysText] = useState('');
  const [bearerTokenEnvVar, setBearerTokenEnvVar] = useState('');
  const [lifecycle, setLifecycle] = useState<McpAssetLifecycle>('stateless');
  const [scope, setScope] = useState<McpAssetScope>('global');
  const [enabled, setEnabled] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [absorbTargetCli, setAbsorbTargetCli] = useState<AssetTargetCliId>('claude-code');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewResult, setPreviewResult] = useState<PreviewMcpSyncResponse | null>(null);
  const [previewPendingReq, setPreviewPendingReq] = useState<PreviewMcpSyncRequest | null>(null);

  const statusById = useMemo(() => {
    const map = new Map<string, McpHubServerRuntimeStatus>();
    for (const st of statuses) {
      map.set(st.serverId, st);
    }
    return map;
  }, [statuses]);

  const syncByServerAndCli = useMemo(() => {
    const map = new Map<string, AssetSyncRecord>();
    for (const rec of syncRecords) {
      if (rec.assetKind === 'mcp_server') {
        map.set(`${rec.assetId}:${rec.targetCli}`, rec);
      }
    }
    return map;
  }, [syncRecords]);

  const runningCount = useMemo(
    () => statuses.filter((s) => s.state === 'running').length,
    [statuses],
  );

  function openCreateModal(): void {
    setEditingServer(null);
    setName('');
    setTransport('stdio');
    setCommand('');
    setArgsText('');
    setUrl('');
    setEnvKeysText('');
    setBearerTokenEnvVar('');
    setLifecycle('stateless');
    setScope('global');
    setEnabled(true);
    setFormError(null);
    setModalOpen(true);
  }

  function openEditModal(server: McpAssetServer): void {
    setEditingServer(server);
    setName(server.name);
    setTransport(server.transport);
    setCommand(server.command ?? '');
    setArgsText(server.args.join(' '));
    setUrl(server.url ?? '');
    setEnvKeysText(server.envKeys.join(', '));
    setBearerTokenEnvVar(server.bearerTokenEnvVar ?? '');
    setLifecycle(server.lifecycle);
    setScope(server.scope);
    setEnabled(server.enabled);
    setFormError(null);
    setModalOpen(true);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFormError(null);

    const cleanName = name.trim();
    if (cleanName.length === 0) {
      setFormError('MCP 服务名称不能为空。');
      return;
    }

    const parsedEnvKeys = envKeysText
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    for (const key of parsedEnvKeys) {
      if (!ENV_VAR_NAME_REGEX.test(key)) {
        setFormError(
          `环境变量名 "${key}" 格式无效：仅保存环境变量名（如 DEMO_API_KEY），禁止填写明文密钥。`,
        );
        return;
      }
    }

    const cleanBearerEnv = bearerTokenEnvVar.trim();
    if (cleanBearerEnv.length > 0 && !ENV_VAR_NAME_REGEX.test(cleanBearerEnv)) {
      setFormError(
        `Bearer Token 变量名 "${cleanBearerEnv}" 格式无效：仅允许大写字母、数字与下划线（如 GITHUB_TOKEN）。`,
      );
      return;
    }

    const cleanCommand = command.trim();
    const parsedArgs = argsText
      .split(/\s+/)
      .map((a) => a.trim())
      .filter((a) => a.length > 0);
    const cleanUrl = url.trim();

    if (transport === 'stdio') {
      if (cleanCommand.length === 0) {
        setFormError('stdio 模式必须填写启动命令（command）。');
        return;
      }
      if (
        PLAINTEXT_SECRET_REGEX.test(cleanCommand) ||
        parsedArgs.some((a) => PLAINTEXT_SECRET_REGEX.test(a))
      ) {
        setFormError('检测到命令或参数中疑似包含明文密钥，请改用 envKeys 引用环境变量名。');
        return;
      }
    } else {
      if (cleanUrl.length === 0) {
        setFormError('streamable_http 模式必须填写服务 URL。');
        return;
      }
      if (PLAINTEXT_SECRET_REGEX.test(cleanUrl)) {
        setFormError('检测到 URL 中疑似包含明文密钥，请改用 bearerTokenEnvVar。');
        return;
      }
      try {
        const parsed = new URL(cleanUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          setFormError('URL 仅支持 http:// 或 https:// 协议。');
          return;
        }
      } catch {
        setFormError('请输入有效的 http/https URL。');
        return;
      }
    }

    try {
      if (editingServer === null) {
        await onCreateServer({
          name: cleanName,
          transport,
          command: transport === 'stdio' ? cleanCommand : null,
          args: transport === 'stdio' ? parsedArgs : [],
          url: transport === 'streamable_http' ? cleanUrl : null,
          envKeys: parsedEnvKeys,
          bearerTokenEnvVar:
            transport === 'streamable_http' && cleanBearerEnv.length > 0 ? cleanBearerEnv : null,
          lifecycle,
          scope,
          enabled,
        });
      } else {
        await onUpdateServer(editingServer.id, {
          name: cleanName,
          transport,
          command: transport === 'stdio' ? cleanCommand : null,
          args: transport === 'stdio' ? parsedArgs : [],
          url: transport === 'streamable_http' ? cleanUrl : null,
          envKeys: parsedEnvKeys,
          bearerTokenEnvVar:
            transport === 'streamable_http' && cleanBearerEnv.length > 0 ? cleanBearerEnv : null,
          lifecycle,
          scope,
          enabled,
        });
      }
      setModalOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存 MCP 服务失败。');
    }
  }

  const busy = syncing || mutating || previewLoading;

  async function handleOpenPreview(req: PreviewMcpSyncRequest): Promise<void> {
    if (!onPreviewSync) {
      return;
    }
    setPreviewLoading(true);
    try {
      const res = await onPreviewSync(req);
      if (res !== undefined) {
        setPreviewResult(res);
        setPreviewPendingReq(req);
      }
    } finally {
      setPreviewLoading(false);
    }
  }

  return (
    <div className="studio-content">
      <section className="studio-section">
        <div className="studio-section-head">
          <div>
            <h3>Delegate MCP Hub 与 AST 跨端配置同步 ({servers.length})</h3>
            <div className="secondary text-base" style={{ marginTop: '2px' }}>
              无状态服务共享单例进程（空闲 10 分钟回收），session_scoped 按工作树隔离；通过 jsonc-parser / toml-patch 无损保留原文件注释
            </div>
          </div>
          <div className="row-wrap">
            <Badge variant="info" className="mono">
              Hub 活跃 {runningCount} · /api/mcp/hub
            </Badge>
            {onPreviewSync ? (
              <Button
                size="sm"
                loading={previewLoading}
                disabled={busy || servers.length === 0}
                onClick={() => {
                  void handleOpenPreview({
                    targetClis: ASSET_CLI_COLUMNS.map((c) => c.id),
                  });
                }}
              >
                <Eye size={14} strokeWidth={1.5} />
                <span>预览同步</span>
              </Button>
            ) : null}
            <Button
              size="sm"
              loading={syncing}
              disabled={busy || servers.length === 0}
              onClick={() => {
                void onSyncServers({
                  targetClis: ASSET_CLI_COLUMNS.map((c) => c.id),
                });
              }}
            >
              <Upload size={14} strokeWidth={1.5} />
              <span>AST 同步至 6 端</span>
            </Button>
            <Button size="sm" variant="primary" onClick={openCreateModal}>
              <Plus size={14} strokeWidth={1.5} />
              <span>新增 MCP 服务</span>
            </Button>
          </div>
        </div>

        <div className="status-banner">
          <div className="row-sm min-w-0">
            <KeyRound size={14} strokeWidth={1.5} className="text-accent shrink-0" />
            <span className="text-base">仅保存环境变量名，绝不落盘明文密钥</span>
          </div>
          <div className="row-xs">
            <select
              aria-label="选择吸纳来源工具"
              className="select select-compact"
              value={absorbTargetCli}
              onChange={(e) => setAbsorbTargetCli(e.target.value as AssetTargetCliId)}
              disabled={busy}
            >
              {ASSET_CLI_COLUMNS.map((col) => (
                <option key={col.id} value={col.id}>
                  {col.label}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                void onAbsorbMcp(absorbTargetCli);
              }}
            >
              <ArrowDownToLine size={14} strokeWidth={1.5} />
              <span>从外部配置吸纳</span>
            </Button>
          </div>
        </div>

        <div className="matrix-table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>服务名称与命令 / URL</th>
                <th>传输与生命周期</th>
                <th>环境变量名（零明文）</th>
                <th>Hub 运行态</th>
                <th>6 端 AST 状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {servers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="muted text-base">
                    尚未注册 MCP 服务，点击「新增 MCP 服务」或「从外部配置吸纳」。
                  </td>
                </tr>
              ) : (
                servers.map((srv) => {
                  const st = statusById.get(srv.id);
                  const runtimeState: McpHubServerRuntimeStatus['state'] =
                    st?.state ?? (srv.enabled ? 'idle' : 'disabled');
                  const isDeleting = confirmDeleteId === srv.id;

                  return (
                    <tr key={srv.id}>
                      <td>
                        <div className="stack-xs min-w-0">
                          <div className="row-xs">
                            <Server size={14} strokeWidth={1.5} className="text-muted shrink-0" />
                            <strong className="mono text-xs">{srv.name}</strong>
                            {!srv.enabled ? <Badge>已停用</Badge> : null}
                          </div>
                          <span className="muted mono text-xs matrix-desc">
                            {srv.transport === 'stdio'
                              ? `${srv.command ?? ''} ${srv.args.join(' ')}`.trim()
                              : (srv.url ?? '')}
                          </span>
                        </div>
                      </td>
                      <td>
                        <div className="stack-xs">
                          <span className="mono text-xs">{srv.transport}</span>
                          <span className="muted mono text-xs">
                            {srv.lifecycle === 'session_scoped' ? 'session_scoped' : 'stateless'} ·{' '}
                            {srv.scope}
                          </span>
                        </div>
                      </td>
                      <td>
                        <div className="row-wrap">
                          {srv.envKeys.map((k) => (
                            <span key={k} className="env-key-chip mono">
                              {k}
                            </span>
                          ))}
                          {srv.bearerTokenEnvVar ? (
                            <span className="env-key-chip mono">
                              Bearer:{srv.bearerTokenEnvVar}
                            </span>
                          ) : null}
                          {srv.envKeys.length === 0 && !srv.bearerTokenEnvVar ? (
                            <span className="muted text-xs">无需环境变量</span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <div className="stack-xs">
                          <Badge variant={runtimeStatusVariant(runtimeState)}>
                            {runtimeStatusLabel(runtimeState)}
                            {st && st.activeInstances > 0 ? ` (${st.activeInstances})` : ''}
                          </Badge>
                          {st?.lastError ? (
                            <span className="text-danger text-xs" title={st.lastError}>
                              {st.lastError}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <div className="row-wrap">
                          {ASSET_CLI_COLUMNS.map((col) => {
                            const rec = syncByServerAndCli.get(`${srv.id}:${col.id}`);
                            const status = rec?.status ?? 'unlinked';
                            return (
                              <button
                                key={col.id}
                                type="button"
                                className={`matrix-pill matrix-pill--${status}`}
                                title={`${col.label}: ${status}${rec?.targetPath ? ` (${rec.targetPath})` : ''} · 点击同步`}
                                disabled={busy}
                                onClick={() => {
                                  void onSyncServers({
                                    serverIds: [srv.id],
                                    targetClis: [col.id],
                                  });
                                }}
                              >
                                <span>{col.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </td>
                      <td>
                        <div className="row-xs">
                          {onPreviewSync ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              aria-label={`预览 ${srv.name}`}
                              onClick={() => {
                                void handleOpenPreview({
                                  serverIds: [srv.id],
                                  targetClis: ASSET_CLI_COLUMNS.map((c) => c.id),
                                });
                              }}
                            >
                              <Eye size={14} strokeWidth={1.5} />
                              <span>预览</span>
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            aria-label={`同步 ${srv.name}`}
                            onClick={() => {
                              void onSyncServers({
                                serverIds: [srv.id],
                                targetClis: ASSET_CLI_COLUMNS.map((c) => c.id),
                              });
                            }}
                          >
                            <Upload size={14} strokeWidth={1.5} />
                            <span>同步</span>
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            aria-label={`编辑 ${srv.name}`}
                            onClick={() => openEditModal(srv)}
                          >
                            <Pencil size={14} strokeWidth={1.5} />
                            <span>编辑</span>
                          </Button>
                          {isDeleting ? (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                取消
                              </Button>
                              <Button
                                size="sm"
                                variant="danger"
                                disabled={busy}
                                onClick={() => {
                                  void onDeleteServer(srv.id).then(() => {
                                    setConfirmDeleteId(null);
                                  });
                                }}
                              >
                                确认删除
                              </Button>
                            </>
                          ) : (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              aria-label={`删除 ${srv.name}`}
                              onClick={() => setConfirmDeleteId(srv.id)}
                            >
                              <Trash2 size={14} strokeWidth={1.5} />
                              <span>删除</span>
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <Modal
        open={modalOpen}
        onClose={() => {
          if (!mutating) {
            setModalOpen(false);
          }
        }}
        title={editingServer === null ? '新增 MCP 服务' : `编辑 MCP 服务 · ${editingServer.name}`}
        subtitle="仅保存环境变量名，绝不落盘明文密钥"
        maxWidth={620}
      >
        <form
          id="mcp-asset-form"
          className="stack-md"
          onSubmit={(e) => {
            void handleSubmit(e);
          }}
        >
          {formError !== null ? (
            <div role="alert" className="form-error">
              {formError}
            </div>
          ) : null}

          <div className="form-grid">
            <div className="field">
              <label htmlFor="mcp-name-input">服务名称</label>
              <input
                id="mcp-name-input"
                className="input mono"
                placeholder="例如：github_docs"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="mcp-transport-select">传输协议</label>
              <select
                id="mcp-transport-select"
                className="select"
                value={transport}
                onChange={(e) => setTransport(e.target.value as McpAssetTransport)}
              >
                <option value="stdio">stdio（本地子进程）</option>
                <option value="streamable_http">streamable_http（远程 HTTP）</option>
              </select>
            </div>
          </div>

          {transport === 'stdio' ? (
            <div className="form-grid">
              <div className="field">
                <label htmlFor="mcp-command-input">启动命令 (command)</label>
                <input
                  id="mcp-command-input"
                  className="input mono"
                  placeholder="npx"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="mcp-args-input">参数列表 (空格分隔)</label>
                <input
                  id="mcp-args-input"
                  className="input mono"
                  placeholder="-y @modelcontextprotocol/server-github"
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                />
              </div>
            </div>
          ) : (
            <div className="form-grid">
              <div className="field">
                <label htmlFor="mcp-url-input">服务 URL (http/https)</label>
                <input
                  id="mcp-url-input"
                  className="input mono"
                  placeholder="https://mcp.example.com/sse"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="mcp-bearer-env-input">Bearer Token 环境变量名</label>
                <input
                  id="mcp-bearer-env-input"
                  className="input mono"
                  placeholder="DEMO_BEARER_TOKEN"
                  value={bearerTokenEnvVar}
                  onChange={(e) => setBearerTokenEnvVar(e.target.value)}
                />
              </div>
            </div>
          )}

          <div className="field">
            <label htmlFor="mcp-env-keys-input">注入环境变量名 (envKeys，逗号分隔，仅填变量名)</label>
            <input
              id="mcp-env-keys-input"
              className="input mono"
              placeholder="GITHUB_TOKEN, DEMO_API_KEY"
              value={envKeysText}
              onChange={(e) => setEnvKeysText(e.target.value)}
            />
            <span className="form-hint">仅保存环境变量名，绝不落盘明文密钥；运行时从系统环境变量按名解析。</span>
          </div>

          <div className="form-grid">
            <div className="field">
              <label htmlFor="mcp-lifecycle-select">进程隔离生命周期</label>
              <select
                id="mcp-lifecycle-select"
                className="select"
                value={lifecycle}
                onChange={(e) => setLifecycle(e.target.value as McpAssetLifecycle)}
              >
                <option value="stateless">stateless（单例复用池）</option>
                <option value="session_scoped">session_scoped（按会话/工作树隔离）</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="mcp-scope-select">作用域</label>
              <select
                id="mcp-scope-select"
                className="select"
                value={scope}
                onChange={(e) => setScope(e.target.value as McpAssetScope)}
              >
                <option value="global">全局 (global)</option>
                <option value="workspace">工作空间 (workspace)</option>
              </select>
            </div>
          </div>

          <label className="checkbox-label">
            <input
              type="checkbox"
              className="matrix-check"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>启用该 MCP 服务（允许 Hub 与业务场景挂载）</span>
          </label>

          <div className="row-end">
            <Button size="sm" variant="ghost" disabled={mutating} onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button type="submit" size="sm" variant="primary" loading={mutating}>
              {editingServer === null ? '创建 MCP 服务' : '保存修改'}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={previewResult !== null}
        onClose={() => {
          if (!syncing) {
            setPreviewResult(null);
            setPreviewPendingReq(null);
          }
        }}
        title="MCP AST 同步变更预览（只读演练）"
        subtitle="不修改磁盘配置，确认变更后再执行同步"
        maxWidth={860}
      >
        {previewResult !== null ? (
          <div className="stack-md">
            <div className="status-banner">
              <div className="row-wrap">
                <Badge variant={previewResult.hasAnyChanges ? 'info' : 'default'}>
                  {previewResult.hasAnyChanges ? '检测到待写入变更' : '目标配置已与中央一致'}
                </Badge>
                {previewResult.hasAnyConflicts ? (
                  <Badge variant="warning">存在外部漂移冲突</Badge>
                ) : null}
              </div>
              <span className="muted text-xs">覆盖 {previewResult.targets.length} 个目标工具</span>
            </div>

            <div className="stack-sm scroller" style={{ maxHeight: '420px' }}>
              {previewResult.targets.map((target) => {
                const colLabel =
                  ASSET_CLI_COLUMNS.find((c) => c.id === target.targetCli)?.label ??
                  target.targetCli;
                return (
                  <div key={target.targetCli} className="surface-card stack-xs">
                    <div className="row-between-wrap">
                      <div className="row-xs">
                        <strong>{colLabel}</strong>
                        <Badge className="mono">{target.configFormat}</Badge>
                        {target.hasConflict ? (
                          <Badge variant="warning">冲突</Badge>
                        ) : target.hasChanges ? (
                          <Badge variant="info">待更新</Badge>
                        ) : (
                          <Badge variant="success">无变更</Badge>
                        )}
                      </div>
                      <span className="muted mono text-xs">{target.targetPath}</span>
                    </div>

                    <div className="row-wrap text-xs">
                      {target.addedServers.length > 0 ? (
                        <Badge variant="success">新增: {target.addedServers.join(', ')}</Badge>
                      ) : null}
                      {target.updatedServers.length > 0 ? (
                        <Badge variant="info">更新: {target.updatedServers.join(', ')}</Badge>
                      ) : null}
                      {target.removedServers.length > 0 ? (
                        <Badge variant="warning">移除: {target.removedServers.join(', ')}</Badge>
                      ) : null}
                      {target.unchangedServers.length > 0 ? (
                        <Badge>未变: {target.unchangedServers.join(', ')}</Badge>
                      ) : null}
                    </div>

                    <pre className="code-block conflict-code">
                      {target.afterContent || '(空配置)'}
                    </pre>
                  </div>
                );
              })}
            </div>

            <div className="row-end">
              <Button
                size="sm"
                variant="ghost"
                disabled={syncing}
                onClick={() => {
                  setPreviewResult(null);
                  setPreviewPendingReq(null);
                }}
              >
                关闭
              </Button>
              {previewPendingReq !== null ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={syncing}
                  onClick={() => {
                    const req = previewPendingReq;
                    setPreviewResult(null);
                    setPreviewPendingReq(null);
                    void onSyncServers({
                      ...(req.serverIds ? { serverIds: [...req.serverIds] } : {}),
                      targetClis: [...req.targetClis],
                      ...(req.forceOverwrite !== undefined
                        ? { forceOverwrite: req.forceOverwrite }
                        : {}),
                    });
                  }}
                >
                  <Upload size={14} strokeWidth={1.5} />
                  <span>确认应用同步</span>
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
