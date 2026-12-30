import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { buildAndStop } from '../helpers/esbuild-test-helper.mjs';
import { mountHook } from '../helpers/react-hook-harness.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  createCompanionEntryState,
  reduceCompanionEntry,
} from '../../src/agents/companion-entry-model.mjs';

const canvasRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function findElement(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props?.children !== undefined) return findElement(node.props.children, predicate);
  return null;
}

async function bundleWithHostReact(entryRel, extraPlugins = []) {
  const res = await buildAndStop({
    entryPoints: [path.join(canvasRoot, entryRel)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    jsx: 'automatic',
    plugins: [
      ...extraPlugins,
      {
        name: 'host-react-shim',
        setup(build) {
          build.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'stub-css' }));
          build.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }));
          build.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'm-rdom', namespace: 'm-rdom' }));
          build.onLoad({ filter: /.*/, namespace: 'm-rdom' }, () => ({ contents: 'export const createPortal = n => n; export const flushSync = fn => fn();', loader: 'js' }));
          build.onResolve({ filter: /^react$/ }, () => ({ path: 'host-react', namespace: 'host-react' }));
          build.onLoad({ filter: /.*/, namespace: 'host-react' }, () => ({
            contents: `
              const R = globalThis.__HOST_REACT__;
              export default R;
              export const {
                Fragment, Component, PureComponent, Suspense, lazy, memo, forwardRef,
                createElement, cloneElement, isValidElement, createContext, createRef,
                Children, startTransition, use, useId, useState, useReducer, useRef,
                useMemo, useCallback, useEffect, useLayoutEffect, useInsertionEffect,
                useContext, useImperativeHandle, useDebugValue, useDeferredValue,
                useTransition, useSyncExternalStore, useOptimistic,
              } = R;
            `,
            loader: 'js',
          }));
          build.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'host-jsx', namespace: 'host-jsx' }));
          build.onLoad({ filter: /.*/, namespace: 'host-jsx' }, () => ({
            contents: `
              const R = globalThis.__HOST_REACT__;
              export const Fragment = R.Fragment;
              export const jsx = (type, props, key) => R.createElement(type, key === undefined ? props : { ...props, key });
              export const jsxs = jsx;
            `,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

test('[业务] 回归：头像钉外部点击直接 HIDDEN 不误显 AI 球', () => {
  const baseAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, sceneId: 'b-1', rect: { left: 100, top: 100, width: 200, height: 150 } };
  const pinAnchor = { kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'b-1', pinId: 'pin-1', pinRect: { left: 120, top: 120, width: 34, height: 34 } };
  let s = createCompanionEntryState({ phase: COMPANION_STATES.PILL, anchor: baseAnchor });
  s = reduceCompanionEntry(s, { type: 'OPEN_SESSION_CARD', anchor: pinAnchor, pinId: 'pin-1', locked: true });
  assert.equal(s.phase, COMPANION_STATES.SESSION_CARD);
  assert.deepEqual(s.baseAnchor, baseAnchor);

  const afterOutside = reduceCompanionEntry(s, { type: 'DISMISS', hideCompletely: true, forceHideAll: true });
  assert.equal(afterOutside.phase, COMPANION_STATES.HIDDEN);
  assert.equal(afterOutside.anchor, null);
  assert.equal(afterOutside.baseAnchor, null);

  // 普通 Esc / 卡片关闭（不带 forceHideAll）保留原回退 PILL 语义
  const afterEsc = reduceCompanionEntry(s, { type: 'DISMISS', hideCompletely: false });
  assert.equal(afterEsc.phase, COMPANION_STATES.PILL);
  assert.deepEqual(afterEsc.anchor, baseAnchor);
});

test('[业务] 回归：useMeasuredMorphHeight 切换 depsKey 首帧同步返回 null，绝不泄漏旧高度 420', async () => {
  const prevReact = globalThis.__HOST_REACT__;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.__HOST_REACT__ = React;
  globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
  globalThis.window = {
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    document: { documentElement: { dataset: {}, style: {} } },
  };
  try {
    const { useMeasuredMorphHeight } = await bundleWithHostReact('src/ui/companion-composer.jsx');
    const heightRef = { current: { offsetHeight: 420, getBoundingClientRect: () => ({ height: 420 }) } };
    const hooked = mountHook(
      (enabled, depsKey) => useMeasuredMorphHeight(heightRef, { enabled, depsKey }),
      [true, 'pin-1:session-card:s'],
    );
    hooked.flush();
    const measured = hooked.render([true, 'pin-1:session-card:s']);
    assert.equal(measured, 420, '同 depsKey 下应返回实测高度 420');

    const firstFrameAfterSwitch = hooked.render([true, 'main:pill:s']);
    assert.equal(firstFrameAfterSwitch, null, 'depsKey 切换首帧必须同步返回 null，严禁继承旧高度 420');

    const disabledResult = hooked.render([false, 'main:pill:s']);
    assert.equal(disabledResult, null, 'enabled=false 时必须同步返回 null');
  } finally {
    if (prevReact === undefined) delete globalThis.__HOST_REACT__; else globalThis.__HOST_REACT__ = prevReact;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
  }
});

test('[业务] 回归：CompanionEntrySurface 从头像钉切回 pill 时使用独立 ref 且目标尺寸严格为 44×44', async () => {
  const capturedPinRefs = [];
  const prevCaptured = globalThis.__CAPTURED_PIN_REFS__;
  const prevReact = globalThis.__HOST_REACT__;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.__CAPTURED_PIN_REFS__ = capturedPinRefs;
  globalThis.__HOST_REACT__ = React;
  globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
  globalThis.window = {
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    document: { documentElement: { dataset: {}, style: {} } },
  };
  try {
    const { CompanionEntrySurface } = await bundleWithHostReact('src/agents/companion-entry.jsx', [{
      name: 'mock-entry-composer',
      setup(build) {
        build.onResolve({ filter: /^\.\.\/ui\/companion-composer$/ }, args => (
          args.importer.endsWith('companion-entry.jsx')
            ? { path: 'm-comp', namespace: 'm-comp' }
            : null
        ));
        build.onLoad({ filter: /.*/, namespace: 'm-comp' }, () => ({
          contents: `
            export const COMPANION_PANEL_RADIUS = 22;
            export const useUiFontScale = () => 1;
            export const resolveCompanionSurfaceRadius = ({ isComposer, multiline, hasContextBar, measuredHeight, fontScale = 1 } = {}) => (!isComposer || multiline || hasContextBar ? 22 : Math.max(22, Math.ceil((measuredHeight ?? Math.round(48 * fontScale)) / 2)));
            export const renderPinMorphSurface = props => {
              globalThis.__CAPTURED_PIN_REFS__.push(props.innerRef);
              return { type: 'PinMorphSurface', props };
            };
            export const useMeasuredMorphHeight = () => 420;
          `,
          loader: 'js',
        }));
      },
    }]);

    const baseAnchor = { kind: COMPANION_ANCHOR_KINDS.BOARD, sceneId: 'b-1', rect: { left: 100, top: 100, width: 200, height: 150 } };
    const pinAnchor = { kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'b-1', pinId: 'pin-1', pinRect: { left: 120, top: 120, width: 34, height: 34 } };
    const pinState = reduceCompanionEntry(
      createCompanionEntryState({ phase: COMPANION_STATES.PILL, anchor: baseAnchor }),
      { type: 'OPEN_SESSION_CARD', anchor: pinAnchor, pinId: 'pin-1', locked: true },
    );
    const pillState = reduceCompanionEntry(pinState, { type: 'DISMISS', hideCompletely: false });

    const commonProps = {
      dispatch: () => {},
      sceneId: 'b-1',
      viewportRect: { left: 0, top: 0, width: 1280, height: 800 },
    };
    const hook = mountHook(state => CompanionEntrySurface({ ...commonProps, state }), [pinState]);
    hook.render([pinState]);
    const pillTree = hook.render([pillState]);
    const pillSurface = findElement(pillTree, el => el?.props?.['data-testid'] === 'companion-morph-surface' && el?.props?.['data-stage'] === 'pill');
    assert.ok(pillSurface, '应渲染 data-stage="pill" 的主表面');
    assert.deepEqual(pillSurface.props.animate, {
      width: COMPANION_PILL_SIZE,
      height: COMPANION_PILL_SIZE,
      borderRadius: COMPANION_PILL_SIZE / 2,
    }, '即使外部测量返回 420，pill 态 animate 也必须锁定 44×44 正圆');

    const pillInner = findElement(pillSurface, el => el?.props?.className === 'companion-morph-surface-inner');
    const pillInnerRef = pillInner?.props?.ref;
    assert.ok(pillInnerRef, '主表面内层应持有独立 ref');
    if (capturedPinRefs.length > 0) {
      assert.notEqual(capturedPinRefs[0], pillInnerRef, 'pinMorphInnerRef 与主 morphInnerRef 不得共用同一 ref');
    }
  } finally {
    if (prevReact === undefined) delete globalThis.__HOST_REACT__; else globalThis.__HOST_REACT__ = prevReact;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaptured === undefined) delete globalThis.__CAPTURED_PIN_REFS__; else globalThis.__CAPTURED_PIN_REFS__ = prevCaptured;
  }
});
