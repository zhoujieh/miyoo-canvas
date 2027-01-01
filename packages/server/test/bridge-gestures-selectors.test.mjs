import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { startFrameLoader } from '../src/domains/proxy-snapshot/frame-loader.mjs';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { appOrigin, bridge, gestureBridge, layerHistoryBridge, source, stackBridge, style } from './helpers/bridge-harness.mjs';

test('[业务] bridge #49: 默认 V 态支持 Cmd 悬停拾取与 Cmd+Click 拦截跳转进入编辑，普通点击仅命中连线入口时跳转', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.send({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false, stackEnabled: true });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });
  await b.request('syncLinkAnchors', {
    anchors: [{ id: 'edge-1', anchor: { route: '/home', selector: '#linked-btn' } }],
  });

  // 1. 普通点击未连线按钮：不阻止默认行为、不发 follow-link/inspect-select
  const normalClick = b.emitWindow('click', { target: b.elements.normalBtn });
  assert.equal(normalClick.defaultPrevented, false);
  assert.equal(b.signals.filter(m => m.type === 'follow-link').length, 0);
  assert.equal(b.signals.filter(m => m.type === 'inspect-select').length, 0);

  // 2. 普通点击已连线按钮：拦截原事件并发出 follow-link
  const linkedClick = b.emitWindow('click', { target: b.elements.linkedBtn });
  assert.equal(linkedClick.defaultPrevented, true);
  assert.equal(linkedClick.immediateStopped, true);
  assert.equal(b.signals.filter(m => m.type === 'follow-link').at(-1).edgeId, 'edge-1');

  // 3. Cmd 悬停高亮元素与十字拾取态，松开 Cmd 高亮和拾取态消失
  b.emitWindow('pointermove', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  assert.equal(b.documentElement.getAttribute('data-miyoo-canvas-pick'), 'true');
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-hover'), true);
  b.emitWindow('keyup', { key: 'Meta', metaKey: false });
  assert.equal(b.documentElement.hasAttribute('data-miyoo-canvas-pick'), false);
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-hover'), false);

  // 4. Cmd+Click <a href target="_blank">：拦截全部鼠标阶段与链接跳转，直接 enterEdit，并在切 edit 时保留选中态
  const down = b.emitWindow('pointerdown', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  const mdown = b.emitWindow('mousedown', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  const up = b.emitWindow('pointerup', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  const clk = b.emitWindow('click', { target: b.elements.linkAnchor, clientX: 50, clientY: 150, metaKey: true });
  for (const ev of [down, mdown, up, clk]) assert.equal(ev.defaultPrevented, true);
  assert.equal(b.openCalls.length, 0);
  assert.equal(b.signals.filter(m => m.type === 'push-page').length, 0);
  assert.equal(b.signals.filter(m => m.type === 'follow-link').length, 1);
  const picked = b.signals.filter(m => m.type === 'inspect-select').at(-1);
  assert.equal(picked.enterEdit, true);
  assert.equal(picked.element.selector, '#ext-link');
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-selected'), true);

  // 宿主随即下发 setCanvasTool({ tool: 'edit' })，不能清掉刚刚 Cmd 点选的元素
  await b.request('setCanvasTool', { tool: 'edit' });
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-selected'), true);

  // 切回默认 preview 时，Cmd+Click 已连线按钮同样直接进入编辑而非跳转
  await b.request('setCanvasTool', { tool: 'preview' });
  assert.equal(b.elements.linkAnchor.hasAttribute('data-miyoo-canvas-selected'), false);
  b.emitWindow('pointerdown', { target: b.elements.linkedBtn, clientX: 40, clientY: 90, ctrlKey: true });
  b.emitWindow('click', { target: b.elements.linkedBtn, clientX: 40, clientY: 90, ctrlKey: true });
  assert.equal(b.signals.filter(m => m.type === 'follow-link').length, 1);
  assert.equal(b.signals.filter(m => m.type === 'inspect-select').at(-1).element.selector, '#linked-btn');
});

test('[业务] bridge #45: 默认 V 态 Hover 已连线入口仅发送 link-anchor-hover 不加元素提示，移出/按 Cmd/点击后清零', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });
  await b.request('syncLinkAnchors', {
    anchors: [{ id: 'edge-1', anchor: { route: '/home', selector: '#linked-btn' } }],
  });

  const hovers = () => b.signals.filter(m => m.type === 'link-anchor-hover').map(m => m.edgeId);

  // 1. Hover 已连线按钮：发出 edge-1 且不设置编辑态元素高亮
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 40, clientY: 90 });
  assert.deepEqual(hovers(), ['edge-1']);
  assert.equal(b.elements.linkedBtn.hasAttribute('data-miyoo-canvas-hover'), false);

  // 2. 重复在同一按钮上移动不重复发送
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 42, clientY: 92 });
  assert.deepEqual(hovers(), ['edge-1']);

  // 3. 按住 Cmd 拾取时立即清除连线 hover
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 42, clientY: 92, metaKey: true });
  assert.deepEqual(hovers(), ['edge-1', null]);
  assert.equal(b.elements.linkedBtn.hasAttribute('data-miyoo-canvas-hover'), true);

  // 4. 松开 Cmd 再移回已连线按钮重新触发 hover，移到未连线按钮清零
  b.emitWindow('keyup', { key: 'Meta', metaKey: false });
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 42, clientY: 92 });
  assert.deepEqual(hovers(), ['edge-1', null, 'edge-1']);
  b.emitWindow('pointermove', { target: b.elements.normalBtn, clientX: 20, clientY: 20 });
  assert.deepEqual(hovers(), ['edge-1', null, 'edge-1', null]);

  // 5. Hover 后点击该入口元素，触发 follow-link 同时清零 hover
  b.emitWindow('pointermove', { target: b.elements.linkedBtn, clientX: 40, clientY: 90 });
  assert.deepEqual(hovers(), ['edge-1', null, 'edge-1', null, 'edge-1']);
  b.emitWindow('click', { target: b.elements.linkedBtn });
  assert.deepEqual(hovers(), ['edge-1', null, 'edge-1', null, 'edge-1', null]);
  assert.equal(b.signals.filter(m => m.type === 'follow-link').at(-1).edgeId, 'edge-1');
});

