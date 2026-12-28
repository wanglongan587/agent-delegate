import assert from 'node:assert/strict';

const CREATE_CHANNEL_PATH_RE = /^\/api\/workspaces\/[^/]+\/channels$/;
const CHANNEL_DETAIL_PATH_RE = /^\/api\/channels\/([^/]+)$/;
const CHANNEL_MESSAGES_PATH_RE = /^\/api\/channels\/([^/]+)\/messages$/;

function parsePathname(rawUrl) {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return null;
  }
}

function classifyChannelRequest(method, rawUrl) {
  const pathname = parsePathname(rawUrl);
  if (!pathname) return null;
  if (method === 'POST' && CREATE_CHANNEL_PATH_RE.test(pathname)) {
    return { kind: 'create' };
  }
  if (method === 'GET') {
    const detailMatch = CHANNEL_DETAIL_PATH_RE.exec(pathname);
    if (detailMatch) {
      return { kind: 'detail', channelId: decodeURIComponent(detailMatch[1]) };
    }
    const messagesMatch = CHANNEL_MESSAGES_PATH_RE.exec(pathname);
    if (messagesMatch) {
      return { kind: 'messages', channelId: decodeURIComponent(messagesMatch[1]) };
    }
  }
  return null;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Prevent unhandled rejections if a waiter is never observed or cleaned up early.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function withTimeout(promise, timeoutMs, label, activeTimers) {
  if (timeoutMs <= 0) {
    return Promise.reject(new Error(`Timed out waiting for ${label}`));
  }
  let timer;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      activeTimers.delete(timer);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);
    activeTimers.add(timer);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
      activeTimers.delete(timer);
    }
  });
}

