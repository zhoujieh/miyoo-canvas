import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createSnapshotExternalQueue,
  SNAPSHOT_PRIORITIES,
} from '../../src/board/snapshot-external-queue.mjs';

const SAMPLE_WEBP = 'data:image/webp;base64,UklGRh4AAABXRUJQ';

function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('[业务] snapshot-external-queue：限制 3 并发并按选中>可见>其他与可见标记出队（#210）', async () => {
  const startedOrder = [];
  const gates = new Map();
  let inFlight = 0;
  let maxObserved = 0;

  const queue = createSnapshotExternalQueue({
    concurrency: 3,
    imageEndpoint: '/api/snapshot-image',
    assetEndpoint: '/api/snapshot-asset',
    blobToDataUrl: async () => SAMPLE_WEBP,
    fetchFn: async (_endpoint, init) => {
      const { url } = JSON.parse(init.body);
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      startedOrder.push(url);
      const gate = createDeferred();
      gates.set(url, gate);
      try {
        await gate.promise;
        return {
          ok: true,
          headers: new Map([['content-type', 'text/css']]),
          text: async () => '.ok{}',
          blob: async () => new Blob([new Uint8Array([1, 2])], { type: 'image/webp' }),
        };
      } finally {
        inFlight -= 1;
      }
    },
  });

  // 先占满 3 个并发槽位
  const pSlot1 = queue.fetchImage({ boardId: 'b1', url: 'https://cdn.example/slot1.png', priority: SNAPSHOT_PRIORITIES.OTHER });
  const pSlot2 = queue.fetchImage({ boardId: 'b2', url: 'https://cdn.example/slot2.png', priority: SNAPSHOT_PRIORITIES.OTHER });
  const pSlot3 = queue.fetchCss({ boardId: 'b3', url: 'https://cdn.example/slot3.css', priority: SNAPSHOT_PRIORITIES.OTHER });
  await Promise.resolve();
  assert.equal(queue.activeCount, 3);

  // 排队 4 项：其他+不可见 → 其他+可见 → 可见在场景 → 选中画板
  const pBgHidden = queue.fetchImage({ boardId: 'b4', url: 'https://cdn.example/bg-hidden.png', priority: SNAPSHOT_PRIORITIES.OTHER, visible: false });
  const pBgVis = queue.fetchImage({ boardId: 'b5', url: 'https://cdn.example/bg-vis.png', priority: SNAPSHOT_PRIORITIES.OTHER, visible: true });
  const pSceneVis = queue.fetchCss({ boardId: 'b6', url: 'https://cdn.example/scene-vis.css', priority: SNAPSHOT_PRIORITIES.VISIBLE, visible: true });
  const pSelected = queue.fetchImage({ boardId: 'b7', url: 'https://cdn.example/selected.png', priority: SNAPSHOT_PRIORITIES.SELECTED, visible: true });
  assert.equal(queue.pendingCount, 4);

  for (const key of ['https://cdn.example/slot1.png', 'https://cdn.example/slot2.png', 'https://cdn.example/slot3.css']) {
    gates.get(key).resolve();
    await new Promise(resolve => setImmediate(resolve));
  }
  for (const key of [
    'https://cdn.example/selected.png',
    'https://cdn.example/scene-vis.css',
    'https://cdn.example/bg-vis.png',
    'https://cdn.example/bg-hidden.png',
  ]) {
    gates.get(key).resolve();
    await new Promise(resolve => setImmediate(resolve));
  }
  await Promise.all([pSlot1, pSlot2, pSlot3, pBgHidden, pBgVis, pSceneVis, pSelected]);

  assert.equal(maxObserved, 3, '图片与 asset 共用全局上限 ≤3 并发');
  assert.deepEqual(startedOrder.slice(3), [
    'https://cdn.example/selected.png',
    'https://cdn.example/scene-vis.css',
    'https://cdn.example/bg-vis.png',
    'https://cdn.example/bg-hidden.png',
  ]);
});

test('[业务] snapshot-external-queue：同 URL 在途请求合并并在高优到达时提权（#210）', async () => {
  const started = [];
  const gates = new Map();
  const queue = createSnapshotExternalQueue({
    concurrency: 1,
    assetEndpoint: '/api/snapshot-asset',
    fetchFn: async (_endpoint, init) => {
      const { url } = JSON.parse(init.body);
      started.push(url);
      const gate = createDeferred();
      gates.set(url, gate);
      await gate.promise;
      return { ok: true, headers: new Map([['content-type', 'text/css']]), text: async () => `/*${url}*/` };
    },
  });

  const first = queue.fetchCss({ boardId: 'b0', url: 'https://cdn.example/first.css', priority: SNAPSHOT_PRIORITIES.VISIBLE });
  await Promise.resolve();

  // common.css 先以最低优先级入队，mid.css 以可见优先级入队，随后选中画板也请求 common.css → common.css 应合并且提权到 mid.css 之前
  const commonLow = queue.fetchCss({ boardId: 'b1', url: 'https://cdn.example/common.css', priority: SNAPSHOT_PRIORITIES.OTHER });
  const mid = queue.fetchCss({ boardId: 'b2', url: 'https://cdn.example/mid.css', priority: SNAPSHOT_PRIORITIES.VISIBLE });
  const commonHigh = queue.fetchCss({ boardId: 'b3', url: 'https://cdn.example/common.css', priority: SNAPSHOT_PRIORITIES.SELECTED });

  gates.get('https://cdn.example/first.css').resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started[1], 'https://cdn.example/common.css');
  gates.get('https://cdn.example/common.css').resolve();
  await new Promise(resolve => setImmediate(resolve));
  gates.get('https://cdn.example/mid.css').resolve();

  const [resA, resB] = await Promise.all([commonLow, commonHigh, first, mid]);
  assert.equal(resA.css, '/*https://cdn.example/common.css*/');
  assert.equal(resB.css, '/*https://cdn.example/common.css*/');
  assert.deepEqual(started, [
    'https://cdn.example/first.css',
    'https://cdn.example/common.css',
    'https://cdn.example/mid.css',
  ]);
});