test('bridge #49: 空格抓手最高优先级、跨 iframe blur/hidden 恢复与 Cmd+滚轮缩放收起高亮', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });

  // 1. 按下空格：阻止默认滚动，发出 space { active: true }，清理悬停高亮并拦截后续点击和滚轮
  b.emitWindow('pointermove', { target: b.elements.normalBtn, clientX: 40, clientY: 30, metaKey: true });
  assert.equal(b.elements.normalBtn.hasAttribute('data-miyoo-canvas-hover'), true);

  const spaceDown = b.emitWindow('keydown', { key: ' ', code: 'Space', target: b.documentObj.body });
  assert.equal(spaceDown.defaultPrevented, true);
  assert.deepEqual(b.signals.filter(m => m.type === 'space').at(-1).active, true);
  assert.equal(b.elements.normalBtn.hasAttribute('data-miyoo-canvas-hover'), false);

  const blockedClick = b.emitWindow('click', { target: b.elements.normalBtn });
  const blockedZoomWheel = b.emitWindow('wheel', { target: b.elements.normalBtn, clientX: 40, clientY: 30, deltaY: -120, metaKey: true });
  assert.equal(blockedClick.defaultPrevented, true);
  assert.equal(blockedZoomWheel.defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'canvas-zoom').length, 0);

  // 松开空格：keyup 恢复
  b.emitWindow('keyup', { key: ' ', code: 'Space' });
  const spaceUp = b.signals.filter(m => m.type === 'space').at(-1);
  assert.equal(spaceUp.active, false);
  assert.equal(spaceUp.reason, 'keyup');

  // 2. 失焦（blur）和页面隐藏（visibilitychange）不会卡死在抓手态
  b.emitWindow('keydown', { key: ' ', code: 'Space', target: b.documentObj.body });
  b.emitWindow('blur');
  const spaceBlur = b.signals.filter(m => m.type === 'space').at(-1);
  assert.equal(spaceBlur.active, false);
  assert.equal(spaceBlur.reason, 'blur');

  b.emitWindow('keydown', { key: ' ', code: 'Space', target: b.documentObj.body });
  b.setHidden(true);
  for (const fn of b.docListeners?.get('visibilitychange') ?? []) fn({});
  b.emitWindow('blur');

  // 3. preview 态普通滚轮透传页面滚动，Cmd/Ctrl+滚轮拦截浏览器缩放并转发坐标到宿主同时收起 hover
  b.emitWindow('pointermove', { target: b.elements.normalBtn, clientX: 40, clientY: 30, metaKey: true });
  assert.equal(b.elements.normalBtn.hasAttribute('data-miyoo-canvas-hover'), true);
  const normalWheel = b.emitWindow('wheel', { target: b.elements.normalBtn, clientX: 40, clientY: 30, deltaY: 100 });
  assert.equal(normalWheel.defaultPrevented, false);

  const zoomWheel = b.emitWindow('wheel', { target: b.elements.normalBtn, clientX: 40, clientY: 30, deltaY: -100, deltaMode: 0, metaKey: true });
  assert.equal(zoomWheel.defaultPrevented, true);
  assert.equal(b.elements.normalBtn.hasAttribute('data-miyoo-canvas-hover'), false);
  const zoomSignal = b.signals.filter(m => m.type === 'canvas-zoom').at(-1);
  assert.equal(zoomSignal.x, 120);
  assert.equal(zoomSignal.y, 95);
  assert.equal(zoomSignal.deltaY, -100);
});

