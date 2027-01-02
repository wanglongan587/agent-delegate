import { randomUUID } from 'node:crypto';
import type { MemoryExtractor } from '../../ports/automatic-memory.js';
import type { DriverRunService } from '../runs/driver-run-service.js';

export function isolatedMemoryExtractor(
  runs: Pick<DriverRunService, 'create' | 'abort' | 'waitForRun' | 'disposeSession'>,
  removeOverlay: (sessionId: string) => Promise<boolean>,
): MemoryExtractor {
  return async (source, prompt, signal, authorize) => {
    if (
      signal.aborted ||
      !authorize() ||
      (source.adapterId !== 'pi' && source.adapterId !== 'claude-code')
    )
      return null;
    const sessionId = 'memory_' + randomUUID();
    let runId: string | undefined;
    const abort = () => {
      if (runId) void runs.abort(runId).catch(() => undefined);
    };
    try {
      const created = await runs.create(
        {
          adapterId: source.adapterId,
          model: source.model,
          sessionId,
          prompt,
          disableAllTools: true,
          workspaceBound: false,
          readOnly: true,
          timeoutMs: 60_000,
        },
        {
          suppressBusEvents: true,
          mcpSessionRole: 'group_member',
          allowedMcpTools: [],
          isolatedExtraction: true,
          authorizeExtraction: authorize,
        },
      );
      runId = created.runId;
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const result = await runs.waitForRun(runId);
      return result.status === 'completed' && !signal.aborted ? result.text : null;
    } finally {
      signal.removeEventListener('abort', abort);
      try {
        await runs.disposeSession(sessionId);
      } finally {
        await removeOverlay(sessionId);
      }
    }
  };
}
