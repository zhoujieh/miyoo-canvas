import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BRIDGE_CHANNEL, BRIDGE_HOST_TYPES, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { cssPlaceholderMarker, snapshotToken } from '@miyoo/schema/snapshot-css';
import {
  assessSnapshotQuality,
  computeSnapshotFingerprint,
  developFrozenSnapshot,
  isMonochromeRgbaSample,
  SNAPSHOT_PRIORITIES,
} from '../../src/board/snapshot-pipeline.mjs';
import { createSnapshotExternalQueue } from '../../src/board/snapshot-external-queue.mjs';
import {
  SNAPSHOT_FORMAT_VERSION,
  createBoardSnapshotController,
  createSnapshotStore,
} from '../../src/board/snapshot-store.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeRgbaGrid({ dominant = [15, 23, 42, 255], accent = [255, 255, 255, 255], accentPixels = 0 } = {}) {
  const total = 16 * 16;
  const buf = new Uint8ClampedArray(total * 4);
  for (let i = 0; i < total; i++) {
    const color = i < accentPixels ? accent : dominant;
    buf[i * 4] = color[0];
    buf[i * 4 + 1] = color[1];
    buf[i * 4 + 2] = color[2];
    buf[i * 4 + 3] = color[3];
  }
  return buf;
}

function makeRichRgba() {
  return makeRgbaGrid({ dominant: [255, 255, 255, 255], accent: [24, 24, 27, 255], accentPixels: 48 });
}

function makeMemoryStore() {
  const records = new Map();
  return {
    records,
    async set(key, blob, { capturedAt = 0, quality = 'good' } = {}) {
      if (quality === 'bad') return false;
      records.set(key, { blob, capturedAt, quality });
      return true;
    },
    async get(key) {
      return records.get(key) ?? null;
    },
    async listSnapshotMeta() {
      return [...records.entries()].map(([snapshotKey, val]) => ({
        boardId: snapshotKey.split('\0')[0],
        snapshotKey,
        capturedAt: val.capturedAt,
        quality: val.quality,
      }));
    },
    async listBoardStates() {
      const m = new Map();
      for (const [k, v] of records) m.set(k.split('\0')[0], v.capturedAt);
      return m;
    },
    async deleteByBoard(boardId) {
      for (const key of [...records.keys()]) {
        if (key.startsWith(boardId + '\0')) records.delete(key);
      }
    },
    async clearProject() { records.clear(); },
    rotateSessionKey() {},
  };
}