test('[业务] bridge #49/#130L: 页面输入框焦点保护，非输入态单键 Z 透传缩放、V 返回默认常态且编辑区不拦截空格/V/C/Z/Backspace', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });

  // 1. 预览态非交互元素（如 body）焦点下：单键 Z（含松开 z-up）冒泡转发缩放快捷键，Cmd+Z 不误转单键 z，V 正常转发；按钮焦点下不抢键
  const zOnBtn = b.emitWindow('keydown', { key: 'z', code: 'KeyZ', target: b.elements.normalBtn });
  assert.equal(zOnBtn.defaultPrevented, false);
  const zEv = b.emitWindow('keydown', { key: 'z', code: 'KeyZ', target: b.documentObj.body });
  assert.equal(zEv.defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1).key, 'z');
  b.emitWindow('keyup', { key: 'z', code: 'KeyZ', target: b.documentObj.body });
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1).key, 'z-up');
  assert.equal(b.emitWindow('keydown', { key: 'z', code: 'KeyZ', metaKey: true, target: b.documentObj.body }).defaultPrevented, false);
  assert.equal(b.emitWindow('keydown', { key: 'v', code: 'KeyV', target: b.documentObj.body }).defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1).key, 'v');

  // 2. 在 edit 模式下将焦点放到各类输入框时，空格/V/C/Z/Backspace 全部放行给输入框
  const shortcutCountBeforeInputs = b.signals.filter(m => m.type === 'shortcut').length;
  await b.request('setCanvasTool', { tool: 'edit' });
  for (const el of [b.elements.textInput, b.elements.textArea, b.elements.selectEl, b.elements.editableDiv, b.elements.roleTextbox]) {
    for (const [key, code] of [[' ', 'Space'], ['v', 'KeyV'], ['c', 'KeyC'], ['z', 'KeyZ'], ['Backspace', 'Backspace']]) {
      assert.equal(b.emitWindow('keydown', { key, code, target: el }).defaultPrevented, false, `${el.id} 中的 ${key} 不得被拦截`);
    }
  }
  assert.equal(b.signals.filter(m => m.type === 'space').length, 0);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').length, shortcutCountBeforeInputs);

  // 3. contenteditable="false" 非编辑孤岛中，快捷键仍然正常生效
  assert.equal(b.emitWindow('keydown', { key: ' ', code: 'Space', target: b.elements.ceFalseChild }).defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'space').at(-1).active, true);
});

