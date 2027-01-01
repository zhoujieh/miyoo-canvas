import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import {
  createFrameContexts,
  DEFAULT_FRAME_CONTEXT_LIFETIME,
  DEFAULT_FRAME_CONTEXT_TIMEOUT,
} from '../src/domains/proxy-snapshot/frame-context.mjs';
import { startFrameLoader } from '../src/domains/proxy-snapshot/frame-loader.mjs';

const canvas = 'http://canvas.example';
const origin = 'http://proxy.example';
function bind(frames, nonce, boardId, extra = {}) {
  return frames.bind({
    method: 'POST',
    headers: {
      origin: canvas, 'sec-fetch-site': 'same-origin', 'x-miyoo-origin': origin,
      'x-miyoo-frame': nonce, 'x-miyoo-board': encodeURIComponent(boardId), ...extra,
    },
  }, canvas);
}

test('[鉴权] 不同文档可先预加载脚本或先到宿主确认，拒绝异源、重复和越权确认', async () => {
  const frames = createFrameContexts();
  const { nonce: phone } = frames.issue(origin);
  const { nonce: tablet } = frames.issue(origin);
  assert.notEqual(phone, tablet);
  assert.equal(await frames.take(phone, canvas, new EventEmitter()), null);
  const loading = frames.take(phone, origin, new EventEmitter());
  assert.equal(bind(frames, phone, 'wrong', { 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(bind(frames, phone, 'wrong', { 'x-miyoo-origin': canvas }), 404);
  assert.equal(bind(frames, tablet, '平板'), 204);
  assert.equal(await frames.take(tablet, origin, new EventEmitter()), '平板');
  assert.equal(await frames.take(phone, origin, new EventEmitter()), null);
  assert.equal(bind(frames, phone, '手机'), 204);
  assert.equal(await loading, '手机');
  assert.equal(bind(frames, phone, '迟到的回复'), 404);
});

test('[业务] 超时、关闭、取消或超过容量只放行无身份脚本，回收后不复用旧票据', async () => {
  const frames = createFrameContexts({ timeout: 20, lifetime: 40, limit: 1 });
  const { nonce } = frames.issue(origin);
  assert.equal(frames.issue(origin), null);
  const pending = frames.take(nonce, origin, new EventEmitter());
  await delay(50);
  assert.equal(await pending, null);
  assert.equal(bind(frames, nonce, 'expired'), 404);
  const { nonce: unused } = frames.issue(origin);
  await delay(60);
  assert.equal(bind(frames, unused, 'expired'), 404);
  const response = new EventEmitter();
  const { nonce: cancelled } = frames.issue(origin);
  const aborted = frames.take(cancelled, origin, response);
  response.emit('close');
  assert.equal(await aborted, null);
  assert.equal(bind(frames, cancelled, 'stale'), 404);
  const { nonce: next } = frames.issue(origin);
  assert.ok(next && next !== cancelled);
  const last = frames.take(next, origin, new EventEmitter());
  frames.close();
  assert.equal(await last, null);
});

test('[代理] 子页只可按自身代理来源放弃绑定，不能影响其他文档或覆盖已有确认', async () => {
  const frames = createFrameContexts();
  const { nonce: unbound, release: cancel } = frames.issue(origin);
  const { nonce: bound, release: late } = frames.issue(origin);
  const child = frames.take(unbound, origin, new EventEmitter());
  assert.equal(bind(frames, late, '', { 'x-miyoo-origin': canvas }), 404);
  assert.equal(bind(frames, bound, 'phone'), 204);
  assert.equal(bind(frames, late, ''), 404);
  assert.equal(bind(frames, cancel, ''), 204);
  assert.equal(await child, null);
  assert.equal(bind(frames, unbound, 'phone'), 404);
  assert.equal(await frames.take(bound, origin, new EventEmitter()), 'phone');
  frames.close();
});

test('[业务] 父桥转交的放行凭据仅能取消自己文档的等待，不绑定父画板或消费其他身份', async () => {
  const frames = createFrameContexts();
  const child = frames.issue(origin);
  const other = frames.issue(origin);
  assert.match(child.release, /^[a-f0-9]{36}$/);
  assert.doesNotMatch(child.nonce, /^[a-f0-9]{36}$/);
  assert.notEqual(child.release, other.release);
  assert.equal(await frames.take(child.release, origin, new EventEmitter()), null);
  const loading = frames.take(child.nonce, origin, new EventEmitter());
  assert.equal(bind(frames, child.release, 'parent', { origin: 'https://outside.example' }), 403);
  assert.equal(bind(frames, child.release, 'parent', { 'x-miyoo-origin': canvas }), 404);
  assert.equal(bind(frames, child.release, 'parent'), 204);
  assert.equal(await loading, null);
  assert.equal(bind(frames, child.release, 'parent'), 404);
  assert.equal(bind(frames, child.nonce, 'parent'), 404);
  assert.equal(bind(frames, other.nonce, 'tablet'), 204);
  assert.equal(bind(frames, other.release, 'parent'), 404);
  assert.equal(await frames.take(other.nonce, origin, new EventEmitter()), 'tablet');
  frames.close();
});

test('[业务] 子页放行早于预加载，或请求已取消时，不留下可重用的凭据', async () => {
  const frames = createFrameContexts({ limit: 1 });
  const early = frames.issue(origin);
  assert.equal(bind(frames, early.release, 'parent'), 204);
  assert.equal(await frames.take(early.nonce, origin, new EventEmitter()), null);
  const cancelled = frames.issue(origin);
  const response = new EventEmitter();
  const loading = frames.take(cancelled.nonce, origin, response);
  response.emit('close');
  assert.equal(await loading, null);
  assert.equal(bind(frames, cancelled.release, 'parent'), 404);
  assert.equal(bind(frames, cancelled.nonce, 'parent'), 404);
  assert.ok(frames.issue(origin));
  frames.close();
});

test('[业务] frame-context：默认放宽为 timeout=9000 与 lifetime=20000，假时钟精确边界校验（#198）', async t => {
  assert.equal(DEFAULT_FRAME_CONTEXT_TIMEOUT, 9000);
  assert.equal(DEFAULT_FRAME_CONTEXT_LIFETIME, 20000);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const frames = createFrameContexts();
  t.after(() => frames.close());

  // 1) 未 take 的预发凭证在 19999ms 仍有效，到 20000ms 才过期失效。
  const issuedKeep = frames.issue(origin);
  t.mock.timers.tick(19999);
  assert.equal(bind(frames, issuedKeep.nonce, 'still-alive'), 204);
  assert.equal(await frames.take(issuedKeep.nonce, origin, new EventEmitter()), 'still-alive');

  const issuedExpire = frames.issue(origin);
  t.mock.timers.tick(20000);
  assert.equal(bind(frames, issuedExpire.nonce, 'too-late'), 404);

  // 2) 已 take 的握手在 8999ms 内可成功绑定，到 9000ms 才超时退化。
  const takingOk = frames.issue(origin);
  const pOk = frames.take(takingOk.nonce, origin, new EventEmitter());
  t.mock.timers.tick(8999);
  assert.equal(bind(frames, takingOk.nonce, 'bound-at-8999'), 204);
  assert.equal(await pOk, 'bound-at-8999');
  assert.equal(frames.stats().timeoutDegradations, 0);

  const takingTimeout = frames.issue(origin);
  const pTimeout = frames.take(takingTimeout.nonce, origin, new EventEmitter());
  t.mock.timers.tick(9000);
  assert.equal(await pTimeout, null);
  assert.equal(frames.stats().timeoutDegradations, 1);
});

test('[业务] frame-context：take() 放宽默认超时并记录 toolsOnly 超时退化计数（#182）', async () => {
  // 默认超时放宽至 3500ms：在 1600ms 内仍可成功绑定（原 1500ms 会超时退化）。
  const defaultFrames = createFrameContexts();
  assert.equal(defaultFrames.stats().timeoutDegradations, 0);
  const { nonce: slowNonce } = defaultFrames.issue(origin);
  const slowTaking = defaultFrames.take(slowNonce, origin, new EventEmitter());
  await delay(30);
  assert.equal(bind(defaultFrames, slowNonce, 'slow-board'), 204);
  assert.equal(await slowTaking, 'slow-board');
  assert.equal(defaultFrames.stats().timeoutDegradations, 0);
  defaultFrames.close();

  // 真实超时递增 timeoutDegradations；response 提前 close 不计入超时退化。
  const shortFrames = createFrameContexts({ timeout: 25, lifetime: 200 });
  const { nonce: t1 } = shortFrames.issue(origin);
  const pending1 = shortFrames.take(t1, origin, new EventEmitter());
  await delay(50);
  assert.equal(await pending1, null);
  assert.equal(shortFrames.stats().timeoutDegradations, 1);
  assert.equal(typeof shortFrames.stats().lastTimeoutAt, 'number');

  const { nonce: t2 } = shortFrames.issue(origin);
  const res2 = new EventEmitter();
  const pending2 = shortFrames.take(t2, origin, res2);
  res2.emit('close');
  assert.equal(await pending2, null);
  assert.equal(shortFrames.stats().timeoutDegradations, 1);
  shortFrames.close();
});

test('[业务] frame-loader：board-request 按 150ms 短间隔重试并在接管/DOMContentLoaded/pagehide 停表（#182）', () => {
  function runLoader() {
    const attrs = new Set();
    const docListeners = new Map();
    const winListeners = new Map();
    const posted = [];
    const timers = new Map();
    let nextId = 1;
    const script = {
      dataset: { miyooCanvasOrigin: canvas, miyooFrame: '11111111-2222-3333-4444-555555555555' },
    };
    const doc = {
      currentScript: script,
      documentElement: {
        setAttribute: name => attrs.add(name),
        hasAttribute: name => attrs.has(name),
        style: { setProperty() {} },
      },
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    };
    const parentWin = { postMessage: (msg, target) => posted.push({ msg, target }) };
    const sandbox = {
      document: doc,
      parent: parentWin,
      top: parentWin,
      location: { ancestorOrigins: [canvas] },
      MutationObserver: class { observe() {} },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      setTimeout(fn, ms) {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    };
    sandbox.window = sandbox;
    sandbox.window.origin = origin;
    vm.runInNewContext(`(${startFrameLoader.toString()})();`, sandbox);
    return {
      posted,
      attrs,
      timers,
      tick() {
        for (const [id, { fn }] of [...timers.entries()]) {
          timers.delete(id);
          fn();
        }
      },
      emitDoc(type) { for (const fn of docListeners.get(type) ?? []) fn(); },
      emitWin(type) { for (const fn of winListeners.get(type) ?? []) fn(); },
    };
  }

  // 1) 桥脚本接管（data-miyoo-bridge）时停止重试。
  const byBridge = runLoader();
  assert.equal(byBridge.posted.length, 1);
  assert.equal(byBridge.timers.size, 1);
  assert.equal([...byBridge.timers.values()][0].ms, 150);
  byBridge.tick();
  assert.equal(byBridge.posted.length, 2);
  assert.equal(byBridge.timers.size, 1);
  byBridge.attrs.add('data-miyoo-bridge');
  byBridge.tick();
  assert.equal(byBridge.posted.length, 2);
  assert.equal(byBridge.timers.size, 0);

  // 2) DOMContentLoaded 停表并发送 content-ready。
  const byDcl = runLoader();
  byDcl.emitDoc('DOMContentLoaded');
  assert.equal(byDcl.timers.size, 0);
  assert.equal(byDcl.posted.at(-1).msg.type, 'content-ready');

  // 3) pagehide 清理定时器避免泄漏。
  const byPagehide = runLoader();
  byPagehide.emitWin('pagehide');
  assert.equal(byPagehide.timers.size, 0);

  // 4) content-ready 优先从 script[data-miyoo-viewport-fit] 读取，否则回退 meta[name="viewport"]。
  function runLoaderWithDom({ scriptFit, metaContent } = {}) {
    const docListeners = new Map();
    const posted = [];
    const saved = {
      document: globalThis.document,
      parent: globalThis.parent,
      top: globalThis.top,
      window: globalThis.window,
      location: globalThis.location,
      addEventListener: globalThis.addEventListener,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      MutationObserver: globalThis.MutationObserver,
    };
    const fakeParent = { postMessage(msg, origin) { posted.push({ msg, origin }); } };
    const fakeWin = { origin: 'http://app.local' };
    globalThis.window = fakeWin;
    globalThis.parent = fakeParent;
    globalThis.top = fakeParent;
    globalThis.location = { ancestorOrigins: ['http://canvas.local'] };
    globalThis.addEventListener = () => {};
    globalThis.setTimeout = () => 0;
    globalThis.clearTimeout = () => {};
    globalThis.MutationObserver = class { observe() {} };
    globalThis.document = {
      currentScript: { dataset: { miyooCanvasOrigin: 'http://canvas.local', miyooFrame: '11111111-1111-4111-8111-111111111111' } },
      documentElement: { setAttribute() {}, hasAttribute: () => false },
      addEventListener(type, fn) { docListeners.set(type, [...(docListeners.get(type) ?? []), fn]); },
      querySelector: sel => (sel === 'script[data-miyoo-viewport-fit]' && scriptFit
        ? { dataset: { miyooViewportFit: scriptFit } }
        : null),
      querySelectorAll: sel => {
        if (sel === 'meta[name="viewport" i]' && metaContent) {
          return [{ getAttribute: name => (name === 'content' ? metaContent : null) }];
        }
        return [];
      },
    };
    try {
      startFrameLoader();
      for (const fn of docListeners.get('DOMContentLoaded') ?? []) fn();
      return posted.find(p => p.msg.type === 'content-ready')?.msg;
    } finally {
      Object.assign(globalThis, saved);
    }
  }
  assert.equal(runLoaderWithDom({ scriptFit: 'cover', metaContent: 'width=device-width, viewport-fit=contain' })?.viewportFit, 'cover');
  assert.equal(runLoaderWithDom({ metaContent: 'width=device-width, initial-scale=1, viewport-fit=cover' })?.viewportFit, 'cover');
  assert.equal(runLoaderWithDom({})?.viewportFit, undefined);
});