describe('snapshot-pipeline 画布级冲印队列生命周期与去重（#210）', () => {
  test('[持久化] snapshot-pipeline：组件卸载或降级不取消冲印，完成后落盘并通知订阅者（#210）', async () => {
    const store = makeMemoryStore();
    const gate = createDeferred();
    let notifyCount = 0;
    let nextUrlId = 0;
    const revoked = [];

    const ctrl = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      changed: () => { notifyCount += 1; },
      store,
      fetchImpl: null,
      developQueueOptions: {
        createObjectURL: () => `blob:snap-${++nextUrlId}`,
        revokeObjectURL: url => revoked.push(url),
        decodeImage: null,
        develop: async frozen => {
          await gate.promise;
          return {
            blob: new Blob([frozen.svgXml], { type: 'image/webp' }),
            quality: 'good',
            stats: { unresolvedStyles: 0, unresolvedFonts: 0, failedImages: 0, totalImages: 0 },
          };
        },
      },
    });

    const key = 'home\0["http://app.local/"]';
    // 模拟活页离场冻结后立即卸载组件（无组件持有 AbortController），冲印仍在后台继续执行。
    const jobPromise = ctrl.submitFrozenSnapshot({
      snapshotKey: key,
      boardId: 'home',
      frozen: { svgXml: '<svg>home-v1</svg>', outW: 390, outH: 844, nonce: '0123456789abcdef' },
      priority: SNAPSHOT_PRIORITIES.OTHER,
    });
    assert.equal(ctrl.snapshotDevelopQueue.hasPendingOrActive(key), true);

    gate.resolve();
    const outcome = await jobPromise;
    assert.equal(outcome.status, 'stored');
    assert.equal(outcome.url, 'blob:snap-1');
    assert.equal(ctrl.peekSnapshot(key), 'blob:snap-1');
    assert.equal(ctrl.hasSnapshot('home'), true);
    assert.equal(ctrl.hasFreshSnapshot('home'), true);
    assert.equal(store.records.has(key), true);
    assert.ok(notifyCount >= 1, '冲印落盘后必须通知画布订阅者以便已挂载/重挂载组件立即取图');
    assert.deepEqual(revoked, []);
  });

  test('[持久化] snapshot-pipeline：快照键失效或换代时取消冲印且绝不落盘（#210）', async () => {
    const store = makeMemoryStore();
    const gates = new Map();
    const revoked = [];
    let urlSeq = 0;

    const ctrl = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      store,
      fetchImpl: null,
      developQueueOptions: {
        concurrency: 2,
        createObjectURL: () => `blob:cancel-${++urlSeq}`,
        revokeObjectURL: url => revoked.push(url),
        decodeImage: null,
        develop: async (frozen, { boardId, signal }) => {
          const gate = createDeferred();
          gates.set(boardId, { gate, signal });
          await gate.promise;
          return {
            blob: new Blob([frozen.svgXml], { type: 'image/webp' }),
            quality: 'good',
            stats: { unresolvedStyles: 0, unresolvedFonts: 0, failedImages: 0, totalImages: 0 },
          };
        },
      },
    });

    const pHome = ctrl.submitFrozenSnapshot({
      snapshotKey: 'home\0v1',
      boardId: 'home',
      frozen: { svgXml: '<svg>home</svg>', outW: 390, outH: 844, nonce: '1111222233334444' },
    });
    const pCart = ctrl.submitFrozenSnapshot({
      snapshotKey: 'cart\0v1',
      boardId: 'cart',
      frozen: { svgXml: '<svg>cart</svg>', outW: 390, outH: 844, nonce: '5555666677778888' },
    });
    await Promise.resolve();

    // 1. 单板刷新失效 invalidateSnapshots('home')：仅取消 home，且底层 signal 已 abort。
    ctrl.invalidateSnapshots('home');
    assert.equal(gates.get('home').signal.aborted, true);
    gates.get('home').gate.resolve();
    assert.equal((await pHome).status, 'cancelled');
    assert.equal(ctrl.hasSnapshot('home'), false);
    assert.equal(store.records.has('home\0v1'), false);

    // 2. 登录代际变化 bumpAuthEpoch：取消剩余在途 cart 任务，绝不写入新代际缓存或 IDB。
    ctrl.bumpAuthEpoch({ clearStore: true });
    assert.equal(gates.get('cart').signal.aborted, true);
    gates.get('cart').gate.resolve();
    assert.equal((await pCart).status, 'cancelled');
    assert.equal(ctrl.hasSnapshot('cart'), false);
    assert.equal(store.records.size, 0);
  });

  test('[业务] snapshot-pipeline：同快照键新指纹替换旧任务，去 nonce 指纹相同跳过冲印（#210）', async () => {
    const store = makeMemoryStore();
    const gates = [];
    let developCalls = 0;

    const ctrl = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      store,
      fetchImpl: null,
      developQueueOptions: {
        createObjectURL: () => `blob:ver-${developCalls}`,
        revokeObjectURL: () => {},
        decodeImage: null,
        develop: async frozen => {
          developCalls += 1;
          const gate = createDeferred();
          gates.push(gate);
          await gate.promise;
          return {
            blob: new Blob([frozen.svgXml], { type: 'image/webp' }),
            quality: 'good',
            stats: { unresolvedStyles: 0, unresolvedFonts: 0, failedImages: 0, totalImages: 0 },
          };
        },
      },
    });

    const key = 'detail\0v1';
    const draftV1 = {
      svgXml: '<svg><img src="data:miyoo-snapshot-img-0-aaaa1111bbbb2222"/><span>v1</span></svg>',
      outW: 390,
      outH: 844,
      nonce: 'aaaa1111bbbb2222',
      externalImages: [{ token: 'data:miyoo-snapshot-img-0-aaaa1111bbbb2222', url: 'https://cdn.example/p.png' }],
    };
    const draftV2 = {
      svgXml: '<svg><img src="data:miyoo-snapshot-img-0-cccc3333dddd4444"/><span>v2</span></svg>',
      outW: 390,
      outH: 844,
      nonce: 'cccc3333dddd4444',
      externalImages: [{ token: 'data:miyoo-snapshot-img-0-cccc3333dddd4444', url: 'https://cdn.example/p.png' }],
    };
    const draftV2DifferentNonce = {
      svgXml: '<svg><img src="data:miyoo-snapshot-img-0-eeee5555ffff6666"/><span>v2</span></svg>',
      outW: 390,
      outH: 844,
      nonce: 'eeee5555ffff6666',
      externalImages: [{ token: 'data:miyoo-snapshot-img-0-eeee5555ffff6666', url: 'https://cdn.example/p.png' }],
    };

    assert.equal(
      computeSnapshotFingerprint(draftV2),
      computeSnapshotFingerprint(draftV2DifferentNonce),
      '仅随机 nonce 不同的两份冻结稿指纹必须一致',
    );

    const first = ctrl.submitFrozenSnapshot({ snapshotKey: key, boardId: 'detail', frozen: draftV1 });
    await Promise.resolve();
    const second = ctrl.submitFrozenSnapshot({ snapshotKey: key, boardId: 'detail', frozen: draftV2 });
    gates[0].resolve();
    assert.equal((await first).status, 'cancelled', '同键新内容任务应立即替换旧在途任务');

    await Promise.resolve();
    gates[1].resolve();
    const secondRes = await second;
    assert.equal(secondRes.status, 'stored');
    assert.equal(developCalls, 2);

    // 第三次仅随机 nonce 变化、DOM 内容未变：直接跳过冲印。
    const thirdRes = await ctrl.submitFrozenSnapshot({ snapshotKey: key, boardId: 'detail', frozen: draftV2DifferentNonce });
    assert.equal(thirdRes.status, 'deduped');
    assert.equal(developCalls, 2);
  });
});

