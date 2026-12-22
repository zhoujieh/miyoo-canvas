import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { boardLoadDeadline } from '../../src/board/board-status.mjs';
import { createSnapshotRequestQueue, scheduleSnapshotFetch } from '../../src/board/snapshot-request-queue.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('[业务] snapshot-request-queue：超并发排队期间不触发 15s 超时，获槽位后才启动倒计时（#209）', async () => {
  const queue = createSnapshotRequestQueue({ concurrency: 4 });
  const gates = [];
  const started = [];
  const timedOut = [];
  let now = 0;
  let nextTimer = 1;
  const timers = new Map();
  const setFakeTimeout = (fn, ms) => {
    const id = nextTimer++;
    timers.set(id, { at: now + ms, fn });
    return id;
  };
  const clearFakeTimeout = id => timers.delete(id);
  const advance = ms => {
    now += ms;
    for (const [id, entry] of [...timers]) {
      if (entry.at <= now) {
        timers.delete(id);
        entry.fn();
      }
    }
  };

  const tasks = Array.from({ length: 6 }, (_, index) => {
    const id = `b${index + 1}`;
    const gate = createDeferred();
    gates.push(gate);
    let timer = null;
    return queue.schedule(async () => {
      started.push(id);
      timer = setFakeTimeout(() => timedOut.push(id), boardLoadDeadline);
      try {
        await gate.promise;
      } finally {
        clearFakeTimeout(timer);
      }
    });
  });

  assert.equal(queue.activeCount, 4);
  assert.equal(queue.pendingCount, 2);
  assert.deepEqual(started, ['b1', 'b2', 'b3', 'b4']);

  // 前 4 块耗时 14s 未超时，队尾 b5/b6 仍在排队等待且未启动 15s 倒计时。
  advance(14_000);
  assert.deepEqual(timedOut, []);

  // 前 2 块完成释放槽位后，b5/b6 接替启动并各自拥有完整 15s 预算。
  gates[0].resolve();
  gates[1].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(started, ['b1', 'b2', 'b3', 'b4', 'b5', 'b6']);
  assert.equal(queue.pendingCount, 0);

  // 再过 2s（总计 16s）：b3/b4 超时，但刚拿到槽位的 b5/b6 绝不会误超时。
  advance(2_000);
  assert.deepEqual(timedOut, ['b3', 'b4']);

  for (const gate of gates) gate.resolve();
  await Promise.all(tasks);
  assert.equal(queue.activeCount, 0);
});

test('[业务] snapshot-request-queue：取消排队任务跳过执行，取消在途任务立即释放槽位（#209）', async () => {
  const queue = createSnapshotRequestQueue({ concurrency: 2 });
  const gate1 = createDeferred();
  const gate2 = createDeferred();
  const ac1 = new AbortController();
  const ac3 = new AbortController();
  const order = [];

  const p1 = queue.schedule(() => { order.push('start-1'); return gate1.promise; }, { signal: ac1.signal });
  const p2 = queue.schedule(() => { order.push('start-2'); return gate2.promise; });
  const p3 = queue.schedule(() => { order.push('start-3'); return 'ok-3'; }, { signal: ac3.signal });
  const p4 = queue.schedule(() => { order.push('start-4'); return 'ok-4'; });

  assert.equal(queue.activeCount, 2);
  assert.equal(queue.pendingCount, 2);

  // 取消尚在排队的第 3 项：应直接移出且永不执行。
  ac3.abort();
  assert.equal(await p3, undefined);
  assert.equal(queue.pendingCount, 1);

  // 取消在途的第 1 项：应立即释放槽位唤醒第 4 项。
  ac1.abort();
  assert.equal(await p1, undefined);
  assert.equal(await p4, 'ok-4');
  assert.deepEqual(order, ['start-1', 'start-2', 'start-4']);

  gate2.resolve('ok-2');
  assert.equal(await p2, 'ok-2');
  gate1.resolve('ignored');
  assert.equal(queue.activeCount, 0);
});

test('[业务] snapshot-request-queue：高优先级任务先于低优先级获得槽位（#209）', async () => {
  const queue = createSnapshotRequestQueue({ concurrency: 1 });
  const gate = createDeferred();
  const started = [];

  const p0 = queue.schedule(() => { started.push('first'); return gate.promise; }, { priority: 1 });
  const pLow = queue.schedule(() => { started.push('low'); }, { priority: 2 });
  const pHighA = queue.schedule(() => { started.push('high-a'); }, { priority: 0 });
  const pHighB = queue.schedule(() => { started.push('high-b'); }, { priority: 0 });

  gate.resolve();
  await Promise.all([p0, pLow, pHighA, pHighB]);
  assert.deepEqual(started, ['first', 'high-a', 'high-b', 'low']);
});

