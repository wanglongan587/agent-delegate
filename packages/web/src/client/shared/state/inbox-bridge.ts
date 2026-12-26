import type { PermissionDecision } from '@agent-delegate/contracts';
import { create } from 'zustand';
import { ApiClientError } from '../api/api-client.js';
import {
  type BriefFact,
  EMPTY_INBOX_MODEL,
  type InboxCard,
  type InboxModel,
} from '../lib/inbox-types.js';
import { useAppStore } from './app-store.js';

export interface PermissionLifecycleEntry {
  readonly status: 'pending_submit' | 'resolved' | 'expired';
  readonly decision?: PermissionDecision;
  readonly message?: string;
}

export interface StreamCardTarget {
  readonly cardId: string;
  readonly requestId: string | null;
  readonly channelId: string;
  readonly nonce: number;
}

export function isExpiredOrStaleError(err: unknown): boolean {
  if (err instanceof ApiClientError) {
    if (err.status === 404 || err.status === 409 || err.status === 410) {
      return true;
    }
    const code = err.code?.toUpperCase() ?? '';
    if (
      code.includes('EXPIRED') ||
      code.includes('ALREADY_RESOLVED') ||
      code.includes('NOT_FOUND') ||
      code.includes('STALE')
    ) {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('expired') ||
    msg.includes('already resolved') ||
    msg.includes('not found') ||
    msg.includes('已过期') ||
    msg.includes('已处理') ||
    msg.includes('失效')
  );
}

interface InboxBridgeHandlers {
  refresh(): Promise<void>;
  openTodoDrawer(focusCardId?: string | null): void;
  focusStreamCard(
    target: {
      readonly cardId: string;
      readonly requestId: string | null;
      readonly channelId: string;
    } | null,
  ): void;
  resolvePermission(requestId: string, decision: PermissionDecision): Promise<void>;
  onPlanDeliveryResolved(
    planId: string,
    kind: 'merge' | 'drop',
    outcomeSummary: string,
    preMatchedCard?: InboxCard,
  ): void;
}

let registeredHandlers: InboxBridgeHandlers | null = null;
let fallbackNonce = 1;

export function registerInboxBridgeHandlers(handlers: InboxBridgeHandlers | null): void {
  registeredHandlers = handlers;
}

interface InboxBridgeState {
  readonly model: InboxModel;
  readonly brief: BriefFact | null;
  readonly targetStreamCard: StreamCardTarget | null;
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
}

export const useInboxBridgeStore = create<InboxBridgeState>()(() => ({
  model: EMPTY_INBOX_MODEL,
  brief: null,
  targetStreamCard: null,
  permissionLifecycleById: {},
}));

export function syncInboxBridgeSnapshot(snapshot: Partial<InboxBridgeState>): void {
  useInboxBridgeStore.setState(snapshot);
}

export function requestInboxRefresh(): Promise<void> {
  if (registeredHandlers !== null) {
    return registeredHandlers.refresh();
  }
  return Promise.resolve();
}

export function openInboxTodoDrawer(focusCardId?: string | null): void {
  registeredHandlers?.openTodoDrawer(focusCardId);
}

export function focusInboxStreamCard(
  target: {
    readonly cardId: string;
    readonly requestId: string | null;
    readonly channelId: string;
  } | null,
): void {
  if (registeredHandlers !== null) {
    registeredHandlers.focusStreamCard(target);
    return;
  }
  useInboxBridgeStore.setState({
    targetStreamCard: target === null ? null : { ...target, nonce: fallbackNonce++ },
  });
}

export async function resolveInboxPermissionViaBridge(
  requestId: string,
  decision: PermissionDecision,
): Promise<void> {
  if (registeredHandlers !== null) {
    await registeredHandlers.resolvePermission(requestId, decision);
    return;
  }
  useInboxBridgeStore.setState((s) => ({
    permissionLifecycleById: {
      ...s.permissionLifecycleById,
      [requestId]: { status: 'pending_submit', decision },
    },
  }));
  try {
    await useAppStore.getState().resolvePermission(requestId, decision);
    useInboxBridgeStore.setState((s) => ({
      permissionLifecycleById: {
        ...s.permissionLifecycleById,
        [requestId]: { status: 'resolved', decision },
      },
    }));
  } catch (err) {
    if (isExpiredOrStaleError(err)) {
      useInboxBridgeStore.setState((s) => ({
        permissionLifecycleById: {
          ...s.permissionLifecycleById,
          [requestId]: { status: 'expired' },
        },
      }));
    } else {
      useInboxBridgeStore.setState((s) => {
        const next = { ...s.permissionLifecycleById };
        delete next[requestId];
        return { permissionLifecycleById: next };
      });
    }
    throw err;
  }
}

export function notifyInboxPlanDeliveryResolved(
  planId: string,
  kind: 'merge' | 'drop',
  outcomeSummary: string,
  preMatchedCard?: InboxCard,
): void {
  if (registeredHandlers !== null) {
    registeredHandlers.onPlanDeliveryResolved(planId, kind, outcomeSummary, preMatchedCard);
    return;
  }
  void requestInboxRefresh().catch(() => {});
}