test('[业务] bridge #82: 打包产物为单脚本 IIFE（无 ESM import/export），且兼容 ?tools 延迟挂载入口', async () => {
  const distSource = await readFile(new URL('../dist/bridge.js', import.meta.url), 'utf8');
  assert.match(distSource, /^\(\(\)=>\{/);
  assert.match(distSource, /\}\)\(\);\s*$/);
  assert.equal(/(?:^|[;\n])\s*(?:import|export)\b/.test(distSource), false);

  const origin = 'https://canvas.example';
  const listeners = new Map();
  const replies = [];
  const parent = { postMessage: message => replies.push(message) };
  const attrs = new Set();
  const documentElement = {
    hasAttribute: name => attrs.has(name),
    setAttribute: name => attrs.add(name),
    removeAttribute: name => attrs.delete(name),
    append() {},
    style: style(),
    scrollWidth: 390,
    scrollHeight: 844,
  };
  const document = {
    documentElement,
    currentScript: null,
    readyState: 'complete',
    title: 'Deferred',
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => ({ setAttribute() {}, style: {}, append() {}, attachShadow: () => ({ append() {} }) }),
    styleSheets: [],
  };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  window.window = window;
  const wrapped = `function connect(miyooDeferredEntry) {\n${distSource}\n}\nconnect(miyooDeferredEntry);`;
  runInNewContext(wrapped, {
    window,
    document,
    miyooDeferredEntry: { dataset: { miyooCanvasOrigin: origin } },
    MutationObserver: class { observe() {} },
    requestAnimationFrame() {},
    location: { href: origin + '/deferred', pathname: '/deferred', search: '', hash: '' },
    history: { replaceState() {} },
    devicePixelRatio: 1,
    getComputedStyle: () => style(),
    setTimeout: fn => { fn(); return 1; },
  });

  const hello = replies.find(m => m.channel === 'miyoo-bridge/1' && m.type === 'hello');
  assert.ok(hello, '延迟挂载入口应发出 hello');
  await listeners.get('message')({
    source: parent,
    origin,
    data: { channel: 'miyoo-bridge/1', type: 'init', frameId: 'f1', token: 't1' },
  });
  await listeners.get('message')({
    source: parent,
    origin,
    data: { channel: 'miyoo-bridge/1', type: 'request', frameId: 'f1', token: 't1', id: 'ping-1', cmd: 'ping', payload: {} },
  });
  const reply = replies.find(m => m.type === 'response' && m.id === 'ping-1');
  assert.equal(reply?.ok, true);
  assert.equal(reply?.result, 'pong');
});

test('Issue #93: computeElementSpacing 计算分离、交叉轴错位、包含与部分重叠的元素间距', async () => {
  const { computeElementSpacing } = await import('../src/bridge/measure.js');

  const disjointAligned = computeElementSpacing(
    { left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 },
    { left: 122.4, top: 20, right: 200, bottom: 60, width: 77.6, height: 40 },
  );
  assert.equal(disjointAligned.guides.length, 0);
  assert.deepEqual(disjointAligned.lines.map(l => [l.axis, l.value]), [['x', 12.4]]);
  assert.deepEqual(disjointAligned.labels.map(l => l.text), ['12.4']);

  const crossOffset = computeElementSpacing(
    { left: 10, top: 10, right: 60, bottom: 50, width: 50, height: 40 },
    { left: 80, top: 75, right: 140, bottom: 115, width: 60, height: 40 },
  );
  assert.equal(crossOffset.guides.length, 2, '交叉轴错位时应同时绘制水平与垂直虚线延长参考线');
  assert.deepEqual(crossOffset.lines.map(l => [l.axis, l.value]), [['x', 20], ['y', 25]]);

  const contained = computeElementSpacing(
    { left: 0, top: 0, right: 200, bottom: 120, width: 200, height: 120 },
    { left: 16, top: 12, right: 180, bottom: 100, width: 164, height: 88 },
  );
  assert.equal(contained.guides.length, 0);
  assert.deepEqual(contained.lines.map(l => [l.axis, l.value]), [
    ['y', 12], ['y', 20], ['x', 16], ['x', 20],
  ]);

  const partial = computeElementSpacing(
    { left: 20, top: 20, right: 120, bottom: 100, width: 100, height: 80 },
    { left: 50, top: 40, right: 160, bottom: 130, width: 110, height: 90 },
  );
  assert.equal(partial.guides.length, 0);
  assert.deepEqual(partial.lines.map(l => [l.axis, l.value]), [
    ['x', 30], ['x', 40], ['y', 20], ['y', 30],
  ]);
});

