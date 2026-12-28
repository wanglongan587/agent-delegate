import http from 'node:http';

function safeJsonParse(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function deleteHeaderCaseInsensitive(headersObj, targetLower) {
  for (const key of Object.keys(headersObj)) {
    if (key.toLowerCase() === targetLower) {
      delete headersObj[key];
    }
  }
}

function hasHeaderCaseInsensitive(headersObj, targetLower) {
  return Object.keys(headersObj).some((k) => k.toLowerCase() === targetLower);
}

function parseSseJsonRpc(text) {
  if (!text || typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  const parsedFrames = [];
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n').trim();
    dataLines = [];
    if (!rawData) return;
    const parsed = safeJsonParse(rawData);
    if (parsed !== null) {
      parsedFrames.push(parsed);
    }
  };

  for (const line of lines) {
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue;
    const colonIdx = line.indexOf(':');
    const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
    let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      dataLines.push(value);
    }
  }
  flush();

  if (parsedFrames.length === 0) return null;
  for (let i = parsedFrames.length - 1; i >= 0; i -= 1) {
    const item = parsedFrames[i];
    if (
      item &&
      typeof item === 'object' &&
      (Object.prototype.hasOwnProperty.call(item, 'result') ||
        Object.prototype.hasOwnProperty.call(item, 'error'))
    ) {
      return item;
    }
  }
  for (let i = parsedFrames.length - 1; i >= 0; i -= 1) {
    const item = parsedFrames[i];
    if (item && typeof item === 'object' && item.jsonrpc === '2.0') {
      return item;
    }
  }
  return parsedFrames[parsedFrames.length - 1];
}

/**
 * Low-level HTTP/1.1 request over `node:http` (`setHost: false`, `agent: false`)
 * so custom `Host`, `Origin` (including `'null'`), and `Authorization` headers
 * are transmitted verbatim over loopback without `fetch`/`undici` header stripping.
 */
export function rawHttpRequest({
  connectHost = '127.0.0.1',
  connectPort,
  method = 'GET',
  path = '/',
  headers = {},
  hostHeader,
  originHeader,
  authorizationHeader,
  body,
  timeoutMs = 25_000,
  tracker,
} = {}) {
  return new Promise((resolve, reject) => {
    const outHeaders = {};
    let hasExplicitHost = false;
    for (const [k, v] of Object.entries(headers || {})) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === 'host') {
        hasExplicitHost = true;
        deleteHeaderCaseInsensitive(outHeaders, 'host');
        if (v !== null) outHeaders.Host = String(v);
      } else if (v === null) {
        deleteHeaderCaseInsensitive(outHeaders, lower);
      } else {
        outHeaders[k] = String(v);
      }
    }

    if (hostHeader !== undefined) {
      deleteHeaderCaseInsensitive(outHeaders, 'host');
      if (hostHeader !== null) {
        outHeaders.Host = String(hostHeader);
      }
    } else if (!hasExplicitHost) {
      outHeaders.Host = `${connectHost}:${connectPort}`;
    }

    if (originHeader !== undefined) {
      deleteHeaderCaseInsensitive(outHeaders, 'origin');
      if (originHeader !== null) {
        outHeaders.Origin = String(originHeader);
      }
    }

    if (authorizationHeader !== undefined) {
      deleteHeaderCaseInsensitive(outHeaders, 'authorization');
      if (authorizationHeader !== null) {
        outHeaders.Authorization = String(authorizationHeader);
      }
    }

    let payloadBuf = null;
    if (body !== undefined && body !== null) {
      if (Buffer.isBuffer(body)) {
        payloadBuf = body;
      } else if (typeof body === 'string') {
        payloadBuf = Buffer.from(body, 'utf8');
      } else {
        payloadBuf = Buffer.from(JSON.stringify(body), 'utf8');
        if (!hasHeaderCaseInsensitive(outHeaders, 'content-type')) {
          outHeaders['Content-Type'] = 'application/json';
        }
      }
      deleteHeaderCaseInsensitive(outHeaders, 'content-length');
      outHeaders['Content-Length'] = String(payloadBuf.byteLength);
    }

    if (!hasHeaderCaseInsensitive(outHeaders, 'connection')) {
      outHeaders.Connection = 'close';
    }

    let settled = false;
    let activeRes = null;

    const resolveOnce = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const rejectOnce = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const req = http.request(
      {
        host: connectHost,
        port: connectPort,
        method,
        path,
        headers: outHeaders,
        setHost: false,
        agent: false,
      },
      (res) => {
        activeRes = res;
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('error', (err) => rejectOnce(err));
        res.on('end', () => {
          if (!res.complete) {
            rejectOnce(
              new Error(
                `HTTP ${method} ${path} response ended prematurely before full body arrived`,
              ),
            );
            return;
          }
          const rawBody = Buffer.concat(chunks);
          const text = rawBody.toString('utf8');
          resolveOnce({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            text,
            json: safeJsonParse(text),
          });
        });
        res.on('close', () => {
          if (!res.complete) {
            rejectOnce(
              new Error(
                `HTTP ${method} ${path} response closed prematurely before full body arrived`,
              ),
            );
          }
        });
      },
    );

    if (tracker) {
      req.on('socket', (sock) => tracker.trackSocket(sock));
    }

    const timer = setTimeout(() => {
      if (settled) return;
      const timeoutErr = new Error(`HTTP ${method} ${path} timed out after ${timeoutMs}ms`);
      rejectOnce(timeoutErr);
      try {
        activeRes?.destroy();
      } catch {}
      try {
        req.destroy(timeoutErr);
      } catch {}
    }, timeoutMs);

    req.on('error', (err) => {
      rejectOnce(err);
    });

    if (payloadBuf) {
      req.write(payloadBuf);
    }
    req.end();
  });
}