test('[业务] LayerCover：失败态不与旧快照叠显且携带实底覆盖属性，不影响普通 StateView（#209）', async () => {
  const { LayerCover } = await loadBundledModule('src/board/device-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { StateView } = await loadBundledModule('src/ui/state-view.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const source = { kind: 'url', service: 'app', path: '/', url: 'http://app.test/' };
  const bridges = { get: () => undefined };

  for (const theme of ['dark', 'light']) {
    const failedHtml = renderToStaticMarkup(React.createElement(LayerCover, {
      ready: false,
      snapshot: 'blob:old-snapshot',
      failure: true,
      fallback: false,
      paused: false,
      board: { id: 'b1', title: '测试板', theme, source: { kind: 'url', service: 'app', path: '/' } },
      source,
      loadError: null,
      bridges,
      isPublicReview: false,
      poster: null,
      title: '测试板',
      loadStatus: 'failed',
      showCover: true,
      retry: () => {},
      onPosterError: () => {},
    }));
    assert.doesNotMatch(failedHtml, /data-content-state="snapshot"/, `${theme} 失败态不得继续渲染旧快照`);
    assert.match(failedHtml, /data-state-overlay="true"/, `${theme} 失败浮层须声明实底覆盖态`);
    assert.match(failedHtml, new RegExp(`data-board-theme="${theme}"`));
  }

  const loadingWithSnapHtml = renderToStaticMarkup(React.createElement(LayerCover, {
    ready: false,
    snapshot: 'blob:old-snapshot',
    failure: false,
    fallback: false,
    paused: false,
    board: { id: 'b1', title: '测试板', theme: 'light', source: { kind: 'url', service: 'app', path: '/' } },
    source,
    loadError: null,
    bridges,
    isPublicReview: false,
    poster: null,
    title: '测试板',
    loadStatus: 'loading',
    showCover: true,
    retry: () => {},
    onPosterError: () => {},
  }));
  assert.match(loadingWithSnapHtml, /data-content-state="snapshot"/);
  assert.match(loadingWithSnapHtml, /data-motion-initial="false"[^>]*><img[^>]*data-content-state="snapshot"/);
  assert.doesNotMatch(loadingWithSnapHtml, /data-state-overlay="true"/);

  const plainStateHtml = renderToStaticMarkup(React.createElement(StateView, {
    title: '暂无项目',
  }));
  assert.doesNotMatch(plainStateHtml, /data-state-overlay="true"/);
});

test('[业务] scheduleSnapshotFetch：cached=1 绕过满载队列直发，且排队态不提前触发超时（#209）', async () => {
  const queue = createSnapshotRequestQueue({ concurrency: 1 });
  const blocker = createDeferred();
  const calls = [];
  const statuses = [];
  let timedOut = 0;

  // 占满唯一的完整截屏槽位
  const ac1 = new AbortController();
  const stop1 = scheduleSnapshotFetch({
    url: '/api/board-snapshot?id=b1',
    signal: ac1.signal,
    queue,
    startDeadline: true,
    deadlineMs: 30,
    slowAfterMs: 10,
    fetchImpl: url => { calls.push(url); return blocker.promise; },
  });

  // 第 2 块完整截屏进入排队
  const ac2 = new AbortController();
  const stop2 = scheduleSnapshotFetch({
    url: '/api/board-snapshot?id=b2',
    signal: ac2.signal,
    queue,
    startDeadline: true,
    deadlineMs: 30,
    slowAfterMs: 10,
    onStatus: s => statuses.push(s),
    onTimeout: () => { timedOut += 1; ac2.abort(); },
    fetchImpl: async url => { calls.push(url); return { status: 204, ok: true }; },
  });

  // cached=1 探测应立刻发出而不等待 b1 释放槽位
  const acProbe = new AbortController();
  let probeDone = false;
  scheduleSnapshotFetch({
    url: '/api/board-snapshot?id=probe&cached=1',
    signal: acProbe.signal,
    queue,
    useCacheOnly: true,
    startDeadline: false,
    fetchImpl: async url => { calls.push(url); return { status: 204, ok: true }; },
    onEmpty: () => { probeDone = true; },
  });

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(probeDone, true, 'cached=1 应绕过队列立即完成');
  assert.deepEqual(calls, ['/api/board-snapshot?id=b1', '/api/board-snapshot?id=probe&cached=1']);
  assert.equal(timedOut, 0, '排队中的 b2 不得触发超时');
  assert.deepEqual(statuses, [], '排队中的 b2 不得提前进入 slow/failed');

  stop1();
  stop2();
  ac1.abort();
  ac2.abort();
  blocker.resolve({ status: 204, ok: true });
});
