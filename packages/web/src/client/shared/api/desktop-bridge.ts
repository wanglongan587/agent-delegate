export interface TauriDaemonConnection {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly token: string;
}

export type ExternalEditorId = 'agy' | 'cursor' | 'code';

export interface OpenExternalEditorOptions {
  readonly line?: number;
  readonly column?: number;
}

interface TauriInternalsLike {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  transformCallback?: (callback: (payload: unknown) => void, once?: boolean) => number;
  unregisterCallback?: (id: number) => void;
}

interface TauriWindowLike {
  readonly __TAURI_INTERNALS__?: TauriInternalsLike;
}

function getTauriInternals(): TauriInternalsLike | null {
  if (typeof globalThis.window === 'undefined') {
    return null;
  }
  const win = globalThis.window as unknown as TauriWindowLike;
  const internals = win.__TAURI_INTERNALS__;
  if (internals && typeof internals.invoke === 'function') {
    return internals;
  }
  return null;
}

export function isTauriDesktop(): boolean {
  return getTauriInternals() !== null;
}

export async function getTauriDaemonConnection(): Promise<TauriDaemonConnection | null> {
  const internals = getTauriInternals();
  if (internals?.invoke === undefined) {
    return null;
  }
  const raw = await internals.invoke('get_daemon_connection');
  if (
    typeof raw === 'object' &&
    raw !== null &&
    typeof (raw as Record<string, unknown>)['baseUrl'] === 'string' &&
    typeof (raw as Record<string, unknown>)['wsUrl'] === 'string' &&
    typeof (raw as Record<string, unknown>)['token'] === 'string'
  ) {
    const record = raw as Record<string, string>;
    const baseUrl = (record['baseUrl'] ?? '').trim().replace(/\/+$/, '');
    const wsUrl = (record['wsUrl'] ?? '').trim();
    const token = (record['token'] ?? '').trim();
    if (baseUrl.length === 0 || wsUrl.length === 0 || token.length === 0) {
      return null;
    }
    return {
      baseUrl,
      wsUrl,
      token,
    };
  }
  return null;
}

export async function listenDaemonReconnected(handler: () => void): Promise<() => void> {
  const internals = getTauriInternals();
  if (internals?.invoke === undefined || typeof internals.transformCallback !== 'function') {
    return () => {};
  }

  const callbackId = internals.transformCallback(() => {
    handler();
  });

  try {
    const eventId = await internals.invoke('plugin:event|listen', {
      event: 'daemon:reconnected',
      target: { kind: 'Any' },
      handler: callbackId,
    });
    return () => {
      internals.unregisterCallback?.(callbackId);
      if (typeof eventId === 'number') {
        void internals
          .invoke?.('plugin:event|unlisten', {
            event: 'daemon:reconnected',
            eventId,
          })
          .catch(() => {});
      }
    };
  } catch {
    internals.unregisterCallback?.(callbackId);
    return () => {};
  }
}

export async function pickLocalFolder(): Promise<string | null> {
  const internals = getTauriInternals();
  if (internals?.invoke === undefined) {
    return null;
  }
  const result = await internals.invoke('pick_local_folder');
  if (typeof result === 'string' && result.trim().length > 0) {
    return result;
  }
  return null;
}

export async function openExternalEditor(
  editor: ExternalEditorId,
  targetPath: string,
  options?: OpenExternalEditorOptions,
): Promise<void> {
  const internals = getTauriInternals();
  if (internals?.invoke === undefined) {
    throw new Error('外部编辑器唤起仅支持桌面客户端模式。');
  }
  await internals.invoke('open_external_editor', {
    editor,
    targetPath,
    ...(options?.line !== undefined ? { line: options.line } : {}),
    ...(options?.column !== undefined ? { column: options.column } : {}),
  });
}

export async function revealInFileExplorer(targetPath: string): Promise<void> {
  const internals = getTauriInternals();
  if (internals?.invoke === undefined) {
    throw new Error('在文件资源管理器中定位仅支持桌面客户端模式。');
  }
  await internals.invoke('reveal_in_file_explorer', { targetPath });
}
