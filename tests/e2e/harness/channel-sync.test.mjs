import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { waitForCreatedChannelReady } from './channel-sync.mjs';

function makeFakeResponse({
  method = 'GET',
  url,
  status = 200,
  jsonBody = null,
  bodyBuffer = Buffer.from('{}'),
  finishedPromise = Promise.resolve(null),
  bodyPromise = null,
}) {
  return {
    request: () => ({ method: () => method, url: () => url }),
    url: () => url,
    status: () => status,
    finished: () => finishedPromise,
    body: () => (bodyPromise ? bodyPromise : Promise.resolve(bodyBuffer)),
    json: async () => {
      if (bodyPromise) await bodyPromise;
      return jsonBody;
    },
  };
}

function makeFakeDom(state) {
  const makeStreamNode = () => {
    if (!state.streamMounted) return null;
    return {
      getAttribute: (name) => {
        if (name === 'data-channel-id') return state.streamChannelId ?? null;
        if (name === 'data-messages-ready') return state.messagesReady ? 'true' : 'false';
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === '.turn-entry') {
          return Array.from({ length: state.turnEntryCount ?? 0 }, () => ({}));
        }
        return [];
      },
    };
  };

  return {
    querySelectorAll: (selector) => {
      if (selector === '#left-sidebar .thread-row.is-active [data-row-more-for]') {
        if (!state.activeSidebarChannelId) return [];
        return [
          {
            getAttribute: (name) =>
              name === 'data-row-more-for' ? state.activeSidebarChannelId : null,
          },
        ];
      }
      return [];
    },
    querySelector: (selector) => {
      const activeMatch =
        /^#left-sidebar \.thread-row\.is-active \[data-row-more-for="([^"]+)"\]$/.exec(selector);
      if (activeMatch) {
        return state.activeSidebarChannelId === activeMatch[1] ? {} : null;
      }
      if (selector === '#center-stream') {
        return makeStreamNode();
      }
      if (selector === '#composer-input') {
        if (!state.composerVisible) return null;
        return { hasAttribute: (attr) => attr === 'disabled' && Boolean(state.composerDisabled) };
      }
      if (selector === '#composer-mount button.capsule-btn') {
        if (!state.engineBtnVisible) return null;
        return { hasAttribute: (attr) => attr === 'disabled' && Boolean(state.engineBtnDisabled) };
      }
      return null;
    },
  };
}

