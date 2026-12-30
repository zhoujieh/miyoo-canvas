import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function findElementInTree(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementInTree(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props && 'children' in node.props) {
    return findElementInTree(node.props.children, predicate);
  }
  return null;
}

test('[业务] measureComposerTextareaHeight：空文本与单行有字在亚像素与中大号字阶下严格 0px 跳变', async t => {
  const {
    measureComposerTextareaHeight,
    resolveEffectiveSingleLineHeight,
  } = await loadBundledModule('src/ui/companion-composer.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const savedGetComputedStyle = globalThis.getComputedStyle;
  t.after(() => { globalThis.getComputedStyle = savedGetComputedStyle; });

  const cases = [
    { name: '亚像素行高 20.0005px', lineHeight: '20.0005px', fontSize: '14px', scrollH: 21, expected: 20 },
    { name: '中号字阶 23px', lineHeight: '23px', fontSize: '15px', scrollH: 24, expected: 23 },
    { name: '大号字阶 26px', lineHeight: '26px', fontSize: '17px', scrollH: 27, expected: 26 },
  ];

  for (const item of cases) {
    globalThis.getComputedStyle = () => ({
      lineHeight: item.lineHeight,
      fontSize: item.fontSize,
      paddingTop: '0px',
      paddingBottom: '0px',
      borderTopWidth: '0px',
      borderBottomWidth: '0px',
    });
    const el = {
      scrollTop: 0,
      style: { height: '', overflowY: '' },
      get scrollHeight() { return item.scrollH; },
    };
    assert.equal(resolveEffectiveSingleLineHeight(el), item.expected, `${item.name} 应取整真实行高`);
    const emptyRes = measureComposerTextareaHeight(el, '');
    const oneCharRes = measureComposerTextareaHeight(el, 'a');
    assert.equal(emptyRes.height, item.expected, `${item.name} 空文本高度`);
    assert.equal(oneCharRes.height, item.expected, `${item.name} 单字高度`);
    assert.equal(oneCharRes.height - emptyRes.height, 0, `${item.name} 空→有字必须 0px 跳变`);
    assert.equal(oneCharRes.multiline, false, `${item.name} 单字不得误判多行`);
  }
});

test('[业务] CompanionCapsule：多行态 leading 与 actions 不再挂 layout="position" 弹簧且移除中层高度补间', async () => {
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  let capturedFrame = null;
  let capturedLeading = null;
  let capturedActions = null;
  function MultilineProbe(props) {
    const tree = CompanionCapsule(props);
    capturedFrame = findElementInTree(tree, el => el?.props?.className === 'companion-capsule-frame');
    capturedLeading = findElementInTree(tree, el => el?.props?.className === 'companion-capsule-leading');
    capturedActions = findElementInTree(tree, el => el?.props?.className === 'companion-capsule-actions');
    return tree;
  }
  renderToStaticMarkup(React.createElement(MultilineProbe, {
    text: '第一行\n第二行',
    alwaysMultiline: true,
    onExpandSession: () => {},
  }));
  assert.equal(capturedFrame?.type, 'div', 'companion-capsule-frame 应为普通 div 容器');
  assert.equal(capturedFrame?.props?.animate, undefined, 'companion-capsule-frame 不得挂 height 补间动画');
  assert.ok(capturedLeading, 'expected leading container in multiline capsule');
  assert.ok(capturedActions, 'expected actions container in multiline capsule');
  assert.equal(capturedLeading.props.layout, undefined, 'leading 不再挂 layout="position" 弹簧');
  assert.equal(capturedActions.props.layout, undefined, 'actions 不再挂 layout="position" 弹簧');
});

/**
 * 轻量 React Hook 执行器：模拟挂载、重渲染与 `useLayoutEffect`/`useEffect` 同步调度，
 * 避免引入 jsdom 或浏览器 E2E 即可验证 `useComposerMultiline` 的 WAAPI 触发条件。
 */
function getReactDispatcherHolder() {
  if (React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE) {
    return { obj: React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, key: 'H' };
  }
  if (React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher) {
    return { obj: React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher, key: 'current' };
  }
  throw new Error('Unsupported React internals for hook harness');
}

function createHookHarness(useHook) {
  const slots = [];
  const effects = [];
  let cursor = 0;
  let lastResult = undefined;
  let dirty = true;
  let currentProps = undefined;
  const areDepsEqual = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return false;
    return prev.every((item, idx) => Object.is(item, next[idx]));
  };
  const registerEffect = (fn, deps) => {
    const idx = cursor++;
    const prev = slots[idx];
    if (!prev || !areDepsEqual(prev.deps, deps)) {
      slots[idx] = { fn, deps, cleanup: prev?.cleanup ?? null };
      effects.push(idx);
    }
  };
  const dispatcher = {
    useState(init) {
      const idx = cursor++;
      if (!(idx in slots)) {
        slots[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = next => {
        const value = typeof next === 'function' ? next(slots[idx]) : next;
        if (!Object.is(value, slots[idx])) {
          slots[idx] = value;
          dirty = true;
        }
      };
      return [slots[idx], setState];
    },
    useRef(init) {
      const idx = cursor++;
      if (!(idx in slots)) slots[idx] = { current: init };
      return slots[idx];
    },
    useEffect: registerEffect,
    useLayoutEffect: registerEffect,
  };
  return {
    render(props) {
      currentProps = props;
      dirty = true;
      const holder = getReactDispatcherHolder();
      const prevDispatcher = holder.obj[holder.key];
      holder.obj[holder.key] = dispatcher;
      try {
        let guard = 0;
        while (dirty && guard++ < 6) {
          dirty = false;
          cursor = 0;
          effects.length = 0;
          lastResult = useHook(currentProps);
          for (const idx of effects) {
            const entry = slots[idx];
            if (typeof entry.cleanup === 'function') entry.cleanup();
            const cleanup = entry.fn();
            entry.cleanup = typeof cleanup === 'function' ? cleanup : null;
          }
        }
      } finally {
        holder.obj[holder.key] = prevDispatcher;
      }
      return lastResult;
    },
    unmount() {
      for (const slot of slots) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup();
      }
    },
  };
}

function createFakeTextarea(initialScrollH = 20) {
  let scrollH = initialScrollH;
  const animations = [];
  const el = {
    clientWidth: 260,
    scrollTop: 0,
    style: { height: '', overflowY: '' },
    get scrollHeight() { return scrollH; },
    setScrollHeight(next) { scrollH = next; },
    getBoundingClientRect() {
      return { height: parseFloat(el.style.height) || scrollH };
    },
    animate(keyframes, options) {
      const record = { keyframes, options, cancelled: false, onfinish: null, oncancel: null };
      record.cancel = () => {
        record.cancelled = true;
        record.oncancel?.();
      };
      animations.push(record);
      return record;
    },
  };
  return { el, animations };
}

test('[业务] useComposerMultiline：多行内高度变化触发 el.animate（从旧高过渡到新高）', async () => {
  const { useComposerMultiline } = await loadBundledModule('src/ui/companion-composer.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { el, animations } = createFakeTextarea(20);
  const inputRef = { current: el };
  const harness = createHookHarness(useComposerMultiline);

  harness.render({ inputRef, text: '第一行', alwaysMultiline: true, resetKey: 'draft-1' });
  assert.equal(animations.length, 0, '首帧不得触发高度动画');

  el.setScrollHeight(40);
  harness.render({ inputRef, text: '第一行\n第二行', alwaysMultiline: true, resetKey: 'draft-1' });
  assert.equal(animations.length, 1, '多行内增高应触发 1 次 el.animate');
  assert.deepEqual(animations[0].keyframes, [{ height: '20px' }, { height: '40px' }]);
  assert.equal(animations[0].options.duration, 150);

  el.setScrollHeight(60);
  harness.render({ inputRef, text: '第一行\n第二行\n第三行', alwaysMultiline: true, resetKey: 'draft-1' });
  assert.equal(animations.length, 2, '继续换行应再次触发 el.animate');
  assert.equal(animations[0].cancelled, true, '新动画触发前应取消旧动画');
  harness.unmount();
});

test('[业务] useComposerMultiline：空文本→1个字高度不变时不触发 el.animate，且 reduced=true 禁用动画', async () => {
  const { useComposerMultiline } = await loadBundledModule('src/ui/companion-composer.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { el, animations } = createFakeTextarea(20);
  const inputRef = { current: el };
  const harness = createHookHarness(useComposerMultiline);

  harness.render({ inputRef, text: '', alwaysMultiline: false, resetKey: 'draft-2' });
  harness.render({ inputRef, text: 'a', alwaysMultiline: false, resetKey: 'draft-2' });
  assert.equal(animations.length, 0, '空文本→单字高度不变不得触发 el.animate');

  el.setScrollHeight(40);
  harness.render({ inputRef, text: '第一行\n第二行', alwaysMultiline: true, reduced: true, resetKey: 'draft-3' });
  el.setScrollHeight(60);
  harness.render({ inputRef, text: '第一行\n第二行\n第三行', alwaysMultiline: true, reduced: true, resetKey: 'draft-3' });
  assert.equal(animations.length, 0, 'reduced=true 时不得触发 el.animate');
  harness.unmount();
});

test('[业务] useComposerMultiline：单行切多行切换帧不触发 textarea.animate（交由外层 frame 动画）', async () => {
  const { useComposerMultiline } = await loadBundledModule('src/ui/companion-composer.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { el, animations } = createFakeTextarea(20);
  const inputRef = { current: el };
  const harness = createHookHarness(useComposerMultiline);

  harness.render({ inputRef, text: 'a', alwaysMultiline: false, resetKey: 'draft-4' });
  assert.equal(animations.length, 0);

  el.setScrollHeight(40);
  const nextMulti = harness.render({ inputRef, text: '第一行\n第二行', alwaysMultiline: false, resetKey: 'draft-4' });
  assert.equal(nextMulti, true, '应切入多行态');
  assert.equal(animations.length, 0, '单行→多行切换帧不得在 textarea 上播放 animate');

  el.setScrollHeight(60);
  harness.render({ inputRef, text: '第一行\n第二行\n第三行', alwaysMultiline: false, resetKey: 'draft-4' });
  assert.equal(animations.length, 1, '进入多行态后再换行应由 textarea 播放 animate');
  assert.deepEqual(animations[0].keyframes, [{ height: '40px' }, { height: '60px' }]);
  harness.unmount();
});

test('[业务] resolveCompanionSurfaceRadius 与全场景 CSS 契约：三档字号单行极简胶囊全圆，多行/上下文抽屉/会话卡切回 22px', async () => {
  const { COMPANION_PANEL_RADIUS, resolveCompanionSurfaceRadius } = await loadBundledModule('src/ui/companion-composer.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { distCssDeclarations, loadDistCss } = await import('../helpers/dist-css-contract.mjs');

  assert.equal(COMPANION_PANEL_RADIUS, 22);
  // 1) 三档字号默认回退半径（48 * scale / 2 向上取整）
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: true, fontScale: 1.0 }), 24);
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: true, fontScale: 1.15 }), 28);
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: true, fontScale: 1.3 }), 31);
  // 2) 实测高度优先（如超大字号 64px → 32px）且不小于 22px
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: true, measuredHeight: 40, fontScale: 1.0 }), 22);
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: true, measuredHeight: 54, fontScale: 1.15 }), 27);
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: true, measuredHeight: 64, fontScale: 1.3 }), 32);
  // 3) 多行 / 上下文抽屉 / 非输入胶囊态统一切回面板圆角 22px
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: true, multiline: true, measuredHeight: 120, fontScale: 1.3 }), 22);
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: true, hasContextBar: true, measuredHeight: 96, fontScale: 1.3 }), 22);
  assert.equal(resolveCompanionSurfaceRadius({ isComposer: false, measuredHeight: 64, fontScale: 1.3 }), 22);

  // 4) 构建产物 CSS 契约
  const css = loadDistCss();
  assert.equal(distCssDeclarations('.empty-canvas-chat-composer').get('border-radius'), 'var(--rounded-full)');
  assert.equal(
    distCssDeclarations('.empty-canvas-chat-composer:has(.companion-capsule[data-multiline="true"])').get('border-radius'),
    'var(--rounded-panel)',
  );
  assert.equal(
    distCssDeclarations('.empty-canvas-chat-composer:has(.companion-capsule-drawer-wrap)').get('border-radius'),
    'var(--rounded-panel)',
  );
  assert.equal(
    distCssDeclarations('.companion-morph-surface[data-stage="composer"]:not([data-multiline="true"]):not(:has(.companion-capsule-drawer-wrap)):not(:has(.companion-inline-error))').get('border-radius'),
    'var(--rounded-full)',
  );
  assert.equal(distCssDeclarations('.miyoo-status-ring[data-variant="expanded"]').get('border-radius'), 'inherit');
  assert.match(css, /:root:is\(\[data-font-size="?large"?\],\[data-font-size="?xlarge"?\]\)\{[^}]*--rounded-capsule:\s*calc\(26px\s*\*\s*var\(--ui-font-scale,\s*1\)\)/);
});
