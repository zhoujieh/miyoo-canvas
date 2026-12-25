import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  createCompanionEntryState,
  reduceCompanionEntry,
} from '../../src/agents/companion-entry-model.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';

const canvasRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('[业务] #130 P1 回归：retractingPinId 260ms 兜底定时器不被自身重渲染清掉且卸载清理', async () => {
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const createDepsHookEnv = () => {
    const states = []; const refs = []; const effects = []; const cleanups = []; let si = 0; let ri = 0; let ei = 0;
    return {
      reset() { si = 0; ri = 0; ei = 0; },
      flushEffects() {
        for (let i = 0; i < effects.length; i += 1) {
          const entry = effects[i];
          if (!entry || !entry.dirty) continue;
          entry.dirty = false;
          if (typeof cleanups[i] === 'function') cleanups[i]();
          const c = entry.fn?.();
          cleanups[i] = typeof c === 'function' ? c : null;
        }
      },
      unmount() {
        for (let i = 0; i < cleanups.length; i += 1) {
          if (typeof cleanups[i] === 'function') cleanups[i]();
          cleanups[i] = null;
        }
      },
      useState(init) {
        const i = si++;
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
        return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
      },
      useReducer(reducer, initArg, initFn) {
        const i = si++;
        if (!(i in states)) states[i] = initFn ? initFn(initArg) : initArg;
        return [states[i], action => { states[i] = reducer(states[i], action); }];
      },
      useRef(init) { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; },
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useEffect(fn, deps) {
        const i = ei++;
        const prev = effects[i];
        const dirty = !prev || !sameDeps(prev.deps, deps);
        effects[i] = { fn, deps, dirty };
      },
      useLayoutEffect(fn, deps) {
        const i = ei++;
        const prev = effects[i];
        const dirty = !prev || !sameDeps(prev.deps, deps);
        effects[i] = { fn, deps, dirty };
      },
      useSyncExternalStore: (_sub, getSnap) => getSnap(),
    };
  };

  const hookEnv = createDepsHookEnv();
  globalThis.__FAKE_REACT_RETRACT__ = hookEnv;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  let nextTimerId = 1;
  const activeTimers = new Map();
  const clearedIds = [];
  globalThis.setTimeout = (fn, delay) => {
    const id = nextTimerId++;
    activeTimers.set(id, { fn, delay });
    return id;
  };
  globalThis.clearTimeout = id => {
    if (id == null) return;
    clearedIds.push(id);
    activeTimers.delete(id);
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  try {
    const built = await buildAndStop({
      absWorkingDir: canvasRoot, entryPoints: ['src/agents/use-companion-workspace.jsx'], bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
      plugins: [{
        name: 'fake-react-retract',
        setup(plugin) {
          plugin.onResolve({ filter: /\.css$/ }, a => ({ path: a.path, namespace: 'ignore-css' }));
          plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
          plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'fr', namespace: 'fr' }));
          plugin.onLoad({ filter: /.*/, namespace: 'fr' }, () => ({
            contents: `
              const H = () => globalThis.__FAKE_REACT_RETRACT__;
              export const useState = (...a) => H().useState(...a);
              export const useReducer = (...a) => H().useReducer(...a);
              export const useRef = (...a) => H().useRef(...a);
              export const useMemo = (...a) => H().useMemo(...a);
              export const useCallback = (...a) => H().useCallback(...a);
              export const useEffect = (...a) => H().useEffect(...a);
              export const useLayoutEffect = (...a) => H().useLayoutEffect(...a);
              export const useSyncExternalStore = (...a) => H().useSyncExternalStore(...a);
              export const useId = () => 'test-id';
              export default { useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, useId };
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx', namespace: 'jsx' }));
          plugin.onLoad({ filter: /.*/, namespace: 'jsx' }, () => ({ contents: 'export const Fragment = Symbol.for("react.fragment"); export const jsx = (type, props, key) => ({ type, props: props ?? {}, key }); export const jsxs = jsx;', loader: 'js' }));
          plugin.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'rdom', namespace: 'rdom' }));
          plugin.onLoad({ filter: /.*/, namespace: 'rdom' }, () => ({ contents: 'export const createPortal = n => n; export const flushSync = fn => fn();', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/review\/world-avatar-pins$/ }, () => ({ path: 'wap', namespace: 'wap' }));
          plugin.onLoad({ filter: /.*/, namespace: 'wap' }, () => ({ contents: 'export const WorldAvatarPinLayer = props => ({ type: "WorldAvatarPinLayer", props }); export const clearDoneStyleRulesOnBridges = () => {}; export const undoPendingStyleItems = async () => ({ ok: true });', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\/companion-entry$/ }, () => ({ path: 'ce', namespace: 'ce' }));
          plugin.onLoad({ filter: /.*/, namespace: 'ce' }, () => ({ contents: 'export const CompanionEntryPortal = props => ({ type: "CompanionEntryPortal", props });', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/board\/board-bridge$/ }, () => ({ path: 'bb', namespace: 'bb' }));
          plugin.onLoad({ filter: /.*/, namespace: 'bb' }, () => ({ contents: 'export const subscribeAllBridgeInspections = () => () => {};', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/review\/canvas-review$/ }, () => ({ path: 'cr', namespace: 'cr' }));
          plugin.onLoad({ filter: /.*/, namespace: 'cr' }, () => ({ contents: 'export const waitForFrame = async () => null;', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/review\/anchor-crop-uploader\.mjs$/ }, () => ({ path: 'acu', namespace: 'acu' }));
          plugin.onLoad({ filter: /.*/, namespace: 'acu' }, () => ({ contents: 'export const uploadAnchorCrop = async () => null;', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/ui\// }, () => ({ path: 'ui', namespace: 'ui' }));
          plugin.onLoad({ filter: /.*/, namespace: 'ui' }, () => ({
            contents: `
              export const motion = new Proxy({}, { get: (_t, tag) => props => ({ type: String(tag), props }) });
              export const useMotionValue = v => ({ get: () => v, set: () => {}, on: () => () => {} });
              export const AVATAR_LOOK_RADIUS_PX = 3;
              export const MiyooAvatar = props => ({ type: 'span', props });
              export const computeAvatarLookOffset = () => ({ x: 0, y: 0 });
              export const resolveTabIcon = () => null;
              export const Glyph = props => ({ type: 'span', props });
              export const Button = props => ({ type: 'button', props });
              export const IconButton = props => ({ type: 'button', props });
              export const FormField = ({ children }) => children;
              export const FormLayout = ({ children }) => children;
              export const HStack = ({ children }) => children;
              export const VStack = ({ children }) => children;
              export const Popover = ({ children }) => children;
              export const Text = ({ children }) => children;
              export const TextInput = props => ({ type: 'input', props });
              export default {};
            `,
            loader: 'js',
          }));
        },
      }],
    });
    const code = built.outputFiles[0].text;
    const { useCompanionWorkspace } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

    const render = () => {
      hookEnv.reset();
      const result = useCompanionWorkspace({
        canvasActive: true, overlays: true, connected: true, canCollaborateAgent: true, isPublicReview: false,
        current: { id: 'scene-1', title: '场景1' }, scene: { id: 'scene-1', boards: [] }, model: { boards: [] },
        bridges: new Map(), anchorStore: { subscribe: () => () => {}, getSnapshot: () => ({}) },
        cameraStore: { subscribe: () => () => {}, getSnapshot: () => ({ x: 0, y: 0, scale: 1 }) },
      });
      hookEnv.flushEffects();
      return result;
    };

    let res = render();
    assert.equal(res.worldPinLayer.props.morphedPinId, null);

    // 展开头像钉
    res.overlay.props.dispatch({
      type: 'OPEN_SESSION_CARD', pinId: 'pin-retract-1', locked: true,
      anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'scene-1', point: { x: 200, y: 200 } },
    });
    res = render();
    assert.equal(res.worldPinLayer.props.expandedPinId, 'pin-retract-1');
    assert.equal(res.worldPinLayer.props.morphedPinId, 'pin-retract-1');

    // 收起头像钉：useEffect 写入 retractingPinId='pin-retract-1' 并挂上 260ms 兜底定时器
    res.overlay.props.dispatch({ type: 'DISMISS' });
    res = render();
    assert.equal(res.worldPinLayer.props.expandedPinId, null);
    const fallbackEntries = [...activeTimers.entries()].filter(([, t]) => t.delay === 260);
    assert.equal(fallbackEntries.length, 1, '收起后必须挂上 260ms 兜底定时器');
    const [fallbackId, fallbackTimer] = fallbackEntries[0];

    // 模拟 setRetractingPinId 引发的重渲染（onExitComplete 未触发）：状态落地为 pin-retract-1，且 260ms 定时器绝不能被清掉
    res = render();
    assert.equal(res.worldPinLayer.props.morphedPinId, 'pin-retract-1');
    assert.equal(activeTimers.has(fallbackId), true, '重渲染后 260ms 兜底定时器必须保持存活');
    res = render();
    assert.equal(activeTimers.has(fallbackId), true, '再次重渲染后 260ms 兜底定时器仍必须存活');
    assert.equal(res.worldPinLayer.props.morphedPinId, 'pin-retract-1');

    // 触发 260ms 兜底回调：morphedPinId 自动恢复为 null
    activeTimers.delete(fallbackId);
    fallbackTimer.fn();
    res = render();
    assert.equal(res.worldPinLayer.props.morphedPinId, null, '260ms 兜底到期后必须恢复原头像');

    // 卸载清理：收起后挂上的 260ms 定时器在 unmount 时必须被 clearTimeout
    res.overlay.props.dispatch({
      type: 'OPEN_SESSION_CARD', pinId: 'pin-retract-2', locked: true,
      anchor: { kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'scene-1', point: { x: 220, y: 220 } },
    });
    res = render();
    res.overlay.props.dispatch({ type: 'DISMISS' });
    res = render();
    const unmountEntries = [...activeTimers.entries()].filter(([, t]) => t.delay === 260);
    assert.equal(unmountEntries.length, 1);
    const unmountTimerId = unmountEntries[0][0];
    hookEnv.unmount();
    assert.equal(clearedIds.includes(unmountTimerId), true, '卸载时必须清理 retractCleanupTimerRef');
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = prevCaf;
    delete globalThis.__FAKE_REACT_RETRACT__;
  }
});

test('[业务] #130 P1 回归：DRAFT_COMMENT / DRAFT_STYLE 完整 Chat 发送后剥离 commentItemId/isUnsentDraft、隐藏删除按钮且二次追问不覆盖旧草稿', async () => {
  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { submitCompanionPromptAction } = await loadBundledModule('src/agents/use-companion-pill-interaction.jsx', { shimReactDom: true, jsx: 'automatic' });
  const store = createCompanionStreamStore();
  const findElement = (node, predicate) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const c of node) { const h = findElement(c, predicate); if (h) return h; } return null; }
    if (predicate(node)) return node;
    return node.props?.children !== undefined ? findElement(node.props.children, predicate) : null;
  };
  const vp = { left: 0, top: 0, width: 1280, height: 800 };

  // 1) DRAFT_COMMENT：发送成功后剥离 commentItemId / isUnsentDraft / draftId / draftText / freeCanvas，隐藏删除按钮
  let commentState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_SESSION_CARD', pinId: 'pin-comment-1', turnId: 'turn-1', locked: true, side: 'right',
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'scene-1', boardId: 'board-1',
      commentItemId: 'comment:ann-1', commentAnnotationId: 'ann-1', isUnsentDraft: true,
      draftId: 'ann-1', draftText: '改个按钮文案', worldPoint: { x: 100, y: 120 }, point: { x: 300, y: 260 },
    },
  });
  const commentDispatched = [];
  let commentCard = null;
  function CommentProbe(props) {
    const tree = CompanionEntrySurface(props);
    commentCard = findElement(tree, el => el?.props && typeof el.props.onSendFollowUp === 'function' && 'initialFollowUpText' in el.props);
    return tree;
  }
  const commentBeforeHtml = renderToStaticMarkup(React.createElement(CommentProbe, {
    state: commentState, dispatch: a => commentDispatched.push(a), sceneId: 'scene-1', viewportRect: vp,
    onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store,
  }));
  assert.match(commentBeforeHtml, /data-testid="companion-card-delete-draft"/);
  assert.equal(await commentCard.props.onSendFollowUp('改个按钮文案'), true);
  assert.equal(commentDispatched.length, 1);
  assert.equal('commentItemId' in commentDispatched[0].anchor, false);
  assert.equal('isUnsentDraft' in commentDispatched[0].anchor, false);
  assert.equal('draftId' in commentDispatched[0].anchor, false);
  assert.equal('draftText' in commentDispatched[0].anchor, false);
  assert.equal('freeCanvas' in commentDispatched[0].anchor, false);
  assert.equal(commentDispatched[0].pinId, 'pin-comment-1');
  assert.equal(commentDispatched[0].turnId, 'turn-1');
  assert.equal(commentDispatched[0].locked, true);
  assert.equal(commentDispatched[0].side, 'right');

  commentState = reduceCompanionEntry(commentState, commentDispatched[0]);
  const commentAfterHtml = renderToStaticMarkup(React.createElement(CommentProbe, {
    state: commentState, dispatch: () => {}, sceneId: 'scene-1', viewportRect: vp,
    onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store,
  }));
  assert.doesNotMatch(commentAfterHtml, /data-testid="companion-card-delete-draft"/);

  // 同卡二次追问不再误命中 commentItemId 旧草稿覆盖分支
  let updatedDraftCalls = 0;
  const dispatchedItemIds = [];
  const createdPrompts = [];
  await submitCompanionPromptAction({
    text: '再调整一下间距',
    anchor: commentState.anchor,
    review: { updateDraftAnnotationText: async () => { updatedDraftCalls += 1; } },
    changeSheet: {
      addPromptItem: async payload => {
        createdPrompts.push(payload);
        return { id: 'prompt-follow-2' };
      },
    },
    dispatchTargetItems: async payload => {
      dispatchedItemIds.push(...(payload.itemIds ?? []));
      return true;
    },
  });
  assert.equal(updatedDraftCalls, 0, '二次追问不得调用 updateDraftAnnotationText 覆盖旧草稿');
  assert.equal(dispatchedItemIds.includes('comment:ann-1'), false, '二次追问不得重复投递 comment:ann-1');

  // 2) DRAFT_STYLE：发送成功后剥离 isUnsentDraft（及草稿字段）、清空样式摘要并隐藏删除按钮
  let styleState = reduceCompanionEntry(createCompanionEntryState(), {
    type: 'OPEN_SESSION_CARD', pinId: 'pin-style-1', turnId: 'turn-s1', locked: true, side: 'left',
    styleSummary: '已改 1 项样式', styleDiffs: [{ label: '圆角', before: '8px', after: '16px' }], pendingStyleItemIds: ['style-1'],
    anchor: {
      kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: 'scene-1', boardId: 'board-1',
      isUnsentDraft: true, worldPoint: { x: 200, y: 180 }, point: { x: 420, y: 310 },
    },
  });
  const styleDispatched = [];
  let styleCard = null;
  function StyleProbe(props) {
    const tree = CompanionEntrySurface(props);
    styleCard = findElement(tree, el => el?.props && typeof el.props.onSendFollowUp === 'function' && 'initialFollowUpText' in el.props);
    return tree;
  }
  const styleBeforeHtml = renderToStaticMarkup(React.createElement(StyleProbe, {
    state: styleState, dispatch: a => styleDispatched.push(a), sceneId: 'scene-1', viewportRect: vp,
    onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store,
  }));
  assert.match(styleBeforeHtml, /data-testid="companion-card-delete-draft"/);
  assert.equal(await styleCard.props.onSendFollowUp('按新圆角继续优化'), true);
  assert.equal(styleDispatched.length, 1);
  assert.equal('isUnsentDraft' in styleDispatched[0].anchor, false);
  assert.equal('freeCanvas' in styleDispatched[0].anchor, false);
  assert.equal('commentItemId' in styleDispatched[0].anchor, false);
  assert.equal(styleDispatched[0].styleSummary, null);
  assert.deepEqual(styleDispatched[0].styleDiffs, []);
  assert.deepEqual(styleDispatched[0].pendingStyleItemIds, []);
  assert.equal(styleDispatched[0].pinId, 'pin-style-1');
  assert.equal(styleDispatched[0].turnId, 'turn-s1');
  assert.equal(styleDispatched[0].locked, true);
  assert.equal(styleDispatched[0].side, 'left');

  styleState = reduceCompanionEntry(styleState, styleDispatched[0]);
  const styleAfterHtml = renderToStaticMarkup(React.createElement(StyleProbe, {
    state: styleState, dispatch: () => {}, sceneId: 'scene-1', viewportRect: vp,
    onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store,
  }));
  assert.doesNotMatch(styleAfterHtml, /data-testid="companion-card-delete-draft"/);
});