function createFakePage(initialDomState = {}) {
  const emitter = new EventEmitter();
  const domState = {
    activeSidebarChannelId: null,
    streamMounted: false,
    streamChannelId: null,
    messagesReady: false,
    turnEntryCount: 0,
    composerVisible: false,
    composerDisabled: false,
    engineBtnVisible: false,
    ...initialDomState,
  };
  const domWatchers = new Set();

  const notifyDom = () => {
    for (const check of [...domWatchers]) check();
  };

  const page = {
    on: (event, fn) => emitter.on(event, fn),
    off: (event, fn) => emitter.off(event, fn),
    emit: (event, payload) => emitter.emit(event, payload),
    listenerCount: (event) => emitter.listenerCount(event),
    domState,
    updateDom: (patch) => {
      Object.assign(domState, patch);
      notifyDom();
    },
    waitForFunction: (fn, arg, opts = {}) =>
      new Promise((resolve, reject) => {
        const timeoutMs = opts.timeout ?? 2000;
        const evaluate = () => {
          const prevDoc = globalThis.document;
          globalThis.document = makeFakeDom(domState);
          try {
            return Boolean(fn(arg));
          } finally {
            if (prevDoc === undefined) delete globalThis.document;
            else globalThis.document = prevDoc;
          }
        };
        if (evaluate()) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => {
          domWatchers.delete(onChange);
          reject(new Error(`waitForFunction timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        const onChange = () => {
          if (evaluate()) {
            clearTimeout(timer);
            domWatchers.delete(onChange);
            resolve(true);
          }
        };
        domWatchers.add(onChange);
      }),
    locator: (selector) => {
      const waitVisible = async () => {
        if (selector === '#composer-input' && !domState.composerVisible) {
          throw new Error('composer input not visible');
        }
        if (selector === '#composer-mount button.capsule-btn' && !domState.engineBtnVisible) {
          throw new Error('engine capsule button not visible');
        }
      };
      return {
        waitFor: waitVisible,
        first: () => ({ waitFor: waitVisible }),
      };
    },
  };
  return page;
}

describe('tests/e2e/harness/channel-sync (M5)', () => {
  it('handles instant synchronous responses emitted during triggerAction and cleans listeners', async () => {
    const page = createFakePage({
      activeSidebarChannelId: 'ch_fast',
      streamMounted: true,
      streamChannelId: 'ch_fast',
      messagesReady: true,
      turnEntryCount: 0,
      composerVisible: true,
      engineBtnVisible: true,
    });

    const id = await waitForCreatedChannelReady(page, () => {
      page.emit(
        'response',
        makeFakeResponse({
          method: 'POST',
          url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
          status: 201,
          jsonBody: { channel: { id: 'ch_fast' } },
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_fast',
          status: 200,
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_fast/messages?limit=200',
          status: 200,
        }),
      );
    });

    assert.equal(id, 'ch_fast');
    assert.equal(page.listenerCount('response'), 0);
    assert.equal(page.listenerCount('requestfailed'), 0);
  });

  it('handles out-of-order responses (messages before detail, and both before POST JSON resolves)', async () => {
    const page = createFakePage({
      activeSidebarChannelId: 'ch_ooo',
      streamMounted: true,
      streamChannelId: 'ch_ooo',
      messagesReady: true,
      composerVisible: true,
      engineBtnVisible: true,
    });

    let releasePostBody;
    const postBodyPromise = new Promise((r) => {
      releasePostBody = r;
    });

    const pending = waitForCreatedChannelReady(page, () => {
      page.emit(
        'response',
        makeFakeResponse({
          method: 'POST',
          url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
          status: 201,
          jsonBody: { channel: { id: 'ch_ooo' } },
          bodyPromise: postBodyPromise,
        }),
      );
      // Messages arrives BEFORE detail, and BEFORE POST JSON body resolves
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_ooo/messages?limit=200',
          status: 200,
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_ooo',
          status: 200,
        }),
      );
      releasePostBody(Buffer.from('{"channel":{"id":"ch_ooo"}}'));
    });

    assert.equal(await pending, 'ch_ooo');
    assert.equal(page.listenerCount('response'), 0);
    assert.equal(page.listenerCount('requestfailed'), 0);
  });

  it('does NOT resolve when response headers arrive while GET response bodies are still in flight (slow body)', async () => {
    const page = createFakePage({
      activeSidebarChannelId: 'ch_slow',
      streamMounted: true,
      streamChannelId: 'ch_slow',
      messagesReady: true,
      composerVisible: true,
      engineBtnVisible: true,
    });

    let resolveDetailFinished;
    let resolveMessagesBody;
    const detailFinished = new Promise((r) => {
      resolveDetailFinished = r;
    });
    const messagesBody = new Promise((r) => {
      resolveMessagesBody = r;
    });

    let settled = false;
    const pending = waitForCreatedChannelReady(page, () => {
      page.emit(
        'response',
        makeFakeResponse({
          method: 'POST',
          url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
          status: 201,
          jsonBody: { channel: { id: 'ch_slow' } },
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_slow',
          status: 200,
          finishedPromise: detailFinished,
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_slow/messages?limit=200',
          status: 200,
          bodyPromise: messagesBody,
        }),
      );
    }).then((id) => {
      settled = true;
      return id;
    });

    // Flush microtasks — must STILL be pending because headers != completed body
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    assert.equal(
      settled,
      false,
      'Must not return before detail finished() and messages body() complete',
    );

    resolveDetailFinished(null);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    assert.equal(settled, false, 'Must still wait for slow messages body() to complete');

    resolveMessagesBody(Buffer.from('{"messages":[]}'));
    assert.equal(await pending, 'ch_slow');
    assert.equal(settled, true);
    assert.equal(page.listenerCount('response'), 0);
  });

  it('waits past unmounted #center-stream, stale old-channel DOM, residual turns, and messages-loading state', async () => {
    const page = createFakePage({
      activeSidebarChannelId: 'ch_old',
      streamMounted: false,
      streamChannelId: 'ch_old',
      messagesReady: false,
      turnEntryCount: 3,
      composerVisible: false,
      engineBtnVisible: false,
    });

    let settled = false;
    const pending = waitForCreatedChannelReady(page, () => {
      page.emit(
        'response',
        makeFakeResponse({
          method: 'POST',
          url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
          status: 201,
          jsonBody: { channel: { id: 'ch_new' } },
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_new',
          status: 200,
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_new/messages?limit=200',
          status: 200,
        }),
      );
    }).then((id) => {
      settled = true;
      return id;
    });

    // Step 1: sidebar switches, but #center-stream is still unmounted -> must NOT settle
    page.updateDom({ activeSidebarChannelId: 'ch_new', streamMounted: false });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    assert.equal(settled, false, 'Must not settle while #center-stream is unmounted');

    // Step 2: #center-stream mounts with stale old channel ID and residual turn entries -> must NOT settle
    page.updateDom({
      streamMounted: true,
      streamChannelId: 'ch_old',
      turnEntryCount: 2,
      messagesReady: true,
      composerVisible: true,
      engineBtnVisible: true,
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    assert.equal(settled, false, 'Must not settle on stale old-channel #center-stream');

    // Step 3: channel ID updates, but messages are still initializing (data-messages-ready="false") -> must NOT settle
    page.updateDom({
      streamChannelId: 'ch_new',
      turnEntryCount: 0,
      messagesReady: false,
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    assert.equal(settled, false, 'Must not settle before data-messages-ready="true"');

    // Step 4: messages initialization completes -> settles cleanly
    page.updateDom({ messagesReady: true });
    assert.equal(await pending, 'ch_new');
    assert.equal(settled, true);
    assert.equal(page.listenerCount('response'), 0);
  });

  it('ignores unrelated channel requests (including unrelated 404/500 and failures)', async () => {
    const page = createFakePage({
      activeSidebarChannelId: 'ch_target',
      streamMounted: true,
      streamChannelId: 'ch_target',
      messagesReady: true,
      composerVisible: true,
      engineBtnVisible: true,
    });

    const id = await waitForCreatedChannelReady(page, () => {
      // Unrelated channels fail with 404 / 500 / network error before & during creation
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_unrelated_404',
          status: 404,
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_unrelated_500/messages',
          status: 500,
        }),
      );
      page.emit('requestfailed', {
        method: () => 'GET',
        url: () => 'http://127.0.0.1:4100/api/channels/ch_unrelated_err',
        failure: () => ({ errorText: 'net::ERR_ABORTED' }),
      });
      // Now actual target channel succeeds
      page.emit(
        'response',
        makeFakeResponse({
          method: 'POST',
          url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
          status: 201,
          jsonBody: { channel: { id: 'ch_target' } },
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_target',
          status: 200,
        }),
      );
      page.emit(
        'response',
        makeFakeResponse({
          method: 'GET',
          url: 'http://127.0.0.1:4100/api/channels/ch_target/messages?limit=200',
          status: 200,
        }),
      );
    });

    assert.equal(id, 'ch_target');
    assert.equal(page.listenerCount('response'), 0);
    assert.equal(page.listenerCount('requestfailed'), 0);
  });

  it('fails fast on 404/500, body download failure, requestfailed, trigger throw, and timeout while always cleaning listeners', async () => {
    // 1. Detail GET 404
    const p404 = createFakePage();
    await assert.rejects(
      () =>
        waitForCreatedChannelReady(
          p404,
          () => {
            p404.emit(
              'response',
              makeFakeResponse({
                method: 'POST',
                url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
                status: 201,
                jsonBody: { channel: { id: 'ch_404' } },
              }),
            );
            p404.emit(
              'response',
              makeFakeResponse({
                method: 'GET',
                url: 'http://127.0.0.1:4100/api/channels/ch_404',
                status: 404,
              }),
            );
          },
          { timeoutMs: 5_000 },
        ),
      /Expected 200 for channel detail \(ch_404\), got 404/,
    );
    assert.equal(p404.listenerCount('response'), 0);
    assert.equal(p404.listenerCount('requestfailed'), 0);

    // 2. Messages GET 500
    const p500 = createFakePage();
    await assert.rejects(
      () =>
        waitForCreatedChannelReady(
          p500,
          () => {
            p500.emit(
              'response',
              makeFakeResponse({
                method: 'POST',
                url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
                status: 201,
                jsonBody: { channel: { id: 'ch_500' } },
              }),
            );
            p500.emit(
              'response',
              makeFakeResponse({
                method: 'GET',
                url: 'http://127.0.0.1:4100/api/channels/ch_500',
                status: 200,
              }),
            );
            p500.emit(
              'response',
              makeFakeResponse({
                method: 'GET',
                url: 'http://127.0.0.1:4100/api/channels/ch_500/messages',
                status: 500,
              }),
            );
          },
          { timeoutMs: 5_000 },
        ),
      /Expected 200 for channel messages \(ch_500\), got 500/,
    );
    assert.equal(p500.listenerCount('response'), 0);
    assert.equal(p500.listenerCount('requestfailed'), 0);

    // 3. Body download failure (res.finished() returns Error)
    const pDlFail = createFakePage();
    await assert.rejects(
      () =>
        waitForCreatedChannelReady(
          pDlFail,
          () => {
            pDlFail.emit(
              'response',
              makeFakeResponse({
                method: 'POST',
                url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
                status: 201,
                jsonBody: { channel: { id: 'ch_dl' } },
              }),
            );
            pDlFail.emit(
              'response',
              makeFakeResponse({
                method: 'GET',
                url: 'http://127.0.0.1:4100/api/channels/ch_dl',
                status: 200,
              }),
            );
            pDlFail.emit(
              'response',
              makeFakeResponse({
                method: 'GET',
                url: 'http://127.0.0.1:4100/api/channels/ch_dl/messages',
                status: 200,
                finishedPromise: Promise.resolve(new Error('ERR_INCOMPLETE_CHUNKED_ENCODING')),
              }),
            );
          },
          { timeoutMs: 5_000 },
        ),
      /Response download failed.*ERR_INCOMPLETE_CHUNKED_ENCODING/,
    );
    assert.equal(pDlFail.listenerCount('response'), 0);
    assert.equal(pDlFail.listenerCount('requestfailed'), 0);

    // 4. Transport requestfailed on messages GET
    const pReqFail = createFakePage();
    await assert.rejects(
      () =>
        waitForCreatedChannelReady(
          pReqFail,
          () => {
            pReqFail.emit(
              'response',
              makeFakeResponse({
                method: 'POST',
                url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
                status: 201,
                jsonBody: { channel: { id: 'ch_rf' } },
              }),
            );
            pReqFail.emit(
              'response',
              makeFakeResponse({
                method: 'GET',
                url: 'http://127.0.0.1:4100/api/channels/ch_rf',
                status: 200,
              }),
            );
            pReqFail.emit('requestfailed', {
              method: () => 'GET',
              url: () => 'http://127.0.0.1:4100/api/channels/ch_rf/messages',
              failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }),
            });
          },
          { timeoutMs: 5_000 },
        ),
      /Channel messages request failed for ch_rf: net::ERR_CONNECTION_RESET/,
    );
    assert.equal(pReqFail.listenerCount('response'), 0);
    assert.equal(pReqFail.listenerCount('requestfailed'), 0);

    // 5. Trigger action throws
    const pThrow = createFakePage();
    await assert.rejects(
      () =>
        waitForCreatedChannelReady(pThrow, async () => {
          throw new Error('keyboard press failed');
        }),
      /keyboard press failed/,
    );
    assert.equal(pThrow.listenerCount('response'), 0);
    assert.equal(pThrow.listenerCount('requestfailed'), 0);

    // 6. Timeout cleans up listeners
    const pTimeout = createFakePage();
    await assert.rejects(
      () => waitForCreatedChannelReady(pTimeout, () => {}, { timeoutMs: 40 }),
      /Timed out/,
    );
    assert.equal(pTimeout.listenerCount('response'), 0);
    assert.equal(pTimeout.listenerCount('requestfailed'), 0);

    // 7. POST 500 fails fast and cleans up listeners
    const pPost500 = createFakePage();
    await assert.rejects(
      () =>
        waitForCreatedChannelReady(
          pPost500,
          () => {
            pPost500.emit(
              'response',
              makeFakeResponse({
                method: 'POST',
                url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
                status: 500,
              }),
            );
          },
          { timeoutMs: 5_000 },
        ),
      /Expected 201 creating channel, got 500/,
    );
    assert.equal(pPost500.listenerCount('response'), 0);
    assert.equal(pPost500.listenerCount('requestfailed'), 0);

    // 8. res.body() rejection fails fast and cleans up listeners
    const pBodyErr = createFakePage();
    await assert.rejects(
      () =>
        waitForCreatedChannelReady(
          pBodyErr,
          () => {
            pBodyErr.emit(
              'response',
              makeFakeResponse({
                method: 'POST',
                url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
                status: 201,
                jsonBody: { channel: { id: 'ch_body_err' } },
              }),
            );
            pBodyErr.emit(
              'response',
              makeFakeResponse({
                method: 'GET',
                url: 'http://127.0.0.1:4100/api/channels/ch_body_err',
                status: 200,
                bodyPromise: Promise.reject(new Error('Target closed')),
              }),
            );
          },
          { timeoutMs: 5_000 },
        ),
      /Response body read failed.*Target closed/,
    );
    assert.equal(pBodyErr.listenerCount('response'), 0);
    assert.equal(pBodyErr.listenerCount('requestfailed'), 0);
  });

  it('supports consecutive channel creations without leaking state or accepting stale channel DOM', async () => {
    const page = createFakePage();

    const createOne = async (channelId) => {
      const pending = waitForCreatedChannelReady(page, () => {
        page.emit(
          'response',
          makeFakeResponse({
            method: 'POST',
            url: 'http://127.0.0.1:4100/api/workspaces/ws_1/channels',
            status: 201,
            jsonBody: { channel: { id: channelId } },
          }),
        );
        page.emit(
          'response',
          makeFakeResponse({
            method: 'GET',
            url: `http://127.0.0.1:4100/api/channels/${channelId}`,
            status: 200,
          }),
        );
        page.emit(
          'response',
          makeFakeResponse({
            method: 'GET',
            url: `http://127.0.0.1:4100/api/channels/${channelId}/messages?limit=200`,
            status: 200,
          }),
        );
      });
      queueMicrotask(() => {
        page.updateDom({
          activeSidebarChannelId: channelId,
          streamMounted: true,
          streamChannelId: channelId,
          messagesReady: true,
          turnEntryCount: 0,
          composerVisible: true,
          engineBtnVisible: true,
        });
      });
      return pending;
    };

    assert.equal(await createOne('ch_seq_1'), 'ch_seq_1');
    assert.equal(page.listenerCount('response'), 0);
    // Simulate messages rendered in ch_seq_1 before creating ch_seq_2
    page.updateDom({ turnEntryCount: 2 });
    assert.equal(await createOne('ch_seq_2'), 'ch_seq_2');
    assert.equal(page.listenerCount('response'), 0);
    assert.equal(page.listenerCount('requestfailed'), 0);
  });
});
