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
    assert.equal(floatingOpen.animate.x, 0);
    assert.equal(floatingOpen.animate.y, 0);
    assert.equal(floatingOpen.animate.scale, 1);

    const floatingClosed = motionModule.getPanelMotionProps(false, {
      reduced: false,
      preset: motionModule.MOTION_PRESETS.panelFloating,
    });
    assert.equal(floatingClosed.animate.opacity, 0);
    assert.equal(floatingClosed.animate.x, 8, '悬浮检查器与修改单统一走 dockedPanel x: 8');
    assert.equal(floatingClosed.animate.y, 0, '悬浮检查器不再单独从下浮出 y: 6');
    assert.equal(floatingClosed.animate.scale, 0.98);
    assert.deepEqual(motionModule.MOTION_PRESETS.panelFloating, motionModule.MOTION_PRESETS.sheet);
    assert.deepEqual(motionModule.MOTION_PRESETS.panelRight, motionModule.MOTION_PRESETS.sheet);
    assert.equal(motionModule.MOTION_PRESETS.dialog.from.y, 12, '居中弹窗统一 y: 12');
    assert.equal(motionModule.MOTION_PRESETS.dialog.from.scale, 0.97, '居中弹窗统一 scale: 0.97');
    assert.equal(motionModule.OVERLAY_MOTION_PRESETS.anchored.initial.y, 6);
    assert.equal(motionModule.OVERLAY_MOTION_PRESETS.anchored.initial.scale, 0.96);

    const floatingReduced = motionModule.getPanelMotionProps(false, {
      reduced: true,
      preset: motionModule.MOTION_PRESETS.panelFloating,
    });
    assert.equal(floatingReduced.animate.x, 0, '减敏模式下关闭 floating x 位移');
    assert.equal(floatingReduced.animate.y, 0, '减敏模式下关闭 floating y 位移');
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
    assert.match(closedDrawerHtml, /global-settings-trigger/);
    assert.doesNotMatch(closedDrawerHtml, /global-settings-panel/, '关闭态不再渲染设置面板');
    assert.doesNotMatch(closedDrawerHtml, /<dialog\b/, '全局设置面板不再使用原生 dialog / Astryx Drawer');
  });

  test('[业务] SettingsCategoryStage：首次打开首帧直出不淡入闪烁，仅在切换分类 Tab 时轻量淡入', async () => {
    const motionModule = await loadBundledModule('src/ui/motion/index.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const {
      SETTINGS_MOTION_SPEC,
      SettingsCategoryStage,
    } = motionModule;

    assert.equal(motionModule.getSettingsBackdropMotionProps, undefined, '废弃的遮罩透明度渐变动画导出必须已删除');
    assert.equal(motionModule.SettingsPanelSurface, undefined, '旧全高固定抽屉容器必须已删除并由底座 SettingsSheet 替代');

    // 静态渲染验证：SettingsCategoryStage 首帧直出无 opacity:0
    const stageHtml = renderToStaticMarkup(React.createElement(SettingsCategoryStage, {
      categoryKey: 'appearance',
    }, React.createElement('span', null, '外观内容')));
    assert.match(stageHtml, /class="global-settings-stage"[^>]*><span>外观内容<\/span>/);
    assert.doesNotMatch(stageHtml, /class="global-settings-stage"[^>]*opacity:\s*0/, '首次打开内容舞台不得从 opacity: 0 闪烁');

    // 行为验证：SettingsCategoryStage 首次挂载 initial === false，切换 categoryKey 后才做 opacity: 0 → 1 极轻淡入
    const { buildAndStop, canvasRoot } = await import('../helpers/esbuild-test-helper.mjs');
    const builtStage = await buildAndStop({
      absWorkingDir: canvasRoot,
      entryPoints: ['src/ui/motion/settings-stack.jsx'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      plugins: [{
        name: 'stage-behavior-harness',
        setup(plugin) {
          plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
            contents: `
              const g = () => globalThis.__miyooStageReact;
              export const useRef = (...a) => g().useRef(...a);
              export const useEffect = (...a) => g().useEffect(...a);
              export default { useRef, useEffect };
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'mock-jsx', namespace: 'mock-jsx' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-jsx' }, () => ({
            contents: `
              export const jsx = (type, props, key) => ({ type, props, key });
              export const jsxs = jsx;
              export const Fragment = Symbol('Fragment');
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^motion\/react$/ }, () => ({ path: 'mock-motion', namespace: 'mock-motion' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-motion' }, () => ({
            contents: `
              export const useReducedMotion = () => false;
              export const AnimatePresence = ({ children }) => children;
              export const motion = { div: 'motion.div', section: 'motion.section' };
            `,
            loader: 'js',
          }));
        },
      }],
    });
    const stageMod = await import(`data:text/javascript;base64,${Buffer.from(builtStage.outputFiles[0].text, 'utf8').toString('base64')}`);
    const refs = [];
    const renderStage = categoryKey => {
      let rIdx = 0;
      const prev = globalThis.__miyooStageReact;
      globalThis.__miyooStageReact = {
        useRef: init => {
          const i = rIdx++;
          if (!(i in refs)) refs[i] = { current: init };
          return refs[i];
        },
        useEffect: () => {},
      };
      try {
        return stageMod.SettingsCategoryStage({ categoryKey, children: null });
      } finally {
        globalThis.__miyooStageReact = prev;
      }
    };
    const firstRender = renderStage('appearance');
    assert.equal(firstRender.props.initial, false, '面板首次打开时 SettingsCategoryStage 必须 initial={false}');
    assert.equal(firstRender.props.transition.duration, 0);

    const switchedRender = renderStage('ai-voice');
    assert.deepEqual(switchedRender.props.initial, { opacity: 0 }, '用户手动切换 Tab 时才执行轻量淡入');
    assert.equal(switchedRender.props.transition.duration, SETTINGS_MOTION_SPEC.stageEnterDuration);
  });

  test('[业务] useAnimatedPanelHeight：maxHeight 为 100% 时不误算 100px，enabled=false 时清空行内 height 且不挂 ResizeObserver', async () => {
    const { buildAndStop, canvasRoot } = await import('../helpers/esbuild-test-helper.mjs');
    const built = await buildAndStop({
      absWorkingDir: canvasRoot,
      entryPoints: ['src/ui/motion/index.jsx'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      plugins: [{
        name: 'animated-panel-height-harness',
        setup(plugin) {
          plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'mock-css' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-css' }, () => ({ contents: '', loader: 'js' }));
          plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
            contents: `
              const g = () => globalThis.__miyooMotionHookReact;
              export const useRef = (...a) => g().useRef(...a);
              export const useLayoutEffect = (...a) => g().useLayoutEffect(...a);
              export const useState = (...a) => g().useState(...a);
              export const useEffect = () => {};
              export const useCallback = (fn) => fn;
              export const useMemo = (fn) => fn();
              export const createContext = (v) => ({ Provider: ({ children }) => children, Consumer: () => null, _currentValue: v });
              export default { useRef, useLayoutEffect, useState, useEffect, useCallback, useMemo, createContext };
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'mock-jsx', namespace: 'mock-jsx' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-jsx' }, () => ({
            contents: `
              export const jsx = (type, props, key) => ({ type, props, key });
              export const jsxs = jsx;
              export const Fragment = Symbol('Fragment');
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^motion\/mini$/ }, () => ({ path: 'mock-motion-mini', namespace: 'mock-motion-mini' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-motion-mini' }, () => ({
            contents: `export const animate = () => Object.assign(Promise.resolve(), { stop() {} });`,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^motion\/react$/ }, () => ({ path: 'mock-motion', namespace: 'mock-motion' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-motion' }, () => ({
            contents: `
              export const animate = () => ({ stop() {} });
              export const useReducedMotion = () => true;
              export const useReducedMotionConfig = () => true;
              export const MotionConfig = ({ children }) => children;
              export const AnimatePresence = ({ children }) => children;
              export const LayoutGroup = ({ children }) => children;
              export const motion = { div: 'motion.div', section: 'motion.section' };
              export const useMotionValue = (v) => ({ get: () => v, set() {} });
              export const useSpring = (v) => v;
              export const useTransform = (v) => v;
            `,
            loader: 'js',
          }));
        },
      }],
    });
    const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);

    const prevRO = globalThis.ResizeObserver;
    const prevGCS = globalThis.getComputedStyle;
    const prevWindow = globalThis.window;
    const prevReact = globalThis.__miyooMotionHookReact;
    let observeCalls = 0;
    let disconnectCalls = 0;
    let currentMaxHeight = '100%';

    globalThis.ResizeObserver = class {
      observe() { observeCalls += 1; }
      disconnect() { disconnectCalls += 1; }
    };
    globalThis.getComputedStyle = () => ({ maxHeight: currentMaxHeight });
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: true }),
    };

    const runHook = (panelRef, partRefs, options) => {
      const refs = [];
      const cleanups = [];
      globalThis.__miyooMotionHookReact = {
        useRef: init => {
          const ref = { current: init };
          refs.push(ref);
          return ref;
        },
        useState: init => [init, () => {}],
        useLayoutEffect: fn => {
          const cleanup = fn();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
        },
      };
      mod.useAnimatedPanelHeight(panelRef, partRefs, options);
      return () => cleanups.forEach(c => c());
    };

    try {
      // 1) maxHeight: "100%" 不应被误算成 100px
      const panelPct = { offsetHeight: 240, clientHeight: 240, style: { height: '' } };
      const partPct = { current: { offsetHeight: 240 } };
      currentMaxHeight = '100%';
      const cleanup1 = runHook({ current: panelPct }, [partPct]);
      assert.equal(panelPct.style.height, '240px');
      assert.equal(observeCalls, 1);
      cleanup1();
      assert.equal(disconnectCalls, 1);

      // 2) maxHeight: "180px" 仍正常钳制高度
      const panelPx = { offsetHeight: 240, clientHeight: 240, style: { height: '' } };
      currentMaxHeight = '180px';
      const cleanup2 = runHook({ current: panelPx }, [partPct]);
      assert.equal(panelPx.style.height, '180px');
      cleanup2();

      // 3) enabled: false 清空行内 height 且不挂载 ResizeObserver
      const panelDisabled = { offsetHeight: 240, clientHeight: 240, style: { height: '100px' } };
      const beforeObserve = observeCalls;
      currentMaxHeight = '100%';
      const cleanup3 = runHook({ current: panelDisabled }, [partPct], { enabled: false });
      assert.equal(panelDisabled.style.height, '');
      assert.equal(observeCalls, beforeObserve);
      cleanup3();
    } finally {
      globalThis.ResizeObserver = prevRO;
      globalThis.getComputedStyle = prevGCS;
      globalThis.window = prevWindow;
      globalThis.__miyooMotionHookReact = prevReact;
    }
  });
});
