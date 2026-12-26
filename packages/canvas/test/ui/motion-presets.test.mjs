import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

describe('ui/motion 统一出口与浮层/面板动效预设（#179）', () => {
  test('[业务] ui/motion：导出统一原语与入退场曲线 → 符合毛玻璃首帧直出与减敏降级约定', async () => {
    const motionModule = await loadBundledModule('src/ui/motion/index.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    assert.equal(typeof motionModule.AnimatePresence, 'function');
    assert.equal(typeof motionModule.LayoutGroup, 'function');
    assert.equal(typeof motionModule.useReducedMotion, 'function');
    assert.ok(motionModule.motion);

    const enter = motionModule.getOverlayTransition(true, { reduced: false });
    assert.equal(enter.opacity.duration, 0, '入场首帧 opacity 立即为 1');
    assert.equal(enter.default.duration, motionModule.MOTION_DURATION.base);
    assert.deepEqual(enter.default.ease, motionModule.MOTION_EASE.out);

    const exit = motionModule.getOverlayTransition(false, { reduced: false });
    assert.equal(exit.duration, motionModule.MOTION_DURATION.exit);
    assert.deepEqual(exit.ease, motionModule.MOTION_EASE.in);

    const floatingOpen = motionModule.getPanelMotionProps(true, {
      reduced: false,
      preset: motionModule.MOTION_PRESETS.panelFloating,
    });
    assert.equal(floatingOpen.animate.opacity, 1);
    assert.equal(floatingOpen.animate.y, 0);
    assert.equal(floatingOpen.animate.scale, 1);

    const floatingClosed = motionModule.getPanelMotionProps(false, {
      reduced: false,
      preset: motionModule.MOTION_PRESETS.panelFloating,
    });
    assert.equal(floatingClosed.animate.opacity, 0);
    assert.notEqual(floatingClosed.animate.y, 0, 'floating 态退场保留位移');

    const floatingReduced = motionModule.getPanelMotionProps(false, {
      reduced: true,
      preset: motionModule.MOTION_PRESETS.panelFloating,
    });
    assert.equal(floatingReduced.animate.y, 0, '减敏模式下关闭 floating 位移');
    assert.equal(floatingReduced.animate.scale, 1, '减敏模式下关闭 floating 缩放');
    assert.equal(floatingReduced.transition.duration, motionModule.MOTION_DURATION.reduced);
  });

  test('[业务] MotionPanel：真实渲染调用 useReducedMotion 与 motion.div → 无未导入 ReferenceError 且透传托管属性', async () => {
    const { MOTION_PRESETS, MotionPanel } = await loadBundledModule('src/ui/motion/index.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    const openHtml = renderToStaticMarkup(React.createElement(MotionPanel, {
      id: 'canvas-inspector',
      className: 'desktop-panel desktop-panel--right',
      visible: true,
      preset: MOTION_PRESETS.panelRight,
    }, React.createElement('span', null, '检查器内容')));
    assert.match(openHtml, /id="canvas-inspector"/);
    assert.match(openHtml, /data-motion-managed=""/);
    assert.match(openHtml, /检查器内容/);
    assert.doesNotMatch(openHtml, /\binert=""/);

    const hiddenHtml = renderToStaticMarkup(React.createElement(MotionPanel, {
      id: 'canvas-inspector',
      visible: false,
      preset: MOTION_PRESETS.panelFloating,
    }, '隐藏内容'));
    assert.match(hiddenHtml, /\binert=""/);
  });

  test('[业务] ShortcutGuide / GlobalSettingsMenu：统一单层渲染 → 无内层透明度叠加与渲染异常', async () => {
    const { ShortcutGuide } = await loadBundledModule('src/review/review-tools.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const shortcutHtml = renderToStaticMarkup(React.createElement(ShortcutGuide, {
      open: true,
      setOpen: () => {},
    }));
    assert.match(shortcutHtml, /data-state="open"/);
    assert.match(shortcutHtml, /class="ui-shortcut-grid"/);
    assert.doesNotMatch(shortcutHtml, /<div class="ui-shortcut-grid" style="/, '网格不再包裹内层 motion.div 行内动画样式');

    const { GlobalSettingsMenu } = await loadBundledModule('src/workspace/global-settings-menu.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const closedDrawerHtml = renderToStaticMarkup(React.createElement(GlobalSettingsMenu, {
      profile: { name: '阿杰', avatar: { kind: 'preset', id: 'miyoo-1' } },
      sections: [],
    }));
    assert.match(closedDrawerHtml, /data-state="closing"/);
    assert.match(closedDrawerHtml, /global-settings-drawer/);
  });

  test('[业务] getSettingsCardMotionProps：三卡错峰入退场 → 首帧 opacity: 1、反向错峰收回与减敏降级', async () => {
    const { getSettingsCardMotionProps, SETTINGS_MOTION_SPEC } = await loadBundledModule('src/ui/motion/index.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    const topCard = getSettingsCardMotionProps({ index: 0, total: 3, reduced: false });
    const bottomCard = getSettingsCardMotionProps({ index: 2, total: 3, reduced: false });

    assert.equal(topCard.initial.opacity, 1, '毛玻璃卡入场首帧必须 opacity: 1');
    assert.equal(topCard.animate.transition.opacity.duration, 0);
    assert.equal(topCard.animate.transition.x.delay, 0);
    assert.equal(bottomCard.animate.transition.x.delay, 2 * SETTINGS_MOTION_SPEC.cardEnterStagger);
    assert.ok(bottomCard.exit.transition.delay < topCard.exit.transition.delay, '退场应自下而上反向错峰');

    const reducedCard = getSettingsCardMotionProps({ index: 1, total: 3, reduced: true });
    assert.equal(reducedCard.initial.x, undefined, '减敏模式下关闭水平位移');
    assert.equal(reducedCard.exit.x, undefined, '减敏模式下关闭退场位移');
    assert.equal(reducedCard.animate.transition.duration, SETTINGS_MOTION_SPEC.reducedDuration);
  });
});
