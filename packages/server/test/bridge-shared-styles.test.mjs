import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { startFrameLoader } from '../src/domains/proxy-snapshot/frame-loader.mjs';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { appOrigin, bridge, gestureBridge, source, style } from './helpers/bridge-harness.mjs';

test('[业务] resolveSharedStyle 判定语义类规则、防护项（工具类/裸标签/通配符/行内）与跨域降级，applyStyles 同步并保留主元素返回值', async () => {
  const listeners = new Map();
  const replies = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => replies.push(message) };

  const makeRule = (selectorText, cssProps = {}, lengthOverride = null) => {
    const map = new Map(Object.entries(cssProps).map(([k, v]) => [k, [v, '']]));
    return {
      type: 1,
      selectorText,
      style: {
        get length() { return lengthOverride ?? map.size; },
        getPropertyValue: name => map.get(name)?.[0] ?? '',
        getPropertyPriority: name => map.get(name)?.[1] ?? '',
      },
    };
  };

  const makeEl = (id, tag, classes, inlineInit = {}, parentEl = null) => {
    const st = style(inlineInit);
    const el = {
      nodeType: 1,
      localName: tag,
      id,
      classList: classes,
      parentElement: parentEl,
      isConnected: true,
      style: st,
      closest: () => null,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ x: 10, y: 10, left: 10, top: 10, width: 100, height: 40 }),
      getClientRects: () => [1],
      matches: sel => {
        if (sel === '*') return true;
        if (sel === tag) return true;
        if (sel.startsWith('.')) return classes.includes(sel.slice(1));
        if (sel.startsWith('#')) return id === sel.slice(1);
        return false;
      },
    };
    return el;
  };

  const parentBox = makeEl('box', 'section', ['grid']);
  const card1 = makeEl('c1', 'div', ['card'], {}, parentBox);
  const card2 = makeEl('c2', 'div', ['card'], {}, parentBox);
  const utilEl = makeEl('u1', 'div', ['p-4'], {}, parentBox);
  const bareEl = makeEl('b1', 'span', [], {}, parentBox);
  const wildEl = makeEl('w1', 'article', [], {}, parentBox);
  const inlineEl = makeEl('i1', 'div', ['card'], {}, parentBox);
  inlineEl.style.setProperty('border-radius', '4px', 'important');

  const allEls = [card1, card2, utilEl, bareEl, wildEl, inlineEl];
  const bySelector = { '#c1': card1, '#c2': card2, '#u1': utilEl, '#b1': bareEl, '#w1': wildEl, '#i1': inlineEl };
  let shadowAppended = 0;
  let sharedLayer = null;
  const documentElement = {
    hasAttribute: () => false,
    setAttribute() {},
    append(node) { if (node?.isSharedOutline) sharedLayer = node; },
    style: style(),
    scrollWidth: 400,
    scrollHeight: 300,
  };
  let sheets = [
    {
      cssRules: [
        makeRule('*', { 'box-sizing': 'border-box', color: 'rgb(0, 0, 0)' }),
        makeRule('span', { color: 'rgb(10, 10, 10)' }),
        makeRule('.p-4', { padding: '16px' }, 1),
        makeRule('.card', { 'border-radius': '8px', padding: '12px' }, 2),
      ],
    },
  ];
  const document = {
    documentElement,
    currentScript: { dataset: { miyooCanvasOrigin: origin } },
    querySelector: sel => bySelector[sel] || null,
    querySelectorAll: sel => {
      if (sel === '.card') return [card1, card2, inlineEl];
      if (sel === 'div') return [card1, card2, utilEl, inlineEl];
      return allEls.filter(el => el.matches(sel));
    },
    addEventListener() {},
    createElement: () => {
      const node = {
        isSharedOutline: false,
        setAttribute(k, v) { if (k === 'data-miyoo-overlay' && v === 'shared-outlines') this.isSharedOutline = true; },
        style: {},
        remove() { if (sharedLayer === node) sharedLayer = null; },
        attachShadow: () => ({ append() { shadowAppended += 1; } }),
      };
      return node;
    },
    get styleSheets() { return sheets; },
  };
  const location = { href: origin + '/', pathname: '/', search: '', hash: '' };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location,
    history: { pushState() {} }, devicePixelRatio: 1,
    CSS: { supports: () => true },
    getComputedStyle: el => ({ getPropertyValue: prop => el?.style?.getPropertyValue(prop) || '8px' }),
  });

  const send = data => listeners.get('message')({ source: parent, origin, data: {
    channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data,
  } });
  await send({ type: 'init' });
  const rpc = async (cmd, payload) => {
    const id = String(replies.length);
    await send({ id, type: 'request', cmd, payload });
    const reply = replies.find(r => r.id === id);
    if (reply?.error) throw new Error(reply.error);
    return reply.result;
  };

  // 1. 语义类规则：命中 .card（3 个元素）
  const ruleRes = await rpc('resolveSharedStyle', { selector: '#c1', prop: 'borderRadius' });
  assert.equal(ruleRes.mode, 'rule');
  assert.equal(ruleRes.ruleSelector, '.card');
  assert.equal(ruleRes.count, 3);
  // 2. 防护项：工具类 .p-4、裸标签 span、通配符 *、行内 !important
  assert.equal((await rpc('resolveSharedStyle', { selector: '#u1', prop: 'padding' })).reason, 'utility-class');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#b1', prop: 'color' })).reason, 'bare-tag');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#w1', prop: 'color' })).reason, 'wildcard');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#i1', prop: 'borderRadius' })).reason, 'inline');

  // 3. applyStyles 传入 ruleSelector：同步到所有同规则元素并保留主元素 element/changes 与 affectedCount
  const applied = await rpc('applyStyles', {
    selector: '#c1',
    patch: { borderRadius: '16px' },
    ruleSelector: '.card',
    highlightShared: true,
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.affectedCount, 3);
  assert.equal(applied.element.selector, '#c1');
  assert.equal(applied.changes[0].prop, 'borderRadius');
  assert.equal(card1.style.getPropertyValue('border-radius'), '16px');
  assert.equal(card2.style.getPropertyValue('border-radius'), '16px');
  assert.ok(sharedLayer && shadowAppended > 0);

  // clearSelection 清理淡色轮廓
  await rpc('clearSelection', {});
  assert.equal(sharedLayer, null);

  // 4. 复位后测试跨域样式表降级签名匹配
  await rpc('applyStyles', { selector: '#c1', patch: { borderRadius: null }, ruleSelector: '.card' });
  sheets = [{ get cssRules() { throw new Error('SecurityError'); } }];
  const fallback = await rpc('resolveSharedStyle', { selector: '#c1', prop: 'borderRadius' });
  assert.equal(fallback.mode, 'fallback');
  assert.equal(typeof fallback.fallbackSignature, 'string');
  assert.equal(fallback.count, 3);
});

