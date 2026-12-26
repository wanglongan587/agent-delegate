import { ApiClientError, type ApiClientOptions, type FetchLike } from './api-types.js';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export function buildQueryString(
  params: Record<string, string | number | boolean | undefined>,
): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      sp.set(key, String(value));
    }
  }
  const encoded = sp.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

function isErrorPayload(
  value: unknown,
): value is { code?: unknown; message?: unknown; error?: unknown; details?: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class DaemonHttpTransport {
  private baseUrl: string;
  private readonly getToken: () => string | null;
  private readonly onUnauthorized: (() => void) | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(options: ApiClientOptions) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.getToken = options.getToken;
    this.onUnauthorized = options.onUnauthorized;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  async request<T>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const token = this.getToken();
    if (token !== null && token.trim().length > 0) {
      headers['Authorization'] = `Bearer ${token.trim()}`;
    }

    const init: RequestInit = {
      method,
      headers,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, init);

    if (res.status === 401) {
      this.onUnauthorized?.();
    }

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if (!res.ok) {
      if (isErrorPayload(parsed)) {
        const code =
          typeof parsed.code === 'string' && parsed.code.length > 0
            ? parsed.code
            : `HTTP_${res.status}`;
        const message =
          typeof parsed.message === 'string' && parsed.message.length > 0
            ? parsed.message
            : typeof parsed.error === 'string' && parsed.error.length > 0
              ? parsed.error
              : `Request failed with status ${res.status}`;
        throw new ApiClientError(res.status, code, message, parsed.details);
      }
      throw new ApiClientError(
        res.status,
        `HTTP_${res.status}`,
        text.length > 0 ? text : `Request failed with status ${res.status}`,
      );
    }

    return parsed as T;
  }

  async requestAuthenticatedBlob(
    path: string,
    fallbackLabel: string,
  ): Promise<{ readonly blob: Blob; readonly mimeType: string }> {
    const headers: Record<string, string> = {};
    const token = this.getToken();
    if (token !== null && token.trim().length > 0) {
      headers['Authorization'] = `Bearer ${token.trim()}`;
    }
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'GET',
      headers,
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
    }
    if (!res.ok) {
      let code = `HTTP_${res.status}`;
      let message = `HTTP ${res.status} loading ${fallbackLabel}`;
      try {
        const parsed = (await res.json()) as unknown;
        if (isErrorPayload(parsed)) {
          if (typeof parsed.code === 'string' && parsed.code.length > 0) {
            code = parsed.code;
          }
          if (typeof parsed.message === 'string' && parsed.message.length > 0) {
            message = parsed.message;
          }
        }
      } catch {
        // Non-JSON error body
      }
      throw new ApiClientError(res.status, code, message);
    }
    const blob = await res.blob();
    const mimeType = res.headers.get('content-type') ?? blob.type ?? 'application/octet-stream';
    return { blob, mimeType };
  }
}

const BLOB_OBJECT_URL_CACHE_LIMIT = 32;
const blobObjectUrlCache = new Map<string, string>();

export function getCachedBlobObjectUrl(cacheKey: string): string | undefined {
  const existing = blobObjectUrlCache.get(cacheKey);
  if (existing !== undefined) {
    blobObjectUrlCache.delete(cacheKey);
    blobObjectUrlCache.set(cacheKey, existing);
  }
  return existing;
}

export function putCachedBlobObjectUrl(cacheKey: string, blob: Blob): string {
  const existing = blobObjectUrlCache.get(cacheKey);
  if (existing !== undefined) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(existing);
    }
    blobObjectUrlCache.delete(cacheKey);
  }
  while (blobObjectUrlCache.size >= BLOB_OBJECT_URL_CACHE_LIMIT) {
    const oldestKey = blobObjectUrlCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    const oldestUrl = blobObjectUrlCache.get(oldestKey);
    blobObjectUrlCache.delete(oldestKey);
    if (
      oldestUrl !== undefined &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      URL.revokeObjectURL(oldestUrl);
    }
  }
  const url =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(blob)
      : '';
  if (url.length > 0) {
    blobObjectUrlCache.set(cacheKey, url);
  }
  return url;
}

export function clearBlobObjectUrlCache(): void {
  for (const url of blobObjectUrlCache.values()) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }
  blobObjectUrlCache.clear();
}
