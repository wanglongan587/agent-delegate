import crypto from 'node:crypto';
import http from 'node:http';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function computeAcceptKey(wsKey) {
  return crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
}

function encodeClientFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const maskKey = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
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

/**
 * Zero-dependency RFC6455 WebSocket client built on `node:http` (`Connection: Upgrade`).
 * Deterministically captures pre-upgrade HTTP `401`/`403`/`400` status codes, preserves
 * custom `Host` and `Origin` headers verbatim, extracts 2-byte `1008`/`1000` close codes,
 * supports 7/16/64-bit frames + fragmented continuations, and exposes TCP `.pause()`/`.resume()`.
 */
export function connectWs({
  host = '127.0.0.1',
  port,
  path = '/ws',
  token,
  omitAuth = false,
  authorizationHeader,
  hostHeader,
  originHeader,
  headers = {},
  timeoutMs = 8_000,
  tracker,
} = {}) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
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
      hasExplicitHost = true;
      deleteHeaderCaseInsensitive(outHeaders, 'host');
      if (hostHeader !== null) {
        outHeaders.Host = String(hostHeader);
      }
    } else if (!hasExplicitHost) {
      outHeaders.Host = `${host}:${port}`;
    }

    deleteHeaderCaseInsensitive(outHeaders, 'upgrade');
    deleteHeaderCaseInsensitive(outHeaders, 'connection');
    deleteHeaderCaseInsensitive(outHeaders, 'sec-websocket-version');
    deleteHeaderCaseInsensitive(outHeaders, 'sec-websocket-key');
    outHeaders.Upgrade = 'websocket';
    outHeaders.Connection = 'Upgrade';
    outHeaders['Sec-WebSocket-Version'] = '13';
    outHeaders['Sec-WebSocket-Key'] = wsKey;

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
    } else if (omitAuth) {
      deleteHeaderCaseInsensitive(outHeaders, 'authorization');
    } else if (token !== undefined && token !== null) {
      deleteHeaderCaseInsensitive(outHeaders, 'authorization');
      outHeaders.Authorization = `Bearer ${token}`;
    } else if (token === null) {
      deleteHeaderCaseInsensitive(outHeaders, 'authorization');
    }

    let settled = false;
    let activeRes = null;

    const req = http.request({
      host,
      port,
      method: 'GET',
      path,
      headers: outHeaders,
      setHost: false,
      agent: false,
    });

    if (tracker) {
      req.on('socket', (sock) => tracker.trackSocket(sock));
    }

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

    const connectTimer = setTimeout(() => {
      if (settled) return;
      const timeoutErr = new Error(`WS upgrade to ${path} timed out after ${timeoutMs}ms`);
      rejectOnce(timeoutErr);
      try {
        activeRes?.destroy();
      } catch {}
      try {
        req.destroy(timeoutErr);
      } catch {}
    }, timeoutMs);

    req.on('response', (res) => {
      activeRes = res;
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('error', (err) => {
        try {
          res.socket?.destroy();
        } catch {}
        rejectOnce(err);
      });
      res.on('end', () => {
        if (!res.complete) {
          try {
            res.socket?.destroy();
          } catch {}
          rejectOnce(
            new Error(`WS pre-upgrade HTTP response for ${path} ended prematurely before full body arrived`)
          );
          return;
        }
        const body = Buffer.concat(chunks).toString('utf8');
        try {
          res.socket?.destroy();
        } catch {}
        resolveOnce({
          upgraded: false,
          status: res.statusCode ?? 0,
          headers: res.headers,
          body,
          json: safeJsonParse(body),
          close() {},
          destroy() {},
        });
      });
      res.on('close', () => {
        if (!res.complete) {
          try {
            res.socket?.destroy();
          } catch {}
          rejectOnce(
            new Error(`WS pre-upgrade HTTP response for ${path} closed prematurely before full body arrived`)
          );
        }
      });
    });

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      clearTimeout(connectTimer);

      const expectedAccept = computeAcceptKey(wsKey);
      const actualAccept = res.headers['sec-websocket-accept'];
      if (actualAccept !== expectedAccept) {
        socket.destroy();
        rejectOnce(
          new Error(
            `Invalid Sec-WebSocket-Accept header: expected ${expectedAccept}, got ${actualAccept}`
          )
        );
        return;
      }

      socket.setNoDelay(true);
      if (tracker) {
        tracker.trackSocket(socket);
      }

      const upgradedAtMs = Date.now();
      const frames = [];
      const frameWaiters = [];
      const pongs = [];
      let rxBuf = Buffer.alloc(0);
      let fragOpcode = null;
      let fragChunks = [];
      let closeSent = false;
      let closedInfo = null;
      let resolveClose;
      const closePromise = new Promise((r) => {
        resolveClose = r;
      });

      const finalizeClose = (code, reason) => {
        if (closedInfo) return;
        closedInfo = {
          code,
          reason,
          elapsedMs: Date.now() - upgradedAtMs,
        };
        while (frameWaiters.length > 0) {
          const waiter = frameWaiters.shift();
          const err = new Error(
            `WebSocket closed (code=${code}, reason=${JSON.stringify(reason)}) while waiting for frame`
          );
          err.closeCode = code;
          err.closeReason = reason;
          waiter.reject(err);
        }
        resolveClose(closedInfo);
      };

      const deliverTextMessage = (buf) => {
        const raw = buf.toString('utf8');
        const item = { raw, json: safeJsonParse(raw), receivedAtMs: Date.now() };
        for (let i = 0; i < frameWaiters.length; i += 1) {
          const waiter = frameWaiters[i];
          let matched = false;
          try {
            matched = waiter.predicate ? Boolean(waiter.predicate(item.json, item)) : true;
          } catch (err) {
            frameWaiters.splice(i, 1);
            waiter.reject(err);
            return;
          }
          if (matched) {
            frameWaiters.splice(i, 1);
            waiter.resolve(item);
            return;
          }
        }
        frames.push(item);
      };

      const drainFrames = () => {
        while (rxBuf.length >= 2) {
          const b0 = rxBuf[0];
          const b1 = rxBuf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (rxBuf.length < 4) return;
            payloadLen = rxBuf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (rxBuf.length < 10) return;
            payloadLen = Number(rxBuf.readBigUInt64BE(2));
            offset = 10;
          }

          let maskKey = null;
          if (masked) {
            if (rxBuf.length < offset + 4) return;
            maskKey = rxBuf.subarray(offset, offset + 4);
            offset += 4;
          }

          if (rxBuf.length < offset + payloadLen) return;
          let payload = Buffer.from(rxBuf.subarray(offset, offset + payloadLen));
          rxBuf = rxBuf.subarray(offset + payloadLen);

          if (maskKey) {
            for (let i = 0; i < payload.length; i += 1) {
              payload[i] ^= maskKey[i & 3];
            }
          }

          if (opcode === 0x8) {
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
            if (!closeSent && socket.writable) {
              closeSent = true;
              const echoPayload = Buffer.alloc(2);
              echoPayload.writeUInt16BE(code === 1005 ? 1000 : code, 0);
              try {
                socket.write(encodeClientFrame(0x8, echoPayload));
              } catch {}
            }
            finalizeClose(code, reason);
            socket.end();
            return;
          }

          if (opcode === 0x9) {
            if (socket.writable) {
              try {
                socket.write(encodeClientFrame(0x0a, payload));
              } catch {}
            }
            continue;
          }

          if (opcode === 0x0a) {
            pongs.push(payload.toString('utf8'));
            continue;
          }

          if (opcode === 0x1 || opcode === 0x2) {
            if (fin) {
              deliverTextMessage(payload);
            } else {
              fragOpcode = opcode;
              fragChunks = [payload];
            }
            continue;
          }

          if (opcode === 0x0 && fragOpcode !== null) {
            fragChunks.push(payload);
            if (fin) {
              const full = Buffer.concat(fragChunks);
              fragOpcode = null;
              fragChunks = [];
              deliverTextMessage(full);
            }
          }
        }
      };

      socket.on('data', (chunk) => {
        rxBuf = rxBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([rxBuf, chunk]);
        drainFrames();
      });

      socket.on('close', () => {
        if (!closedInfo) {
          finalizeClose(1006, '');
        }
      });

      socket.on('error', () => {
        if (!closedInfo) {
          finalizeClose(1006, 'socket_error');
        }
      });

      if (head && head.length > 0) {
        rxBuf = Buffer.from(head);
        drainFrames();
      }

      const client = {
        upgraded: true,
        status: 101,
        headers: res.headers,
        socket,
        frames,
        pongs,
        isClosed() {
          return closedInfo !== null;
        },
        closeInfo() {
          return closedInfo;
        },
        pauseSocket() {
          socket.pause();
        },
        resumeSocket() {
          socket.resume();
        },
        sendRaw(text) {
          const buf = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
          socket.write(encodeClientFrame(0x1, buf));
        },
        sendJson(obj) {
          client.sendRaw(JSON.stringify(obj));
        },
        sendPing(payload = 'ping') {
          socket.write(encodeClientFrame(0x9, Buffer.from(String(payload), 'utf8')));
        },
        nextFrame(waitMs = 5000) {
          if (frames.length > 0) {
            return Promise.resolve(frames.shift());
          }
          if (closedInfo) {
            const err = new Error(
              `WebSocket already closed (code=${closedInfo.code}, reason=${JSON.stringify(closedInfo.reason)})`
            );
            err.closeCode = closedInfo.code;
            err.closeReason = closedInfo.reason;
            return Promise.reject(err);
          }
          return new Promise((resFrame, rejFrame) => {
            const waiter = {
              predicate: null,
              resolve: (item) => {
                clearTimeout(timer);
                resFrame(item);
              },
              reject: (err) => {
                clearTimeout(timer);
                rejFrame(err);
              },
            };
            const timer = setTimeout(() => {
              const idx = frameWaiters.indexOf(waiter);
              if (idx >= 0) frameWaiters.splice(idx, 1);
              rejFrame(new Error(`WS nextFrame timed out after ${waitMs}ms`));
            }, waitMs);
            frameWaiters.push(waiter);
          });
        },
        waitForFrame(predicate, waitMs = 5000) {
          for (let i = 0; i < frames.length; i += 1) {
            if (predicate(frames[i].json, frames[i])) {
              const [found] = frames.splice(i, 1);
              return Promise.resolve(found);
            }
          }
          if (closedInfo) {
            const err = new Error(
              `WebSocket already closed (code=${closedInfo.code}) before matching frame arrived`
            );
            err.closeCode = closedInfo.code;
            err.closeReason = closedInfo.reason;
            return Promise.reject(err);
          }
          return new Promise((resFrame, rejFrame) => {
            const waiter = {
              predicate,
              resolve: (item) => {
                clearTimeout(timer);
                resFrame(item);
              },
              reject: (err) => {
                clearTimeout(timer);
                rejFrame(err);
              },
            };
            const timer = setTimeout(() => {
              const idx = frameWaiters.indexOf(waiter);
              if (idx >= 0) frameWaiters.splice(idx, 1);
              rejFrame(new Error(`WS waitForFrame timed out after ${waitMs}ms`));
            }, waitMs);
            frameWaiters.push(waiter);
          });
        },
        async collectUntilReplayComplete(waitMs = 10_000) {
          const deadline = Date.now() + waitMs;
          const allFrames = [];
          const events = [];
          let authenticatedFrame = null;
          let truncatedFrame = null;
          let replayCompleteFrame = null;

          while (Date.now() < deadline) {
            const remaining = Math.max(50, deadline - Date.now());
            const frame = await client.nextFrame(remaining);
            allFrames.push(frame);
            const msg = frame.json;
            if (!msg || typeof msg !== 'object') continue;
            if (msg.type === 'authenticated') {
              authenticatedFrame = msg;
            } else if (msg.type === 'replay_truncated') {
              truncatedFrame = msg;
            } else if (msg.type === 'event' && msg.event) {
              events.push(msg.event);
            } else if (msg.type === 'replay_complete') {
              replayCompleteFrame = msg;
              return {
                authenticatedFrame,
                truncatedFrame,
                events,
                replayCompleteFrame,
                allFrames,
              };
            } else if (msg.type === 'error') {
              const err = new Error(`WS received error frame during replay: ${JSON.stringify(msg)}`);
              err.errorFrame = msg;
              throw err;
            }
          }
          throw new Error(`Timed out after ${waitMs}ms waiting for replay_complete`);
        },
        waitForClose(waitMs = 8_000) {
          if (closedInfo) {
            return Promise.resolve(closedInfo);
          }
          return new Promise((resClose, rejClose) => {
            const timer = setTimeout(() => {
              rejClose(new Error(`WS waitForClose timed out after ${waitMs}ms`));
            }, waitMs);
            closePromise.then((info) => {
              clearTimeout(timer);
              resClose(info);
            });
          });
        },
        async close(code = 1000, reason = '') {
          if (!closedInfo && socket.writable && !closeSent) {
            closeSent = true;
            const reasonBuf = Buffer.from(String(reason), 'utf8');
            const payload = Buffer.alloc(2 + reasonBuf.length);
            payload.writeUInt16BE(code, 0);
            reasonBuf.copy(payload, 2);
            try {
              socket.write(encodeClientFrame(0x8, payload));
            } catch {}
            await Promise.race([
              closePromise,
              new Promise((r) => setTimeout(r, 250)),
            ]);
          }
          socket.destroy();
        },
        destroy() {
          socket.destroy();
        },
      };

      if (tracker) {
        tracker.trackClosable(client);
      }

      resolveOnce(client);
    });

    req.on('error', (err) => {
      rejectOnce(err);
    });

    req.end();
  });
}