test('[撤销] 连续二次编辑同一属性仍保持共享规则且一次撤销全还原、不误伤非目标元素、Tailwind 转义类与多声明语义类精确区分', async () => {
  const source = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');
  const origin = 'http://localhost:4321';
  const listeners = new Map();
  const replies = [];
  const parent = { postMessage: data => replies.push(data) };

  const makeStyle = (init = {}) => {
    const map = new Map(Object.entries(init).map(([k, v]) => [k, { value: String(v), priority: '' }]));
    return {
      get length() { return map.size; },
      item: i => [...map.keys()][i] ?? '',
      getPropertyValue: name => map.get(name)?.value || '',
      getPropertyPriority: name => map.get(name)?.priority || '',
      setProperty: (name, value, priority = '') => map.set(name, { value: String(value), priority }),
      removeProperty: name => map.delete(name),
    };
  };
  const makeEl = (id, classes, tag = 'div', initInline = {}) => {
    const classSet = new Set(classes);
    const el = {
      nodeType: 1,
      localName: tag,
      tagName: tag.toUpperCase(),
      id,
      isConnected: true,
      classList: classSet,
      style: makeStyle(initInline),
      getAttribute: name => (name === 'id' ? id : name === 'style' ? '' : null),
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 40 }),
      getClientRects: () => [1],
      closest: () => null,
      parentElement: null,
      matches: sel => {
        if (sel === `#${id}`) return true;
        if (sel === '*') return true;
        if (sel === '.list > div') return tag === 'div' && el.parentElement?.classList?.has('list');
        if (sel === '.a *') return Boolean(el.parentElement?.classList?.has('a'));
        if (sel.startsWith('.')) {
          const raw = sel.slice(1).replace(/\\(.)/g, '$1');
          return classSet.has(raw);
        }
        return false;
      },
    };
    return el;
  };

  const listParent = makeEl('list-wrap', ['list']);
  const aParent = makeEl('a-wrap', ['a']);
  const c1 = makeEl('c1', ['card']);
  const c2 = makeEl('c2', ['card']);
  const foreignAtSameSelector = makeEl('foreign', ['other']);
  const twArbitrary = makeEl('tw1', ['rounded-[4px]']);
  const twFraction = makeEl('tw2', ['w-1/2']);
  const twTruncate = makeEl('tw3', ['truncate']);
  const borderCard = makeEl('bc1', ['border-card']);
  const borderCard2 = makeEl('bc2', ['border-card']);
  const listDiv = makeEl('ld1', []);
  listDiv.parentElement = listParent;
  const aChild = makeEl('ac1', ['inner']);
  aChild.parentElement = aParent;
  const noClassEl = makeEl('nc1', []);

  const allEls = [c1, c2, foreignAtSameSelector, twArbitrary, twFraction, twTruncate, borderCard, borderCard2, listDiv, aChild, noClassEl];
  const bySelector = Object.fromEntries(allEls.map(el => [`#${el.id}`, el]));
  // 模拟跨画板复用同一位置选择器，但目标元素并不匹配 .card
  bySelector['#same-pos-non-card'] = foreignAtSameSelector;

  const makeRule = (selectorText, decls) => ({
    type: 1,
    selectorText,
    style: makeStyle(decls),
  });
  let sheets = [
    { get cssRules() { throw new Error('SecurityError'); } }, // 跨域字体表在前，不应阻塞后续可读表
    {
      cssRules: [
        makeRule('.card', { 'border-radius': '8px', padding: '12px' }),
        makeRule('.rounded-\\[4px\\]', { 'border-radius': '4px' }),
        makeRule('.w-1\\/2', { width: '50%' }),
        makeRule('.truncate', { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }),
        makeRule('.border-card', { 'border-radius': '10px', 'border-color': '#cbd5e1' }),
        makeRule('.list > div', { margin: '4px' }),
        makeRule('.a *', { color: 'rgb(1, 2, 3)' }),
      ],
    },
  ];
  const document = {
    documentElement: { scrollWidth: 390, scrollHeight: 844, clientWidth: 390, clientHeight: 844, hasAttribute: () => false, setAttribute() {}, getAttribute: () => null, append() {}, style: {} },
    currentScript: { dataset: { miyooCanvasOrigin: origin } },
    querySelector: sel => bySelector[sel] || null,
    querySelectorAll: sel => allEls.filter(el => el.matches(sel)),
    addEventListener() {},
    createElement: () => ({ setAttribute() {}, style: {}, remove() {}, attachShadow: () => ({ append() {} }) }),
    get styleSheets() { return sheets; },
  };
  const location = { href: origin + '/', pathname: '/', search: '', hash: '' };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location,
    history: { pushState() {} }, devicePixelRatio: 1,
    CSS: { supports: () => true },
    getComputedStyle: el => ({ getPropertyValue: prop => el?.style?.getPropertyValue(prop) || '8px' }),
  });

  const send = data => listeners.get('message')({ source: parent, origin, data: {
    channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data,
  } });
  await send({ type: 'init' });
  const rpc = async (cmd, payload) => {
    const id = String(replies.length);
    await send({ id, type: 'request', cmd, payload });
    const reply = replies.find(r => r.id === id);
    if (reply?.error) throw new Error(reply.error);
    return reply.result;
  };

  // 1. 连续二次编辑同一元素同一属性：首次编辑后再次 resolveSharedStyle 仍应命中 .card 规则，而非误判 single/inline
  assert.equal((await rpc('resolveSharedStyle', { selector: '#c1', prop: 'borderRadius' })).mode, 'rule');
  await rpc('applyStyles', { selector: '#c1', patch: { borderRadius: '16px' }, ruleSelector: '.card' });
  const secondResolve = await rpc('resolveSharedStyle', { selector: '#c1', prop: 'borderRadius' });
  assert.equal(secondResolve.mode, 'rule');
  assert.equal(secondResolve.ruleSelector, '.card');
  await rpc('applyStyles', { selector: '#c1', patch: { borderRadius: '24px' }, ruleSelector: '.card' });
  assert.equal(c1.style.getPropertyValue('border-radius'), '24px');
  assert.equal(c2.style.getPropertyValue('border-radius'), '24px');
  // 一次撤销全部还原
  await rpc('applyStyles', { selector: '#c1', patch: { borderRadius: null }, ruleSelector: '.card' });
  assert.equal(c1.style.getPropertyValue('border-radius'), '');
  assert.equal(c2.style.getPropertyValue('border-radius'), '');

  // 2. 非 targets 元素即使匹配 patch.selector 也不得被误改
  const nonTargetRes = await rpc('applyStyles', {
    selector: '#same-pos-non-card',
    patch: { borderRadius: '30px' },
    ruleSelector: '.card',
  });
  assert.equal(foreignAtSameSelector.style.getPropertyValue('border-radius'), '');
  assert.equal(nonTargetRes.affectedCount, 2);

  // 3. Tailwind 转义类、atomic 工具类与组合末段通配/裸标签退回 single，多声明语义类 .border-card 保持 rule
  assert.equal((await rpc('resolveSharedStyle', { selector: '#tw1', prop: 'borderRadius' })).reason, 'utility-class');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#tw2', prop: 'width' })).reason, 'utility-class');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#tw3', prop: 'overflow' })).reason, 'utility-class');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#ld1', prop: 'margin' })).reason, 'bare-tag');
  assert.equal((await rpc('resolveSharedStyle', { selector: '#ac1', prop: 'color' })).reason, 'wildcard');
  const borderCardRes = await rpc('resolveSharedStyle', { selector: '#bc1', prop: 'borderRadius' });
  assert.equal(borderCardRes.mode, 'rule');
  assert.equal(borderCardRes.ruleSelector, '.border-card');

  // 4. 跨域表存在且无可读规则命中时，无类名元素不降级为全裸标签匹配
  const noClassRes = await rpc('resolveSharedStyle', { selector: '#nc1', prop: 'borderRadius' });
  assert.equal(noClassRes.mode, 'single');
  assert.equal(noClassRes.reason, 'no-classes');
});

