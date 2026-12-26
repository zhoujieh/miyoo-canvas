import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function createClockHarness({ reduced = false } = {}) {
  let time = 0;
  let nextId = 1;
  const callbacks = new Map();
  const element = { style: { transform: '' } };
  const canceled = [];
  return {
    element,
    canceled,
    advance(ms) {
      time += ms;
      const pending = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of pending) cb(time);
    },
    setTime(ms) {
      time = ms;
    },
    pendingCount: () => callbacks.size,
    options: {
      now: () => time,
      scheduleFrame: cb => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
      cancelFrame: id => {
        canceled.push(id);
        callbacks.delete(id);
      },
      isReducedMotion: () => reduced,
    },
  };
}

test('评论指针拆分为零过渡外层锚点与 transform-origin: 0 100% 内层视觉壳', async () => {
  const { CommentPointerAvatar } = await loadBundledModule('src/review/inline-review.jsx');
  const markup = renderToStaticMarkup(React.createElement(CommentPointerAvatar, {
    visible: true,
    point: { x: 120, y: 240 },
    authorProfile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
  }));
  assert.match(markup, /data-testid="comment-pointer-avatar"[^>]*style="translate:120px 240px"/);
  assert.doesNotMatch(markup, /data-testid="comment-pointer-avatar"[^>]*style="[^"]*(?:rotate|scale)/);
  assert.match(markup, /<div class="canvas-comment-pointer-shell">/);

  const css = readFileSync(path.join(canvasRoot, 'src/review/review-inline.css'), 'utf8');
  const outerBlock = css.match(/\.canvas-screen-pin-pointer\.canvas-comment-pointer-avatar\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(outerBlock, /transition|rotate|scale\(/);
  assert.match(outerBlock, /transform:\s*translateY\(-100%\)/);

  const shellBlock = css.match(/\.canvas-screen-pin-pointer\s+(?:>\s+)?\.canvas-comment-pointer-shell\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(shellBlock, /transform-origin:\s*0 100%/);
  assert.match(shellBlock, /border-radius:\s*50% 50% 50% 1px/);
  const motionBlock = css.match(/\.canvas-screen-pin-pointer\s*>\s*\.canvas-comment-pointer-motion\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(motionBlock, /transform-origin:\s*0 100%/);

  // 落点头像钉与自由画布草稿钉均与评论指针共用 translateY(-100%) 左下角锚点，按下去瞬间零位移、仅尖角自然收缩
  const pinBlock = css.match(/\.canvas-screen-pin\.canvas-screen-pin-avatar\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(pinBlock, /transform:\s*translateY\(-100%\)/);

  const companionCss = readFileSync(path.join(canvasRoot, 'src/ui/companion-entry.css'), 'utf8');
  const worldPinBlock = companionCss.match(/\.world-anchor-layer\s+\.canvas-screen-pin\.canvas-screen-pin-avatar\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(worldPinBlock, /translateY\(-100%\)/);
  assert.doesNotMatch(worldPinBlock, /translate\(-50%,\s*-50%\)/);
});

test('首次出现与 <3px 死区探针不唤醒 rAF，累计 >=3px 后唤醒', async () => {
  const { createPointerMotionController } = await loadBundledModule('src/ui/motion/index.jsx');
  const harness = createClockHarness();
  const controller = createPointerMotionController(harness.options);
  controller.setElement(harness.element);

  // null -> point 仅记录初始锚点
  controller.update({ x: 100, y: 200 }, true);
  assert.equal(controller.getState().sleeping, true);
  assert.equal(controller.getState().hasRaf, false);
  assert.equal(harness.element.style.transform, '');

  // 0.5px 探针与 <3px 微抖保持休眠
  harness.setTime(16);
  controller.update({ x: 100.5, y: 200 }, true);
  harness.setTime(32);
  controller.update({ x: 102, y: 200 }, true);
  assert.equal(controller.getState().sleeping, true);
  assert.equal(controller.getState().hasRaf, false);
  assert.equal(harness.element.style.transform, '');

  // 累计 >=3px 唤醒
  harness.setTime(48);
  controller.update({ x: 104, y: 200 }, true);
  assert.equal(controller.getState().sleeping, false);
  assert.equal(controller.getState().hasRaf, true);
});

test('横向速度驱动方向正确且封顶在 ±15.5° 内，纯纵向移动产生面积守恒形变', async () => {
  const { createPointerMotionController } = await loadBundledModule('src/ui/motion/index.jsx');

  // 向右高速移动 -> 向左后仰（负角度），封顶 <= 15.5°
  const rightHarness = createClockHarness();
  const rightCtrl = createPointerMotionController(rightHarness.options);
  rightCtrl.setElement(rightHarness.element);
  rightCtrl.update({ x: 0, y: 100 }, true);
  for (let i = 1; i <= 10; i++) {
    rightHarness.advance(16);
    rightCtrl.update({ x: i * 40, y: 100 }, true);
  }
  const rightAngle = rightCtrl.getState().angle;
  assert.ok(rightAngle < -4 && rightAngle >= -15.5, `expected negative capped tilt, got ${rightAngle}`);

  // 向左移动 -> 向右后仰（正角度）
  const leftHarness = createClockHarness();
  const leftCtrl = createPointerMotionController(leftHarness.options);
  leftCtrl.setElement(leftHarness.element);
  leftCtrl.update({ x: 400, y: 100 }, true);
  for (let i = 1; i <= 10; i++) {
    leftHarness.advance(16);
    leftCtrl.update({ x: 400 - i * 40, y: 100 }, true);
  }
  const leftAngle = leftCtrl.getState().angle;
  assert.ok(leftAngle > 4 && leftAngle <= 15.5, `expected positive capped tilt, got ${leftAngle}`);

  // 纯纵向移动 -> 角度近 0，scaleY 在 [0.935, 1.066] 且 scaleX = 1 / scaleY
  const vertHarness = createClockHarness();
  const vertCtrl = createPointerMotionController(vertHarness.options);
  vertCtrl.setElement(vertHarness.element);
  vertCtrl.update({ x: 100, y: 0 }, true);
  for (let i = 1; i <= 10; i++) {
    vertHarness.advance(16);
    vertCtrl.update({ x: 100, y: i * 20 }, true);
  }
  const vertState = vertCtrl.getState();
  assert.ok(Math.abs(vertState.angle) < 0.1, `expected near-zero angle on vertical move, got ${vertState.angle}`);
  assert.ok(vertState.scaleY > 1.01 && vertState.scaleY <= 1.066, `expected slight vertical stretch, got ${vertState.scaleY}`);
  const match = vertHarness.element.style.transform.match(/scale\(([^,]+),\s*([^)]+)\)/);
  assert.ok(match);
  assert.ok(Math.abs(Number(match[1]) * Number(match[2]) - 1) < 0.002, 'expected area-conserving scaleX * scaleY ≈ 1');
});

test('停下约 100ms 后轻阻尼前点回正并休眠清空 transform，中途再次移动可打断接管', async () => {
  const { createPointerMotionController } = await loadBundledModule('src/ui/motion/index.jsx');
  const harness = createClockHarness();
  const ctrl = createPointerMotionController(harness.options);
  ctrl.setElement(harness.element);

  ctrl.update({ x: 0, y: 100 }, true);
  for (let i = 1; i <= 6; i++) {
    harness.advance(16);
    ctrl.update({ x: i * 24, y: 100 }, true);
  }
  assert.ok(ctrl.getState().angle < -3);

  // 停下后推进帧，观察到正向轻点（> 0° 且 <= 4°）随后回正并休眠
  let maxForwardNod = 0;
  for (let i = 0; i < 60 && !ctrl.getState().sleeping; i++) {
    harness.advance(16);
    maxForwardNod = Math.max(maxForwardNod, ctrl.getState().angle);
  }
  assert.ok(maxForwardNod > 0.5 && maxForwardNod <= 4, `expected gentle forward nod ~2-3deg, got ${maxForwardNod}`);
  assert.equal(ctrl.getState().sleeping, true);
  assert.equal(ctrl.getState().hasRaf, false);
  assert.equal(ctrl.getState().angle, 0);
  assert.equal(harness.element.style.transform, '');

  // 再次移动唤醒，停下中途立刻反向移动可打断接管，destroy 立刻 cancelAnimationFrame
  harness.advance(16);
  ctrl.update({ x: 200, y: 100 }, true);
  assert.equal(ctrl.getState().sleeping, false);
  for (let i = 0; i < 8; i++) harness.advance(16);
  ctrl.update({ x: 170, y: 100 }, true);
  harness.advance(16);
  assert.equal(ctrl.getState().sleeping, false);
  assert.equal(ctrl.getState().hasRaf, true);

  ctrl.destroy();
  assert.equal(ctrl.getState().hasRaf, false);
  assert.equal(harness.element.style.transform, '');
  assert.ok(harness.canceled.length >= 1);
});

test('prefers-reduced-motion 下跳过动效并保持静态', async () => {
  const { createPointerMotionController } = await loadBundledModule('src/ui/motion/index.jsx');
  const harness = createClockHarness({ reduced: true });
  const ctrl = createPointerMotionController(harness.options);
  ctrl.setElement(harness.element);

  ctrl.update({ x: 0, y: 100 }, true);
  harness.advance(16);
  ctrl.update({ x: 80, y: 100 }, true);
  assert.equal(ctrl.getState().sleeping, true);
  assert.equal(ctrl.getState().hasRaf, false);
  assert.equal(harness.element.style.transform, '');
});
