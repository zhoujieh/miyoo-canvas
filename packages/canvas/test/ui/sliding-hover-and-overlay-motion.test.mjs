import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canvasRoot, buildAndStop } from '../helpers/esbuild-test-helper.mjs';
import { listHoverFillViolations } from '../../audit/ui-boundary.mjs';

const readSrc = rel => readFile(path.join(canvasRoot, 'src', rel), 'utf8');

async function loadPopoverController() {
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/ui/popover-list-highlight.mjs'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [{
      name: 'plh-mock',
      setup(plugin) {
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mr', namespace: 'mr' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mr' }, () => ({
          contents: 'export const useEffect = () => {}; export const useLayoutEffect = () => {}; export const useRef = v => ({ current: v });',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\.\/motion$/ }, () => ({ path: 'mm', namespace: 'mm' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mm' }, () => ({
          contents: 'export const useMotionValue = v => ({ get: () => v, jump() {}, set() {} }); export const animateMotionValue = () => ({ stop() {} }); export const SLIDING_HIGHLIGHT_SPRING = {}; export const useSlidingHighlight = () => ({});',
          loader: 'js',
        }));
      },
    }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
}

function createFakeDom({ reduced = false } = {}) {
  const docListeners = new Map();
  const makeEventTarget = () => {
    const map = new Map();
    return {
      listeners: map,
      addEventListener(type, fn) {
        const list = map.get(type) ?? [];
        list.push(fn);
        map.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = map.get(type) ?? [];
        map.set(type, list.filter(item => item !== fn));
      },
      dispatch(type, event = {}) {
        for (const fn of [...(map.get(type) ?? [])]) fn(event);
      },
    };
  };

  const makeEl = ({ tag = 'div', attrs = {}, rect = { left: 0, top: 0, width: 200, height: 120 }, classes = [] } = {}) => {
    const et = makeEventTarget();
    const attrMap = new Map(Object.entries(attrs));
    const classSet = new Set(classes);
    const children = [];
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      scrollTop: 0,
      scrollLeft: 0,
      clientTop: 0,
      clientLeft: 0,
      offsetWidth: rect.width,
      offsetHeight: rect.height,
      parentNode: null,
      children,
      classList: {
        add(name) { classSet.add(name); },
        remove(name) { classSet.delete(name); },
        contains(name) { return classSet.has(name); },
      },
      get className() { return [...classSet].join(' '); },
      set className(val) {
        classSet.clear();
        for (const name of String(val || '').split(/\s+/).filter(Boolean)) classSet.add(name);
      },
      getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
      setAttribute(k, v) { attrMap.set(k, String(v)); },
      removeAttribute(k) { attrMap.delete(k); },
      hasAttribute(k) { return attrMap.has(k); },
      getBoundingClientRect() { return rect; },
      contains(node) {
        if (node === el) return true;
        return children.some(c => c.contains?.(node));
      },
      prepend(child) {
        child.parentNode = el;
        children.unshift(child);
      },
      appendChild(child) {
        child.parentNode = el;
        children.push(child);
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      },
      matches(sel) {
        if (sel === '[popover]') return attrMap.has('popover');
        if (sel === '[popover]:popover-open') return attrMap.has('popover') && el._open;
        if (sel === ':popover-open') return Boolean(el._open);
        if (sel === ':is([role="menu"], [role="listbox"])') {
          const role = attrMap.get('role');
          return role === 'menu' || role === 'listbox';
        }
        if (sel.includes('data-sliding-pill-owner="self"')) {
          return el.dataset?.slidingPillOwner === 'self';
        }
        return false;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (sel === '[popover]' && cur.hasAttribute('popover')) return cur;
          if (sel === ':is([role="menu"], [role="listbox"])' && cur.matches(sel)) return cur;
          if (sel.includes('[role="menuitem"]') && ['menuitem', 'menuitemcheckbox', 'menuitemradio', 'option'].includes(cur.getAttribute('role'))) {
            return cur;
          }
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(sel) {
        const all = el.querySelectorAll(sel);
        return all[0] ?? null;
      },
      querySelectorAll(sel) {
        const found = [];
        const walk = node => {
          for (const child of node.children ?? []) {
            if (sel === ':is([role="menu"], [role="listbox"])' && child.matches(sel)) found.push(child);
            else if (sel === '[data-highlighted]:not([data-highlighted="false"])') {
              const dh = child.getAttribute('data-highlighted');
              if (dh !== null && dh !== 'false') found.push(child);
            } else if (sel.includes('[data-sliding-highlight]') && child.getAttribute('data-sliding-highlight') && child.getAttribute('data-sliding-highlight') !== 'popover') {
              found.push(child);
            }
            walk(child);
          }
        };
        walk(el);
        return found;
      },
      addEventListener: et.addEventListener,
      removeEventListener: et.removeEventListener,
      dispatch: et.dispatch,
      listeners: et.listeners,
    };
    return el;
  };

  const observers = [];
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
    trigger(records = []) {
      if (!this.disconnected) this.cb(records);
    }
  }

  const doc = {
    body: makeEl({ tag: 'body' }),
    createElement(tag) { return makeEl({ tag, rect: { left: 0, top: 0, width: 0, height: 0 } }); },
    addEventListener(type, fn) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type) ?? [];
      docListeners.set(type, list.filter(item => item !== fn));
    },
    dispatch(type, event) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
    querySelectorAll() { return []; },
  };
  const win = {
    MutationObserver: FakeMutationObserver,
    matchMedia: () => ({ matches: reduced }),
  };
  return { doc, win, makeEl, observers };
}

