import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createExternalImageCache,
  createSnapshotCaptureScheduler,
  rasterizeSnapshotResult,
  resolveExternalSnapshotImages,
  TRANSPARENT_PIXEL,
} from '../../src/board/snapshot-capture.mjs';

function createFakeClock() {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    schedule(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: time + Math.max(0, ms), fn });
      return id;
    },
    cancel(id) { timers.delete(id); },
    async advance(ms) {
      const target = time + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
            earliest = { id, ...entry };
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        time = earliest.at;
        earliest.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
      time = target;
      await Promise.resolve();
    },
  };
}

test('[业务] snapshot-capture：就绪后连续 600ms 静默稳定冻结一次（#210）', async () => {
  const clock = createFakeClock();
  const captured = [];
  const scheduler = createSnapshotCaptureScheduler({
    capture: (rev, meta) => { captured.push({ t: clock.now(), rev, departure: Boolean(meta?.departure) }); return true; },
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  await clock.advance(400);
  assert.equal(captured.length, 0);

  // 稳定窗口内收到异步渲染信号，顺延 600ms 至页面落稳后才拍一次。
  scheduler.markDirty('dom');
  await clock.advance(599);
  assert.equal(captured.length, 0);
  await clock.advance(1);
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0], { t: 1000, rev: 2, departure: false });
  assert.equal(scheduler.isDirty(), false);
  scheduler.dispose();
});