describe('snapshot-pipeline 质量关、跨域样式字体冲印与桥白名单（#210）', () => {
  test('[业务] snapshot-pipeline：16×16 采样 ≥97% 近主色判 bad → 丢弃不落盘（#210）', async () => {
    // 256 像素中有 5 个纯绿圆点像素（251/256 = 98.04% >= 97% 为深蓝底色）→ 判 bad
    const solidDarkBlueWithGreenDot = makeRgbaGrid({
      dominant: [15, 23, 42, 255],
      accent: [34, 197, 94, 255],
      accentPixels: 5,
    });
    assert.equal(isMonochromeRgbaSample(solidDarkBlueWithGreenDot), true);
    assert.equal(assessSnapshotQuality({ rgba: solidDarkBlueWithGreenDot }), 'bad');

    // 正常页面（208/256 = 81.25% 白底 + 48 像素标题与卡片文字）→ 判 good
    const normalPage = makeRichRgba();
    assert.equal(isMonochromeRgbaSample(normalPage), false);
    assert.equal(assessSnapshotQuality({ rgba: normalPage }), 'good');

    // 接入控制器：bad 快照必须丢弃，不写内存也不落盘。
    const store = makeMemoryStore();
    const ctrl = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      store,
      fetchImpl: null,
      developQueueOptions: {
        createObjectURL: () => 'blob:should-not-create',
        revokeObjectURL: () => {},
        decodeImage: null,
        develop: async frozen => developFrozenSnapshot(frozen, {
          boardId: 'broken',
          rasterizeSvg: async () => ({
            rgba: solidDarkBlueWithGreenDot,
            toBlob: async () => new Blob(['bad'], { type: 'image/webp' }),
          }),
        }),
      },
    });

    const res = await ctrl.submitFrozenSnapshot({
      snapshotKey: 'broken\0v1',
      boardId: 'broken',
      frozen: { svgXml: '<svg/>', outW: 390, outH: 844, nonce: '0123456789abcdef' },
    });
    assert.equal(res.status, 'bad');
    assert.equal(ctrl.hasSnapshot('broken'), false);
    assert.equal(store.records.size, 0);
  });

  test('[业务] snapshot-pipeline：缺样式缺字体或外链图失败率超 25% 判 partial（#210）', () => {
    const rgba = makeRichRgba();
    assert.equal(assessSnapshotQuality({ rgba, unresolvedStyles: 1 }), 'partial');
    assert.equal(assessSnapshotQuality({ rgba, unresolvedFonts: 1 }), 'partial');
    assert.equal(assessSnapshotQuality({ rgba, pendingImages: 1 }), 'partial');
    // 4 张外链图失败 1 张（25%，未超 25%）→ good；失败 2 张（50% > 25%）→ partial
    assert.equal(assessSnapshotQuality({ rgba, failedImages: 1, totalImages: 4 }), 'good');
    assert.equal(assessSnapshotQuality({ rgba, failedImages: 2, totalImages: 4 }), 'partial');
  });

  test('[持久化] snapshot-controller：hasFreshSnapshot 只认 good 且同键 partial 不覆盖 good（#210）', () => {
    const store = makeMemoryStore();
    let clock = 10_000;
    const ctrl = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      store,
      fetchImpl: null,
      now: () => clock,
    });

    const key = 'home\0v1';
    // 先写入 partial：hasSnapshot=true（可作过桥图），但 hasGoodSnapshot 与 hasFreshSnapshot 均为 false。
    assert.equal(ctrl.setSnapshot(key, 'blob:partial-1', { blob: new Blob(['p1']), quality: 'partial' }), true);
    assert.equal(ctrl.hasSnapshot('home'), true);
    assert.equal(ctrl.hasGoodSnapshot('home'), false);
    assert.equal(ctrl.hasFreshSnapshot('home', clock), false);

    // 活页纠正产出 good：覆盖 partial，hasGoodSnapshot 与 hasFreshSnapshot 均变为 true。
    assert.equal(ctrl.setSnapshot(key, 'blob:good-1', { blob: new Blob(['g1']), quality: 'good' }), true);
    assert.equal(ctrl.peekSnapshot(key), 'blob:good-1');
    assert.equal(ctrl.hasGoodSnapshot('home'), true);
    assert.equal(ctrl.hasFreshSnapshot('home', clock), true);

    // 时间推进 10 小时（超过保鲜期）：hasFreshSnapshot 变为 false，但 hasGoodSnapshot 仍保持 true。
    const tenHoursLater = clock + 10 * 3600_000;
    assert.equal(ctrl.hasFreshSnapshot('home', tenHoursLater), false);
    assert.equal(ctrl.hasGoodSnapshot('home'), true);

    // 同一 snapshotKey 下后续若因网络抖动产出 partial，绝不覆盖已有 good。
    assert.equal(ctrl.setSnapshot(key, 'blob:partial-2', { blob: new Blob(['p2']), quality: 'partial' }), false);
    assert.equal(ctrl.peekSnapshot(key), 'blob:good-1');
    assert.equal(store.records.get(key).quality, 'good');

    // 刷新版本变化（invalidateSnapshots）后，允许新版本先写入 partial。
    ctrl.invalidateSnapshots('home');
    assert.equal(ctrl.setSnapshot(key, 'blob:partial-new-rev', { blob: new Blob(['p3']), quality: 'partial' }), true);
    assert.equal(ctrl.peekSnapshot(key), 'blob:partial-new-rev');
    assert.equal(ctrl.hasFreshSnapshot('home', clock), false);
  });

  test('[持久化] snapshot-pipeline：冲印补全跨域样式、递归 @import 与已用图标字体（#210）', async () => {
    const nonce = 'abcdef0123456789';
    const cssTok = snapshotToken('css', 0, nonce);
    const imgTok = snapshotToken('img', 0, nonce);
    const requests = [];

    const externalQueue = createSnapshotExternalQueue({
      imageEndpoint: '/api/snapshot-image',
      assetEndpoint: '/api/snapshot-asset',
      blobToDataUrl: async () => 'data:image/webp;base64,UklGRh4AAABXRUJQ',
      fetchFn: async (endpoint, init) => {
        const body = JSON.parse(init.body);
        requests.push({ endpoint, headers: init.headers, body });
        if (endpoint === '/api/snapshot-asset' && body.kind === 'css' && body.url.endsWith('/app.css')) {
          return {
            ok: true,
            headers: new Map([['content-type', 'text/css']]),
            text: async () => '@import "./icons.css";\n.hero > .banner { background: url("./bg.jpg"); }',
          };
        }
        if (endpoint === '/api/snapshot-asset' && body.kind === 'css' && body.url.endsWith('/icons.css')) {
          return {
            ok: true,
            headers: new Map([['content-type', 'text/css']]),
            text: async () => `
              @font-face { font-family: "ShopIcon"; src: url("../fonts/shop.woff2") format("woff2"); }
              @font-face { font-family: "UnusedIcon"; src: url("../fonts/unused.woff2") format("woff2"); }
              .ic::before { content: "<ok>"; }
            `,
          };
        }
        if (endpoint === '/api/snapshot-asset' && body.kind === 'font' && body.url.endsWith('/shop.woff2')) {
          return {
            ok: true,
            headers: new Map([['content-type', 'font/woff2']]),
            arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
          };
        }
        if (endpoint === '/api/snapshot-image') {
          return { ok: true, blob: async () => new Blob([new Uint8Array([9, 9])], { type: 'image/webp' }) };
        }
        return { ok: false, status: 404 };
      },
    });

    let renderedXml = '';
    const out = await developFrozenSnapshot({
      svgXml: `<svg><style data-miyoo-ext-css="${cssTok}">${cssPlaceholderMarker(cssTok)}</style><img src="${imgTok}"/></svg>`,
      outW: 780,
      outH: 1688,
      nonce,
      externalStyles: [{ token: cssTok, href: 'https://cdn.example/css/app.css' }],
      externalFonts: [],
      externalImages: [{ token: imgTok, url: 'https://cdn.example/img/hero.png' }],
      usedFontFamilies: ['shopicon'],
      quality: { unresolvedStyles: 0, unresolvedFonts: 0, droppedImages: 0 },
    }, {
      boardId: 'home',
      externalQueue,
      pageToken: 'page-tok-1',
      rasterizeSvg: async ({ svgXml }) => {
        renderedXml = svgXml;
        return { rgba: makeRichRgba(), blob: new Blob(['webp-ok'], { type: 'image/webp' }) };
      },
    });

    assert.equal(out.quality, 'good');
    assert.ok(requests.every(r => r.headers['X-Miyoo-Page-Token'] === 'page-tok-1'));
    assert.equal(requests.some(r => String(r.body.url).includes('unused.woff2')), false, '未使用的字体不得请求代拉端点');
    assert.ok(renderedXml.includes('data:font/woff2;base64,AQIDBA=='), '已用图标字体应转为 base64 data URL 填入');
    assert.ok(!renderedXml.includes('bg.jpg'), '代拉样式表中的非字体 url() 必须替换为透明像素');
    assert.ok(renderedXml.includes('.hero &gt; .banner') && renderedXml.includes('&lt;ok&gt;'), '填入 SVG 的 CSS 必须经 XML 转义');
    assert.ok(renderedXml.includes('data:image/webp;base64,UklGRh4AAABXRUJQ'));
  });

  test('[业务] board-bridge：接收 safe-area 脏信号 → 透传给内容变更订阅者（#210）', async t => {
    const savedWin = globalThis.window;
    const savedDoc = globalThis.document;
    const winListeners = new Map();
    const postedToFrame = [];
    const fakeContentWin = { postMessage: msg => postedToFrame.push(msg) };

    globalThis.window = {
      location: { pathname: '/' },
      devicePixelRatio: 1,
      addEventListener: (name, fn) => winListeners.set(name, fn),
      removeEventListener: name => winListeners.delete(name),
    };
    globalThis.document = {
      querySelector: () => null,
      hasFocus: () => false,
    };
    let activeFrame = null;
    t.after(() => {
      activeFrame?.close();
      globalThis.window = savedWin;
      globalThis.document = savedDoc;
    });

    const { connect } = await loadBundledModule('src/board/board-bridge.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    const iframeListeners = new Map();
    const fakeIframe = {
      contentWindow: fakeContentWin,
      dataset: {},
      clientWidth: 390,
      clientHeight: 844,
      isConnected: true,
      closest: () => null,
      addEventListener: (name, fn) => iframeListeners.set(name, fn),
      removeEventListener: name => iframeListeners.delete(name),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }),
    };

    const bridgeOrigin = 'http://web.demo.miyoo.localhost:47631';
    const frame = connect(
      fakeIframe,
      { url: bridgeOrigin + '/home', bridgeOrigin },
      'home',
      () => {},
      () => {},
    );
    activeFrame = frame;

    const dirtyEvents = [];
    frame.subscribeContentChange((reason, rev) => dirtyEvents.push({ reason, rev }));

    // 1. iframe load → HELLO → 宿主回 INIT(frameId, token) → STATE 就绪
    iframeListeners.get('load')();
    const onMessage = winListeners.get('message');
    onMessage({
      source: fakeContentWin,
      origin: bridgeOrigin,
      data: { channel: BRIDGE_CHANNEL, type: BRIDGE_PAGE_TYPES.HELLO, sandboxed: false, containerBound: null },
    });
    const initMsg = postedToFrame.find(m => m.type === BRIDGE_HOST_TYPES.INIT);
    assert.ok(initMsg);

    onMessage({
      source: fakeContentWin,
      origin: bridgeOrigin,
      data: {
        channel: BRIDGE_CHANNEL,
        type: BRIDGE_PAGE_TYPES.STATE,
        frameId: initMsg.frameId,
        token: initMsg.token,
        state: { sandboxed: false, route: '/home', scrollX: 0, scrollY: 0, viewport: { w: 390, h: 844 } },
      },
    });
    assert.equal(frame.ready, true);

    // 2. 子页上报 reason: 'safe-area' 的 SNAPSHOT_DIRTY，宿主白名单放行并通知订阅者
    onMessage({
      source: fakeContentWin,
      origin: bridgeOrigin,
      data: {
        channel: BRIDGE_CHANNEL,
        type: BRIDGE_PAGE_TYPES.SNAPSHOT_DIRTY,
        frameId: initMsg.frameId,
        token: initMsg.token,
        reason: 'safe-area',
        revision: 7,
      },
    });
    assert.equal(frame.contentRevision, 7);
    assert.deepEqual(dirtyEvents, [{ reason: 'safe-area', rev: 7 }]);
  });

  test('[代理] board-bridge：沙盒帧 HELLO 早于 load 到达 → load 后补消费完成握手（#212）', async t => {
    const savedWin = globalThis.window;
    const savedDoc = globalThis.document;
    const winListeners = new Map();
    const postedToFrame = [];
    const fakeContentWin = { postMessage: (msg, target) => postedToFrame.push({ msg, target }) };

    globalThis.window = {
      location: { pathname: '/' },
      devicePixelRatio: 1,
      addEventListener: (name, fn) => winListeners.set(name, fn),
      removeEventListener: name => winListeners.delete(name),
    };
    globalThis.document = { querySelector: () => null, hasFocus: () => false };
    let activeFrame = null;
    t.after(() => {
      activeFrame?.close();
      globalThis.window = savedWin;
      globalThis.document = savedDoc;
    });

    const { connect } = await loadBundledModule('src/board/board-bridge.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    const iframeListeners = new Map();
    const fakeIframe = {
      src: 'http://sandbox.demo.miyoo.localhost:47631/?state=err',
      getAttribute: name => (name === 'src' ? fakeIframe.src : null),
      contentWindow: fakeContentWin,
      dataset: {},
      clientWidth: 390,
      clientHeight: 844,
      isConnected: true,
      closest: () => null,
      addEventListener: (name, fn) => iframeListeners.set(name, fn),
      removeEventListener: name => iframeListeners.delete(name),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }),
    };

    const statuses = [];
    const bridgeOrigin = 'http://sandbox.demo.miyoo.localhost:47631';
    activeFrame = connect(fakeIframe, { url: fakeIframe.src, bridgeOrigin }, 'err-1', () => {}, s => statuses.push(s));
    const onMessage = winListeners.get('message');

    // 跨进程沙盒帧 pageshow 的 HELLO 先于父页 iframe load 到达：先暂存，load 触发后立即发 INIT 并完成 STATE 就绪。
    onMessage({
      source: fakeContentWin,
      origin: 'null',
      data: { channel: BRIDGE_CHANNEL, type: BRIDGE_PAGE_TYPES.HELLO, sandboxed: true, containerBound: false },
    });
    assert.equal(postedToFrame.length, 0);

    iframeListeners.get('load')();
    assert.equal(postedToFrame.length, 1);
    assert.equal(postedToFrame[0].target, '*');
    assert.equal(postedToFrame[0].msg.type, BRIDGE_HOST_TYPES.INIT);

    onMessage({
      source: fakeContentWin,
      origin: 'null',
      data: {
        channel: BRIDGE_CHANNEL,
        type: BRIDGE_PAGE_TYPES.STATE,
        frameId: postedToFrame[0].msg.frameId,
        token: postedToFrame[0].msg.token,
        state: { sandboxed: true, route: '/?state=err', scrollX: 0, scrollY: 0, viewport: { w: 390, h: 844 } },
      },
    });
    assert.equal(activeFrame.ready, true);
    assert.equal(fakeIframe.dataset.miyooBridge, 'sandboxed');
    assert.equal(statuses.at(-1), 'ready');
  });
});

