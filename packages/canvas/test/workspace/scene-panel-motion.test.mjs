import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function findElement(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, predicate);
      if (match) return match;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props?.children) return findElement(node.props.children, predicate);
  return null;
}

function renderWithHooks(Component, props, { reduced = false } = {}) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previous = internals.H;
  const refs = [];
  internals.H = {
    useRef(initial) {
      const ref = { current: initial };
      refs.push(ref);
      return ref;
    },
    useState(initial) {
      const value = typeof initial === 'function' ? initial() : initial;
      return [value, () => {}];
    },
    useEffect() {},
    useLayoutEffect() {},
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useContext(ctx) { return ctx?._currentValue ?? ctx?.defaultValue; },
    useSyncExternalStore(_, getSnapshot) { return reduced ? true : getSnapshot(); },
  };
  try {
    return { tree: Component(props), refs };
  } finally {
    internals.H = previous;
  }
}

describe('DesktopScenePanel 左侧场景菜单 hover 弹出与收起（#177）', () => {
  test('[业务] workspace-header：收起态触发打开、保持与离开关闭 → temporaryScenes 状态流转准确', async () => {
    const { DesktopScenePanel } = await loadBundledModule('src/workspace/workspace-header.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    const calls = [];
    const setTemporary = value => calls.push(value);

    const { tree: collapsedTree } = renderWithHooks(DesktopScenePanel, {
      expanded: false,
      temporary: false,
      setTemporary,
      resizable: {},
      header: null,
      empty: false,
      current: 'home',
      children: React.createElement('div', { className: 'stub-scenes' }, '场景'),
    });

    const triggerEl = findElement(collapsedTree, el => el.props?.trigger && el.props?.onOpen);
    assert.ok(triggerEl, '收起态应渲染边缘触发器');
    const triggerButton = triggerEl.type(triggerEl.props);
    assert.equal(triggerButton.props['aria-expanded'], false);

    // 非鼠标或按下按键时不误触发；正常鼠标 hover 触发 temporaryScenes=true
    triggerButton.props.onPointerEnter({ pointerType: 'touch', buttons: 0 });
    triggerButton.props.onPointerEnter({ pointerType: 'mouse', buttons: 1 });
    assert.deepEqual(calls, []);
    triggerButton.props.onPointerEnter({ pointerType: 'mouse', buttons: 0 });
    assert.deepEqual(calls, [true]);

    // focus 与 click 同样可打开
    triggerButton.props.onFocus();
    triggerButton.props.onClick();
    assert.deepEqual(calls, [true, true, true]);

    // 展开临时态：panel 不带 inert、边缘触发器仍留在区域内且标为 aria-expanded=true
    calls.length = 0;
    const { tree: expandedTempTree, refs } = renderWithHooks(DesktopScenePanel, {
      expanded: false,
      temporary: true,
      setTemporary,
      resizable: {},
      header: null,
      empty: false,
      current: 'home',
      children: React.createElement('div', { className: 'stub-scenes' }, '场景'),
    });
    const tempPanel = findElement(expandedTempTree, el => el.props?.id === 'desktop-scenes');
    assert.ok(tempPanel, '展开临时态应渲染 #desktop-scenes');
    assert.equal(tempPanel.props.inert, false, '展开期间面板不得 inert');
    assert.equal(tempPanel.props['data-motion-managed'], '', '滑入动效由 ui/motion 接管');
    assert.equal(tempPanel.props.animate?.opacity, 1, '毛玻璃面板入场首帧必须 opacity: 1');

    const openTriggerEl = findElement(expandedTempTree, el => el.props?.trigger && el.props?.onOpen);
    assert.ok(openTriggerEl, '展开临时态期间边缘触发器仍在 .scene-panel-region 内');
    assert.equal(openTriggerEl.props.open, true);

    // 模拟指针在区域内拖拽改宽时离开区域：不关闭
    const regionRef = refs[1];
    const resizingRef = refs[2];
    resizingRef.current = true;
    expandedTempTree.props.onPointerLeave({ pointerType: 'mouse' });
    assert.deepEqual(calls, [], '拖拽改宽期间离开区域不应收回菜单');

    // 真正鼠标离开区域：收回菜单；触摸离开不误收回
    resizingRef.current = false;
    expandedTempTree.props.onPointerLeave({ pointerType: 'touch' });
    assert.deepEqual(calls, []);
    expandedTempTree.props.onPointerLeave({ pointerType: 'mouse' });
    assert.deepEqual(calls, [false]);

    // 焦点仍在区域内不收回；失焦离开区域才收回
    calls.length = 0;
    const insideNode = { id: 'inside' };
    regionRef.current = { contains: target => target === insideNode };
    expandedTempTree.props.onBlur({ currentTarget: regionRef.current, relatedTarget: insideNode });
    assert.deepEqual(calls, []);
    expandedTempTree.props.onBlur({ currentTarget: regionRef.current, relatedTarget: { id: 'canvas' } });
    assert.deepEqual(calls, [false]);

    // SSR 渲染冒烟：收起态输出 inert 与 ui/motion 托管标记
    const closedHtml = renderToStaticMarkup(React.createElement(DesktopScenePanel, {
      expanded: false,
      temporary: false,
      setTemporary: () => {},
      resizable: {},
      header: null,
      empty: false,
      current: 'home',
      children: React.createElement('div', null, '场景'),
    }));
    assert.match(closedHtml, /id="desktop-scenes"/);
    assert.match(closedHtml, /data-motion-managed=""/);
    assert.match(closedHtml, /class="scene-edge-trigger"/);
  });

  test('[业务] ui/motion：面板滑入预设 → 首帧 opacity: 1、自然减速曲线且支持减敏降级', async () => {
    const { MOTION_DURATION, MOTION_EASE, MOTION_PRESETS, getPanelMotionProps } = await loadBundledModule('src/ui/motion/index.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });

    const openProps = getPanelMotionProps(true, { reduced: false, preset: MOTION_PRESETS.panelLeft });
    assert.equal(openProps.initial, false);
    assert.equal(openProps.animate.opacity, 1);
    assert.equal(openProps.animate.x, '0%');
    assert.equal(openProps.transition.opacity.duration, 0, '毛玻璃入场首帧 opacity 立即为 1');
    assert.equal(openProps.transition.default.duration, MOTION_DURATION.base);
    assert.deepEqual(openProps.transition.default.ease, MOTION_EASE.out);

    const closeProps = getPanelMotionProps(false, { reduced: false, preset: MOTION_PRESETS.panelLeft });
    assert.equal(closeProps.animate.opacity, 0);
    assert.equal(closeProps.animate.x, '-110%');
    assert.equal(closeProps.transition.duration, MOTION_DURATION.exit);
    assert.deepEqual(closeProps.transition.ease, MOTION_EASE.in);

    const reducedClose = getPanelMotionProps(false, { reduced: true, preset: MOTION_PRESETS.panelLeft });
    assert.equal(reducedClose.animate.opacity, 0);
    assert.equal(reducedClose.animate.x, '0%', '减敏模式下关闭位移动画');
    assert.equal(reducedClose.transition.duration, MOTION_DURATION.reduced);
  });
});