export function openSseStream({
  connectHost = '127.0.0.1',
  connectPort,
  path = '/event',
  headers = {},
  hostHeader,
  originHeader,
  authorizationHeader,
  token,
  timeoutMs = 25_000,
  tracker,
} = {}) {
  return new Promise((resolve, reject) => {
    const outHeaders = {};
    let hasExplicitHost = false;
    for (const [k, v] of Object.entries(headers || {})) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === 'host') {
        hasExplicitHost = true;
        deleteHeaderCaseInsensitive(outHeaders, 'host');
        if (v !== null) outHeaders.Host = String(v);
      } else if (v === null) {
        deleteHeaderCaseInsensitive(outHeaders, lower);
      } else {
        outHeaders[k] = String(v);
      }
    }

    if (!hasHeaderCaseInsensitive(outHeaders, 'accept')) {
      outHeaders.Accept = 'text/event-stream';
    }
    if (!hasHeaderCaseInsensitive(outHeaders, 'connection')) {
      outHeaders.Connection = 'keep-alive';
    }

    if (hostHeader !== undefined) {
      deleteHeaderCaseInsensitive(outHeaders, 'host');
      if (hostHeader !== null) {
        outHeaders.Host = String(hostHeader);
      }
    } else if (!hasExplicitHost) {
      outHeaders.Host = `${connectHost}:${connectPort}`;
    }

    if (originHeader !== undefined) {
      deleteHeaderCaseInsensitive(outHeaders, 'origin');
      if (originHeader !== null) {
        outHeaders.Origin = String(originHeader);
      }
    }

    if (authorizationHeader !== undefined) {
      deleteHeaderCaseInsensitive(outHeaders, 'authorization');
      if (authorizationHeader !== null) {
        outHeaders.Authorization = String(authorizationHeader);
      }
    } else if (token !== undefined && token !== null) {
      deleteHeaderCaseInsensitive(outHeaders, 'authorization');
      outHeaders.Authorization = `Bearer ${token}`;
    }

    const events = [];
    const waiters = [];
    let closed = false;
    let closeErr = null;
    let carry = '';
    let currentEvent = { event: 'message', dataLines: [], id: null };
    let settled = false;
    let activeRes = null;

    const resolveOnce = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      resolve(val);
    };

    const rejectOnce = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      reject(err);
    };

    const pushEvent = (evt) => {
      const dataText = evt.dataLines.join('\n');
      const item = {
        event: evt.event || 'message',
        id: evt.id,
        data: dataText,
        json: safeJsonParse(dataText),
      };
      if (waiters.length > 0) {
        const w = waiters.shift();
        w.resolve(item);
      } else {
        events.push(item);
      }
    };

    const failWaiters = (err) => {
      while (waiters.length > 0) {
        waiters.shift().reject(err);
      }
    };

    const req = http.request(
      {
        host: connectHost,
        port: connectPort,
        method: 'GET',
        path,
        headers: outHeaders,
        setHost: false,
        agent: false,
      },
      (res) => {
        activeRes = res;
        if (res.statusCode !== 200) {
          const errChunks = [];
          res.on('data', (c) => errChunks.push(Buffer.from(c)));
          res.on('error', (err) => rejectOnce(err));
          res.on('end', () => {
            if (!res.complete) {
              rejectOnce(
                new Error(
                  `SSE error response for ${path} ended prematurely before full body arrived`,
                ),
              );
              return;
            }
            const body = Buffer.concat(errChunks).toString('utf8');
            resolveOnce({
              ok: false,
              status: res.statusCode ?? 0,
              headers: res.headers,
              body,
              json: safeJsonParse(body),
              close() {
                req.destroy();
              },
            });
          });
          res.on('close', () => {
            if (!res.complete) {
              rejectOnce(
                new Error(
                  `SSE error response for ${path} closed prematurely before full body arrived`,
                ),
              );
            }
          });
          return;
        }

        clearTimeout(connectTimer);
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          carry += chunk;
          let nlIdx;
          while ((nlIdx = carry.indexOf('\n')) >= 0) {
            let line = carry.slice(0, nlIdx);
            carry = carry.slice(nlIdx + 1);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            if (line === '') {
              if (currentEvent.dataLines.length > 0 || currentEvent.id !== null) {
                pushEvent(currentEvent);
              }
              currentEvent = { event: 'message', dataLines: [], id: null };
              continue;
            }
            if (line.startsWith(':')) continue;
            const colonIdx = line.indexOf(':');
            const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
            let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : '';
            if (value.startsWith(' ')) value = value.slice(1);
            if (field === 'event') currentEvent.event = value;
            else if (field === 'data') currentEvent.dataLines.push(value);
            else if (field === 'id') currentEvent.id = value;
          }
        });

        res.on('end', () => {
          closed = true;
          failWaiters(new Error('SSE stream ended before nextEvent resolved'));
        });

        res.on('error', (err) => {
          closed = true;
          closeErr = err;
          failWaiters(err);
        });

        res.on('close', () => {
          if (!closed) {
            closed = true;
            failWaiters(closeErr || new Error('SSE stream closed prematurely'));
          }
        });

        const handle = {
          ok: true,
          status: 200,
          headers: res.headers,
          events,
          nextEvent(waitMs = 5000) {
            if (events.length > 0) {
              return Promise.resolve(events.shift());
            }
            if (closed) {
              return Promise.reject(closeErr || new Error('SSE stream already closed'));
            }
            return new Promise((resEvt, rejEvt) => {
              const entry = {
                resolve: (val) => {
                  clearTimeout(t);
                  resEvt(val);
                },
                reject: (e) => {
                  clearTimeout(t);
                  rejEvt(e);
                },
              };
              const t = setTimeout(() => {
                const idx = waiters.indexOf(entry);
                if (idx >= 0) waiters.splice(idx, 1);
                rejEvt(new Error(`SSE nextEvent timed out after ${waitMs}ms`));
              }, waitMs);
              waiters.push(entry);
            });
          },
          close() {
            closed = true;
            req.destroy();
          },
        };

        if (tracker) {
          tracker.trackClosable(handle);
        }
        resolveOnce(handle);
      },
    );

    if (tracker) {
      req.on('socket', (sock) => tracker.trackSocket(sock));
    }

    const connectTimer = setTimeout(() => {
      if (settled) return;
      const timeoutErr = new Error(`SSE connect ${path} timed out after ${timeoutMs}ms`);
      rejectOnce(timeoutErr);
      try {
        activeRes?.destroy();
      } catch {}
      try {
        req.destroy(timeoutErr);
      } catch {}
    }, timeoutMs);

    req.on('error', (err) => {
      rejectOnce(err);
    });

    req.end();
  });
}