describe('snapshot-store 持久化质量字段与格式版本淘汰（#210/#211/#212）', () => {
  test('[持久化] snapshot-store：v3 兼容无 quality 字段并自动淘汰 v2 及更早旧版记录（#212）', async () => {
    assert.equal(SNAPSHOT_FORMAT_VERSION, 3);
    const tables = new Map();
    const fakeIdb = {
      open() {
        const req = { result: null, onupgradeneeded: null, onsuccess: null };
        queueMicrotask(() => {
          if (!tables.has('snapshots')) tables.set('snapshots', new Map());
          const table = tables.get('snapshots');
          req.result = {
            objectStoreNames: { contains: name => tables.has(name) },
            createObjectStore: name => { tables.set(name, new Map()); return {}; },
            close() {},
            transaction() {
              const tx = { oncomplete: null, onerror: null, onabort: null };
              let pending = 0;
              let done = false;
              const finish = () => {
                if (pending === 0 && !done) { done = true; queueMicrotask(() => tx.oncomplete?.()); }
              };
              const wrap = fn => {
                pending += 1;
                const r = { result: undefined, onsuccess: null };
                queueMicrotask(() => { r.result = fn(); r.onsuccess?.(); pending -= 1; finish(); });
                return r;
              };
              queueMicrotask(finish);
              return {
                set oncomplete(fn) { tx.oncomplete = fn; },
                set onerror(fn) { tx.onerror = fn; },
                set onabort(fn) { tx.onabort = fn; },
                objectStore: () => ({
                  get: k => wrap(() => table.get(k)),
                  put: v => wrap(() => { table.set(v.id, structuredClone(v)); return v.id; }),
                  delete: k => wrap(() => { table.delete(k); }),
                  getAll: () => wrap(() => [...table.values()].map(x => structuredClone(x))),
                }),
              };
            },
          };
          req.onsuccess?.();
        });
        return req;
      },
    };

    const clock = 20_000;
    const context = { origin: 'http://127.0.0.1:47631', projectSlug: 'shop', isPublicReview: false, authEpoch: 0 };
    const store = createSnapshotStore({ indexedDB: fakeIdb, now: () => clock });

    assert.equal(await store.set('b0\0v1', new Blob(['bad']), { quality: 'bad', context }), false);
    assert.equal(await store.set('b1\0v1', new Blob(['partial-img']), { quality: 'partial', context }), true);
    const loadedPartial = await store.get('b1\0v1', { context });
    assert.equal(loadedPartial.quality, 'partial');

    const rawTable = tables.get('snapshots');
    const template = structuredClone([...rawTable.values()][0]);
    assert.equal(template.formatVersion, SNAPSHOT_FORMAT_VERSION);

    // 1. formatVersion === SNAPSHOT_FORMAT_VERSION 且缺失 quality 字段：默认视为 good。
    const v2NoQuality = structuredClone(template);
    v2NoQuality.id = template.id.replace('b1\0v1', 'v2ok\0v1');
    v2NoQuality.boardId = 'v2ok';
    v2NoQuality.snapshotKey = 'v2ok\0v1';
    delete v2NoQuality.quality;
    rawTable.set(v2NoQuality.id, v2NoQuality);

    const loadedV2NoQuality = await store.get('v2ok\0v1', { context });
    assert.equal(loadedV2NoQuality?.quality, 'good');

    // 2. 缺失 formatVersion 或 formatVersion < SNAPSHOT_FORMAT_VERSION 的旧版残留记录：读取与列表扫描自动淘汰清理。
    const legacyNoVerGet = structuredClone(template);
    legacyNoVerGet.id = template.id.replace('b1\0v1', 'old-get\0v1');
    legacyNoVerGet.boardId = 'old-get';
    legacyNoVerGet.snapshotKey = 'old-get\0v1';
    delete legacyNoVerGet.formatVersion;
    rawTable.set(legacyNoVerGet.id, legacyNoVerGet);

    const legacyNoVerList = structuredClone(template);
    legacyNoVerList.id = template.id.replace('b1\0v1', 'old-nover\0v1');
    legacyNoVerList.boardId = 'old-nover';
    legacyNoVerList.snapshotKey = 'old-nover\0v1';
    delete legacyNoVerList.formatVersion;
    rawTable.set(legacyNoVerList.id, legacyNoVerList);

    const legacyV1List = structuredClone(template);
    legacyV1List.id = template.id.replace('b1\0v1', 'old-v1\0v1');
    legacyV1List.boardId = 'old-v1';
    legacyV1List.snapshotKey = 'old-v1\0v1';
    legacyV1List.formatVersion = 1;
    rawTable.set(legacyV1List.id, legacyV1List);

    const legacyV2List = structuredClone(template);
    legacyV2List.id = template.id.replace('b1\0v1', 'old-v2\0v1');
    legacyV2List.boardId = 'old-v2';
    legacyV2List.snapshotKey = 'old-v2\0v1';
    legacyV2List.formatVersion = 2;
    rawTable.set(legacyV2List.id, legacyV2List);

    assert.equal(await store.get('old-get\0v1', { context }), null);
    assert.equal(rawTable.has(legacyNoVerGet.id), false, 'get 遇到旧格式记录应立即从 IDB 删除');

    const ctrl = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      store,
      fetchImpl: null,
      now: () => clock,
    });
    ctrl.configureSnapshotStore(context);
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(ctrl.hasSnapshot('b1'), true);
    assert.equal(ctrl.hasFreshSnapshot('b1', clock), false, '索引恢复后 partial 快照不算 fresh');
    assert.equal(ctrl.hasSnapshot('v2ok'), true);
    assert.equal(ctrl.hasGoodSnapshot('v2ok'), true);
    assert.equal(ctrl.hasFreshSnapshot('v2ok', clock), true, '当前格式版本无 quality 字段默认 good');
    assert.equal(ctrl.hasSnapshot('old-nover'), false, '无 formatVersion 旧记录不得恢复为快照');
    assert.equal(ctrl.hasSnapshot('old-v1'), false, '低 formatVersion 旧记录不得恢复为快照');
    assert.equal(ctrl.hasSnapshot('old-v2'), false, 'v2 视口翻倍旧记录不得恢复为快照');
    assert.equal(rawTable.has(legacyNoVerList.id), false, '列表扫描应批量清理无 formatVersion 旧记录');
    assert.equal(rawTable.has(legacyV1List.id), false, '列表扫描应批量清理低 formatVersion 旧记录');
    assert.equal(rawTable.has(legacyV2List.id), false, '列表扫描应批量清理 v2 旧记录');
    assert.equal((await store.listBoardStates({ context })).has('old-nover'), false);
    assert.equal((await store.listBoardStates({ context })).has('old-v1'), false);
  });

  test('[持久化] snapshot-controller：prewarmBoardSnapshots 受控并发解码入内存缓存且零网络请求（#210）', async () => {
    const store = makeMemoryStore();
    await store.set('p1\0v1', new Blob(['img1']), { capturedAt: 1000, quality: 'good' });
    await store.set('p2\0v1', new Blob(['img2']), { capturedAt: 1100, quality: 'good' });
    await store.set('p3\0v1', new Blob(['img3']), { capturedAt: 1200, quality: 'good' });
    await store.set('p4\0v1', new Blob(['img4']), { capturedAt: 1300, quality: 'partial' });

    let fetchCalls = 0;
    let activeDecode = 0;
    let maxActiveDecode = 0;
    const decodeGates = [];
    let urlSeq = 0;
    const revoked = [];

    let twoEnteredResolve;
    const twoEntered = new Promise(resolve => { twoEnteredResolve = resolve; });

    const ctrl = createBoardSnapshotController({
      isPublicReviewRef: { current: false },
      store,
      fetchImpl: async () => { fetchCalls += 1; throw new Error('prewarm 严禁触发任何网络请求'); },
      prewarmOptions: {
        createObjectURL: () => `blob:prewarm-${++urlSeq}`,
        revokeObjectURL: url => revoked.push(url),
        decodeImage: async () => {
          activeDecode += 1;
          maxActiveDecode = Math.max(maxActiveDecode, activeDecode);
          const gate = createDeferred();
          decodeGates.push(gate);
          if (decodeGates.length === 2) twoEnteredResolve();
          await gate.promise;
          activeDecode -= 1;
        },
      },
    });
    ctrl.configureSnapshotStore({ origin: 'http://127.0.0.1:47631', projectSlug: 'shop', isPublicReview: false });

    // p1 已在内存缓存中：预热应直接跳过，不重复读取或解码。
    ctrl.setSnapshot('p1\0v1', 'blob:already-cached', { quality: 'good', persist: false });

    const run1 = ctrl.prewarmBoardSnapshots(['p1', 'p2', 'p3', 'p4', 'missing']);
    // 连续悬停重复触发同一批画板：在途 key 去重，不启动重复解码。
    const run2 = ctrl.prewarmBoardSnapshots(['p2', 'p3']);

    // 等待前 2 个解码任务进入队列，验证并发上限 <= 2。
    await twoEntered;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(activeDecode, 2);
    assert.equal(maxActiveDecode, 2);

    while (decodeGates.length > 0) {
      const batch = decodeGates.splice(0, decodeGates.length);
      for (const g of batch) g.resolve();
      await new Promise(resolve => setImmediate(resolve));
    }

    const [warmed1, warmed2] = await Promise.all([run1, run2]);
    assert.equal(warmed1, 3, 'p2/p3/p4 共 3 块未命中内存的持久化快照完成预热');
    assert.equal(warmed2, 0, '在途重复悬停不重复解码');
    assert.equal(maxActiveDecode, 2, '预热解码并发严格不超过 2');
    assert.equal(fetchCalls, 0, '预热全程零网络请求');
    assert.equal(ctrl.peekSnapshot('p1\0v1'), 'blob:already-cached');
    assert.equal(ctrl.peekSnapshot('p2\0v1'), 'blob:prewarm-1');
    assert.equal(ctrl.peekSnapshot('p3\0v1'), 'blob:prewarm-2');
    assert.equal(ctrl.peekSnapshot('p4\0v1'), 'blob:prewarm-3');
    assert.equal(ctrl.getSnapshotQuality('p4\0v1'), 'partial');
    assert.equal(revoked.length, 0);
  });
});
