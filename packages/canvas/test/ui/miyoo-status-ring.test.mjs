import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  computeCompanionPlacement,
} from '../../src/agents/companion-placement-model.mjs';

test('[业务] #130S：MiyooStatusRing 全 7 态 × 3 变体（pill/expanded/pin）、异常值兜底与减敏属性', async () => {
  const {
    MiyooStatusRing,
    STATUS_RING_STATUSES,
    STATUS_RING_VARIANTS,
    normalizeStatusRingStatus,
    normalizeStatusRingVariant,
  } = await loadBundledModule('src/ui/miyoo-status-ring.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  assert.deepEqual(STATUS_RING_STATUSES, ['idle', 'hover', 'working', 'needs-you', 'done', 'error', 'offline']);
  assert.deepEqual(STATUS_RING_VARIANTS, ['pill', 'expanded', 'pin']);
  assert.equal(normalizeStatusRingStatus('unknown'), 'idle');
  assert.equal(normalizeStatusRingVariant('unknown'), 'pill');
  assert.equal(normalizeStatusRingVariant('mini'), 'pill');

  for (const status of STATUS_RING_STATUSES) {
    for (const variant of STATUS_RING_VARIANTS) {
      const html = renderToStaticMarkup(React.createElement(MiyooStatusRing, {
        status,
        variant,
        reduced: false,
      }));
      assert.match(html, new RegExp(`data-miyoo-status-ring="true"[^>]*data-status="${status}"[^>]*data-variant="${variant}"`));
      assert.doesNotMatch(html, /data-reduced-motion="true"/);
    }
  }

  const reducedHtml = renderToStaticMarkup(React.createElement(MiyooStatusRing, {
    status: 'working',
    variant: 'pin',
    reduced: true,
    label: '场景生成中',
  }));
  assert.match(reducedHtml, /data-reduced-motion="true"/);
  assert.match(reducedHtml, /data-variant="pin"/);
  assert.match(reducedHtml, /role="status"/);
  assert.match(reducedHtml, /aria-label="场景生成中"/);
});

test('[业务] #130O：有板场景级 AI 入口在左侧场景菜单右缘唤出，点击空白隐藏后可再次唤出', async () => {
  const { measureDomAnchor } = await loadBundledModule('src/agents/companion-anchor-dom.mjs', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const prevDocument = globalThis.document;
  try {
    const navRect = { left: 12, top: 180, right: 208, bottom: 216, width: 196, height: 36 };
    const panelEl = {
      inert: false,
      hidden: false,
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 220, bottom: 720, width: 220, height: 720 }),
      querySelector: sel => (sel.includes('scene-filled') ? { getBoundingClientRect: () => navRect } : null),
    };
    globalThis.document = {
      querySelector: sel => (sel.includes('#desktop-scenes') ? panelEl : null),
    };

    const filledSceneAnchor = measureDomAnchor({
      currentSceneId: 'scene-filled',
      sceneBoards: [{ id: 'b-1' }],
      selectedBoardIds: [],
      sceneEntryVisible: true,
    });
    assert.equal(filledSceneAnchor?.kind, COMPANION_ANCHOR_KINDS.EMPTY_SCENE);
    assert.equal(filledSceneAnchor?.preferSceneNavDock, true);
    assert.deepEqual(filledSceneAnchor?.sceneNavItemRect, navRect);

    const docked = computeCompanionPlacement({
      anchor: filledSceneAnchor,
      viewport: { left: 0, top: 0, width: 1280, height: 720 },
      leftPanelRect: { left: 0, top: 0, width: 220, height: 720 },
      lastPointerPoint: { x: 820, y: 400 },
      phase: COMPANION_STATES.PILL,
    });
    assert.equal(docked.side, 'right');
    assert.equal(docked.x, 232);
    assert.equal(docked.y, Math.round(180 + 36 / 2 - 44 / 2));

    const hiddenAnchor = measureDomAnchor({
      currentSceneId: 'scene-filled',
      sceneBoards: [{ id: 'b-1' }],
      selectedBoardIds: [],
      sceneEntryVisible: false,
    });
    assert.equal(hiddenAnchor, null);
  } finally {
    globalThis.document = prevDocument;
  }
});