test('[业务] 容器桥 openPage 优先入参 urlPath、缺省/空串回退静态 url 并拦截危险协议', async () => {
  const origin = appOrigin;
  const canvasOrigin = 'https://canvas.example';
  const signals = [];
  const listeners = new Map();
  let currentHref = `${origin}/home`;
  const location = {
    get href() { return currentHref; },
    set href(val) { currentHref = val; },
    get pathname() { return new URL(currentHref).pathname; },
    get search() { return new URL(currentHref).search; },
    get hash() { return new URL(currentHref).hash; },
    origin,
  };
  const container = {
    kind: 'app',
    vars: { clientType: 'ios' },
    bridge: {
      global: 'WebViewJavascriptBridge',
      handlers: {
        nav: {
          methodPath: 'method',
          methods: {
            openWithFallback: { action: 'openPage', urlPath: 'url', url: '/login?from=bridge', presentation: 'present' },
            openStaticOnly: { action: 'openPage', url: '/static-only' },
            openNoUrl: { action: 'openPage', urlPath: 'url' },
            openDangerousStatic: { action: 'openPage', url: 'javascript:alert(1)' },
          },
        },
      },
      legacy: {
        webkitHandler: 'nativeBridge',
        calls: {
          legacyLogin: { action: 'openPage', urlPath: 'url', url: '/legacy-login' },
          legacyDangerous: { action: 'openPage', url: 'data:text/html,1' },
        },
      },
    },
  };
  const windowObj = {
    parent: { postMessage: message => signals.push(message) },
    origin,
    name: '',
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (n, fn) => listeners.set(n, fn),
    removeEventListener() {},
  };
  const documentObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style(), scrollWidth: 390, scrollHeight: 844 },
    body: { style: style(), append() {} },
    title: 'App',
    readyState: 'loading',
    currentScript: {
      dataset: {
        miyooCanvasOrigin: canvasOrigin,
        miyooBoard: 'b1',
        miyooContainer: JSON.stringify(container),
      },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  runInNewContext(source, {
    window: windowObj, document: documentObj, URL, location,
    history: { state: null, back() {}, forward() {}, go() {}, pushState() {}, replaceState() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    devicePixelRatio: 1,
    CSS: { supports: () => true },
    crypto: globalThis.crypto,
    getComputedStyle: () => style(),
  });

  // 绑定帧鉴权以开启压栈导航（stackEnabled && binding）
  const send = data => listeners.get('message')({
    source: windowObj.parent,
    origin: canvasOrigin,
    data: { channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data },
  });
  await send({ type: 'init' });
  await send({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false, stackEnabled: true });

  const bridgeApi = windowObj.WebViewJavascriptBridge;
  const legacyApi = windowObj.webkit.messageHandlers.nativeBridge;
  const pushSignals = () => signals.filter(m => m.type === 'push-page');

  // 1. 入参含有效 URL 时优先使用入参，覆盖静态 url
  bridgeApi.callHandler('nav', { method: 'openWithFallback', url: '/detail?id=42' });
  assert.equal(pushSignals().at(-1).url, `${origin}/detail?id=42`);
  assert.equal(pushSignals().at(-1).presentation, 'present');

  // 2. 入参为空串或缺失时回退使用 spec.url
  bridgeApi.callHandler('nav', { method: 'openWithFallback', url: '' });
  assert.equal(pushSignals().at(-1).url, `${origin}/login?from=bridge`);
  assert.equal(pushSignals().at(-1).presentation, 'present');

  bridgeApi.callHandler('nav', { method: 'openWithFallback' });
  assert.equal(pushSignals().at(-1).url, `${origin}/login?from=bridge`);

  // 3. 仅配置静态 url（未配 urlPath）时，即使 data 含 id 字段也不误取 data.id
  bridgeApi.callHandler('nav', { method: 'openStaticOnly', id: 'should-not-be-used' });
  assert.equal(pushSignals().at(-1).url, `${origin}/static-only`);

  // 4. 二者皆空时拦截，不压栈也不改写 location.href
  const countBeforeEmpty = pushSignals().length;
  bridgeApi.callHandler('nav', { method: 'openNoUrl', url: '' });
  assert.equal(pushSignals().length, countBeforeEmpty);
  assert.equal(currentHref, `${origin}/home`);

  // 5. 危险协议在运行时被拦截（来自入参及来自静态 url 均拦截）
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', '//evil.com/x', '/bad\npath', 'http://u:p@127.0.0.1/x']) {
    bridgeApi.callHandler('nav', { method: 'openWithFallback', url: bad });
    assert.equal(pushSignals().length, countBeforeEmpty, bad);
    assert.equal(currentHref, `${origin}/home`, bad);
  }
  bridgeApi.callHandler('nav', { method: 'openDangerousStatic' });
  assert.equal(pushSignals().length, countBeforeEmpty);
  assert.equal(currentHref, `${origin}/home`);

  // 6. legacy.calls 同样支持回退静态 url 与拦截危险协议
  legacyApi.postMessage({ type: 'legacyLogin', shareData: {} });
  assert.equal(pushSignals().at(-1).url, `${origin}/legacy-login`);
  const countAfterLegacy = pushSignals().length;
  legacyApi.postMessage({ type: 'legacyDangerous', shareData: {} });
  assert.equal(pushSignals().length, countAfterLegacy);
  assert.equal(currentHref, `${origin}/home`);

  // 7. 跨源 https 地址不走 push-page 压栈，直接通过 location.href 跳转
  bridgeApi.callHandler('nav', { method: 'openWithFallback', url: 'https://example.com/external' });
  assert.equal(pushSignals().length, countAfterLegacy);
  assert.equal(currentHref, 'https://example.com/external');
});


