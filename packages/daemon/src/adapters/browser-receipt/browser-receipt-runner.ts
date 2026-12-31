import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type BrowserReceipt,
  BrowserReceiptSchema,
  EntityIdSchema,
} from '@agent-delegate/contracts';
import {
  assertPathContained,
  ensurePrivateDirectory,
  openExistingRegularFileNoFollow,
  StateRootSecurityError,
  type StatePaths,
  writePrivateFileAtomic,
} from '../../config/index.js';
import {
  DEFAULT_BROWSER_CHANNEL_TOLERANCE,
  DEFAULT_BROWSER_SCREENSHOT_DIFF_THRESHOLD,
  diffRgbaPixels,
  evaluateBrowserReceiptOutcome,
  parseBrowserReceiptTargetUrl,
  sanitizeBrowserRouteSlug,
} from '../../domain/verification/browser-receipt-policy.js';
import type { BrowserReceiptRunnerPort, RunBrowserReceiptInput } from '../../ports/verification.js';
import {
  type BrowserCaptureRequest,
  type BrowserCaptureResult,
  capturePageViaCdp,
  resolveHostBrowserExecutable,
} from './cdp-client.js';
import { decodePngRgba, encodePngRgba } from './png-codec.js';

export const ENV_BROWSER_RECEIPT_ENABLED = 'AGENT_DELEGATE_BROWSER_RECEIPT_ENABLED';
export const ENV_BROWSER_RECEIPT_URL = 'AGENT_DELEGATE_BROWSER_RECEIPT_URL';
export const ENV_BROWSER_RECEIPT_DIFF_THRESHOLD = 'AGENT_DELEGATE_BROWSER_RECEIPT_DIFF_THRESHOLD';
export const ENV_BROWSER_RECEIPT_TIMEOUT_MS = 'AGENT_DELEGATE_BROWSER_RECEIPT_TIMEOUT_MS';
export const ENV_BROWSER_RECEIPT_UPDATE_BASELINE = 'AGENT_DELEGATE_BROWSER_RECEIPT_UPDATE_BASELINE';

const isTruthy = (v: string | undefined) => /^(?:1|true)$/i.test(v?.trim() ?? '');
const toStateKey = (stateDir: string, filePath: string) =>
  path.relative(path.resolve(stateDir), path.resolve(filePath)).replace(/\\/g, '/');

export function resolveBrowserReceiptConfigFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const rt = Number(env[ENV_BROWSER_RECEIPT_DIFF_THRESHOLD]?.trim() ?? '');
  const rawTo = env[ENV_BROWSER_RECEIPT_TIMEOUT_MS]?.trim() ?? '';
  const to = /^\d+$/.test(rawTo) ? Number(rawTo) : 0;
  return {
    enabled: isTruthy(env[ENV_BROWSER_RECEIPT_ENABLED]),
    targetUrl: env[ENV_BROWSER_RECEIPT_URL]?.trim() || null,
    route: env['AGENT_DELEGATE_BROWSER_RECEIPT_ROUTE']?.trim() || null,
    executablePath: env['AGENT_DELEGATE_BROWSER_RECEIPT_EXECUTABLE']?.trim() || null,
    diffThreshold:
      env[ENV_BROWSER_RECEIPT_DIFF_THRESHOLD]?.trim() && Number.isFinite(rt) && rt >= 0 && rt <= 1
        ? rt
        : DEFAULT_BROWSER_SCREENSHOT_DIFF_THRESHOLD,
    channelTolerance: DEFAULT_BROWSER_CHANNEL_TOLERANCE,
    timeoutMs: Number.isSafeInteger(to) && to >= 1000 && to <= 120_000 ? to : 25_000,
    updateBaseline: isTruthy(env[ENV_BROWSER_RECEIPT_UPDATE_BASELINE]),
  };
}

function readRegularNoFollow(filePath: string): Buffer | null {
  const opened = openExistingRegularFileNoFollow(filePath);
  if (!opened) return null;
  try {
    return fs.readFileSync(opened.fd);
  } finally {
    fs.closeSync(opened.fd);
  }
}