test('Issue #93: 编辑态选中元素后 setCanvasHover 触发重绘并在移出时清除间距标尺', async () => {
  const { createSelectionModule } = await import('../src/bridge/selection.js');
  const { createMeasureModule } = await import('../src/bridge/measure.js');

  const attrs = () => {
    const map = new Map();
    return {
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: k => map.delete(k),
      hasAttribute: k => map.has(k),
      getAttribute: k => map.get(k) ?? null,
    };
  };
  const makeNode = (tagName = 'div') => {
    const children = [];
    const style = {};
    return {
      nodeType: 1,
      localName: tagName,
      children,
      style,
      ...attrs(),
      append(...nodes) { children.push(...nodes); },
      replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
      querySelectorAll(sel) {
        const result = [];
        const walk = node => {
          for (const child of node.children ?? []) {
            if (sel === '.measure-label' && String(child.className || '').includes('measure-label')) result.push(child);
            if (sel === '[data-spacing-axis]' && child.getAttribute?.('data-spacing-axis')) result.push(child);
            walk(child);
          }
        };
        walk(this);
        return result;
      },
      offsetWidth: 24,
      offsetHeight: 16,
    };
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevInnerWidth = globalThis.innerWidth;
  const prevInnerHeight = globalThis.innerHeight;

  const measurement = makeNode('div');
  const elA = {
    nodeType: 1,
    isConnected: true,
    ...attrs(),
    matches: () => false,
    offsetWidth: 100,
    offsetHeight: 40,
    getBoundingClientRect: () => ({ left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 }),
  };
  const elB = {
    nodeType: 1,
    isConnected: true,
    ...attrs(),
    matches: () => false,
    offsetWidth: 80,
    offsetHeight: 40,
    getBoundingClientRect: () => ({ left: 126, top: 20, right: 206, bottom: 60, width: 80, height: 40 }),
  };

  globalThis.innerWidth = 800;
  globalThis.innerHeight = 600;
  globalThis.window = { addEventListener() {} };
  globalThis.getComputedStyle = () => ({
    transform: 'none',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px',
    width: 'auto', height: 'auto', boxSizing: 'content-box', display: 'block',
    getPropertyValue: () => '',
  });
  globalThis.document = {
    documentElement: { ...attrs(), style: { length: 0 } },
    body: makeNode('body'),
    head: makeNode('head'),
    styleSheets: [],
    addEventListener() {},
    createElement: tag => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('#fragment'),
  };

  try {
    const ctx = {
      miyooOverlaySelector: '[data-miyoo-overlay]',
      block: () => {},
      accentBlue: '#3478f6',
      canvasTool: 'edit',
      editTarget: elA,
      canvasHover: null,
      visible: () => true,
      measurement,
      canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: 1 },
      scheduleAnchors: () => {},
      cleanURL: () => '/',
    };
    const measureMod = createMeasureModule(ctx, ctx, { visible: ctx.visible, find: () => null });
    const selectionMod = createSelectionModule(ctx, ctx, {
      renderMeasurement: () => measureMod.renderMeasurement(),
      scheduleAnchors: ctx.scheduleAnchors,
      clearSharedOutlines: () => {},
      getNestedFrames: () => new Map(),
      nestedPost: () => {},
      signal: () => {},
    });

    measureMod.renderMeasurement();
    assert.equal(measurement.querySelectorAll('[data-spacing-axis]').length, 0);

    selectionMod.setCanvasHover(elB);
    assert.equal(measurement.querySelectorAll('[data-spacing-axis]').length, 1);
    const labels = measurement.querySelectorAll('.measure-label').map(n => [n.className, n.textContent]);
    assert.deepEqual(labels, [['measure-label size', '100 Hug × 40 Hug'], ['measure-label spacing', '16']]);

    selectionMod.setCanvasHover(null);
    assert.equal(measurement.querySelectorAll('[data-spacing-axis]').length, 0);
    assert.deepEqual(measurement.querySelectorAll('.measure-label').map(n => n.className), ['measure-label size']);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.innerWidth = prevInnerWidth;
    globalThis.innerHeight = prevInnerHeight;
  }
});

test('[代理] 普通 H5 与 host:browser 首层无历史时拦截 history.back/go 并发边界事件，层内有历史时照常原生返回', async () => {
  for (const container of [null, { kind: 'browser', vars: {} }]) {
    const tag = container ? 'host:browser' : '普通 H5';
    const b = layerHistoryBridge({ container });
    await b.bind({});
    const url = () => b.current().url;

    // 首层无历史：back 与 go(-1) 都被拦截，不调用原生返回，地址不变，只发边界事件
    b.history.back();
    b.history.go(-1);
    assert.equal(b.nativeBackCalls(), 0, tag);
    assert.deepEqual(b.nativeGoCalls(), [], tag);
    assert.equal(b.boundaryCount(), 2, tag);
    assert.equal(b.popCount(), 0, tag);
    assert.equal(url(), `${appOrigin}/home`, tag);

    // 页面内 pushState 之后返回：原生返回照常执行，不发边界事件
    b.history.pushState({ page: 1 }, '', '/step-1');
    b.history.back();
    assert.equal(b.nativeBackCalls(), 1, tag);
    assert.equal(b.boundaryCount(), 2, tag);
    assert.equal(url(), `${appOrigin}/home`, tag);

    // 回到首层后再返回又被拦截
    b.history.back();
    assert.equal(b.nativeBackCalls(), 1, tag);
    assert.equal(b.boundaryCount(), 3, tag);

    // 页面内 hash 跳转后，经宿主 navigate back 返回照常；回到首层后同样被拦截
    b.hashTo('#a');
    await b.navigateBack();
    assert.equal(b.nativeBackCalls(), 2, tag);
    assert.equal(b.boundaryCount(), 3, tag);
    assert.equal(url(), `${appOrigin}/home`, tag);
    await b.navigateBack();
    assert.equal(b.nativeBackCalls(), 2, tag);
    assert.equal(b.boundaryCount(), 4, tag);

    // 普通 H5 的 history.state 始终不写入内部层序号
    assert.equal(b.history.state, null, tag);
  }
});

