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

test('多时机补抓：去掉单次锁死，覆盖 500ms-2s 异步渲染与静默防抖', async () => {
  const clock = createFakeClock();
  const captured = [];
  const scheduler = createSnapshotCaptureScheduler({
    initialDelayMs: 150,
    debounceMs: 400,
    maxWaitMs: 2000,
    minIntervalMs: 600,
    capture: rev => { captured.push({ t: clock.now(), rev }); return true; },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  await clock.advance(100);
  assert.equal(captured.length, 0);
  await clock.advance(50);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].t, 150);

  // 异步接口在 700ms 和 950ms 更新 DOM，防抖等到 1350ms 静默后补抓。
  await clock.advance(550); // t=700
  scheduler.markDirty('dom');
  await clock.advance(250); // t=950
  scheduler.markDirty('dom');
  await clock.advance(300); // t=1250
  assert.equal(captured.length, 1);
  await clock.advance(100); // t=1350
  assert.equal(captured.length, 2);
  assert.equal(captured[1].t, 1350);

  // 图片加载与登录态变更均能再次触发补抓，不被首次捕获锁死。
  await clock.advance(1000); // t=2350
  scheduler.markDirty('auth');
  await clock.advance(400); // t=2750
  assert.equal(captured.length, 3);
  scheduler.dispose();
});