test('[业务] snapshot-capture：首拍期高频变更受 3s 上限保底冻结一次（#210）', async () => {
  const clock = createFakeClock();
  const captured = [];
  const scheduler = createSnapshotCaptureScheduler({
    capture: rev => { captured.push({ t: clock.now(), rev }); return true; },
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  for (let i = 0; i < 9; i++) {
    await clock.advance(300);
    scheduler.markDirty('dom');
  }
  assert.equal(captured.length, 0, '2700ms 前持续变更仍在稳定等待窗口内');
  await clock.advance(300); // t = 3000ms，触发 maxWaitMs=3000 保底
  assert.equal(captured.length, 1);
  assert.equal(captured[0].t, 3000);

  // 保底首拍完成后即使轮播继续触发 dom，也不再定时循环重拍。
  for (let i = 0; i < 5; i++) {
    await clock.advance(400);
    scheduler.markDirty('dom');
  }
  await clock.advance(4000);
  assert.equal(captured.length, 1);
  assert.equal(scheduler.isDirty(), true);
  scheduler.dispose();
});

test('[业务] snapshot-capture：稳定后普通 dom 仅记脏不重拍，离场 flush 补拍（#210）', async () => {
  const clock = createFakeClock();
  const captured = [];
  const scheduler = createSnapshotCaptureScheduler({
    capture: (rev, meta) => { captured.push({ t: clock.now(), rev, departure: Boolean(meta?.departure) }); return true; },
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  await clock.advance(600);
  assert.equal(captured.length, 1);
  assert.equal(scheduler.isDirty(), false);

  // 稳定后普通 dom 与 image 变化只记脏，绝不触发定时器拍照。
  await clock.advance(500);
  scheduler.markDirty('dom');
  scheduler.markDirty('image');
  assert.equal(scheduler.isDirty(), true);
  await clock.advance(5000);
  assert.equal(captured.length, 1);

  // 离场（live->warm / snapshot / hidden）调用 flush 时冻结最新脏状态一次。
  const ok = await scheduler.flush({ departure: true });
  assert.equal(ok, true);
  assert.equal(captured.length, 2);
  assert.equal(captured[1].departure, true);
  assert.equal(scheduler.isDirty(), false);

  // 干净状态下再次离场不重复冻结。
  await scheduler.flush({ departure: true });
  assert.equal(captured.length, 2);
  scheduler.dispose();
});

test('[业务] snapshot-capture：页面级信号重新触发稳定后冻结（#210）', async () => {
  const clock = createFakeClock();
  const captured = [];
  const scheduler = createSnapshotCaptureScheduler({
    capture: rev => { captured.push({ t: clock.now(), rev }); return true; },
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  await clock.advance(600);
  assert.equal(captured.length, 1);

  for (const reason of ['route', 'auth', 'load', 'storage', 'safe-area', 'font']) {
    scheduler.markDirty(reason);
    await clock.advance(599);
    const prevCount = captured.length;
    await clock.advance(1);
    assert.equal(captured.length, prevCount + 1, `${reason} 应重新走一次 600ms 稳定冻结`);
  }
  scheduler.dispose();
});

test('[业务] snapshot-capture：warm 保活期忽略 dom 变化但响应路由与鉴权（#210）', async () => {
  const clock = createFakeClock();
  const captured = [];
  const scheduler = createSnapshotCaptureScheduler({
    mode: 'warm',
    capture: rev => { captured.push({ t: clock.now(), rev }); return true; },
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('dom');
  scheduler.markDirty('dom');
  assert.equal(scheduler.isDirty(), false, 'warm 期间普通 dom 变化不记脏');
  await clock.advance(4000);
  assert.equal(captured.length, 0);
  await scheduler.flush({ departure: true });
  assert.equal(captured.length, 0);

  // warm 期间收到 auth / safe-area 等页面级变化时仍正常稳定冻结。
  scheduler.markDirty('auth');
  assert.equal(scheduler.isDirty(), true);
  await clock.advance(600);
  assert.equal(captured.length, 1);
  scheduler.dispose();
});

test('[业务] snapshot-capture：flush 合并在途冻结并在期间新增脏变更后补拍（#210）', async () => {
  const clock = createFakeClock();
  let finishFirst;
  let calls = 0;
  const scheduler = createSnapshotCaptureScheduler({
    settleMs: 150,
    capture: () => {
      calls += 1;
      if (calls === 1) return new Promise(resolve => { finishFirst = resolve; });
      return Promise.resolve(true);
    },
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  const firstFlush = scheduler.flush();
  assert.equal(calls, 1);
  assert.equal(scheduler.isInFlight(), true);

  scheduler.markDirty('dom');
  const secondFlush = scheduler.flush();
  finishFirst(true);
  await Promise.all([firstFlush, secondFlush]);
  assert.equal(calls, 2);
  assert.equal(scheduler.isDirty(), false);
  scheduler.dispose();
});

test('[业务] snapshot-capture：首拍残缺时慢图加载完自动补拍升级，升级 good 后忽略轮播换图（#210）', async () => {
  const clock = createFakeClock();
  const captured = [];
  let quality = 'partial';
  const scheduler = createSnapshotCaptureScheduler({
    capture: rev => { captured.push({ t: clock.now(), rev }); return true; },
    shouldRecaptureOnResource: () => quality !== 'good',
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  await clock.advance(600);
  assert.equal(captured.length, 1);

  // 首拍因慢图未完判了 partial，随后慢图触发 image 信号：自动进入一次 600ms 稳定补拍。
  scheduler.markDirty('image');
  await clock.advance(599);
  assert.equal(captured.length, 1);
  await clock.advance(1);
  assert.equal(captured.length, 2);

  // 补拍升级为 good 后，后续轮播连续触发 image 只记脏，不再定时重拍。
  quality = 'good';
  scheduler.markDirty('image');
  assert.equal(scheduler.isDirty(), true);
  await clock.advance(5000);
  assert.equal(captured.length, 2);
  scheduler.dispose();
});

test('[业务] resolveExternalSnapshotImages：缓存命中、去重且失败降级透明像素（#210）', async () => {
  const clock = createFakeClock();
  const cache = createExternalImageCache({ limit: 4, ttlMs: 10_000, now: clock.now });
  const tokA = 'data:miyoo-snapshot-img-0-0123456789abcdef';
  const tokB = 'data:miyoo-snapshot-img-1-0123456789abcdef';
  const tokC = 'data:miyoo-snapshot-img-2-0123456789abcdef';
  const svgXml = `<img src="${tokA}"/><div style="background-image:url(&quot;${tokB}&quot;)"/><img src="${tokC}"/>`;

  const calls = [];
  const fetchFn = async (endpoint, init) => {
    const body = JSON.parse(init.body);
    calls.push({ endpoint, headers: init.headers, body });
    if (body.url.endsWith('/ok.png')) return { ok: true, blob: async () => ({ size: 10, kind: 'ok' }) };
    if (body.url.endsWith('/bad-mime')) return { ok: true, blob: async () => ({ size: 10, kind: 'svg' }) };
    return { ok: false, status: 403 };
  };
  const blobToDataUrl = async blob => (blob.kind === 'ok'
    ? 'data:image/webp;base64,UklGRh4AAABXRUJQ'
    : 'data:image/svg+xml;base64,PHN2Zz4=');

  const out1 = await resolveExternalSnapshotImages({
    svgXml,
    externalImages: [
      { token: tokA, url: 'https://cdn.example/ok.png' },
      { token: tokB, url: 'https://cdn.example/fail.png' },
      { token: tokC, url: 'https://cdn.example/bad-mime' },
    ],
    boardId: 'home',
    endpoint: '/demo/api/snapshot-image',
    imageCache: cache,
    pageToken: 'tok-64',
    fetchFn,
    blobToDataUrl,
  });

  assert.equal(calls.length, 3);
  assert.equal(calls[0].headers['X-Miyoo-Page-Token'], 'tok-64');
  assert.ok(out1.includes('data:image/webp;base64,UklGRh4AAABXRUJQ'));
  assert.ok(out1.includes(TRANSPARENT_PIXEL));
  assert.ok(!out1.includes('data:image/svg+xml'));
  assert.ok(!out1.includes('data:miyoo-snapshot-img-'));

  const out2 = await resolveExternalSnapshotImages({
    svgXml: `<img src="${tokA}"/>`,
    externalImages: [{ token: tokA, url: 'https://cdn.example/ok.png' }],
    boardId: 'home',
    endpoint: '/demo/api/snapshot-image',
    imageCache: cache,
    fetchFn,
    blobToDataUrl,
  });
  assert.equal(calls.length, 3);
  assert.ok(out2.includes('data:image/webp;base64,UklGRh4AAABXRUJQ'));
});

test('[鉴权] rasterizeSnapshotResult：校验 MIME 白名单、字节上限与像素边界', async () => {
  const sample = new Uint8Array([1, 2, 3, 4]);
  const okWebp = await rasterizeSnapshotResult({ bytes: sample });
  assert.equal(okWebp?.type, 'image/webp');
  const okPng = await rasterizeSnapshotResult({ bytes: sample, mime: 'image/png; charset=binary' });
  assert.equal(okPng?.type, 'image/png');

  assert.equal(await rasterizeSnapshotResult({ bytes: sample, mime: 'text/html' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: sample, mime: 'image/svg+xml' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: sample, mime: 'application/javascript' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: sample, mime: 123 }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: new Uint8Array(0), mime: 'image/png' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: new Uint8Array(9 * 1024 * 1024), mime: 'image/png' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: 'not-binary', mime: 'image/png' }), null);

  assert.equal(await rasterizeSnapshotResult({ svgXml: '', outW: 100, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: 0, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: -10, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: NaN, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: 5000, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: 4096, outH: 4096 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: 'x'.repeat(13 * 1024 * 1024), outW: 10, outH: 10 }), null);
});
