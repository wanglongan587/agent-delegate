import {
  type CanonicalAgentEvent,
  ToolCallFullOutputResponseSchema,
  type TurnTimelineItem,
} from '@agent-delegate/contracts';
import type { DriverRunService } from '../../application/runs/index.js';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';
import type { EventsLogRepositoryPort as EventsLogRepository } from '../../ports/repositories.js';
import type { ProcessRunsRepositoryPort as ProcessRunsRepository } from '../../ports/repositories.js';
import { redactSecrets } from '../../domain/security/log-redaction.js';
import { extractToolTargets } from '../../domain/tools/tool-categorizer.js';
import { processLiveSecrets } from '../../ports/live-secret-registry.js';
import {
  normalizeToolOutputForPreview,
  sliceUtf8HeadFromBuffer,
  sliceUtf8HeadSafe,
  sliceUtf8TailFromBuffer,
  sliceUtf8TailSafe,
  TRUNCATED_OUTPUT_MARKER,
} from '../../application/plans/tool-output-normalizer.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRouteHandler } from './types.js';

interface RunToolOutputDeps {
  readonly runs: {
    readonly getEventsForRun?: DriverRunService['getEventsForRun'];
  };
  readonly eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>;
  readonly messagesRepo?: Pick<MessagesRepository, 'findById'>;
  readonly processRunsRepo?: Pick<ProcessRunsRepository, 'findById'>;
  readonly secretSource?: () => readonly (string | undefined)[];
}