async function awaitResponseBodyCompletion(res, label, expectedStatus) {
  const status = res.status();
  if (status !== expectedStatus) {
    throw new Error(`Expected ${expectedStatus} for ${label}, got ${status}`);
  }
  if (typeof res.finished === 'function') {
    let finishedErr;
    try {
      finishedErr = await res.finished();
    } catch (err) {
      throw new Error(
        `Response download failed for ${label}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (finishedErr) {
      throw new Error(
        `Response download failed for ${label}: ${
          finishedErr instanceof Error ? finishedErr.message : String(finishedErr)
        }`,
      );
    }
  }
  if (typeof res.body === 'function') {
    try {
      await res.body();
    } catch (err) {
      throw new Error(
        `Response body read failed for ${label}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  } else if (typeof res.text === 'function') {
    try {
      await res.text();
    } catch (err) {
      throw new Error(
        `Response text read failed for ${label}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
  return res;
}

async function readCreatedChannelId(res) {
  const status = res.status();
  if (status !== 201) {
    throw new Error(`Expected 201 creating channel, got ${status}`);
  }
  if (typeof res.finished === 'function') {
    let finishedErr;
    try {
      finishedErr = await res.finished();
    } catch (err) {
      throw new Error(
        `Channel create response download failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (finishedErr) {
      throw new Error(
        `Channel create response download failed: ${
          finishedErr instanceof Error ? finishedErr.message : String(finishedErr)
        }`,
      );
    }
  }
  let created;
  try {
    created = await res.json();
  } catch (err) {
    throw new Error(
      `Failed to parse channel create response JSON: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const createdId = created?.channel?.id ?? '';
  assert.ok(typeof createdId === 'string' && createdId.length > 0, 'Expected created channel id');
  return createdId;
}

/**
 * Triggers channel creation and waits deterministically (without fixed sleeps) for:
 * 1. `POST /api/workspaces/:wsId/channels` -> 201 + parsed `channel.id`
 * 2. Both `GET /api/channels/:id` and `GET /api/channels/:id/messages` -> 200 with full response body completion
 * 3. Active sidebar selection, mounted `#center-stream` bound to `createdId` with `data-messages-ready="true"`
 *    and zero stale `.turn-entry` items, plus visible/ready `#composer-input` and engine capsule button.
 *
 * All page listeners and timers are guaranteed to be cleaned up on success, failure, or timeout.
 */
export async function waitForCreatedChannelReady(page, triggerAction, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => deadline - Date.now();
  const activeTimers = new Set();

  const createResultDeferred = createDeferred();
  let createSettled = false;

  const detailByChannel = new Map();
  const messagesByChannel = new Map();
  const detailWaiters = new Map();
  const messagesWaiters = new Map();

  const recordChannelPromise = (storeMap, waiterMap, channelId, completionPromise) => {
    completionPromise.catch(() => {});
    storeMap.set(channelId, completionPromise);
    const waiter = waiterMap.get(channelId);
    if (waiter) {
      waiterMap.delete(channelId);
      waiter.resolve(completionPromise);
    }
  };

  const waitForChannelPromise = (storeMap, waiterMap, channelId, label) => {
    const existing = storeMap.get(channelId);
    const promise = existing
      ? existing
      : (() => {
          const waiter = createDeferred();
          waiterMap.set(channelId, waiter);
          return waiter.promise;
        })();
    return withTimeout(promise, remainingMs(), label, activeTimers);
  };

  const onResponse = (res) => {
    const req = typeof res.request === 'function' ? res.request() : null;
    const method = req && typeof req.method === 'function' ? req.method() : '';
    const info = classifyChannelRequest(method, res.url());
    if (!info) return;

    if (info.kind === 'create') {
      if (createSettled) return;
      createSettled = true;
      const idPromise = readCreatedChannelId(res);
      idPromise.catch(() => {});
      createResultDeferred.resolve(idPromise);
      return;
    }

    if (info.kind === 'detail') {
      const completion = awaitResponseBodyCompletion(
        res,
        `channel detail (${info.channelId})`,
        200,
      );
      recordChannelPromise(detailByChannel, detailWaiters, info.channelId, completion);
      return;
    }

    if (info.kind === 'messages') {
      const completion = awaitResponseBodyCompletion(
        res,
        `channel messages (${info.channelId})`,
        200,
      );
      recordChannelPromise(messagesByChannel, messagesWaiters, info.channelId, completion);
    }
  };

  const onRequestFailed = (req) => {
    const method = typeof req.method === 'function' ? req.method() : '';
    const info = classifyChannelRequest(method, req.url());
    if (!info) return;
    const reason =
      (typeof req.failure === 'function' ? req.failure()?.errorText : null) ?? 'request failed';

    if (info.kind === 'create') {
      if (createSettled) return;
      createSettled = true;
      createResultDeferred.reject(new Error(`Channel create request failed: ${reason}`));
      return;
    }

    if (info.kind === 'detail') {
      const errPromise = Promise.reject(
        new Error(`Channel detail request failed for ${info.channelId}: ${reason}`),
      );
      recordChannelPromise(detailByChannel, detailWaiters, info.channelId, errPromise);
      return;
    }

    if (info.kind === 'messages') {
      const errPromise = Promise.reject(
        new Error(`Channel messages request failed for ${info.channelId}: ${reason}`),
      );
      recordChannelPromise(messagesByChannel, messagesWaiters, info.channelId, errPromise);
    }
  };

  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);

  let createdId;
  try {
    await triggerAction();
    createdId = await withTimeout(
      createResultDeferred.promise,
      remainingMs(),
      'POST /api/workspaces/:id/channels',
      activeTimers,
    );

    await Promise.all([
      waitForChannelPromise(
        detailByChannel,
        detailWaiters,
        createdId,
        `GET /api/channels/${createdId} body completion`,
      ),
      waitForChannelPromise(
        messagesByChannel,
        messagesWaiters,
        createdId,
        `GET /api/channels/${createdId}/messages body completion`,
      ),
    ]);
  } finally {
    page.off('response', onResponse);
    page.off('requestfailed', onRequestFailed);
    for (const timer of activeTimers) {
      clearTimeout(timer);
    }
    activeTimers.clear();
    detailWaiters.clear();
    messagesWaiters.clear();
  }

  const domTimeout = remainingMs();
  if (domTimeout <= 0) {
    throw new Error(`Timed out before DOM sync for channel ${createdId}`);
  }

  await page.waitForFunction(
    (targetChannelId) => {
      const activeMoreNodes = document.querySelectorAll(
        '#left-sidebar .thread-row.is-active [data-row-more-for]',
      );
      const hasActiveMoreBtn = Array.from(activeMoreNodes).some(
        (el) => el.getAttribute('data-row-more-for') === targetChannelId,
      );
      if (!hasActiveMoreBtn) return false;
      const streamRoot = document.querySelector('#center-stream');
      if (streamRoot === null) return false;
      if (streamRoot.getAttribute('data-channel-id') !== targetChannelId) return false;
      if (streamRoot.getAttribute('data-messages-ready') !== 'true') return false;
      if (streamRoot.querySelectorAll('.turn-entry').length !== 0) return false;
      const composerInput = document.querySelector('#composer-input');
      if (composerInput === null || composerInput.hasAttribute('disabled')) return false;
      const engineBtn = document.querySelector('#composer-mount button.capsule-btn');
      if (engineBtn === null || engineBtn.hasAttribute('disabled')) return false;
      return true;
    },
    createdId,
    { timeout: domTimeout },
  );
  await page
    .locator('#composer-input')
    .waitFor({ state: 'visible', timeout: Math.max(1, remainingMs()) });
  await page
    .locator('#composer-mount button.capsule-btn')
    .first()
    .waitFor({ state: 'visible', timeout: Math.max(1, remainingMs()) });

  return createdId;
}