test('[业务] nested + styles：命中 miyoo-frame: 前缀时 RESOLVE_SHARED_STYLE 与带 ruleSelector/fallbackSignature 的 APPLY_STYLES 统一经 viaNested 转发', async () => {
  const { createMessagingModule } = await import('../src/bridge/messaging.js');
  const { createNestedModule } = await import('../src/bridge/nested.js');
  const savedWindow = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedRaf = globalThis.requestAnimationFrame;

  const parentReplies = [];
  const childRequests = [];
  const listeners = new Map();
  const parentWin = { postMessage: msg => parentReplies.push(msg) };
  const childWin = {
    origin: 'http://app.local',
    postMessage(msg) {
      if (msg.type === 'request') {
        childRequests.push(msg);
        queueMicrotask(() => {
          const result = msg.cmd === 'resolveSharedStyle'
            ? { mode: 'rule', ruleSelector: '.sub-card', count: 4 }
            : { element: { selector: msg.payload.selector }, applied: true, affectedCount: 4 };
          listeners.get('message')?.({
            source: childWin,
            origin: 'http://app.local',
            data: { channel: 'miyoo-bridge/1', type: 'response', frameId: msg.frameId, token: msg.token, id: msg.id, ok: true, result },
          });
        });
      }
    },
  };
  const childDoc = { URL: 'http://app.local/child', head: {}, documentElement: { hasAttribute: () => true }, querySelector: () => null };
  const childFrame = {
    isConnected: true,
    hasAttribute: () => true,
    contentWindow: childWin,
    contentDocument: childDoc,
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 300 }),
    offsetWidth: 300,
    offsetHeight: 300,
    clientLeft: 0,
    clientTop: 0,
  };

  globalThis.window = {
    parent: parentWin,
    top: parentWin,
    origin: 'http://app.local',
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  globalThis.document = {
    title: 'Nested Shared Styles',
    readyState: 'complete',
    documentElement: { scrollWidth: 390, scrollHeight: 844 },
    querySelectorAll: sel => (sel === 'iframe' ? [childFrame] : []),
    addEventListener: () => {},
  };
  globalThis.location = { href: 'http://app.local/parent', pathname: '/parent', search: '', hash: '' };
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const state = {
      canvasOrigin: 'http://canvas.local',
      isPc: false,
      currentSafeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      boardTheme: 'light',
      canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: 1 },
      notes: [],
    };
    const env = { bridgeURL: null, sandboxed: false, rewriteEnabled: false, cleanURL: () => '/parent', later: () => 0, unlater: () => {} };
    const nestedMod = createNestedModule(env, state, {
      signal: () => {},
      find: sel => (sel === '#child-frame' ? childFrame : null),
      selectorOf: () => '#child-frame',
      scheduleAnchors: () => {},
    });
    createMessagingModule(env, state, {
      nested: nestedMod,
      container: {},
      styles: { hasStyleEntries: () => false },
      selection: { find: sel => (sel === '#child-frame' ? childFrame : null), mountSurface: () => {} },
      navigation: { publishNavigationState: () => {} },
    });

    const onMessage = listeners.get('message');
    await onMessage({ source: parentWin, origin: 'http://canvas.local', data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'pf', token: 'pt' } });

    const nestedSel = 'miyoo-frame:["#child-frame",".sub-card:nth-of-type(1)"]';
    await onMessage({
      source: parentWin,
      origin: 'http://canvas.local',
      data: { channel: 'miyoo-bridge/1', type: 'request', frameId: 'pf', token: 'pt', id: 'r-resolve', cmd: 'resolveSharedStyle', payload: { selector: nestedSel, prop: 'borderRadius' } },
    });
    const resolveReply = parentReplies.find(r => r.id === 'r-resolve');
    assert.equal(resolveReply?.ok, true);
    assert.equal(resolveReply?.result?.ruleSelector, '.sub-card');
    assert.equal(childRequests[0].cmd, 'resolveSharedStyle');
    assert.equal(childRequests[0].payload.selector, '.sub-card:nth-of-type(1)');

    await onMessage({
      source: parentWin,
      origin: 'http://canvas.local',
      data: {
        channel: 'miyoo-bridge/1',
        type: 'request',
        frameId: 'pf',
        token: 'pt',
        id: 'r-apply',
        cmd: 'applyStyles',
        payload: {
          selector: nestedSel,
          route: '/parent',
          patch: { borderRadius: '12px' },
          ruleSelector: '.sub-card',
          highlightShared: true,
        },
      },
    });
    const applyReply = parentReplies.find(r => r.id === 'r-apply');
    assert.equal(applyReply?.ok, true);
    assert.equal(applyReply?.result?.affectedCount, 4);
    assert.equal(applyReply?.result?.element?.selector, nestedSel);
    assert.equal(childRequests[1].cmd, 'applyStyles');
    assert.equal(childRequests[1].payload.ruleSelector, '.sub-card');
    assert.equal(childRequests[1].payload.selector, '.sub-card:nth-of-type(1)');
  } finally {
    globalThis.window = savedWindow;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.requestAnimationFrame = savedRaf;
  }
});