test('[业务] 持续高频变更受 maxWaitMs 兜底触发，并在连续忙碌时退避', async () => {
  const clock = createFakeClock();
  const captured = [];
  const scheduler = createSnapshotCaptureScheduler({
    initialDelayMs: 100,
    debounceMs: 400,
    maxWaitMs: 1200,
    minIntervalMs: 500,
    capture: rev => { captured.push({ t: clock.now(), rev }); return true; },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  await clock.advance(100); // t=100, capture #1
  assert.equal(captured.length, 1);

  // 每 200ms 持续变更（小于 debounce 400ms），应在 maxWait 1200ms 时强制补抓一次。
  for (let i = 0; i < 6; i++) {
    await clock.advance(200);
    scheduler.markDirty('dom');
  }
  await clock.advance(400);
  assert.ok(captured.length >= 2, '持续变更不应无限饿死捕获');
  assert.ok(captured[1].t <= 1500, '首次 maxWait 兜底应在预期窗口内触发');
  scheduler.dispose();
});

test('[业务] flush 立即绕过防抖补抓，并合并在途捕获与期间新增脏变更', async () => {
  const clock = createFakeClock();
  let finishFirst;
  let calls = 0;
  const scheduler = createSnapshotCaptureScheduler({
    initialDelayMs: 150,
    debounceMs: 500,
    capture: () => {
      calls += 1;
      if (calls === 1) return new Promise(resolve => { finishFirst = resolve; });
      return Promise.resolve(true);
    },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });

  scheduler.markDirty('initial');
  // 尚未到 150ms，flush 立即发起抓取
  const firstFlush = scheduler.flush();
  assert.equal(calls, 1);
  assert.equal(scheduler.isInFlight(), true);

  // 抓取期间发生新变更，再次 flush 会等待首次完成后补抓最新画面
  scheduler.markDirty('dom');
  const secondFlush = scheduler.flush();
  finishFirst(true);
  await Promise.all([firstFlush, secondFlush]);
  assert.equal(calls, 2);
  assert.equal(scheduler.isDirty(), false);

  // 干净状态下 flush 不重复抓取
  await scheduler.flush();
  assert.equal(calls, 2);
  scheduler.dispose();
});

test('[业务] snapshot-capture：默认首拍 600ms，首拍期变更按 debounceMs 顺延并受 maxWaitMs 保底（#208）', async () => {
  const clock1 = createFakeClock();
  const cap1 = [];
  const s1 = createSnapshotCaptureScheduler({
    capture: rev => { cap1.push({ t: clock1.now(), rev }); return true; },
    now: clock1.now,
    schedule: clock1.schedule,
    cancel: clock1.cancel,
  });
  s1.markDirty('initial');
  await clock1.advance(599);
  assert.equal(cap1.length, 0);
  await clock1.advance(1);
  assert.equal(cap1.length, 1);
  assert.equal(cap1[0].t, 600);
  s1.dispose();

  // 首拍等待期收到异步内容变更，按默认 debounceMs=450 延后至落稳。
  const clock2 = createFakeClock();
  const cap2 = [];
  const s2 = createSnapshotCaptureScheduler({
    capture: rev => { cap2.push({ t: clock2.now(), rev }); return true; },
    now: clock2.now,
    schedule: clock2.schedule,
    cancel: clock2.cancel,
  });
  s2.markDirty('initial');
  await clock2.advance(400);
  s2.markDirty('dom');
  await clock2.advance(449);
  assert.equal(cap2.length, 0);
  await clock2.advance(1);
  assert.equal(cap2.length, 1);
  assert.equal(cap2[0].t, 850);
  s2.dispose();

  // 首拍等待期持续高频变更，受默认 maxWaitMs=2000 保底出图。
  const clock3 = createFakeClock();
  const cap3 = [];
  const s3 = createSnapshotCaptureScheduler({
    capture: rev => { cap3.push({ t: clock3.now(), rev }); return true; },
    now: clock3.now,
    schedule: clock3.schedule,
    cancel: clock3.cancel,
  });
  s3.markDirty('initial');
  for (let i = 0; i < 6; i++) {
    await clock3.advance(300);
    s3.markDirty('dom');
  }
  assert.equal(cap3.length, 0);
  await clock3.advance(200);
  assert.equal(cap3.length, 1);
  assert.equal(cap3[0].t, 2000);
  s3.dispose();
});

test('[业务] resolveExternalSnapshotImages 缓存命中、去重、失败降级透明像素且不接受非法 data URL', async () => {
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
    if (body.url.endsWith('/ok.png')) {
      return { ok: true, blob: async () => ({ size: 10, kind: 'ok' }) };
    }
    if (body.url.endsWith('/bad-mime')) {
      return { ok: true, blob: async () => ({ size: 10, kind: 'svg' }) };
    }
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

  // 再次解析 ok.png 命中缓存不再发起 fetch，失败项不缓存会重试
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

test('[鉴权] rasterizeSnapshotResult 校验 MIME 白名单、字节上限与画布尺寸/像素边界', async () => {
  const sample = new Uint8Array([1, 2, 3, 4]);
  const okWebp = await rasterizeSnapshotResult({ bytes: sample });
  assert.equal(okWebp?.type, 'image/webp');
  const okPng = await rasterizeSnapshotResult({ bytes: sample, mime: 'image/png; charset=binary' });
  assert.equal(okPng?.type, 'image/png');

  // 拒绝危险/未知 MIME、非字符串 MIME、空字节与超限字节
  assert.equal(await rasterizeSnapshotResult({ bytes: sample, mime: 'text/html' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: sample, mime: 'image/svg+xml' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: sample, mime: 'application/javascript' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: sample, mime: 123 }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: new Uint8Array(0), mime: 'image/png' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: new Uint8Array(9 * 1024 * 1024), mime: 'image/png' }), null);
  assert.equal(await rasterizeSnapshotResult({ bytes: 'not-binary', mime: 'image/png' }), null);

  // 拒绝非法/超大 SVG 尺寸与总像素上限（4096*4096 = 16M > 4M），以及空/超大 svgXml
  assert.equal(await rasterizeSnapshotResult({ svgXml: '', outW: 100, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: 0, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: -10, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: NaN, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: 5000, outH: 100 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: '<svg/>', outW: 4096, outH: 4096 }), null);
  assert.equal(await rasterizeSnapshotResult({ svgXml: 'x'.repeat(13 * 1024 * 1024), outW: 10, outH: 10 }), null);
});