test('[撤销] snapshot-external-queue：单方取消不影响共享请求，全取消立即释放槽位（#210）', async () => {
  const gates = new Map();
  const abortedUrls = [];
  const queue = createSnapshotExternalQueue({
    concurrency: 1,
    imageEndpoint: '/api/snapshot-image',
    blobToDataUrl: async () => SAMPLE_WEBP,
    fetchFn: async (_endpoint, init) => {
      const { url } = JSON.parse(init.body);
      const gate = createDeferred();
      gates.set(url, gate);
      init.signal.addEventListener('abort', () => {
        abortedUrls.push(url);
        gate.reject(new Error('aborted'));
      }, { once: true });
      await gate.promise;
      return { ok: true, blob: async () => new Blob([new Uint8Array([1])], { type: 'image/webp' }) };
    },
  });

  // 两个画板共享 shared.png，取消其中一个调用方不应中断底层请求，另一方照常拿到结果并写入缓存。
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = queue.fetchImage({ boardId: 'b1', url: 'https://cdn.example/shared.png', signal: c1.signal });
  const p2 = queue.fetchImage({ boardId: 'b2', url: 'https://cdn.example/shared.png', signal: c2.signal });
  await Promise.resolve();
  c1.abort();
  const r1 = await p1;
  assert.equal(r1.aborted, true);
  assert.equal(abortedUrls.length, 0);

  gates.get('https://cdn.example/shared.png').resolve();
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(r2.dataUrl, SAMPLE_WEBP);

  // 单个在途请求的所有调用方均取消时，立即中断底层 fetch 并把并发槽位让给排队的 next.png。
  const cSolo = new AbortController();
  const pSolo = queue.fetchImage({ boardId: 'b3', url: 'https://cdn.example/solo.png', signal: cSolo.signal });
  const pNext = queue.fetchImage({ boardId: 'b4', url: 'https://cdn.example/next.png' });
  await Promise.resolve();
  assert.equal(gates.has('https://cdn.example/solo.png'), true);
  cSolo.abort();
  await pSolo;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(abortedUrls, ['https://cdn.example/solo.png']);
  assert.equal(gates.has('https://cdn.example/next.png'), true, '释放槽位后下一项应立即启动');
  gates.get('https://cdn.example/next.png').resolve();
  assert.equal((await pNext).ok, true);
});

test('[隔离] snapshot-external-queue：缓存命中复用且公网模式按访客隔离（#210）', async () => {
  let calls = 0;
  const queue = createSnapshotExternalQueue({
    assetEndpoint: '/api/snapshot-asset',
    fetchFn: async (_endpoint, init) => {
      calls += 1;
      const { kind } = JSON.parse(init.body);
      if (kind === 'font') {
        return {
          ok: true,
          headers: new Map([['content-type', 'font/woff2']]),
          arrayBuffer: async () => new Uint8Array([0x77, 0x4f, 0x46, 0x32]).buffer,
        };
      }
      return { ok: true, headers: new Map([['content-type', 'text/css']]), text: async () => `.v${calls}{}` };
    },
  });

  const a1 = await queue.fetchCss({ boardId: 'b1', url: 'https://cdn.example/signed.css?sig=1', scope: 'proj\0visitor-a', pageToken: 'ptok' });
  const a2 = await queue.fetchCss({ boardId: 'b2', url: 'https://cdn.example/signed.css?sig=1', scope: 'proj\0visitor-a', pageToken: 'ptok' });
  const b1 = await queue.fetchCss({ boardId: 'b1', url: 'https://cdn.example/signed.css?sig=1', scope: 'proj\0visitor-b', pageToken: 'ptok' });

  assert.equal(a1.css, '.v1{}');
  assert.equal(a2.cached, true);
  assert.equal(a2.css, '.v1{}');
  assert.equal(b1.css, '.v2{}', '不同公网访客 scope 不得跨访客复用资源缓存');

  const f1 = await queue.fetchFont({ boardId: 'b1', url: 'https://cdn.example/icon.woff2', pageToken: 'ptok' });
  const f2 = await queue.fetchFont({ boardId: 'b2', url: 'https://cdn.example/icon.woff2', pageToken: 'ptok' });
  assert.equal(f1.ok, true);
  assert.match(f1.dataUrl, /^data:font\/woff2;base64,/);
  assert.equal(f2.cached, true);
  assert.equal(calls, 3);
});