test('[业务] #130O：useSceneNavigation 切场景清空画板选中、useSelectionMode 初始不默认选中首板', async () => {
  async function loadWithFakeReact(entry) {
    const built = await buildAndStop({
      absWorkingDir: canvasRoot,
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      plugins: [{
        name: 'hook-harness-mocks',
        setup(plugin) {
          plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
          plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
          plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
            contents: `
              const g = () => globalThis.__miyoo130OReact;
              export const useState = (...a) => g().useState(...a);
              export const useRef = (...a) => g().useRef(...a);
              export const useEffect = (...a) => g().useEffect(...a);
              export const useMemo = (...a) => g().useMemo(...a);
              export const useCallback = (...a) => g().useCallback(...a);
              export const useSyncExternalStore = (...a) => (g().useSyncExternalStore ? g().useSyncExternalStore(...a) : a[1]());
              export default { useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /workspace-header$/ }, () => ({ path: 'mock-header', namespace: 'mock-header' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-header' }, () => ({
            contents: 'export const sceneFromAddress = () => null;',
            loader: 'js',
          }));
        },
      }],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);
  }

  function runHook(fn) {
    const prev = globalThis.__miyoo130OReact;
    const states = [];
    const refs = [];
    let sIdx = 0;
    let rIdx = 0;
    globalThis.__miyoo130OReact = {
      useState: init => {
        const i = sIdx++;
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
        return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
      },
      useRef: init => {
        const i = rIdx++;
        if (!(i in refs)) refs[i] = { current: init };
        return refs[i];
      },
      useEffect: () => {},
      useMemo: compute => compute(),
      useCallback: cb => cb,
    };
    try {
      return fn();
    } finally {
      globalThis.__miyoo130OReact = prev;
    }
  }

  const { useSelectionMode } = await loadWithFakeReact('src/workspace/use-selection-mode.jsx');
  const { useSceneNavigation } = await loadWithFakeReact('src/workspace/use-scene-navigation.jsx');

  const fakeModel = {
    boards: new Map([['b-1', { id: 'b-1' }], ['b-2', { id: 'b-2' }]]),
    elements: new Map(),
    sections: new Map(),
  };
  const baseSelectionArgs = {
    data: { scope: 'test', runtime: {} },
    model: fakeModel,
    scene: { id: 's-1', boards: [{ id: 'b-1' }, { id: 'b-2' }] },
    firstBoard: () => 'b-1',
    resumeEdit: false,
    bridges: new Map(),
    cameraSession: { flush: () => {} },
    sessionStorage: null,
    canvasActive: true,
    showTransientStatus: () => {},
  };

  // 无显式 resumeBoardId 时初始 selectedIds 为空数组，不回退选中首板 b-1
  const initialEmpty = runHook(() => useSelectionMode({ ...baseSelectionArgs, resumeBoardId: null }));
  assert.deepEqual(initialEmpty.selectedIds, []);
  assert.equal(initialEmpty.selected, null);

  // 有显式 resumeBoardId 时正常恢复选中
  const initialResumed = runHook(() => useSelectionMode({ ...baseSelectionArgs, resumeBoardId: 'b-2' }));
  assert.deepEqual(initialResumed.selectedIds, ['b-2']);
  assert.equal(initialResumed.selected, 'b-2');

  // chooseScene 切换场景时通过 commandBus 派发 SWITCH_SCENE_BOARD(null)，不默认选首板
  const { createCommandBus } = await import('../../src/lib/command-bus.mjs');
  const { WORKSPACE_COMMANDS } = await import('../../src/workspace/workspace-store.mjs');
  const commandBus = createCommandBus();
  const switchedArgs = [];
  commandBus.register(WORKSPACE_COMMANDS.SWITCH_SCENE_BOARD, 10, boardId => {
    switchedArgs.push(boardId);
    return true;
  });
  const prevWin = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  try {
    const nav = runHook(() => useSceneNavigation({
      data: {
        scope: 'test',
        view: {
          groups: [
            { id: 's-1', title: '场景一', kind: 'free', nav: true },
            { id: 's-2', title: '场景二', kind: 'free', nav: true },
          ],
          scenes: [
            { id: 'b-1', title: '首页', parent: 's-1' },
            { id: 'b-2', title: '详情页', parent: 's-2' },
          ],
        },
        layout: { nodes: {} },
        devices: {},
      },
      storage: null,
      connectResume: null,
      commandBus,
    }));
    nav.chooseScene({ id: 's-2', title: '场景二' });
    assert.deepEqual(switchedArgs, [null]);
  } finally {
    globalThis.window = prevWin;
  }
});
