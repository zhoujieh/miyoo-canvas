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
});
