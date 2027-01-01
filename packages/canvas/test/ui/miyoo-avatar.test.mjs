import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

describe('MiyooAvatar 状态动效与减敏降级（#130 / #130K）', () => {
  test('[业务] MiyooAvatar：向后兼容默认 props 并正确渲染各 status、部件分层与工作态微光/天线脉冲', async () => {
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
    assert.match(defaultHtml, /data-miyoo-layer="face"/);
    assert.match(defaultHtml, /data-miyoo-layer="eye-left"/);
    assert.match(defaultHtml, /data-miyoo-layer="eye-right"/);
    assert.match(defaultHtml, /data-miyoo-layer="antenna"/);
    assert.match(defaultHtml, /data-miyoo-eye-catchlight="left"/);
    assert.match(defaultHtml, /data-miyoo-eye-catchlight="right"/);
    assert.doesNotMatch(defaultHtml, /data-miyoo-avatar-glow=""/);
    assert.doesNotMatch(defaultHtml, /data-miyoo-antenna-pulse=""/);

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
        assert.match(html, /data-miyoo-antenna-pulse=""/);
      } else {
        assert.doesNotMatch(html, /data-miyoo-avatar-glow=""/);
        assert.doesNotMatch(html, /data-miyoo-antenna-pulse=""/);
      }
    }

    const fallbackHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, { status: 'unknown-status' }));
    assert.match(fallbackHtml, /data-status="idle"/);
  });

  test('[业务] resolveMiyooAvatarMotion：6 态体积守恒果冻变形、SVG 路径双眨眼与 reduced 静态降级', async () => {
    const {
      resolveMiyooAvatarMotion,
      AVATAR_STATUSES,
      AVATAR_EYE_PATHS,
    } = await loadBundledModule('src/ui/miyoo-avatar.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    // idle：体积守恒微果冻呼吸（scaleX / scaleY 互补）+ 不规则单/双眨眼日程（连续 SVG 路径变形，非 scaleY 压扁）+ 微张望
    const idle = resolveMiyooAvatarMotion('idle', { breathing: true, reduced: false });
    assert.equal(idle.shouldBreathe, true);
    assert.equal(idle.bodyTransition.repeat, Infinity);
    assert.ok(Array.isArray(idle.bodyAnimate.scaleX) && Array.isArray(idle.bodyAnimate.scaleY));
    assert.ok(idle.bodyAnimate.scaleX[1] > 1 && idle.bodyAnimate.scaleY[1] < 1, 'idle 果冻呼吸 scaleX/scaleY 体积互补');
    assert.equal(idle.eyePathAnimate, AVATAR_EYE_PATHS.round, '单值路径确保 hover⇄idle 连续弹簧变形零跳帧');
    assert.ok(Array.isArray(idle.blinkSchedule) && idle.blinkSchedule.some(s => s.blinks === 2), 'idle 包含自然不规则双眨眼日程');
    assert.equal('scaleY' in idle.eyeAnimate, false, '绝不用生硬 scaleY 压扁圆点');
    assert.ok(idle.idleGlanceAnimate && Array.isArray(idle.idleGlanceAnimate.x), 'idle 包含轻量左右微张望');
    assert.equal(idle.slashTransition.repeat, Infinity);

    const idleNoBreath = resolveMiyooAvatarMotion('idle', { breathing: false, reduced: false });
    assert.equal(idleNoBreath.shouldBreathe, false);
    assert.equal(idleNoBreath.bodyTransition.duration, 0);
    assert.equal(idleNoBreath.eyeTransition.duration, 0);
    assert.equal(idleNoBreath.eyePathAnimate, AVATAR_EYE_PATHS.round);

    // hover：弯月笑眼弧线 + 脸部轻仰 + 天线兴奋翘起
    const hover = resolveMiyooAvatarMotion('hover', { breathing: true, reduced: false });
    assert.equal(hover.eyeShape, 'crescent');
    assert.equal(hover.eyePathAnimate, AVATAR_EYE_PATHS.crescent);
    assert.equal(hover.showCatchlight, false);
    assert.ok(hover.bodyAnimate.y < 0 && hover.bodyAnimate.scaleY > 1);
    assert.ok(hover.slashAnimate.rotate > 0 && hover.slashAnimate.y < 0);

    // working：双眼左右扫视思考 + 天线顶端能量高光脉冲 + 轻快点头
    const working = resolveMiyooAvatarMotion('working', { breathing: true, reduced: false });
    assert.equal(working.bodyTransition.repeat, Infinity);
    assert.ok(working.bodyTransition.duration < idle.bodyTransition.duration, 'working 节奏轻快于 idle');
    assert.ok(Array.isArray(working.eyeAnimate.x), 'working 双眼左右扫视');
    assert.ok(working.antennaTipAnimate && Array.isArray(working.antennaTipAnimate.scale), 'working 输出天线顶端能量脉冲');
    assert.ok(working.glowAnimate, 'working 输出细腻微光动效');

    // needs-you：俏皮歪头 + 高光闪烁提醒
    const needsYou = resolveMiyooAvatarMotion('needs-you', { breathing: true, reduced: false });
    assert.equal(needsYou.bodyTransition.repeat, Infinity);
    assert.ok(Array.isArray(needsYou.bodyAnimate.rotate));
    assert.equal(needsYou.showSparkle, true);
    assert.ok(Array.isArray(needsYou.catchlightAnimate.scale), 'needs-you 双眼高光闪烁提醒');

    // done：^ ^ 笑眼 + 单次轻跳庆祝（蓄力下蹲 → 起跳拉伸 → 落地回弹）
    const done = resolveMiyooAvatarMotion('done', { breathing: true, reduced: false });
    assert.equal(done.eyeShape, 'happy');
    assert.equal(done.bodyTransition.repeat, undefined, 'done 态仅弹性轻跳一次');
    assert.ok(Array.isArray(done.bodyAnimate.y) && Math.min(...done.bodyAnimate.y) < -10);
    assert.ok(Array.isArray(done.bodyAnimate.scaleX) && Array.isArray(done.bodyAnimate.scaleY));

    // reduced=true：全状态彻底降级为静态
    for (const status of AVATAR_STATUSES) {
      const reduced = resolveMiyooAvatarMotion(status, { breathing: true, reduced: true });
      assert.equal(reduced.isStatic, true);
      assert.equal(reduced.shouldBreathe, false);
      assert.equal(reduced.rootHover, undefined);
      assert.equal(reduced.rootTap, undefined);
      assert.equal(reduced.bodyTransition.duration, 0);
      assert.equal(reduced.eyeTransition.duration, 0);
      assert.equal(reduced.eyePathTransition.duration, 0);
      assert.equal(reduced.slashTransition.duration, 0);
      assert.equal(reduced.antennaTipAnimate, null);
      assert.equal(reduced.glowAnimate, null);
    }
  });

  test('[业务] MiyooAvatar（#130K）：180px 视线追随、天线次级惯性弹簧、5 套同拓扑眼路径与 dragging 果冻拉伸', async () => {
    const {
      MiyooAvatar,
      AVATAR_STATUSES,
      AVATAR_LOOK_RADIUS_PX,
      AVATAR_LOOK_SPRINGS,
      AVATAR_EYE_PATHS,
      computeAvatarLookOffset,
      resolveMiyooAvatarMotion,
    } = await loadBundledModule('src/ui/miyoo-avatar.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    assert.equal(AVATAR_LOOK_RADIUS_PX, 180);
    assert.ok(AVATAR_STATUSES.includes('dragging'));

    // 天线弹簧刚度/阻尼慢于眼睛与脸部，形成晚半拍次级惯性轻摆
    assert.ok(AVATAR_LOOK_SPRINGS.eye.stiffness > AVATAR_LOOK_SPRINGS.face.stiffness);
    assert.ok(AVATAR_LOOK_SPRINGS.face.stiffness > AVATAR_LOOK_SPRINGS.antenna.stiffness);
    assert.ok(AVATAR_LOOK_SPRINGS.antenna.damping < AVATAR_LOOK_SPRINGS.eye.damping);

    // 5 种眼部路径全部共用 4 段闭合三次贝塞尔结构，保障 Motion 原生丝滑变形
    for (const key of ['round', 'blink', 'crescent', 'excited', 'happy']) {
      const d = AVATAR_EYE_PATHS[key];
      assert.equal(typeof d, 'string');
      assert.equal((d.match(/C /g) || []).length, 4, `${key} 路径应含 4 段三次贝塞尔`);
      assert.ok(d.startsWith('M ') && d.endsWith(' Z'));
    }

    // 180px 视线追随：175px 仍处于感知半径内，185px 超出后平滑回中
    const center = { x: 400, y: 300 };
    const rightLook = computeAvatarLookOffset({ pointer: { x: 575, y: 300 }, center });
    assert.equal(rightLook.active, true);
    assert.equal(rightLook.x, 1);
    assert.equal(rightLook.y, 0);

    const nearLook = computeAvatarLookOffset({ pointer: { x: 438, y: 300 }, center });
    assert.equal(nearLook.active, true);
    assert.ok(nearLook.x > 0 && nearLook.x < 1);

    const farLook = computeAvatarLookOffset({ pointer: { x: 585, y: 300 }, center });
    assert.deepEqual(farLook, { x: 0, y: 0, active: false });

    const reducedLook = computeAvatarLookOffset({ pointer: { x: 440, y: 310 }, center, reduced: true });
    assert.deepEqual(reducedLook, { x: 0, y: 0, active: false });

    // dragging：速度倾斜钳位 ±18deg + 果冻拉伸 + 天线反向后仰飘动
    const draggingRight = resolveMiyooAvatarMotion('dragging', { dragTilt: 42 });
    assert.equal(draggingRight.eyeShape, 'excited');
    assert.equal(draggingRight.showSparkle, true);
    assert.equal(draggingRight.bodyAnimate.rotate, 18, 'dragging 倾角上限钳位 18deg');
    assert.ok(draggingRight.bodyAnimate.scaleX > 1 && draggingRight.bodyAnimate.scaleY < 1, 'dragging 果冻感拉伸');
    assert.ok(draggingRight.slashAnimate.rotate < 0, 'dragging 天线顺势反向后仰飘动');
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
    assert.match(dragHtml, /data-miyoo-eye-catchlight="left"/);
    assert.match(dragHtml, /data-miyoo-eye-sparkle="left"/);
    assert.match(dragHtml, /data-miyoo-eye-sparkle="right"/);

    const hoverHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, { size: 28, status: 'hover' }));
    assert.match(hoverHtml, /data-eye-expression="crescent"/);
    assert.doesNotMatch(hoverHtml, /data-miyoo-eye-sparkle/);
    assert.doesNotMatch(hoverHtml, /data-miyoo-eye-catchlight/);

    const doneHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, { size: 28, status: 'done' }));
    assert.match(doneHtml, /data-eye-expression="happy"/);
    assert.doesNotMatch(doneHtml, /data-miyoo-eye-catchlight/);
  });

  test('[业务] MiyooAvatar：voice-ready 与 voice-recording 5 条声纹形态切换与减敏静态降级', async () => {
    const { MiyooAvatar, resolveMiyooAvatarMotion } = await loadBundledModule('src/ui/miyoo-avatar.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    // 默认 idle 不渲染声纹竖条层
    const idleHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, { size: 28, status: 'idle' }));
    assert.doesNotMatch(idleHtml, /data-miyoo-layer="voice-bars"/);

    // voice-ready：渲染 5 根声纹竖条，居中主柱点亮鸢尾紫语义色
    const readyHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, { size: 28, status: 'voice-ready' }));
    assert.match(readyHtml, /data-status="voice-ready"/);
    assert.match(readyHtml, /data-voice-mode="ready"/);
    assert.match(readyHtml, /data-voice-bars="true"/);
    assert.match(readyHtml, /data-miyoo-layer="voice-bars"/);
    assert.equal((readyHtml.match(/data-miyoo-voice-bar="/g) || []).length, 5);
    assert.equal((readyHtml.match(/data-accent="true"/g) || []).length, 1);

    // voice-recording：静音收拢为圆点、高音量中间 3 柱点亮鸢尾紫
    const silentHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, {
      size: 28,
      status: 'voice-recording',
      voiceLevels: [0.18, 0.18, 0.18, 0.18],
    }));
    assert.match(silentHtml, /data-status="voice-recording"/);
    assert.match(silentHtml, /data-voice-mode="silent"/);
    assert.equal((silentHtml.match(/data-miyoo-voice-bar="/g) || []).length, 5);
    assert.doesNotMatch(silentHtml, /data-accent="true"/);

    const loudHtml = renderToStaticMarkup(React.createElement(MiyooAvatar, {
      size: 28,
      status: 'voice-recording',
      voiceLevels: [0.75, 0.9, 0.96, 0.85, 0.72],
    }));
    assert.match(loudHtml, /data-voice-mode="loud"/);
    assert.equal((loudHtml.match(/data-accent="true"/g) || []).length, 3);
    assert.match(loudHtml, /fill="var\(--colors-inspect\)"/);

    // reduced 减敏模式：voice-ready 与 voice-recording 保持静态清晰声纹竖条且零动画时长
    const readyReduced = resolveMiyooAvatarMotion('voice-ready', { reduced: true });
    assert.equal(readyReduced.showVoiceBars, true);
    assert.equal(readyReduced.voiceBars.isStatic, true);
    assert.equal(readyReduced.faceTransition.duration, 0);

    const recReduced = resolveMiyooAvatarMotion('voice-recording', { reduced: true, voiceLevels: [0.18, 0.18] });
    assert.equal(recReduced.showVoiceBars, true);
    assert.equal(recReduced.voiceBars.isStatic, true);
    assert.equal(recReduced.faceTransition.duration, 0);

    // 居中对称与无 translateY 偏移校验（viewBox="-8 -10 243 243" 几何中心为 113.5, 111.5）
    for (const [label, html] of [['voice-ready', readyHtml], ['voice-silent', silentHtml], ['voice-loud', loudHtml]]) {
      const rectMatches = [...html.matchAll(/<rect\b[^>]*>/g)].map(m => m[0]);
      assert.equal(rectMatches.length, 5, `${label} 应渲染 5 根声纹竖条`);
      for (const rectTag of rectMatches) {
        assert.doesNotMatch(rectTag, /translateY\(/, `${label} 声纹竖条禁止叠加 CSS translateY 偏移`);
        const yMatch = rectTag.match(/\by="([^"]+)"/);
        const hMatch = rectTag.match(/\bheight="([^"]+)"/);
        assert.ok(yMatch && hMatch, `${label} 声纹竖条缺少 y 或 height 属性: ${rectTag}`);
        const y = Number.parseFloat(yMatch[1]);
        const h = Number.parseFloat(hMatch[1]);
        assert.ok(Math.abs((y + h / 2) - 111.5) <= 0.1, `${label} 竖条中心应严格对齐 111.5，实际: ${y + h / 2}`);
      }
    }
  });
});