export function createDaemonHttpClient({ host = '127.0.0.1', port, getToken, tracker }) {
  const resolveAuthHeader = ({ token, omitAuth, authorizationHeader, headers } = {}) => {
    if (authorizationHeader !== undefined) return authorizationHeader;
    if (omitAuth) return null;
    if (token !== undefined) {
      return token === null ? null : `Bearer ${token}`;
    }
    const hasExplicitAuthHeader =
      headers &&
      Object.entries(headers).some(
        ([k, v]) => k.toLowerCase() === 'authorization' && v !== undefined,
      );
    if (hasExplicitAuthHeader) return undefined;
    const effective = getToken?.();
    if (effective === undefined || effective === null) return null;
    return `Bearer ${effective}`;
  };

  const request = (
    method,
    urlPath,
    {
      body,
      headers = {},
      token,
      omitAuth = false,
      authorizationHeader,
      hostHeader,
      originHeader,
      timeoutMs = 25_000,
    } = {},
  ) =>
    rawHttpRequest({
      connectHost: host,
      connectPort: port,
      method,
      path: urlPath,
      headers,
      hostHeader,
      originHeader,
      authorizationHeader: resolveAuthHeader({ token, omitAuth, authorizationHeader, headers }),
      body,
      timeoutMs,
      tracker,
    });

  return {
    host,
    port,
    request,
    getHealth(opts = {}) {
      return request('GET', '/api/health', opts);
    },
    getDoctor(opts = {}) {
      return request('GET', '/api/doctor', opts);
    },
    scanDoctor(opts = {}) {
      return request('POST', '/api/doctor/scan', opts);
    },
    getEvents({ afterSeq, limit, rawQuery, ...opts } = {}) {
      let query = '';
      if (rawQuery !== undefined) {
        query = rawQuery ? `?${rawQuery.replace(/^\?/, '')}` : '';
      } else {
        const params = new URLSearchParams();
        if (afterSeq !== undefined) params.set('after_seq', String(afterSeq));
        if (limit !== undefined) params.set('limit', String(limit));
        const qs = params.toString();
        if (qs) query = `?${qs}`;
      }
      return request('GET', `/api/events${query}`, opts);
    },
    startDriverRun(payload, opts = {}) {
      return request('POST', '/api/driver-runs', { ...opts, body: payload });
    },
    getDriverRun(runId, opts = {}) {
      return request('GET', `/api/driver-runs/${encodeURIComponent(runId)}`, opts);
    },
    abortDriverRun(runId, body = {}, opts = {}) {
      return request('POST', `/api/driver-runs/${encodeURIComponent(runId)}/abort`, {
        ...opts,
        body,
      });
    },
    listPermissions({ status, runId, sessionId, rawQuery, ...opts } = {}) {
      let query = '';
      if (rawQuery !== undefined) {
        query = rawQuery ? `?${rawQuery.replace(/^\?/, '')}` : '';
      } else {
        const params = new URLSearchParams();
        if (status !== undefined) params.set('status', String(status));
        if (runId !== undefined) params.set('runId', String(runId));
        if (sessionId !== undefined) params.set('sessionId', String(sessionId));
        const qs = params.toString();
        if (qs) query = `?${qs}`;
      }
      return request('GET', `/api/permissions${query}`, opts);
    },
    resolvePermission(requestId, payload, opts = {}) {
      return request('POST', `/api/permissions/${encodeURIComponent(requestId)}/resolve`, {
        ...opts,
        body: payload,
      });
    },
    async mcpRequest(
      method = 'POST',
      payload,
      { sessionToken, omitAuth = false, headers = {}, ...opts } = {},
    ) {
      const mergedHeaders = { ...headers };
      if (!hasHeaderCaseInsensitive(mergedHeaders, 'accept')) {
        mergedHeaders.Accept = 'application/json, text/event-stream';
      }
      const res = await request(method, '/mcp', {
        ...opts,
        headers: mergedHeaders,
        omitAuth,
        token: sessionToken !== undefined ? sessionToken : opts.token,
        body: payload,
      });
      if (res.json !== null) {
        res.mcpJson = res.json;
      } else if (
        String(res.headers?.['content-type'] || '')
          .toLowerCase()
          .includes('text/event-stream')
      ) {
        const parsedSse = parseSseJsonRpc(res.text);
        res.mcpJson = parsedSse;
        if (parsedSse !== null) {
          res.json = parsedSse;
        }
      } else {
        res.mcpJson = null;
      }
      return res;
    },
  };
}
