import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { createCommentPointerStore } from '../../src/canvas/gesture-controller.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] createCommentPointerStore：评论移动指针仅刷叶节点 → 父层零重绘', async () => {
  const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0);
  window.cancelAnimationFrame = id => clearTimeout(id);
  const keys = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = {};
  for (const k of keys) prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  for (const [k, v] of [['window', window], ['document', document], ['HTMLElement', window.HTMLElement], ['Element', window.Element], ['Node', window.Node], ['Event', window.Event], ['MouseEvent', window.MouseEvent], ['matchMedia', window.matchMedia], ['requestAnimationFrame', window.requestAnimationFrame], ['cancelAnimationFrame', window.cancelAnimationFrame], ['IS_REACT_ACT_ENVIRONMENT', true]]) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }

  try {
    const { CommentPointerAvatar } = await loadBundledModule('src/review/inline-review.jsx', { jsx: 'automatic' });
    const pointerStore = createCommentPointerStore();
    let parentRenders = 0;

    const MemoCanvasHost = React.memo(function MemoCanvasHost({ mode }) {
      parentRenders += 1;
      const areaRef = React.useRef(null);
      React.useLayoutEffect(() => {
        pointerStore.syncContext({ area: areaRef.current, active: true, mode });
      }, [mode]);
      return React.createElement(
        'section',
        { ref: areaRef, className: 'canvas-plane', 'data-testid': 'canvas-plane' },
        React.createElement(CommentPointerAvatar, {
          visible: mode === 'comment',
          pointerStore,
          authorProfile: { name: '杰哥' },
        }),
      );
    });

    const root = createRoot(document.getElementById('root'));
    await React.act(async () => { root.render(React.createElement(MemoCanvasHost, { mode: 'comment' })); });
    assert.equal(parentRenders, 1);

    const plane = document.querySelector('[data-testid="canvas-plane"]');
    assert.equal(plane.hasAttribute('data-marker-cursor'), false);

    await React.act(async () => {
      pointerStore.setPointer({ x: 120, y: 240 });
      pointerStore.setPointer({ x: 185, y: 310 });
      pointerStore.setPointer({ x: 260, y: 400 });
    });
    assert.equal(parentRenders, 1, '连续 pointermove 更新期间 React.memo 画布父层零重渲染');
    assert.equal(plane.hasAttribute('data-marker-cursor'), true, 'data-marker-cursor 直接同步写入 .canvas-plane');
    const avatar = document.querySelector('[data-testid="comment-pointer-avatar"]');
    assert.ok(avatar, 'CommentPointerAvatar 局部订阅正常挂载');
    assert.match(avatar.getAttribute('style') || '', /260px 400px/);

    await React.act(async () => { pointerStore.setPointer(null); });
    assert.equal(parentRenders, 1);
    assert.equal(plane.hasAttribute('data-marker-cursor'), false);
    await React.act(async () => { root.unmount(); });
  } finally {
    for (const k of keys) {
      if (prev[k]) Object.defineProperty(globalThis, k, prev[k]);
      else delete globalThis[k];
    }
  }
});
