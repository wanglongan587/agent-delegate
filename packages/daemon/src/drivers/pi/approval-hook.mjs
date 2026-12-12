// agent-delegate Pi approval hook (v1). Loaded with `pi --mode rpc -ne -e <this file>`.
//
// Contract (see docs/design/PI-RPC-APPROVAL-DESIGN.md):
//  * NO imports, NO Pi SDK runtime dependency: this file is copied byte-for-byte (hash verified)
//    into a private location and handed to Pi as an extension.
//  * Every `tool_call` unconditionally waits for `ctx.ui.confirm` (the daemon decides policy).
//    Any deny/cancel/abort/exception/missing UI blocks the call (fail-closed).
//  * The envelope carries ONLY {v, toolCallId, toolName}. Tool input is taken by the daemon from
//    the same turn's `tool_execution_start.args`, never from this message.
const TITLE = 'agent-delegate:permission:v1';
const READY = 'agent-delegate:ready:v1';
const MAX_ENVELOPE_BYTES = 16384;
const DENIED = 'Permission denied or unavailable.';

export default function agentDelegateApprovalHook(pi) {
  // `tool_call` is registered FIRST, `session_start` (ready notify) LAST: when the daemon sees the
  // ready notification the gate is already installed.
  pi.on('tool_call', async (event, ctx) => {
    try {
      const message = JSON.stringify({
        v: 1,
        toolCallId: event && event.toolCallId,
        toolName: event && event.toolName,
      });
      if (typeof message !== 'string' || new TextEncoder().encode(message).length > MAX_ENVELOPE_BYTES) {
        return { block: true, reason: DENIED };
      }
      if (!ctx || ctx.hasUI !== true || !ctx.ui || typeof ctx.ui.confirm !== 'function') {
        return { block: true, reason: DENIED };
      }
      const approved = await ctx.ui.confirm(TITLE, message, { signal: ctx.signal });
      return approved === true ? undefined : { block: true, reason: DENIED };
    } catch {
      return { block: true, reason: DENIED };
    }
  });

  pi.on('session_start', async (_event, ctx) => {
    try {
      if (ctx && ctx.ui && typeof ctx.ui.notify === 'function') {
        ctx.ui.notify(READY, 'info');
      }
    } catch {
      // No ready notification => the daemon never sends the user prompt.
    }
  });
}
