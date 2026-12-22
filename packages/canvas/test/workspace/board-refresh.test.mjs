import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeDocWithToken(token) {
  return {
    querySelector: selector => (
      selector === 'meta[name="miyoo-page-token"]'
        ? { getAttribute: attr => (attr === 'content' ? token : null) }
        : null
    ),
  };
}

async function captureHook(hookFn, args = []) {
  let result;
  function Probe() {
    result = hookFn(...args);
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  return result;
}

test('[业务] notifyBoardReloadEpoch：本地手动刷新附带页面令牌 POST reload-epoch，公网模式跳过且异常静默不阻塞（#198）', async () => {
  const { notifyBoardReloadEpoch } = await loadBundledModule('src/workspace/use-board-refresh.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const calls = [];
  const fetchOk = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers });
    return { ok: true, status: 204 };
  };

  const ok = await notifyBoardReloadEpoch('checkout/step 1', {
    isPublicReview: false,
    fetchImpl: fetchOk,
    doc: makeDocWithToken('tok-abc'),
    pathname: '/demo-shop/',
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/demo-shop/api/boards/checkout%2Fstep%201/reload-epoch');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['X-Miyoo-Page-Token'], 'tok-abc');

  // 公网评审模式严禁调用 reload-epoch。
  const pub = await notifyBoardReloadEpoch('home', {
    isPublicReview: true,
    fetchImpl: fetchOk,
    doc: makeDocWithToken('tok-abc'),
    pathname: '/demo-shop/',
  });
  assert.equal(pub, false);
  assert.equal(calls.length, 1);

  // 网络失败或服务端报错时静默返回 false，绝不抛错阻塞刷新。
  const failed = await notifyBoardReloadEpoch('home', {
    isPublicReview: false,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    pathname: '/demo-shop/',
  });
  assert.equal(failed, false);
});

test('[业务] useBoardRefresh：手动刷新单板与当前场景先触发 reload-epoch 并清理旧快照，失败不阻塞 iframe 重载（#198）', async t => {
  const events = [];
  const origFetch = globalThis.fetch;
  let shouldReject = false;
  globalThis.fetch = async (url, init) => {
    events.push({ type: 'fetch', url: String(url), method: init?.method });
    if (shouldReject) throw new Error('network down');
    return { ok: true, status: 204 };
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const { useBoardRefresh } = await loadBundledModule('src/workspace/use-board-refresh.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const listeners = new Set();
  const notifyBridges = () => { for (const fn of listeners) fn(); };
  let docSeq = 1;
  const homeFrame = {
    ready: true,
    documentKey: 'doc-1',
    state: { scrollX: 0, scrollY: 0 },
    request: async (cmd, payload) => {
      events.push({ type: 'frame', boardId: 'home', cmd, payload });
      if (payload?.action === 'reload') {
        homeFrame.documentKey = `doc-${++docSeq}`;
        queueMicrotask(notifyBridges);
      }
      return null;
    },
  };
  const frames = new Map([['home', homeFrame]]);
  const bridges = {
    isPublicReview: false,
    get: id => frames.get(id),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    invalidateSnapshots: id => events.push({ type: 'invalidate', boardId: id }),
  };

  const api = await captureHook(useBoardRefresh, [{
    bridges,
    changeSheet: { loaded: false, state: { items: [] } },
    styles: { element: null, pruneDeliveredForScene: () => {} },
    board: { id: 'home' },
    scene: { boards: [{ id: 'home' }, { id: 'detail' }] },
    allBoards: new Map([['home', { id: 'home' }], ['detail', { id: 'detail' }]]),
    agents: [],
  }]);

  // 1) 手动刷新当前画板：必须先 POST reload-epoch，再清理快照并重载 iframe。
  await api.handleRefreshCurrentPage();
  const reloadIdx = events.findIndex(e => e.type === 'fetch' && e.url.endsWith('/api/boards/home/reload-epoch'));
  const invIdx = events.findIndex(e => e.type === 'invalidate' && e.boardId === 'home');
  const frameIdx = events.findIndex(e => e.type === 'frame' && e.boardId === 'home');
  assert.ok(reloadIdx >= 0, '手动刷新单板应触发 reload-epoch');
  assert.ok(invIdx > reloadIdx, '应先触发 reload-epoch 再清理旧快照');
  assert.ok(frameIdx > invIdx, '应先清理旧快照再重载 iframe');

  // 2) reload-epoch 网络异常时绝不阻塞刷新与清理。
  events.length = 0;
  shouldReject = true;
  await api.refreshCurrentScene();
  assert.ok(events.some(e => e.type === 'fetch' && e.url.endsWith('/api/boards/detail/reload-epoch')));
  assert.ok(events.some(e => e.type === 'invalidate' && e.boardId === 'detail'));
  assert.ok(events.some(e => e.type === 'fetch' && e.url.endsWith('/api/boards/home/reload-epoch')));
  assert.ok(events.some(e => e.type === 'frame' && e.boardId === 'home'));

  // 3) 公网评审模式下手动刷新跳过 reload-epoch，但仍清理本地快照与重载。
  events.length = 0;
  shouldReject = false;
  bridges.isPublicReview = true;
  await api.handleRefreshCurrentPage();
  assert.equal(events.some(e => e.type === 'fetch'), false, '公网评审模式不得请求 reload-epoch');
  assert.ok(events.some(e => e.type === 'invalidate' && e.boardId === 'home'));
  assert.ok(events.some(e => e.type === 'frame' && e.boardId === 'home'));
});