const MAX_IN_MEMORY_RUN_EVENTS = 5_000;
const EVENTS_LOG_MAX_PAYLOAD_BYTES = 1_048_576;
const FULL_OUTPUT_MAX_BYTES = 512 * 1024;
const OVERLAP_SAMPLE_BYTES = 4 * 1024;
const HEAD_FINAL_BASE_BYTES = 384 * 1024;
const TAIL_FINAL_BYTES = 128 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function apply512KiBOverlapRedaction(
  rawOutput: string,
  secrets: readonly (string | undefined)[],
): string {
  const marker = TRUNCATED_OUTPUT_MARKER;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const headFinalMax = HEAD_FINAL_BASE_BYTES - markerBytes;
  const headSampleMax = headFinalMax + OVERLAP_SAMPLE_BYTES;
  const tailSampleMax = TAIL_FINAL_BYTES + OVERLAP_SAMPLE_BYTES;
  const redactedTag = '[REDACTED]';

  const rawBuf = Buffer.from(rawOutput, 'utf8');
  const rawHeadBase = sliceUtf8HeadFromBuffer(rawBuf, headFinalMax);
  const headSample = sliceUtf8HeadFromBuffer(rawBuf, headSampleMax);
  const rawTailBase = sliceUtf8TailFromBuffer(rawBuf, TAIL_FINAL_BYTES);
  const tailSample = sliceUtf8TailFromBuffer(rawBuf, tailSampleMax);

  const redactedHeadBase = redactSecrets(rawHeadBase, {
    secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });
  const redactedHeadSample = redactSecrets(headSample, {
    secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });

  const minHeadLen = Math.min(redactedHeadBase.length, redactedHeadSample.length);
  let lcp = 0;
  while (
    lcp < minHeadLen &&
    redactedHeadBase.charCodeAt(lcp) === redactedHeadSample.charCodeAt(lcp)
  ) {
    lcp += 1;
  }

  let candidateHead: string;
  let headCutTagStart: number | null = null;
  if (lcp === redactedHeadBase.length) {
    candidateHead = redactedHeadBase;
  } else {
    let resolved = false;
    for (let k = 0; k < redactedTag.length; k += 1) {
      if (lcp >= k && redactedHeadSample.startsWith(redactedTag, lcp - k)) {
        headCutTagStart = lcp - k;
        candidateHead = redactedHeadSample.slice(0, headCutTagStart + redactedTag.length);
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      for (let k = 0; k < redactedTag.length; k += 1) {
        if (lcp >= k && redactedHeadBase.startsWith(redactedTag, lcp - k)) {
          headCutTagStart = lcp - k;
          candidateHead = redactedHeadBase.slice(0, headCutTagStart + redactedTag.length);
          resolved = true;
          break;
        }
      }
    }
    if (!resolved) {
      candidateHead = redactedHeadBase.slice(0, lcp);
    }
  }
  if (
    headCutTagStart !== null &&
    Buffer.byteLength(candidateHead!, 'utf8') > headFinalMax
  ) {
    candidateHead = candidateHead!.slice(0, headCutTagStart);
  }
  const finalHead = sliceUtf8HeadSafe(candidateHead!, headFinalMax);

  const redactedTailBase = redactSecrets(rawTailBase, {
    secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });
  const redactedTailSample = redactSecrets(tailSample, {
    secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });

  const minTailLen = Math.min(redactedTailBase.length, redactedTailSample.length);
  let lcs = 0;
  while (
    lcs < minTailLen &&
    redactedTailBase.charCodeAt(redactedTailBase.length - 1 - lcs) ===
      redactedTailSample.charCodeAt(redactedTailSample.length - 1 - lcs)
  ) {
    lcs += 1;
  }

  let candidateTail: string;
  let tailAddedCutTag = false;
  if (lcs === redactedTailBase.length) {
    candidateTail = redactedTailBase;
  } else {
    const baseDiffIdx = redactedTailBase.length - lcs;
    const sampleDiffIdx = redactedTailSample.length - lcs;
    let resolved = false;
    for (let k = 0; k < redactedTag.length; k += 1) {
      if (
        sampleDiffIdx + k <= redactedTailSample.length &&
        sampleDiffIdx + k >= redactedTag.length &&
        redactedTailSample.endsWith(redactedTag, sampleDiffIdx + k)
      ) {
        candidateTail = redactedTailSample.slice(sampleDiffIdx + k - redactedTag.length);
        tailAddedCutTag = true;
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      for (let k = 0; k < redactedTag.length; k += 1) {
        if (
          baseDiffIdx + k <= redactedTailBase.length &&
          baseDiffIdx + k >= redactedTag.length &&
          redactedTailBase.endsWith(redactedTag, baseDiffIdx + k)
        ) {
          candidateTail = redactedTailBase.slice(baseDiffIdx + k - redactedTag.length);
          tailAddedCutTag = true;
          resolved = true;
          break;
        }
      }
    }
    if (!resolved) {
      candidateTail = redactedTailBase.slice(baseDiffIdx);
    }
  }
  if (
    tailAddedCutTag &&
    candidateTail!.startsWith(redactedTag) &&
    Buffer.byteLength(candidateTail!, 'utf8') > TAIL_FINAL_BYTES
  ) {
    candidateTail = candidateTail!.slice(redactedTag.length);
  }
  const finalTail = sliceUtf8TailSafe(candidateTail!, TAIL_FINAL_BYTES);

  return `${finalHead}${marker}${finalTail}`;
}

export function buildGetToolCallOutputHandler(deps: RunToolOutputDeps): DaemonRouteHandler {
  return (ctx) => {
    const runId = ctx.params['runId'];
    if (runId === undefined || runId.trim().length === 0) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', 'Missing run id.');
    }
    const toolCallId = ctx.params['toolCallId'];
    if (toolCallId === undefined || toolCallId.trim().length === 0) {
      throw new HttpRequestError(404, 'TOOL_CALL_NOT_FOUND', 'Missing tool call id.');
    }
    if (ctx.searchParams.getAll('messageId').length > 1) {
      throw new HttpRequestError(400, 'INVALID_QUERY', 'Duplicate messageId query parameter.');
    }
    const rawMessageId = ctx.searchParams.get('messageId');
    let messageId: number | undefined;
    if (rawMessageId !== null) {
      if (!/^[1-9]\d*$/.test(rawMessageId)) {
        throw new HttpRequestError(400, 'INVALID_QUERY', 'Invalid messageId query parameter.');
      }
      const parsedId = Number(rawMessageId);
      if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
        throw new HttpRequestError(400, 'INVALID_QUERY', 'Invalid messageId query parameter.');
      }
      messageId = parsedId;
    }

    let found = false;
    let toolName: string | undefined;
    let command: string | undefined;
    let isError: boolean | undefined;
    const outputDeltas: string[] = [];
    let finishedOutput: unknown;
    let truncated = false;
    let memEvents: readonly CanonicalAgentEvent[] | null = null;

    if (typeof deps.runs.getEventsForRun === 'function') {
      memEvents = deps.runs.getEventsForRun(runId);
      if (memEvents !== null) {
        if (memEvents.length > MAX_IN_MEMORY_RUN_EVENTS) {
          truncated = true;
        } else {
          for (const ev of memEvents) {
            if (
              ev.type !== 'tool_call_started' &&
              ev.type !== 'tool_call_updated' &&
              ev.type !== 'tool_call_finished'
            ) {
              continue;
            }
            if (ev.toolCallId !== toolCallId) {
              continue;
            }
            found = true;
            if (typeof ev.toolName === 'string' && ev.toolName.trim().length > 0) {
              toolName = ev.toolName.trim();
            }
            if (ev.type === 'tool_call_started') {
              const extractedCmd = extractToolTargets(ev.toolName, ev.input).command;
              if (extractedCmd !== undefined && extractedCmd.trim().length > 0) {
                command = extractedCmd.trim();
              }
            } else if (ev.type === 'tool_call_updated') {
              if (ev.input !== undefined) {
                const extractedCmd = extractToolTargets(toolName ?? 'tool', ev.input).command;
                if (extractedCmd !== undefined && extractedCmd.trim().length > 0) {
                  command = extractedCmd.trim();
                }
              }
              if (typeof ev.outputDelta === 'string' && ev.outputDelta.length > 0) {
                outputDeltas.push(ev.outputDelta);
              }
            } else if (ev.type === 'tool_call_finished') {
              isError = ev.isError;
              if (ev.output !== undefined) {
                finishedOutput = ev.output;
              }
            }
          }
        }
      }
    }

    if (!found && deps.eventsLogRepo !== undefined) {
      const logged = deps.eventsLogRepo.listByRunId(
        runId,
        ['agent.tool_call_updated', 'agent.tool_call_finished'],
        {
          limit: MAX_IN_MEMORY_RUN_EVENTS,
          maxPayloadBytes: EVENTS_LOG_MAX_PAYLOAD_BYTES,
        },
      );
      if (logged.truncated) {
        truncated = true;
      }
      for (const env of logged.events) {
        const payload = isPlainObject(env.payload) ? env.payload : null;
        if (payload === null || payload['toolCallId'] !== toolCallId) {
          continue;
        }
        found = true;
        if (typeof payload['toolName'] === 'string' && payload['toolName'].trim().length > 0) {
          toolName = payload['toolName'].trim();
        }
        if (env.event_type === 'agent.tool_call_updated') {
          if (payload['input'] !== undefined) {
            const extractedCmd = extractToolTargets(toolName ?? 'tool', payload['input']).command;
            if (extractedCmd !== undefined && extractedCmd.trim().length > 0) {
              command = extractedCmd.trim();
            }
          }
          if (typeof payload['outputDelta'] === 'string' && payload['outputDelta'].length > 0) {
            outputDeltas.push(payload['outputDelta']);
          }
        } else if (env.event_type === 'agent.tool_call_finished') {
          if (typeof payload['isError'] === 'boolean') {
            isError = payload['isError'];
          }
          if (payload['output'] !== undefined) {
            finishedOutput = payload['output'];
          }
        }
      }
    }

    if (!found) {
      const msg =
        messageId !== undefined && deps.messagesRepo !== undefined
          ? deps.messagesRepo.findById(messageId)
          : null;
      const timelineItem = msg?.metadata.timeline?.find(
        (item): item is Extract<TurnTimelineItem, { kind: 'tool_call' }> =>
          item.kind === 'tool_call' && item.toolCallId === toolCallId,
      );
      if (timelineItem !== undefined && timelineItem.outputTruncated !== true) {
        const inlineOutput = timelineItem.outputPreview ?? '';
        ctx.sendJson(
          200,
          ToolCallFullOutputResponseSchema.parse({
            runId,
            toolCallId,
            output: inlineOutput,
            outputBytes: Buffer.byteLength(inlineOutput, 'utf8'),
            truncated: false,
            toolName: timelineItem.toolName,
            ...(timelineItem.command !== undefined ? { command: timelineItem.command } : {}),
            isError: timelineItem.isError,
          }),
        );
        return;
      }

      const hasProcessRun =
        deps.processRunsRepo !== undefined &&
        (deps.processRunsRepo.findById(runId) ??
          deps.processRunsRepo.findById(`${runId}_appsrv`) ??
          deps.processRunsRepo.findById(`${runId}_serve`) ??
          deps.processRunsRepo.findById(`${runId}_acp`)) !== null;
      const hasMessageRun = msg?.metadata.runId === runId;
      const hasMemoryRun = memEvents !== null;
      if (hasProcessRun || hasMessageRun || hasMemoryRun) {
        throw new HttpRequestError(
          410,
          'OUTPUT_EVICTED',
          `Tool call output for run "${runId}" and tool call "${toolCallId}" has been evicted.`,
        );
      }
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }

    const deltaCombined = outputDeltas.join('');
    const finishedNormalized = normalizeToolOutputForPreview(finishedOutput);
    const rawOutput =
      Buffer.byteLength(deltaCombined, 'utf8') > Buffer.byteLength(finishedNormalized, 'utf8')
        ? deltaCombined
        : finishedNormalized;

    const secrets = deps.secretSource?.() ?? processLiveSecrets.list();
    let finalOutput: string;
    if (Buffer.byteLength(rawOutput, 'utf8') <= FULL_OUTPUT_MAX_BYTES) {
      finalOutput = redactSecrets(rawOutput, {
        secrets,
        maxLength: Number.MAX_SAFE_INTEGER,
      });
      if (Buffer.byteLength(finalOutput, 'utf8') > FULL_OUTPUT_MAX_BYTES) {
        truncated = true;
        finalOutput = apply512KiBOverlapRedaction(finalOutput, secrets);
      }
    } else {
      truncated = true;
      finalOutput = apply512KiBOverlapRedaction(rawOutput, secrets);
    }

    ctx.sendJson(
      200,
      ToolCallFullOutputResponseSchema.parse({
        runId,
        toolCallId,
        output: finalOutput,
        outputBytes: Buffer.byteLength(finalOutput, 'utf8'),
        truncated,
        ...(toolName !== undefined ? { toolName } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(isError !== undefined ? { isError } : {}),
      }),
    );
  };
}
