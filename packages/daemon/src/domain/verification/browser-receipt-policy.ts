import type { VerificationGateStatus } from '@agent-delegate/contracts';

export const DEFAULT_BROWSER_SCREENSHOT_DIFF_THRESHOLD = 0.01;
export const DEFAULT_BROWSER_CHANNEL_TOLERANCE = 4;

export interface RgbaImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export function parseBrowserReceiptTargetUrl(
  rawUrl: string,
  routeOverride?: string | null,
):
  | { readonly ok: true; readonly targetUrl: string; readonly route: string }
  | { readonly ok: false; readonly reason: string } {
  const url = rawUrl.trim();
  if (!url) return { ok: false, reason: 'Browser receipt target URL is empty.' };
  if (/[\s\0]/.test(url)) return { ok: false, reason: 'Target URL contains whitespace or NUL.' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'Browser receipt target URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    return { ok: false, reason: 'Browser receipt target URL must use http: or https: protocol.' };
  if (parsed.username || parsed.password)
    return { ok: false, reason: 'Browser receipt target URL must not embed credentials.' };
  const route = routeOverride?.trim() ?? '';
  if (route) {
    if (/[\s\0]/.test(route)) return { ok: false, reason: 'Route contains whitespace or NUL.' };
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(route) || route.startsWith('//'))
      return { ok: false, reason: 'Browser receipt route must be a relative path.' };
    parsed = new URL(route.startsWith('/') ? route : `/${route}`, parsed.origin);
  }
  return {
    ok: true,
    targetUrl: parsed.toString(),
    route: `${parsed.pathname}${parsed.search}${parsed.hash}`,
  };
}

export const sanitizeBrowserRouteSlug = (route: string | null | undefined): string =>
  (route ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '') || 'root';

const dimPx = (dst: Uint8Array, src: Uint8Array, off: number) => {
  dst[off] = src[off]!;
  dst[off + 1] = src[off + 1]!;
  dst[off + 2] = src[off + 2]!;
  dst[off + 3] = Math.round(src[off + 3]! / 4);
};

export function diffRgbaPixels(
  baseline: RgbaImageData,
  actual: RgbaImageData,
  tol = DEFAULT_BROWSER_CHANNEL_TOLERANCE,
) {
  const [width, height] = [actual.width, actual.height];
  if (baseline.width !== width || baseline.height !== height) {
    const totalPixels = Math.max(baseline.width * baseline.height, width * height);
    return {
      width,
      height,
      totalPixels,
      diffPixels: totalPixels,
      mismatchRatio: totalPixels > 0 ? 1 : 0,
      dimensionMismatch: true,
      diffRgba: null as Uint8Array | null,
    };
  }
  const totalPixels = width * height;
  const expected = totalPixels * 4;
  if (baseline.data.length !== expected || actual.data.length !== expected)
    throw new Error('RGBA buffer length does not match image dimensions.');
  let diffPixels = 0;
  let diffRgba: Uint8Array | null = null;
  for (let i = 0; i < totalPixels; i += 1) {
    const off = i * 4;
    const differs =
      Math.abs(baseline.data[off]! - actual.data[off]!) > tol ||
      Math.abs(baseline.data[off + 1]! - actual.data[off + 1]!) > tol ||
      Math.abs(baseline.data[off + 2]! - actual.data[off + 2]!) > tol ||
      Math.abs(baseline.data[off + 3]! - actual.data[off + 3]!) > tol;
    if (differs) {
      diffPixels += 1;
      if (!diffRgba) {
        diffRgba = new Uint8Array(expected);
        for (let j = 0; j < i; j += 1) dimPx(diffRgba, actual.data, j * 4);
      }
      diffRgba.set([255, 0, 102, 255], off);
    } else if (diffRgba) dimPx(diffRgba, actual.data, off);
  }
  return {
    width,
    height,
    totalPixels,
    diffPixels,
    mismatchRatio: totalPixels ? diffPixels / totalPixels : 0,
    dimensionMismatch: false,
    diffRgba,
  };
}

export function evaluateBrowserReceiptOutcome(input: {
  readonly enabled: boolean;
  readonly targetUrl: string | null;
  readonly browserAvailable: boolean;
  readonly unavailableReason?: string | null;
  readonly consoleErrorCount?: number;
  readonly pageErrorCount?: number;
  readonly httpErrorCount?: number;
  readonly navigationError?: string | null;
  readonly screenshotError?: string | null;
  readonly mismatchRatio?: number | null;
  readonly dimensionMismatch?: boolean;
  readonly threshold?: number | null;
  readonly hasBaseline?: boolean;
}): { readonly status: VerificationGateStatus; readonly reason: string } {
  if (!input.enabled)
    return { status: 'not_run', reason: 'Browser receipt verification is disabled (opt-in).' };
  if (!input.targetUrl)
    return { status: 'not_run', reason: 'No target URL configured for browser receipt.' };
  if (!input.browserAvailable)
    return {
      status: 'skipped',
      reason:
        input.unavailableReason ??
        'No supported headless Chromium or Edge executable available on this host.',
    };
  const failures: string[] = [];
  if (input.navigationError) failures.push(`Navigation failed: ${input.navigationError}`);
  if ((input.consoleErrorCount ?? 0) > 0)
    failures.push(`${input.consoleErrorCount} console error(s)`);
  if ((input.pageErrorCount ?? 0) > 0) failures.push(`${input.pageErrorCount} pageerror(s)`);
  if ((input.httpErrorCount ?? 0) > 0)
    failures.push(`${input.httpErrorCount} HTTP >= 400 response(s)`);
  if (input.screenshotError) failures.push(`Screenshot error: ${input.screenshotError}`);
  const ratio = input.mismatchRatio ?? null;
  const thresh = input.threshold ?? null;
  if (input.hasBaseline) {
    if (input.dimensionMismatch)
      failures.push('Screenshot dimensions changed relative to baseline');
    else if (ratio !== null && thresh !== null && ratio > thresh)
      failures.push(
        `Screenshot diff ${(ratio * 100).toFixed(2)}% exceeds threshold ${(thresh * 100).toFixed(2)}%`,
      );
  }
  if (failures.length > 0) return { status: 'failed', reason: failures.join('; ') };
  if (!input.hasBaseline)
    return {
      status: 'passed',
      reason: '0 console/page/HTTP>=400 errors; no baseline screenshot for diff comparison.',
    };
  if (ratio === null || thresh === null)
    return {
      status: 'passed',
      reason: '0 console/page/HTTP>=400 errors; no baseline comparison threshold applied.',
    };
  return {
    status: 'passed',
    reason: `0 console/page/HTTP>=400 errors; screenshot diff ${(ratio * 100).toFixed(2)}% <= ${(thresh * 100).toFixed(2)}%.`,
  };
}