test('[业务] 普通 H5 多步 history.go 超出层内历史时整体拦截，不把原生回退带出画布', async () => {
  const b = layerHistoryBridge({});
  await b.bind({});

  // 层内只有 1 步可退：go(-2) 不能交给原生执行，也不算首层边界
  b.history.pushState({ page: 1 }, '', '/step-1');
  b.history.go(-2);
  assert.deepEqual(b.nativeGoCalls(), []);
  assert.equal(b.boundaryCount(), 0);

  // 单步 go(-1) 层内有历史时照常原生执行
  b.history.go(-1);
  assert.deepEqual(b.nativeGoCalls(), [-1]);

  // 回到首层后 go(-2) 整体拦截并发出边界事件
  b.history.back();
  b.history.go(-2);
  assert.deepEqual(b.nativeGoCalls(), [-1]);
  assert.equal(b.boundaryCount(), 1);
});

test('[业务] App 页面栈：首层无历史返回发边界事件不弹栈，子层无历史仍弹栈且不发边界事件', async () => {
  const b = layerHistoryBridge({});
  await b.bind({ stackEnabled: true, hasStackParent: false });
  b.history.back();
  b.history.go(-1);
  assert.equal(b.nativeBackCalls(), 0);
  assert.deepEqual(b.nativeGoCalls(), []);
  assert.equal(b.boundaryCount(), 2);
  assert.equal(b.popCount(), 0);

  await b.bind({ stackEnabled: true, hasStackParent: true });
  b.history.back();
  assert.equal(b.popCount(), 1);
  assert.equal(b.boundaryCount(), 2);
  assert.equal(b.nativeBackCalls(), 0);
});

test('[业务] 支持 window.navigation.canGoBack 的浏览器：首层无历史拦截并发边界事件，有历史时照常原生返回', async () => {
  for (const stack of [{ stackEnabled: false, hasStackParent: false }, { stackEnabled: true, hasStackParent: false }]) {
    const tag = JSON.stringify(stack);
    const b = stackBridge({ canGoBackValues: [false] });
    await b.send({ type: 'init' });
    await b.send({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false, ...stack });
    b.history.back();
    b.history.go(-1);
    assert.equal(b.getNativeBackCalls(), 0, tag);
    assert.equal(b.signals.filter(m => m.type === 'back-boundary').length, 2, tag);
    assert.equal(b.signals.filter(m => m.type === 'pop-page').length, 0, tag);
  }

  const c = stackBridge({ canGoBackValues: [true] });
  await c.send({ type: 'init' });
  await c.send({ type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false });
  c.history.back();
  assert.equal(c.getNativeBackCalls(), 1);
  assert.equal(c.signals.filter(m => m.type === 'back-boundary').length, 0);
});

