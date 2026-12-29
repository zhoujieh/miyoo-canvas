import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, createNodeBundlePlugin, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  CANVAS_MIN_WIDTH,
  RIGHT_DEFAULT_WIDTH,
  computeResponsiveLayout,
} from '../../src/workspace/workspace-layout-model.mjs';
import { createRightPaneRegistry } from '../../src/workspace/workspace-registry.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => { map.set(key, String(val)); },
    removeItem: key => { map.delete(key); },
  };
}

test('[回归] 全屏画布临时拉出右栏（方案 A）：宽度分配、WorkspaceShell 显隐与完整 Tab 状态机流转', async () => {
  // 1) computeResponsiveLayout：全屏 + rightPeek + rightOpen 时左栏保持 0px，右栏与画布正确分配
  const pureFull = computeResponsiveLayout({
    viewportWidth: 1280,
    leftCollapsedPref: false,
    leftWidthPref: 240,
    rightOpen: true,
    rightPreferredWidth: 440,
    canvasFullscreen: true,
    canvasFullscreenRightPeek: false,
  });
  assert.equal(pureFull.leftEffectiveWidth, 0);
  assert.equal(pureFull.rightEffectiveWidth, 0);
  assert.equal(pureFull.canvasWidth, 1280);

  const peekFull = computeResponsiveLayout({
    viewportWidth: 1280,
    leftCollapsedPref: false,
    leftWidthPref: 240,
    rightOpen: true,
    rightPreferredWidth: 440,
    canvasFullscreen: true,
    canvasFullscreenRightPeek: true,
  });
  assert.equal(peekFull.leftEffectiveCollapsed, true);
  assert.equal(peekFull.leftEffectiveWidth, 0);
  assert.equal(peekFull.rightEffectiveWidth, 440);
  assert.equal(peekFull.canvasWidth, 1280 - 4 - 440);
  assert.equal(peekFull.rightMaxWidth, 1280 - 4 - CANVAS_MIN_WIDTH);

  const peekNarrow = computeResponsiveLayout({
    viewportWidth: 700,
    leftCollapsedPref: false,
    leftWidthPref: 240,
    rightOpen: true,
    rightPreferredWidth: 440,
    canvasFullscreen: true,
    canvasFullscreenRightPeek: true,
  });
  assert.equal(peekNarrow.leftEffectiveWidth, 0);
  assert.equal(peekNarrow.canvasWidth, CANVAS_MIN_WIDTH);
  assert.equal(peekNarrow.rightEffectiveWidth, 700 - 4 - CANVAS_MIN_WIDTH);

  // 2) WorkspaceShell：全屏临时拉出右栏态下，左栏与底栏隐藏、左上角 >> 退出全屏按钮存在、右栏正常渲染
  const { WorkspaceShell } = await loadBundledModule('src/workspace/workspace-shell.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const registry = createRightPaneRegistry([
    { kind: 'changes', label: '修改单', icon: 'ListTodo', singleton: true, render: () => null },
  ]);
  const shellHtml = renderToStaticMarkup(React.createElement(WorkspaceShell, {
    title: '测试项目',
    drawerLayout: false,
    isPublicReview: false,
    layout: {
      canvasFullscreen: true,
      canvasFullscreenRightPeek: true,
      leftEffectiveCollapsed: true,
      leftEffectiveWidth: 0,
      rightPane: { tabs: [{ id: 'changes', kind: 'changes', title: '修改单' }], activeTabId: 'changes', fullscreen: false, collapsed: false },
      activeRightTab: { id: 'changes', kind: 'changes', title: '修改单' },
      rightHasTabs: true,
      rightCollapsed: false,
      rightOpen: true,
      rightEffectiveWidth: 440,
      rightMaxWidth: 916,
      activateTab: () => {},
      openTab: () => {},
      toggleRightCollapsed: () => {},
      toggleRightFullscreen: () => {},
      setActiveRightWidth: () => {},
      exitCanvasFullscreen: () => {},
    },
    rightPaneRegistry: registry,
    renderRightTabContent: () => React.createElement('div', { 'data-testid': 'peek-changes-body' }, '修改单内容'),
    slots: { entries: () => [], has: () => false },
  }, React.createElement('div', { 'data-testid': 'canvas-body' }, '画布')));
  assert.match(shellHtml, /data-canvas-fullscreen="true"/);
  assert.match(shellHtml, /data-right-open="true"/);
  assert.doesNotMatch(shellHtml, /data-testid="workspace-left-nav"/);
  assert.doesNotMatch(shellHtml, /data-testid="workspace-statusbar"/);
  assert.match(shellHtml, /data-testid="workspace-fullscreen-restore"/);
  assert.match(shellHtml, /data-testid="peek-changes-body"/);

  // 3) useWorkspaceLayout 完整状态机流转：正常 -> Tab 纯全屏 -> 点修改单拉出右栏（无论全屏前是否已打开修改单）-> Tab 藏回纯全屏 -> Tab 恢复正常
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
  const depsChanged = (prev, next) => !prev || !next || prev.length !== next.length || next.some((item, i) => !Object.is(item, prev[i]));
  const fakeReact = {
    useState(initial) {
      const idx = cursor.state++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value; }];
    },
    useRef(initial) {
      const idx = cursor.ref++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useMemo(factory, deps) {
      const idx = cursor.memo++;
      if (!memos[idx] || depsChanged(memos[idx].deps, deps)) memos[idx] = { value: factory(), deps };
      return memos[idx].value;
    },
    useCallback(fn, deps) { return fakeReact.useMemo(() => fn, deps); },
    useEffect(create, deps) {
      const idx = cursor.effect++;
      if (!effects[idx] || depsChanged(effects[idx].deps, deps)) {
        effects[idx] = { create, deps, pending: true };
      }
    },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); },
  };
  const hookPlugin = {
    name: 'stub-react-hooks',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react-hooks-stub', namespace: 'react-hooks-stub' }));
      build.onLoad({ filter: /.*/, namespace: 'react-hooks-stub' }, () => ({
        contents: `
          export const useState = (...args) => globalThis.__testReact.useState(...args);
          export const useRef = (...args) => globalThis.__testReact.useRef(...args);
          export const useMemo = (...args) => globalThis.__testReact.useMemo(...args);
          export const useCallback = (...args) => globalThis.__testReact.useCallback(...args);
          export const useEffect = (...args) => globalThis.__testReact.useEffect(...args);
          export const useSyncExternalStore = (...args) => globalThis.__testReact.useSyncExternalStore(...args);
        `,
        loader: 'js',
      }));
    },
  };
  const built = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/workspace/use-workspace-layout.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [hookPlugin, createNodeBundlePlugin()],
    loader: { '.jsx': 'jsx', '.css': 'empty' },
  });
  globalThis.__testReact = fakeReact;
  try {
    const { useWorkspaceLayout } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);
    const storage = createMemoryStorage();
    const renderHook = () => {
      cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
      const value = useWorkspaceLayout({ storage, rightPaneRegistry: registry, scope: 'peek-test' });
      for (const eff of effects) {
        if (eff && eff.pending) {
          eff.pending = false;
          eff.create();
        }
      }
      return value;
    };

    // 初始已打开修改单（模拟按 Tab 前修改单已打开）
    let h = renderHook();
    h.openTab('changes', { title: '修改单' });
    h = renderHook();
    assert.equal(h.canvasFullscreen, false);
    assert.equal(h.canvasFullscreenRightPeek, false);
    assert.equal(h.rightOpen, true);

    // 按 Tab → 纯全屏（左/右/底全隐）
    h.toggleCanvasFullscreen();
    h = renderHook();
    assert.equal(h.canvasFullscreen, true);
    assert.equal(h.canvasFullscreenRightPeek, false);
    assert.equal(h.leftEffectiveWidth, 0);
    assert.equal(h.rightEffectiveWidth, 0);

    // 全屏下点修改单 → 仅临时拉出右栏（左栏保持 0）
    h.peekRightTab('changes', { title: '修改单' });
    h = renderHook();
    assert.equal(h.canvasFullscreen, true);
    assert.equal(h.canvasFullscreenRightPeek, true);
    assert.equal(h.leftEffectiveWidth, 0);
    assert.equal(h.rightEffectiveWidth, RIGHT_DEFAULT_WIDTH);
    assert.equal(h.rightPane.fullscreen, false);

    // 再按 Tab → 优先藏回纯全屏
    h.toggleCanvasFullscreen();
    h = renderHook();
    assert.equal(h.canvasFullscreen, true);
    assert.equal(h.canvasFullscreenRightPeek, false);
    assert.equal(h.rightEffectiveWidth, 0);

    // 再按 Tab → 彻底退出全屏，恢复左右栏
    h.toggleCanvasFullscreen();
    h = renderHook();
    assert.equal(h.canvasFullscreen, false);
    assert.equal(h.canvasFullscreenRightPeek, false);
    assert.ok(h.leftEffectiveWidth > 0);
    assert.equal(h.rightEffectiveWidth, RIGHT_DEFAULT_WIDTH);

    // 全屏临时拉出态下点击左上角 >> 直接退出全屏并清零 peek
    h.toggleCanvasFullscreen();
    h = renderHook();
    h.peekRightTab('changes', { title: '修改单' });
    h = renderHook();
    assert.equal(h.canvasFullscreenRightPeek, true);
    h.exitCanvasFullscreen();
    h = renderHook();
    assert.equal(h.canvasFullscreen, false);
    assert.equal(h.canvasFullscreenRightPeek, false);

    // 全屏临时拉出态下关闭最后一个页签 → 自动归零 peek 回纯全屏
    h.toggleCanvasFullscreen();
    h = renderHook();
    h.peekRightTab('changes', { title: '修改单' });
    h = renderHook();
    h.closeTab(h.activeRightTab.id);
    h = renderHook();
    h = renderHook(); // 再 render 一拍以观察 useEffect 自动回收结果
    assert.equal(h.canvasFullscreen, true);
    assert.equal(h.canvasFullscreenRightPeek, false);
  } finally {
    delete globalThis.__testReact;
  }
});