test('[业务] PopoverListHighlightObserver：跟踪指针与键盘高亮、已选行隐身、跳过自管理列表并干净回收', async () => {
  const { createPopoverListHighlightController } = await loadPopoverController();
  const { doc, win, makeEl, observers } = createFakeDom();
  const ctrl = createPopoverListHighlightController({ doc, win });

  try {
    // 1) 标准 [popover] [role="listbox"]
    const popover = makeEl({ attrs: { popover: 'manual' } });
    popover._open = true;
    const listbox = makeEl({ attrs: { role: 'listbox' }, rect: { left: 100, top: 200, width: 200, height: 120 } });
    const opt0 = makeEl({ attrs: { role: 'option', 'aria-selected': 'true' }, rect: { left: 104, top: 204, width: 192, height: 32 } });
    const opt1 = makeEl({ attrs: { role: 'option', 'aria-selected': 'false' }, rect: { left: 104, top: 240, width: 192, height: 32 } });
    const opt2 = makeEl({ attrs: { role: 'option', 'aria-selected': 'false' }, rect: { left: 104, top: 276, width: 192, height: 32 } });
    listbox.appendChild(opt0);
    listbox.appendChild(opt1);
    listbox.appendChild(opt2);
    popover.appendChild(listbox);

    doc.dispatch('toggle', { target: popover, newState: 'open' });
    assert.equal(ctrl.getActiveCount(), 1);
    assert.equal(listbox.dataset.hasPill, 'true');
    assert.equal(listbox.classList.contains('ui-popover-pill-host'), true);
    const pill = listbox.children[0];
    assert.equal(pill.getAttribute('data-sliding-highlight'), 'popover');
    assert.equal(pill.style.opacity, '0');

    // 悬停未选中项 opt1 → 胶囊精准跟随
    listbox.dispatch('pointermove', { target: opt1 });
    assert.equal(pill.style.opacity, '1');
    assert.equal(pill.style.width, '192px');
    assert.equal(pill.style.height, '32px');
    assert.equal(pill.style.transform, 'translate3d(4px, 40px, 0)');

    // 悬停已选行 opt0 → 胶囊 opacity=0 隐身不叠黑
    listbox.dispatch('pointerover', { target: opt0 });
    assert.equal(pill.style.opacity, '0');

    // 键盘 [data-highlighted] 移到 opt2 → 胶囊跟随
    opt2.setAttribute('data-highlighted', '');
    observers.find(o => o.target === listbox)?.trigger([]);
    assert.equal(pill.style.opacity, '1');
    assert.equal(pill.style.transform, 'translate3d(4px, 76px, 0)');

    // 自管理容器不重复注入
    const selfList = makeEl({ attrs: { role: 'listbox' } });
    selfList.dataset.slidingPillOwner = 'self';
    popover.appendChild(selfList);
    ctrl.attachList(selfList);
    assert.equal(ctrl.getActiveCount(), 1);

    // 关闭 popover → 干净回收
    popover._open = false;
    doc.dispatch('toggle', { target: popover, newState: 'closed' });
    assert.equal(ctrl.getActiveCount(), 0);
    assert.equal(listbox.dataset.hasPill, undefined);
    assert.equal(listbox.classList.contains('ui-popover-pill-host'), false);
    assert.equal(listbox.children.length, 3, '关闭后必须移除注入的胶囊节点');
    assert.equal(observers.find(o => o.target === listbox)?.disconnected, true);

    // 2) [popover] [role="menu"]
    const menuPop = makeEl({ attrs: { popover: 'auto' } });
    menuPop._open = true;
    const menu = makeEl({ attrs: { role: 'menu' }, rect: { left: 10, top: 20, width: 160, height: 80 } });
    const mi = makeEl({ attrs: { role: 'menuitem' }, rect: { left: 14, top: 24, width: 152, height: 28 } });
    menu.appendChild(mi);
    menuPop.appendChild(menu);
    doc.dispatch('toggle', { target: menuPop, newState: 'open' });
    assert.equal(ctrl.getActiveCount(), 1);
    menu.dispatch('pointermove', { target: mi });
    assert.equal(menu.children[0].style.opacity, '1');
    assert.equal(menu.children[0].style.transform, 'translate3d(4px, 4px, 0)');
  } finally {
    ctrl.destroy();
    assert.equal(ctrl.getActiveCount(), 0);
  }
});