test('[业务] measure：编辑态缓存当前选中目标的 layoutSizeMode，纯滚动期间零 styleSheets 重复扫描，切换目标或变更 class/style 时按需重扫', async () => {
  const { createMeasureModule } = await import('../src/bridge/measure.js');
  const savedDoc = globalThis.document;
  const savedGetComputedStyle = globalThis.getComputedStyle;
  const savedInnerW = globalThis.innerWidth;
  const savedInnerH = globalThis.innerHeight;

  let sheetAccessCount = 0;
  let scrollOffset = 0;
  const makeNode = (tag = 'div', cls = 'card') => {
    let classAttr = cls;
    let styleAttr = '';
    const children = [];
    return {
      nodeType: 1,
      localName: tag,
      isConnected: true,
      parentElement: null,
      children,
      style: {
        cssText: '',
        getPropertyValue: () => '',
        getPropertyPriority: () => '',
      },
      offsetWidth: 120,
      offsetHeight: 48,
      getAttribute: name => (name === 'class' ? classAttr : name === 'style' ? styleAttr : null),
      setAttribute: (name, val) => {
        if (name === 'class') classAttr = String(val);
        if (name === 'style') styleAttr = String(val);
      },
      matches: sel => sel === `.${classAttr}`,
      getBoundingClientRect: () => ({ left: 20, top: 100 - scrollOffset, right: 140, bottom: 148 - scrollOffset, width: 120, height: 48 }),
      append(...nodes) { children.push(...nodes); },
      replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
      querySelectorAll: () => [],
    };
  };

  const targetA = makeNode('div', 'card');
  const targetB = makeNode('div', 'banner');
  const measurement = makeNode('div', 'measure');
  const sheet = {
    disabled: false,
    cssRules: [{
      type: 1,
      selectorText: '.card',
      style: { getPropertyValue: prop => (prop === 'width' ? '100%' : ''), getPropertyPriority: () => '' },
    }],
  };

  globalThis.innerWidth = 390;
  globalThis.innerHeight = 844;
  globalThis.getComputedStyle = () => ({
    transform: 'none',
    position: 'static',
    float: 'none',
    display: 'block',
    flexGrow: '0',
    alignSelf: 'auto',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px',
    width: '120px', height: '48px', boxSizing: 'border-box',
  });
  globalThis.document = {
    documentElement: makeNode('html', ''),
    createElement: tag => makeNode(tag, ''),
    createElementNS: (_ns, tag) => makeNode(tag, ''),
    createDocumentFragment: () => makeNode('#frag', ''),
    get styleSheets() {
      sheetAccessCount += 1;
      return [sheet];
    },
  };

  try {
    const state = {
      canvasTool: 'edit',
      editTarget: targetA,
      canvasHover: null,
      measurement,
      canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: 1 },
    };
    const mod = createMeasureModule({ accentBlue: '#009bff', cleanURL: () => '/' }, state, {
      find: () => null,
      visible: () => true,
    });

    // 首次选中测量：扫描 width 与 height 各一次
    mod.renderMeasurement();
    const baselineScans = sheetAccessCount;
    assert.ok(baselineScans > 0);

    // 连续滚动 10 帧（坐标持续变化触发 SVG 重绘）：纯滚动期间零 styleSheets 扫描
    for (let step = 1; step <= 10; step += 1) {
      scrollOffset = step * 8;
      mod.renderMeasurement();
    }
    assert.equal(sheetAccessCount, baselineScans, '纯滚动期间不得重复扫描 document.styleSheets');

    // 目标自身 class 变更：自动失效缓存并重新扫描
    targetA.setAttribute('class', 'card-active');
    scrollOffset += 4;
    mod.renderMeasurement();
    const afterClassScans = sheetAccessCount;
    assert.ok(afterClassScans > baselineScans, '选中目标 class 变更后应重新扫描样式表');

    // 切换选中目标：重新扫描新目标的样式规则
    state.editTarget = targetB;
    mod.renderMeasurement();
    assert.ok(sheetAccessCount > afterClassScans, '切换选中元素后应重新扫描样式表');
  } finally {
    globalThis.document = savedDoc;
    globalThis.getComputedStyle = savedGetComputedStyle;
    globalThis.innerWidth = savedInnerW;
    globalThis.innerHeight = savedInnerH;
  }
});