export function createBrowserReceiptRunner(options: {
  readonly statePaths: StatePaths;
  readonly config: ReturnType<typeof resolveBrowserReceiptConfigFromEnv>;
  readonly resolveExecutable?: (explicitPath?: string | null) => string | null;
  readonly capturePage?: (req: BrowserCaptureRequest) => Promise<BrowserCaptureResult>;
}): BrowserReceiptRunnerPort {
  const { statePaths, config } = options;
  const resolveExec = options.resolveExecutable ?? resolveHostBrowserExecutable;
  const capturePage = options.capturePage ?? capturePageViaCdp;
  const mk = (
    startedAt: number,
    data: Partial<BrowserReceipt> & Pick<BrowserReceipt, 'status' | 'reason'>,
  ): BrowserReceipt => BrowserReceiptSchema.parse({ ...data, durationMs: Date.now() - startedAt });
  return {
    async runBrowserReceipt(input: RunBrowserReceiptInput): Promise<BrowserReceipt> {
      const t0 = Date.now();
      const rawUrl = input.targetUrl ?? config.targetUrl;
      const rawRoute = input.route ?? config.route;
      if (!config.enabled || !rawUrl) {
        return mk(t0, {
          targetUrl: rawUrl,
          route: rawRoute,
          ...evaluateBrowserReceiptOutcome({
            enabled: config.enabled,
            targetUrl: rawUrl,
            browserAvailable: false,
          }),
        });
      }
      const parsed = parseBrowserReceiptTargetUrl(rawUrl, rawRoute);
      if (!parsed.ok)
        return mk(t0, {
          status: 'failed',
          targetUrl: rawUrl,
          route: rawRoute,
          reason: parsed.reason,
        });
      const executablePath = resolveExec(config.executablePath);
      if (!executablePath) {
        const unavailableReason = config.executablePath
          ? `Configured browser executable not found: ${config.executablePath}`
          : undefined;
        return mk(t0, {
          targetUrl: parsed.targetUrl,
          route: parsed.route,
          ...evaluateBrowserReceiptOutcome({
            enabled: true,
            targetUrl: parsed.targetUrl,
            browserAvailable: false,
            unavailableReason,
          }),
        });
      }
      let workspaceDir: string;
      let planDir: string;
      try {
        const wsId = EntityIdSchema.parse(input.workspaceId);
        const pId = EntityIdSchema.parse(input.planId);
        const rootDir = path.join(statePaths.stateDir, 'browser-receipts');
        const rel = path.relative(path.resolve(statePaths.worktreesDir), path.resolve(rootDir));
        if (
          rel === '' ||
          (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
        )
          throw new StateRootSecurityError(
            'INVALID_PATH',
            `Must stay outside worktreesDir: ${rootDir}`,
          );
        const mkdirSafe = (parent: string, child: string) => {
          const d = path.join(parent, child);
          assertPathContained(parent, d);
          ensurePrivateDirectory(d);
          return d;
        };
        workspaceDir = mkdirSafe(mkdirSafe(statePaths.stateDir, 'browser-receipts'), wsId);
        planDir = mkdirSafe(workspaceDir, pId);
      } catch (err) {
        return mk(t0, {
          status: 'failed',
          targetUrl: parsed.targetUrl,
          route: parsed.route,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      let cap: BrowserCaptureResult;
      try {
        cap = await capturePage({
          executablePath,
          targetUrl: parsed.targetUrl,
          timeoutMs: input.commandTimeoutMs ?? config.timeoutMs,
        });
      } catch (err) {
        return mk(t0, {
          status: 'failed',
          targetUrl: parsed.targetUrl,
          route: parsed.route,
          reason: `Browser capture failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      let screenshotError = cap.screenshotError;
      let [baselinePath, actualPath, diffPath, sha256]: (string | null)[] = [
        null,
        null,
        null,
        null,
      ];
      let [mismatchRatio, diffPixels, totalPixels, width, height, bytes]: (number | null)[] = [
        null,
        null,
        null,
        null,
        null,
        null,
      ];
      let dimensionMismatch = false;
      if (cap.pngBuffer) {
        try {
          const slug = sanitizeBrowserRouteSlug(parsed.route);
          const actualFile = path.join(planDir, `actual-${slug}.png`);
          const baselineFile = path.join(workspaceDir, `baseline-${slug}.png`);
          const diffFile = path.join(planDir, `diff-${slug}.png`);
          assertPathContained(planDir, actualFile);
          assertPathContained(workspaceDir, baselineFile);
          assertPathContained(planDir, diffFile);
          writePrivateFileAtomic(actualFile, cap.pngBuffer);
          actualPath = toStateKey(statePaths.stateDir, actualFile);
          sha256 = crypto.createHash('sha256').update(cap.pngBuffer).digest('hex');
          bytes = cap.pngBuffer.byteLength;
          const actualImg = decodePngRgba(cap.pngBuffer);
          [width, height] = [actualImg.width, actualImg.height];
          const existingBase = readRegularNoFollow(baselineFile);
          if (!existingBase && config.updateBaseline) {
            writePrivateFileAtomic(baselineFile, cap.pngBuffer);
            baselinePath = toStateKey(statePaths.stateDir, baselineFile);
          } else if (existingBase) {
            baselinePath = toStateKey(statePaths.stateDir, baselineFile);
            const diff = diffRgbaPixels(
              decodePngRgba(existingBase),
              actualImg,
              config.channelTolerance,
            );
            [mismatchRatio, diffPixels, totalPixels, dimensionMismatch] = [
              diff.mismatchRatio,
              diff.diffPixels,
              diff.totalPixels,
              diff.dimensionMismatch,
            ];
            if (diff.diffRgba) {
              writePrivateFileAtomic(
                diffFile,
                encodePngRgba({ width: diff.width, height: diff.height, data: diff.diffRgba }),
              );
              diffPath = toStateKey(statePaths.stateDir, diffFile);
            }
          }
        } catch (err) {
          screenshotError = err instanceof Error ? err.message : String(err);
        }
      }
      const ev = evaluateBrowserReceiptOutcome({
        enabled: true,
        targetUrl: parsed.targetUrl,
        browserAvailable: true,
        consoleErrorCount: cap.consoleErrorCount,
        pageErrorCount: cap.pageErrorCount,
        httpErrorCount: cap.httpErrorCount,
        navigationError: cap.navigationError,
        screenshotError,
        mismatchRatio,
        dimensionMismatch,
        threshold: config.diffThreshold,
        hasBaseline: baselinePath !== null && mismatchRatio !== null,
      });
      return mk(t0, {
        ...ev,
        targetUrl: parsed.targetUrl,
        route: parsed.route,
        consoleErrorCount: cap.consoleErrorCount,
        pageErrorCount: cap.pageErrorCount,
        httpErrorCount: cap.httpErrorCount,
        screenshot:
          actualPath || baselinePath
            ? {
                baselinePath,
                actualPath,
                diffPath,
                mismatchRatio,
                diffPixels,
                totalPixels,
                threshold: config.diffThreshold,
                sha256,
                width,
                height,
                bytes,
              }
            : null,
      });
    },
  };
}