test('[业务] ui-boundary 反向拦截：禁止选择列表项 :hover / [data-highlighted] 错用 --fill-selected 或 --fill-control', () => {
  const badPreset = `.ui-preset-option[data-highlighted] { background: var(--fill-selected); }`;
  assert.equal(listHoverFillViolations(badPreset, 'bad.css').length, 1);

  const badToken = `.canvas-token-option[data-active], .canvas-token-option:hover { background: var(--fill-control); }`;
  assert.equal(listHoverFillViolations(badToken, 'bad.css').length, 1);

  const badMenu = `[popover] [role="menu"] [role="menuitem"]:hover { background-color: var(--fill-selected); }`;
  assert.equal(listHoverFillViolations(badMenu, 'bad.css').length, 1);

  const goodSelected = `.canvas-token-option[aria-selected="true"] { background: var(--fill-selected); }`;
  assert.equal(listHoverFillViolations(goodSelected, 'good.css').length, 0);

  const goodHover = `.ui-preset-option:not([aria-selected="true"]):hover { background: var(--fill-hover); }`;
  assert.equal(listHoverFillViolations(goodHover, 'good.css').length, 0);
});

test('[业务] useSlidingHighlightPill 支持二维 X/Y/W/H 全向滑动并在已选行自动隐身', async () => {
  const animated = [];
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/ui/use-sliding-highlight.mjs'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [{
      name: 'omni-pill-mock',
      setup(plugin) {
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mr', namespace: 'mr' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mr' }, () => ({
          contents: `
            const H = () => globalThis.__OMNI_PILL_HOOKS__;
            export const useRef = init => H().useRef(init);
            export const useLayoutEffect = (fn, deps) => H().useLayoutEffect(fn, deps);
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\.\/motion$/ }, () => ({ path: 'mm', namespace: 'mm' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mm' }, () => ({
          contents: `
            const make = init => { let v = init; return { get: () => v, jump: n => { v = n; }, set: n => { v = n; } }; };
            export const useMotionValue = init => make(init);
            export const animateMotionValue = (mv, to, opts) => {
              globalThis.__OMNI_PILL_ANIM__.push({ to, opts });
              mv.jump(to);
              return { stop() {} };
            };
            export const SLIDING_HIGHLIGHT_SPRING = { type: 'spring', stiffness: 580, damping: 42, mass: 0.45 };
            export const useSlidingHighlight = () => ({});
          `,
          loader: 'js',
        }));
      },
    }],
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  const refs = [];
  let refIdx = 0;
  let effects = [];
  globalThis.__OMNI_PILL_ANIM__ = animated;
  globalThis.__OMNI_PILL_HOOKS__ = {
    useRef(init) {
      if (!(refIdx in refs)) refs[refIdx] = { current: init };
      return refs[refIdx++];
    },
    useLayoutEffect(fn) { effects.push(fn); },
  };
  try {
    const gridEl = {
      scrollTop: 0,
      scrollLeft: 0,
      clientTop: 0,
      clientLeft: 0,
      dataset: {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 240, height: 120 }),
    };
    const itemA = {
      getAttribute: k => (k === 'aria-selected' ? 'false' : null),
      getBoundingClientRect: () => ({ left: 4, top: 4, width: 32, height: 32 }),
    };
    const itemB = {
      getAttribute: k => (k === 'aria-selected' ? 'false' : null),
      getBoundingClientRect: () => ({ left: 112, top: 40, width: 36, height: 32 }),
    };
    const itemSelected = {
      getAttribute: k => (k === 'data-selected' ? 'true' : null),
      getBoundingClientRect: () => ({ left: 40, top: 4, width: 32, height: 32 }),
    };

    const render = (activeIndex, el) => {
      refIdx = 0;
      effects = [];
      const res = mod.useSlidingHighlightPill({
        listRef: { current: gridEl },
        activeIndex,
        itemCount: 12,
        resolveElement: () => el,
        autoScroll: false,
        resetKey: 'grid',
      });
      effects.forEach(fn => fn());
      return res;
    };

    const p0 = render(0, itemA);
    assert.equal(p0.opacity.get(), 1);
    assert.equal(p0.x.get(), 4);
    assert.equal(p0.y.get(), 4);

    // 跨列跨行移动（相邻索引 0 -> 1）→ 同时动画 x、y、width、height
    animated.length = 0;
    const p1 = render(1, itemB);
    assert.equal(p1.opacity.get(), 1);
    assert.equal(p1.x.get(), 112);
    assert.equal(p1.y.get(), 40);
    assert.equal(p1.width.get(), 36);
    assert.equal(animated.length, 4, '应同时弹簧动画 x/y/width/height 四个维度');

    // 纯横向移动（同一行 top 不变，x 改变）→ 同样平滑动画而非跳变
    animated.length = 0;
    const itemSameRow = {
      getAttribute: k => (k === 'aria-selected' ? 'false' : null),
      getBoundingClientRect: () => ({ left: 152, top: 40, width: 32, height: 32 }),
    };
    const p2 = render(2, itemSameRow);
    assert.equal(p2.x.get(), 152);
    assert.equal(animated.length, 4, '同排横向移动也应弹簧滑行');

    // 悬停已选图标 → opacity 自动归零不叠黑
    const pSel = render(3, itemSelected);
    assert.equal(pSel.opacity.get(), 0);
  } finally {
    delete globalThis.__OMNI_PILL_HOOKS__;
    delete globalThis.__OMNI_PILL_ANIM__;
  }
});

test('[业务] Token/样式预设分离、3 套浮层打开动画、色块方形圆角与多端舞台背景色契约', async () => {
  const [shellControls, workspacePanels, motionCss, slashJsx, styleJsx, primitivesCss, runnerCss] = await Promise.all([
    readSrc('ui/shell-controls.css'),
    readSrc('workspace-panels.css'),
    readSrc('ui/motion/motion.css'),
    readSrc('agents/slash-command-menu.jsx'),
    readSrc('inspector/style-inspector.jsx'),
    Promise.all([
      readSrc('ui/primitives/core.css'),
      readSrc('ui/primitives/toolbar.css'),
      readSrc('ui/primitives/settings.css'),
      readSrc('ui/primitives/agent-companion.css'),
      readSrc('ui/primitives/shell-appearance.css'),
    ]).then(parts => parts.join('\n')),
    readSrc('runner/runner.css'),
  ]);

  // 预设下拉与 Token 选择器 hover/selected 严格分离
  assert.match(shellControls, /\.ui-preset-option\[aria-selected="true"\]\s*\{[^}]*var\(--fill-selected\)/);
  assert.match(shellControls, /\.ui-preset-option\[data-highlighted\]:not\(\[aria-selected="true"\]\)\s*\{[^}]*var\(--fill-hover\)/);
  assert.doesNotMatch(styleJsx, /data-highlighted=\{selected/);
  assert.match(workspacePanels, /\.canvas-token-option\[aria-selected="true"\]\s*\{\s*background:\s*var\(--fill-selected\)/);
  assert.match(workspacePanels, /\.canvas-token-option:not\(\[aria-selected="true"\]\):is\(\[data-active\],\s*:hover\)\s*\{[^}]*var\(--fill-hover\)/);

  // 3 套标准浮层打开动画 CSS 契约
  assert.match(motionCss, /\.desktop-panel--floating\s*\{[^}]*translate3d\(8px,\s*0,\s*0\)\s*scale\(\.98\)/);
  assert.match(motionCss, /\.change-sheet-popover-layer\s*>\s*\.change-sheet-popover\s*\{[^}]*translate3d\(8px,\s*0,\s*0\)\s*scale\(\.98\)/);
  assert.match(motionCss, /:is\(dialog\.ui-dialog,\s*dialog\.ui-drawer\)\s*\{[^}]*translateY\(12px\)\s*scale\(\.97\)/);
  assert.match(motionCss, /dialog\.ui-dialog\.ui-shortcut-guide\s*\{[^}]*translateY\(12px\)\s*scale\(\.97\)/);
  assert.match(slashJsx, /OVERLAY_MOTION_PRESETS\.anchored/);
  assert.doesNotMatch(slashJsx, /duration:\s*0\.08/);

  // 补充微调：颜色输入组 6px 主题圆角、色块方形圆角、多端舞台背景跟随预设
  assert.match(primitivesCss, /\.canvas-inspector-color-field\s*\{\s*border-radius:\s*var\(--control-radius,\s*var\(--rounded-sm\)\);/);
  assert.match(primitivesCss, /\.element-color-swatch\s*\{\s*border-radius:\s*var\(--rounded-sm\);/);
  assert.match(primitivesCss, /\.ui-icon-button\.canvas-inspector-swatch,\s*\.ui-icon-button\.canvas-inspector-swatch::after\s*\{\s*border-radius:\s*max\(2px,\s*calc\(var\(--control-radius,\s*6px\)\s*-\s*var\(--control-inset,\s*3px\)\)\);/);
  assert.match(runnerCss, /\.runner-overlay\s*\{[^}]*background:\s*var\(--workspace-canvas-background,\s*var\(--canvas-bg,\s*var\(--workspace-stage-bg\)\)\);/);
  assert.match(runnerCss, /\.runner-topbar\s*\{[^}]*background:\s*var\(--workspace-right-pane-bg\);/);
});

test('[业务] scale(0.96) 入场首帧下 measureItemInList 与 measureRelativePillRect 还原未缩放本地 CSS 像素', async () => {
  const { createPopoverListHighlightController } = await loadPopoverController();
  const { doc, win, makeEl } = createFakeDom();
  const ctrl = createPopoverListHighlightController({ doc, win });
  const scale = 0.96;
  try {
    const popover = makeEl({ attrs: { popover: 'manual' } });
    popover._open = true;
    // offsetWidth/offsetHeight 为未缩放本地尺寸，getBoundingClientRect() 为 scale(0.96) 后的视觉尺寸
    const listbox = makeEl({
      attrs: { role: 'listbox' },
      rect: { left: 100, top: 200, width: 216 * scale, height: 120 * scale },
    });
    listbox.offsetWidth = 216;
    listbox.offsetHeight = 120;
    const opt = makeEl({
      attrs: { role: 'option', 'aria-selected': 'false', 'data-highlighted': '' },
      rect: { left: 100 + 4 * scale, top: 200 + 4 * scale, width: 208 * scale, height: 32 * scale },
    });
    listbox.appendChild(opt);
    popover.appendChild(listbox);

    doc.dispatch('toggle', { target: popover, newState: 'open' });
    const pill = listbox.children[0];
    assert.equal(pill.style.opacity, '1');
    assert.equal(pill.style.width, '208px');
    assert.equal(pill.style.height, '32px');
    assert.equal(pill.style.transform, 'translate3d(4px, 4px, 0)');
  } finally {
    ctrl.destroy();
  }

  // 直接验证 measureRelativePillRect 在 scale(0.96) 下同样还原未缩放坐标与宽高
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/ui/use-sliding-highlight.mjs'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [{
      name: 'scale-pill-mock',
      setup(plugin) {
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mr', namespace: 'mr' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mr' }, () => ({
          contents: 'export const useRef = v => ({ current: v }); export const useLayoutEffect = () => {};',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /\.\/motion$/ }, () => ({ path: 'mm', namespace: 'mm' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mm' }, () => ({
          contents: 'export const useMotionValue = v => ({ get: () => v, jump() {}, set() {} }); export const animateMotionValue = () => ({ stop() {} }); export const SLIDING_HIGHLIGHT_SPRING = {}; export const useSlidingHighlight = () => ({});',
          loader: 'js',
        }));
      },
    }],
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  const measured = mod.measureRelativePillRect(
    {
      offsetWidth: 216,
      offsetHeight: 120,
      scrollLeft: 0,
      scrollTop: 0,
      clientLeft: 0,
      clientTop: 0,
      getBoundingClientRect: () => ({ left: 100, top: 200, width: 216 * scale, height: 120 * scale }),
    },
    {
      getBoundingClientRect: () => ({ left: 100 + 4 * scale, top: 200 + 4 * scale, width: 208 * scale, height: 32 * scale }),
    },
  );
  assert.deepEqual(measured, { left: 4, top: 4, width: 208, height: 32 });
});

