import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

describe('MiyooAvatar 状态动效与减敏降级（#130）', () => {
  test('[业务] MiyooAvatar：向后兼容默认 props 并正确渲染各 status 的 data-status 与工作态微光', async () => {
    const { MiyooAvatar, AVATAR_STATUSES } = await loadBundledModule('src/ui/miyoo-avatar.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    const defaultHtml = renderToStaticMarkup(React.createElement(MiyooAvatar));
    assert.match(defaultHtml, /data-miyoo-avatar=""/);
    assert.match(defaultHtml, /data-breathing="true"/);
    assert.match(defaultHtml, /data-status="idle"/);
    assert.match(defaultHtml, /width="24"/);
    assert.match(defaultHtml, /height="24"/);
    assert.doesNotMatch(defaultHtml, /data-miyoo-avatar-glow=""/);

    const pausedHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, {
      size: 32,
      theme: 'dark',
      breathing: false,
      label: '助手',
    }));
    assert.match(pausedHtml, /data-breathing="false"/);
    assert.match(pausedHtml, /data-status="idle"/);
    assert.match(pausedHtml, /aria-label="助手"/);
    assert.match(pausedHtml, /width="32"/);

    for (const status of AVATAR_STATUSES) {
      const html = renderToStaticMarkup(React.createElement(MiyooAvatar, { status }));
      assert.match(html, new RegExp(`data-status="${status}"`));
      if (status === 'working') {
        assert.match(html, /data-miyoo-avatar-glow=""/);
      } else {
        assert.doesNotMatch(html, /data-miyoo-avatar-glow=""/);
      }
    }

    const fallbackHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, { status: 'unknown-status' }));
    assert.match(fallbackHtml, /data-status="idle"/);
  });

  test('[业务] resolveMiyooAvatarMotion：各状态动效语义完整且 reduced=true 时彻底降级为静态', async () => {
    const { resolveMiyooAvatarMotion, AVATAR_STATUSES } = await loadBundledModule('src/ui/miyoo-avatar.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    const idle = resolveMiyooAvatarMotion('idle', { breathing: true, reduced: false });
    assert.equal(idle.shouldBreathe, true);
    assert.equal(idle.bodyTransition.repeat, Infinity);
    assert.equal(idle.eyeTransition.repeat, Infinity, 'idle 态包含自然眨眼循环');
    assert.equal(idle.slashTransition.repeat, Infinity);

    const idleNoBreath = resolveMiyooAvatarMotion('idle', { breathing: false, reduced: false });
    assert.equal(idleNoBreath.shouldBreathe, false);
    assert.equal(idleNoBreath.bodyTransition.duration, 0);
    assert.equal(idleNoBreath.eyeTransition.duration, 0);

    const hover = resolveMiyooAvatarMotion('hover', { breathing: true, reduced: false });
    assert.ok(hover.bodyAnimate.scale > 1);
    assert.ok(hover.eyeAnimate.scaleY > 1);

    const working = resolveMiyooAvatarMotion('working', { breathing: true, reduced: false });
    assert.equal(working.bodyTransition.repeat, Infinity);
    assert.ok(working.bodyTransition.duration < idle.bodyTransition.duration, 'working 节奏轻快于 idle');
    assert.equal(working.slashTransition.repeat, Infinity);
    assert.ok(working.glowAnimate, 'working 态输出细腻微光动效');

    const needsYou = resolveMiyooAvatarMotion('needs-you', { breathing: true, reduced: false });
    assert.equal(needsYou.bodyTransition.repeat, Infinity);
    assert.ok(Array.isArray(needsYou.bodyAnimate.rotate));

    const done = resolveMiyooAvatarMotion('done', { breathing: true, reduced: false });
    assert.equal(done.bodyTransition.repeat, undefined, 'done 态仅弹性回弹一次');
    assert.ok(Array.isArray(done.bodyAnimate.y));

    for (const status of AVATAR_STATUSES) {
      const reduced = resolveMiyooAvatarMotion(status, { breathing: true, reduced: true });
      assert.equal(reduced.isStatic, true);
      assert.equal(reduced.shouldBreathe, false);
      assert.equal(reduced.rootHover, undefined);
      assert.equal(reduced.rootTap, undefined);
      assert.equal(reduced.bodyTransition.duration, 0);
      assert.equal(reduced.eyeTransition.duration, 0);
      assert.equal(reduced.slashTransition.duration, 0);
      assert.equal(reduced.glowAnimate, null);
    }
  });

  test('[业务] MiyooAvatar（#130J）：160px 视线追随、6 态 SVG 表情变形（含 dragging 倾斜与弯月/^ ^ 笑眼）及减敏降级', async () => {
    const {
      MiyooAvatar,
      AVATAR_STATUSES,
      AVATAR_LOOK_RADIUS_PX,
      AVATAR_EYE_PATHS,
      computeAvatarLookOffset,
      resolveMiyooAvatarMotion,
    } = await loadBundledModule('src/ui/miyoo-avatar.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    assert.equal(AVATAR_LOOK_RADIUS_PX, 160);
    assert.ok(AVATAR_STATUSES.includes('dragging'));

    // 4 种眼部路径全部共用 4 段闭合三次贝塞尔结构，保障 Motion 原生丝滑变形
    for (const key of ['round', 'crescent', 'excited', 'happy']) {
      const d = AVATAR_EYE_PATHS[key];
      assert.equal(typeof d, 'string');
      assert.equal((d.match(/C /g) || []).length, 4, `${key} 路径应含 4 段三次贝塞尔`);
      assert.ok(d.startsWith('M ') && d.endsWith(' Z'));
    }

    // 视线追随：160px 内归一化指向鼠标，超出 160px 或 reduced=true 平滑回中
    const center = { x: 400, y: 300 };
    const rightLook = computeAvatarLookOffset({ pointer: { x: 480, y: 300 }, center });
    assert.equal(rightLook.active, true);
    assert.equal(rightLook.x, 1);
    assert.equal(rightLook.y, 0);

    const nearLook = computeAvatarLookOffset({ pointer: { x: 436, y: 300 }, center });
    assert.equal(nearLook.active, true);
    assert.ok(nearLook.x > 0 && nearLook.x < 1);

    const farLook = computeAvatarLookOffset({ pointer: { x: 600, y: 300 }, center });
    assert.deepEqual(farLook, { x: 0, y: 0, active: false });

    const reducedLook = computeAvatarLookOffset({ pointer: { x: 440, y: 310 }, center, reduced: true });
    assert.deepEqual(reducedLook, { x: 0, y: 0, active: false });

    // 各状态 SVG 表情映射与 dragging 速度倾角钳位
    assert.equal(resolveMiyooAvatarMotion('idle').eyeShape, 'round');
    assert.equal(resolveMiyooAvatarMotion('hover').eyeShape, 'crescent');
    assert.equal(resolveMiyooAvatarMotion('done').eyeShape, 'happy');
    const working = resolveMiyooAvatarMotion('working');
    assert.ok(Array.isArray(working.eyeAnimate.x), 'working 态双眼左右扫视');

    const dragging = resolveMiyooAvatarMotion('dragging', { dragTilt: 42 });
    assert.equal(dragging.eyeShape, 'excited');
    assert.equal(dragging.showSparkle, true);
    assert.equal(dragging.bodyAnimate.rotate, 18, 'dragging 倾角上限钳位 18deg');
    assert.equal(resolveMiyooAvatarMotion('dragging', { dragTilt: -42 }).bodyAnimate.rotate, -18);

    // 渲染标记校验
    const dragHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, {
      size: 28,
      status: 'dragging',
      dragTilt: 10,
      lookOffset: { x: 0.6, y: -0.3 },
    }));
    assert.match(dragHtml, /width="28"/);
    assert.match(dragHtml, /data-status="dragging"/);
    assert.match(dragHtml, /data-eye-expression="excited"/);
    assert.match(dragHtml, /data-look-active="true"/);
    assert.match(dragHtml, /data-miyoo-eye-sparkle="left"/);
    assert.match(dragHtml, /data-miyoo-eye-sparkle="right"/);

    const hoverHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, { size: 28, status: 'hover' }));
    assert.match(hoverHtml, /data-eye-expression="crescent"/);
    assert.doesNotMatch(hoverHtml, /data-miyoo-eye-sparkle/);

    const doneHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, { size: 28, status: 'done' }));
    assert.match(doneHtml, /data-eye-expression="happy"/);
  });
});