test('[业务] #154 selectorOf 对包含大量 StyleX 原子类的节点生成精简且唯一的语义选择器', async () => {
  const listeners = new Map();
  const replies = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => replies.push(message) };
  const atomicClasses = Array.from({ length: 55 }, (_, i) => `x${(i + 10000000).toString(36)}`);
  const card = {
    localName: 'div',
    id: '',
    classList: ['astryx-card', ...atomicClasses],
    isConnected: true,
    style: style({ padding: '11px' }),
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 200, height: 100 }),
    getClientRects: () => [1],
  };
  const stack = {
    localName: 'div',
    id: '',
    classList: ['astryx-stack', 'x78zum5', 'xdt5ytf', 'x1qjc9v5'],
    parentElement: card,
    isConnected: true,
    style: style({ padding: '11px' }),
    hasAttribute: () => false,
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 180, height: 80 }),
    getClientRects: () => [1],
  };
  const section = {
    localName: 'section',
    id: 'checkout',
    classList: [],
    children: [card],
    parentElement: null,
    hasAttribute: () => false,
    getAttribute: () => null,
  };
  card.parentElement = section;
  card.children = [stack];
  const card2 = {
    localName: 'div',
    id: '',
    classList: ['astryx-card', ...atomicClasses],
    parentElement: section,
    children: [],
  };
  section.children = [card, card2];

  const matchSelector = candidate => {
    if (candidate === 'div.astryx-stack.x78zum5.xdt5ytf.x1qjc9v5') return [stack, {}];
    if (candidate === 'div.astryx-card > div.astryx-stack.x78zum5.xdt5ytf.x1qjc9v5') return [stack, {}];
    if (candidate === 'div.astryx-card:nth-of-type(1) > div.astryx-stack.x78zum5.xdt5ytf.x1qjc9v5') return [stack];
    if (candidate === 'div.astryx-stack') return [stack, {}];
    if (candidate === 'div.astryx-card > div.astryx-stack') return [stack, {}];
    if (candidate === 'div.astryx-card:nth-of-type(1) > div.astryx-stack') return [stack];
    if (candidate === '#checkout > div.astryx-stack') return [stack, {}];
    return [];
  };
  const document = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style({}), scrollWidth: 200, scrollHeight: 100 },
    currentScript: { dataset: { miyooCanvasOrigin: origin } },
    elementFromPoint: () => stack,
    elementsFromPoint: () => [stack],
    querySelector: sel => matchSelector(sel)[0] ?? null,
    querySelectorAll: sel => matchSelector(sel),
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  const location = { href: origin + '/', pathname: '/', search: '', hash: '' };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location,
    history: { pushState() {} }, devicePixelRatio: 1,
    CSS: { escape: value => String(value), supports: () => true },
    getComputedStyle: () => ({ getPropertyValue: () => '11px' }),
  });
  const send = data => listeners.get('message')({ source: parent, origin, data: {
    channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data,
  } });
  await send({ type: 'init' });
  await send({ id: 'pick-1', type: 'request', cmd: 'pickAt', payload: { x: 10, y: 10 } });
  const reply = replies.find(item => item.id === 'pick-1');
  assert.equal(reply.ok, true);
  assert.equal(reply.result.selector, 'div.astryx-card:nth-of-type(1) > div.astryx-stack.x78zum5.xdt5ytf.x1qjc9v5');
  assert.ok(reply.result.selector.length < 100);
});

test('[业务] bridge #169/P0-8: 预览态零捕获抢键，<div role="dialog"> 按 Escape 与 <button> 按 Tab/Space 不被吞，空白焦点且无浮层时冒泡转发', async () => {
  const b = gestureBridge();
  await b.send({ type: 'init' });
  await b.request('canvas-metrics', {
    active: true,
    metrics: { x: 100, y: 80, sx: 0.5, sy: 0.5, dpr: 2, clip: { left: 0, top: 0, right: 1200, bottom: 900 } },
  });

  // 1. 预览态焦点在 <button> 或 <input>：Tab / Space / Escape 均不拦截、不上报画布快捷键
  for (const [key, code] of [['Tab', 'Tab'], [' ', 'Space'], ['Escape', 'Escape']]) {
    const ev = b.emitWindow('keydown', { key, code, target: b.elements.normalBtn });
    assert.equal(ev.defaultPrevented, false, `<button> 上按 ${key} 不得被拦截`);
  }
  assert.equal(b.emitWindow('keydown', { key: 'Escape', code: 'Escape', target: b.elements.textInput }).defaultPrevented, false);
  assert.equal(b.signals.filter(m => m.type === 'shortcut' || m.type === 'space').length, 0);

  // 2. 预览态空白非交互焦点且无浮层：Escape 冒泡上报 shortcut
  const escBody = b.emitWindow('keydown', { key: 'Escape', code: 'Escape', target: b.documentObj.body });
  assert.equal(escBody.defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1)?.key, 'escape');

  // 3. 页面存在 <div role="dialog" aria-modal="true"> 打开浮层时：预览态按 Escape 零拦截，留给业务弹窗关闭
  const modal = b.documentObj.createElement('div');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  b.documentObj.body.append(modal);
  const origQsa = b.documentObj.querySelectorAll;
  b.documentObj.querySelectorAll = sel => (sel.includes('[role="dialog"]') ? [modal] : origQsa(sel));
  const beforeDialogEsc = b.signals.filter(m => m.type === 'shortcut').length;
  const escInModal = b.emitWindow('keydown', { key: 'Escape', code: 'Escape', target: b.documentObj.body });
  assert.equal(escInModal.defaultPrevented, false);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').length, beforeDialogEsc);

  // 4. 切换到 edit 态后：保持原有捕获接管行为 100% 不变
  b.documentObj.querySelectorAll = origQsa;
  await b.request('setCanvasTool', { tool: 'edit' });
  const editEscInput = b.emitWindow('keydown', { key: 'Escape', code: 'Escape', target: b.elements.textInput });
  assert.equal(editEscInput.defaultPrevented, true);
  assert.equal(b.signals.filter(m => m.type === 'shortcut').at(-1)?.key, 'escape');
});

test('[业务] bridge：HELLO 消息上报 containerBound 状态（有容器 true / 退化无容器 false）（#182）', () => {
  function runHello(container) {
    const signals = [];
    const attrs = new Set();
    const canvasOrigin = 'http://127.0.0.1:47631';
    const parent = { postMessage: message => signals.push(message) };
    const location = { href: `${appOrigin}/home`, pathname: '/home', search: '', hash: '', origin: appOrigin };
    const windowObj = {
      parent, top: parent, origin: appOrigin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
      location, history: { state: null, pushState() {}, replaceState() {}, back() {}, go() {} },
      addEventListener() {}, removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };
    const documentObj = {
      readyState: 'complete', title: 'demo',
      currentScript: {
        dataset: {
          miyooCanvasOrigin: canvasOrigin,
          miyooBoard: 'board-1',
          ...(container ? { miyooContainer: JSON.stringify(container) } : {}),
        },
      },
      documentElement: {
        style: { setProperty() {} },
        setAttribute: name => attrs.add(name),
        hasAttribute: name => attrs.has(name),
        scrollWidth: 390, scrollHeight: 844,
      },
      head: { appendChild() {}, querySelector: () => null },
      body: { appendChild() {} },
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
      styleSheets: [],
    };
    runInNewContext(source, {
      window: windowObj, document: documentObj, URL, location, history: windowObj.history,
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      requestAnimationFrame: fn => { fn(); return 1; },
      cancelAnimationFrame() {},
      setTimeout: fn => { fn(); return 1; },
      clearTimeout() {},
      devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto,
      getComputedStyle: () => style(),
    });
    return signals.find(m => m.type === 'hello');
  }

  assert.equal(runHello({ kind: 'app', vars: {} })?.containerBound, true);
  assert.equal(runHello(null)?.containerBound, false);

  // 运行时拒绝把 __proto__ / constructor / prototype 作为 bridge.global 或 legacy 原生对象挂载（P1-3）。
  const protoCheckWindow = {
    parent: { postMessage() {} }, origin: appOrigin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    location: { href: `${appOrigin}/home`, pathname: '/home', search: '', hash: '', origin: appOrigin },
    history: { state: null, pushState() {}, replaceState() {}, back() {}, go() {} },
    addEventListener() {}, removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  protoCheckWindow.top = protoCheckWindow.parent;
  const beforeProto = Object.getPrototypeOf(protoCheckWindow);
  const protoDoc = {
    readyState: 'complete', title: 'demo',
    currentScript: {
      dataset: {
        miyooCanvasOrigin: 'http://127.0.0.1:47631',
        miyooBoard: 'board-proto',
        miyooContainer: JSON.stringify({
          kind: 'app', vars: { clientType: 'android' },
          bridge: { global: '__proto__', legacy: { nativeObject: '__proto__', nativeMethod: 'pollute', calls: {} } },
        }),
      },
    },
    documentElement: { style: { setProperty() {} }, setAttribute() {}, hasAttribute: () => false, scrollWidth: 390, scrollHeight: 844 },
    head: { appendChild() {}, querySelector: () => null }, body: { appendChild() {} },
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }), styleSheets: [],
  };
  runInNewContext(source, {
    window: protoCheckWindow, document: protoDoc, URL, location: protoCheckWindow.location, history: protoCheckWindow.history,
    MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; }, cancelAnimationFrame() {},
    setTimeout: fn => { fn(); return 1; }, clearTimeout() {},
    devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto, getComputedStyle: () => style(),
  });
  assert.equal(Object.getPrototypeOf(protoCheckWindow), beforeProto);
  assert.equal(protoCheckWindow.pollute, undefined);
});
