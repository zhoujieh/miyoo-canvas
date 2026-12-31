import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildAndStop, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  bindCompanionPointerTracker,
  createCompanionEntryState,
  isExpandedCompanionPhase,
  reduceCompanionEntry,
  shouldRecordCompanionPointerEvent,
} from '../../src/agents/companion-entry-model.mjs';
import { createCompanionWorkspaceUiState, reduceCompanionWorkspaceUi } from '../../src/agents/companion-workspace-model.mjs';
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
              export const startTransition = fn => fn();
              export default { startTransition, useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, useId };
            `,
            loader: 'js',
          }));
          plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx', namespace: 'jsx' }));
          plugin.onLoad({ filter: /.*/, namespace: 'jsx' }, () => ({ contents: 'export const Fragment = Symbol.for("react.fragment"); export const jsx = (type, props, key) => ({ type, props: props ?? {}, key }); export const jsxs = jsx;', loader: 'js' }));
          plugin.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'rdom', namespace: 'rdom' }));
          plugin.onLoad({ filter: /.*/, namespace: 'rdom' }, () => ({ contents: 'export const createPortal = n => n; export const flushSync = fn => fn();', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/review\/world-avatar-pins$/ }, () => ({ path: 'wap', namespace: 'wap' }));
          plugin.onLoad({ filter: /.*/, namespace: 'wap' }, () => ({ contents: 'export const WorldAvatarPinLayer = props => ({ type: "WorldAvatarPinLayer", props }); export const clearDoneStyleRulesOnBridges = () => {}; export const undoPendingStyleItems = async () => ({ ok: true });', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\/companion-entry(?:-portal)?$/ }, () => ({ path: 'ce', namespace: 'ce' }));
          plugin.onLoad({ filter: /.*/, namespace: 'ce' }, () => ({ contents: 'export const CompanionEntryPortal = props => ({ type: "CompanionEntryPortal", props }); export const preloadCompanionEntryPortal = () => Promise.resolve(); export const preloadCompanionSessionCard = () => Promise.resolve();', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\/companion-(?:entry-views|session-card-loader(?:\.mjs)?)$/ }, () => ({ path: 'cev', namespace: 'cev' }));
          plugin.onLoad({ filter: /.*/, namespace: 'cev' }, () => ({ contents: 'export const isCompanionSessionCardLoaded = () => false; export const preloadCompanionSessionCard = () => Promise.resolve();', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/board\/board-bridge$/ }, () => ({ path: 'bb', namespace: 'bb' }));
          plugin.onLoad({ filter: /.*/, namespace: 'bb' }, () => ({ contents: 'export const subscribeAllBridgeInspections = () => () => {};', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/review\/canvas-review$/ }, () => ({ path: 'cr', namespace: 'cr' }));
          plugin.onLoad({ filter: /.*/, namespace: 'cr' }, () => ({ contents: 'export const waitForFrame = async () => null;', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/review\/anchor-crop-uploader\.mjs$/ }, () => ({ path: 'acu', namespace: 'acu' }));
          plugin.onLoad({ filter: /.*/, namespace: 'acu' }, () => ({ contents: 'export const uploadAnchorCrop = async () => null;', loader: 'js' }));
          plugin.onResolve({ filter: /^\.\.\/ui(?:\/|$)/ }, () => ({ path: 'ui', namespace: 'ui' }));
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
              export const Card = ({ children }) => children;
              export const Popover = ({ children }) => children;
              export const Text = ({ children }) => children;
              export const TextInput = props => ({ type: 'input', props });
              export const OverlayPortal = ({ children }) => children;
              export const SelectableRow = ({ children }) => children;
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

    // 收起头像钉：不再依赖 retractingPinId / 260ms 兜底定时器与伪替身交接，立刻释放 morphedPinId 由真实头像平滑显现
    res.overlay.props.dispatch({ type: 'DISMISS' });
    res = render();
    assert.equal(res.worldPinLayer.props.expandedPinId, null);
    assert.equal(res.worldPinLayer.props.morphedPinId, null, '收起后立刻交还真实头像显示，零空帧/零兜底定时器残留');
    assert.equal([...activeTimers.values()].filter(t => t.delay === 260).length, 0);
    hookEnv.unmount();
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
  assert.doesNotMatch(commentBeforeHtml, /data-testid="companion-card-delete-draft"/);
  assert.equal(typeof commentCard.props.onDeleteDraft, 'function');
  assert.equal(await commentCard.props.onSendFollowUp('改个按钮文案'), true);
  assert.equal(commentDispatched.length, 1);
  assert.equal(commentDispatched[0].type, 'SUBMIT_SUCCESS', '无待拍板提问时发送成功应主动收起面板');
  const closedCommentState = reduceCompanionEntry(commentState, commentDispatched[0]);
  assert.equal(closedCommentState.phase, 'hidden');

  // 存在待拍板 ask-user 时保持打开并剥离草稿字段、隐藏删除按钮且二次追问不覆盖旧草稿
  const askStore = createCompanionStreamStore();
  askStore.applyAskUserEvent({
    type: 'created',
    ask: { askId: 'ask-keep-1', sceneId: 'scene-1', turnId: 'turn-1', question: '请选择方案', options: [{ id: 'a', label: 'A' }] },
  });
  const commentAskDispatched = [];
  let commentAskCard = null;
  function CommentAskProbe(props) {
    const tree = CompanionEntrySurface(props);
    commentAskCard = findElement(tree, el => el?.props && typeof el.props.onSendFollowUp === 'function' && 'initialFollowUpText' in el.props);
    return tree;
  }
  renderToStaticMarkup(React.createElement(CommentAskProbe, {
    state: commentState, dispatch: a => commentAskDispatched.push(a), sceneId: 'scene-1', viewportRect: vp,
    onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store: askStore,
  }));
  assert.equal(await commentAskCard.props.onSendFollowUp('改个按钮文案'), true);
  assert.equal(commentAskDispatched.length, 1);
  assert.equal(commentAskDispatched[0].type, 'OPEN_SESSION_CARD');
  assert.equal('commentItemId' in commentAskDispatched[0].anchor, false);
  assert.equal('isUnsentDraft' in commentAskDispatched[0].anchor, false);
  assert.equal('draftId' in commentAskDispatched[0].anchor, false);
  assert.equal('draftText' in commentAskDispatched[0].anchor, false);
  assert.equal('freeCanvas' in commentAskDispatched[0].anchor, false);
  assert.equal(commentAskDispatched[0].pinId, 'pin-comment-1');
  assert.equal(commentAskDispatched[0].turnId, 'turn-1');
  assert.equal(commentAskDispatched[0].locked, true);
  assert.equal(commentAskDispatched[0].side, 'right');

  commentState = reduceCompanionEntry(commentState, commentAskDispatched[0]);
  commentCard = null;
  const commentAfterHtml = renderToStaticMarkup(React.createElement(CommentProbe, {
    state: commentState, dispatch: () => {}, sceneId: 'scene-1', viewportRect: vp,
    onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store: askStore,
  }));
  assert.doesNotMatch(commentAfterHtml, /data-testid="companion-card-delete-draft"/);
  assert.equal(commentCard.props.onDeleteDraft, null);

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
  assert.doesNotMatch(styleBeforeHtml, /data-testid="companion-card-delete-draft"/);
  assert.equal(typeof styleCard.props.onDeleteDraft, 'function');
  assert.equal(await styleCard.props.onSendFollowUp('按新圆角继续优化'), true);
  assert.equal(styleDispatched.length, 1);
  assert.equal(styleDispatched[0].type, 'SUBMIT_SUCCESS', '无待拍板提问时发送成功应主动收起面板');

  const styleAskStore = createCompanionStreamStore();
  styleAskStore.applyAskUserEvent({
    type: 'created',
    ask: { askId: 'ask-style-1', sceneId: 'scene-1', turnId: 'turn-s1', question: '确认圆角？', options: [{ id: 'a', label: '16px' }] },
  });
  const styleAskDispatched = [];
  let styleAskCard = null;
  function StyleAskProbe(props) {
    const tree = CompanionEntrySurface(props);
    styleAskCard = findElement(tree, el => el?.props && typeof el.props.onSendFollowUp === 'function' && 'initialFollowUpText' in el.props);
    return tree;
  }
  renderToStaticMarkup(React.createElement(StyleAskProbe, {
    state: styleState, dispatch: a => styleAskDispatched.push(a), sceneId: 'scene-1', viewportRect: vp,
    onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store: styleAskStore,
  }));
  assert.equal(await styleAskCard.props.onSendFollowUp('按新圆角继续优化'), true);
  assert.equal(styleAskDispatched.length, 1);
  assert.equal(styleAskDispatched[0].type, 'OPEN_SESSION_CARD');
  assert.equal('isUnsentDraft' in styleAskDispatched[0].anchor, false);
  assert.equal('freeCanvas' in styleAskDispatched[0].anchor, false);
  assert.equal('commentItemId' in styleAskDispatched[0].anchor, false);
  assert.equal(styleAskDispatched[0].styleSummary, null);
  assert.deepEqual(styleAskDispatched[0].styleDiffs, []);
  assert.deepEqual(styleAskDispatched[0].pendingStyleItemIds, []);
  assert.equal(styleAskDispatched[0].pinId, 'pin-style-1');
  assert.equal(styleAskDispatched[0].turnId, 'turn-s1');
  assert.equal(styleAskDispatched[0].locked, true);
  assert.equal(styleAskDispatched[0].side, 'left');

  styleState = reduceCompanionEntry(styleState, styleAskDispatched[0]);
  styleCard = null;
  const styleAfterHtml = renderToStaticMarkup(React.createElement(StyleProbe, {
    state: styleState, dispatch: () => {}, sceneId: 'scene-1', viewportRect: vp,
    onSendFollowUp: async () => true, onDeleteDraftPin: async () => true, store: styleAskStore,
  }));
  assert.doesNotMatch(styleAfterHtml, /data-testid="companion-card-delete-draft"/);
  assert.equal(styleCard.props.onDeleteDraft, null);
});

test('[业务] 随行入口跨画板零残影、离屏全场景跟手避障与滚轮光标追踪契约', async () => {
  const {
    ANCHOR_GAP_PX,
    COMPANION_PILL_SIZE,
    COMPANION_STATES,
    bindCompanionPointerTracker,
    computeCompanionPlacement,
    doesCompanionGlideCrossObstacle,
    shouldReplayCompanionEntry,
  } = await import('../../src/agents/companion-entry-model.mjs');

  // 1) 窄画板（68px 宽，左右落点距离 136px ≤ 220px）从左点到右或斜切画板拐角：必须判定穿越障碍并重播（原位消失 + 新位弹入，绝不横穿画板）
  const narrowBoard = { left: 890, top: 654, width: 68, height: 150, kind: 'active-board', boardId: 'b-narrow' };
  const leftDock = { visible: true, targetKey: 'board:b-narrow', stage: 'pill', x: 834, y: 708, pillX: 834, pillY: 708, side: 'left' };
  const rightDock = { visible: true, targetKey: 'board:b-narrow', stage: 'pill', x: 970, y: 742, pillX: 970, pillY: 742, side: 'right' };
  const sameSideDock = { visible: true, targetKey: 'board:b-narrow', stage: 'pill', x: 834, y: 760, pillX: 834, pillY: 760, side: 'left' };
  const cornerCutDock = { visible: true, targetKey: 'board:b-narrow', stage: 'pill', x: 902, y: 816, pillX: 902, pillY: 816, side: 'bottom' };

  assert.equal(doesCompanionGlideCrossObstacle({ prev: leftDock, next: rightDock, hostRect: narrowBoard }), true);
  assert.equal(shouldReplayCompanionEntry({ prev: leftDock, next: rightDock, hostRect: narrowBoard }), true);
  assert.equal(doesCompanionGlideCrossObstacle({ prev: leftDock, next: cornerCutDock, hostRect: narrowBoard }), true);
  assert.equal(shouldReplayCompanionEntry({ prev: leftDock, next: cornerCutDock, hostRect: narrowBoard }), true);
  assert.equal(doesCompanionGlideCrossObstacle({ prev: leftDock, next: sameSideDock, hostRect: narrowBoard }), false);
  assert.equal(shouldReplayCompanionEntry({ prev: leftDock, next: sameSideDock, hostRect: narrowBoard }), false);

  // 2) 展开态胶囊因点击同画板另一位置切回 pill（基点位移 > 4px）→ 必须重播实例（原位直消 + 新位弹球）；Escape 原地回缩（基点不变）→ false
  const leftExpanded = { visible: true, targetKey: 'board:b-narrow', stage: 'composer', x: 834, y: 708, pillX: 834, pillY: 708, side: 'left' };
  assert.equal(shouldReplayCompanionEntry({ prev: leftExpanded, next: rightDock, hostRect: narrowBoard }), true);
  assert.equal(shouldReplayCompanionEntry({ prev: leftExpanded, next: leftDock, hostRect: narrowBoard }), false);

  // 3) 选中画板/元素滚出视口外：空白区直接贴鼠标 12px；光标压在视口内邻近画板上时贴邻板最近零重叠外缘，绝不撞顶边 top:12px
  const viewport = { left: 0, top: 0, width: 1744, height: 1040 };
  const leftPanelRect = { left: 16, top: 56, width: 240, height: 920 };
  const toolbarRect = { left: 1688, top: 120, width: 40, height: 420 };
  const bottomBarRect = { left: 0, top: 996, width: 1744, height: 44 };
  const offscreenBoard = { left: 793, top: -480, width: 69, height: 150, kind: 'active-board', boardId: 'b-off' };
  const visibleNeighbor = { left: 986, top: 231, width: 68, height: 150, kind: 'neighbor-board', boardId: 'b-vis-1' };
  const tightRightNeighbor = { left: 1082, top: 231, width: 69, height: 150, kind: 'neighbor-board', boardId: 'b-vis-2' };

  const openCanvasFollow = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-off', rect: offscreenBoard },
    viewport, phase: COMPANION_STATES.PILL, obstacles: [offscreenBoard, visibleNeighbor, tightRightNeighbor],
    lastPointerPoint: { x: 1350, y: 520 }, leftPanelRect, toolbarRect, bottomBarRect,
  });
  assert.equal(openCanvasFollow.overlapArea, 0);
  assert.ok(Math.hypot((openCanvasFollow.x + COMPANION_PILL_SIZE / 2) - 1350, (openCanvasFollow.y + COMPANION_PILL_SIZE / 2) - 520) <= 64);

  const overNeighborFollow = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-off', rect: offscreenBoard },
    viewport, phase: COMPANION_STATES.PILL, obstacles: [offscreenBoard, visibleNeighbor, tightRightNeighbor],
    lastPointerPoint: { x: 1020, y: 306 }, leftPanelRect, toolbarRect, bottomBarRect,
  });
  assert.equal(overNeighborFollow.side, 'left');
  assert.equal(overNeighborFollow.x, visibleNeighbor.left - ANCHOR_GAP_PX - COMPANION_PILL_SIZE);
  assert.equal(overNeighborFollow.y, 306 - COMPANION_PILL_SIZE / 2);
  assert.equal(overNeighborFollow.overlapArea, 0);

  const offscreenElementFollow = computeCompanionPlacement({
    anchor: { kind: COMPANION_ANCHOR_KINDS.ELEMENT, boardId: 'b-off', rect: null, boardRect: offscreenBoard, elementOutOfView: true },
    viewport, phase: COMPANION_STATES.PILL, obstacles: [offscreenBoard],
    lastPointerPoint: { x: 860, y: 440 }, leftPanelRect, toolbarRect, bottomBarRect,
  });
  assert.equal(offscreenElementFollow.overlapArea, 0);
  assert.ok(Math.hypot((offscreenElementFollow.x + COMPANION_PILL_SIZE / 2) - 860, (offscreenElementFollow.y + COMPANION_PILL_SIZE / 2) - 440) <= 64);

  // 4) bindCompanionPointerTracker：wheel 事件实时更新 getLatestCursor 但不直接误触发 click 提交
  const listeners = new Map();
  const fakeWin = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const committed = [];
  const tracker = bindCompanionPointerTracker({ win: fakeWin, doc: {}, onCommitPoint: pt => committed.push(pt) });
  listeners.get('wheel')?.({ clientX: 1349.6, clientY: 520.2 });
  assert.deepEqual(tracker.getLatestCursor(), { x: 1350, y: 520 });
  assert.equal(committed.length, 0);
  tracker();
});

test('[业务] 单调实例计数防残影复活、Escape 卸载失焦防护与内桥 CANVAS_POINTER 透传', async () => {
  const { BRIDGE_CHANNEL, BRIDGE_HOST_TYPES, BRIDGE_PAGE_TYPES } = await import('@miyoo/schema/bridge-messages');
  const { connect } = await import('../../src/board/board-bridge-connect.mjs');
  const { useCapsuleBlurDismiss, useCompanionEntryNonce } = await loadBundledModule('src/agents/use-companion-pill-interaction.jsx', {
    shimReactDom: true, jsx: 'automatic',
  });

  // 1) board-bridge-connect 透传合法的 CANVAS_POINTER（down / click）并过滤非法坐标
  const prevWin = globalThis.window;
  const msgListeners = new Set();
  globalThis.window = {
    addEventListener(t, fn) { if (t === 'message') msgListeners.add(fn); },
    removeEventListener(t, fn) { if (t === 'message') msgListeners.delete(fn); },
  };
  try {
    let sentInit = null;
    const iframeListeners = new Map();
    const contentWin = { postMessage(payload) { if (payload?.type === BRIDGE_HOST_TYPES.INIT) sentInit = payload; } };
    const fakeIframe = {
      contentWindow: contentWin, dataset: {},
      closest: () => null,
      addEventListener(t, fn) { iframeListeners.set(t, fn); },
      removeEventListener(t) { iframeListeners.delete(t); },
    };
    const frame = connect(fakeIframe, { url: 'http://sub.localhost:47632/', bridgeOrigin: 'http://sub.localhost:47632' }, 'b-1', () => {}, () => {});
    iframeListeners.get('load')?.();
    for (const fn of msgListeners) {
      fn({ source: contentWin, origin: 'http://sub.localhost:47632', data: { channel: BRIDGE_CHANNEL, type: BRIDGE_PAGE_TYPES.HELLO, sandboxed: false, containerBound: null } });
    }
    assert.ok(sentInit?.token);
    const received = [];
    frame.subscribeInspection(ev => received.push(ev));
    for (const fn of msgListeners) {
      fn({ source: contentWin, origin: 'http://sub.localhost:47632', data: { channel: BRIDGE_CHANNEL, frameId: sentInit.frameId, token: sentInit.token, type: BRIDGE_PAGE_TYPES.CANVAS_POINTER, x: 812.4, y: 459.8, phase: 'down' } });
      fn({ source: contentWin, origin: 'http://sub.localhost:47632', data: { channel: BRIDGE_CHANNEL, frameId: sentInit.frameId, token: sentInit.token, type: BRIDGE_PAGE_TYPES.CANVAS_POINTER, x: 812.4, y: 459.8, phase: 'click' } });
      fn({ source: contentWin, origin: 'http://sub.localhost:47632', data: { channel: BRIDGE_CHANNEL, frameId: sentInit.frameId, token: sentInit.token, type: BRIDGE_PAGE_TYPES.CANVAS_POINTER, x: NaN, y: 100, phase: 'click' } });
    }
    assert.deepEqual(received, [
      { type: BRIDGE_PAGE_TYPES.CANVAS_POINTER, x: 812, y: 460, phase: 'down' },
      { type: BRIDGE_PAGE_TYPES.CANVAS_POINTER, x: 812, y: 460, phase: 'click' },
    ]);
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  }

  // 2) useCompanionEntryNonce：visible: true -> false -> true 必单调递增，杜绝 AnimatePresence 复活退场中的 368px 胶囊
  const nonceSamples = [];
  function NonceProbe(props) {
    nonceSamples.push(useCompanionEntryNonce(props));
    return null;
  }
  const hostRect = { left: 500, top: 140, width: 390, height: 600 };
  let capturedBlurHandler = null;
  const dismissCalls = [];
  const dismissRef = { current: opts => dismissCalls.push(opts) };
  function BlurProbe({ active }) {
    const { handleCapsuleInputFocusChange } = useCapsuleBlurDismiss({
      isComposerActive: active,
      setCapsuleInputFocused: () => {},
      portalRef: { current: null },
      submenuOpenRef: { current: false },
      anySubmenuOpen: false,
      submitting: false,
      composing: false,
      voiceActive: false,
      dismissRef,
    });
    capturedBlurHandler = handleCapsuleInputFocusChange;
    return null;
  }

  // Escape 已把 phase 切回 PILL（isComposerActive=false）时，卸载触发的 blur 绝不二次派发 hideCompletely:true
  renderToStaticMarkup(React.createElement(BlurProbe, { active: false }));
  capturedBlurHandler(false, { relatedTarget: null });
  assert.equal(dismissCalls.length, 0);

  // 处于 COMPOSER 激活态时外部失焦立即派发 { hideCompletely: true, fromOutside: true }
  renderToStaticMarkup(React.createElement(BlurProbe, { active: true }));
  capturedBlurHandler(false, { relatedTarget: null });
  assert.deepEqual(dismissCalls, [{ hideCompletely: true, fromOutside: true }]);

  const hookRefs = [];
  let refCursor = 0;
  const nonceBuilt = await buildAndStop({
    absWorkingDir: canvasRoot, entryPoints: ['src/agents/use-companion-pill-interaction.jsx'], bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    plugins: [{
      name: 'fake-react-nonce',
      setup(plugin) {
        plugin.onResolve({ filter: /\.css$/ }, a => ({ path: a.path, namespace: 'ignore-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'frn', namespace: 'frn' }));
        plugin.onLoad({ filter: /.*/, namespace: 'frn' }, () => ({
          contents: `
            const R = () => globalThis.__NONCE_REFS__;
            export const useRef = init => R().useRef(init);
            export const useState = init => [typeof init === 'function' ? init() : init, () => {}];
            export const useEffect = () => {};
            export const useLayoutEffect = () => {};
            export const useCallback = fn => fn;
            export const useMemo = fn => fn();
            export const useSyncExternalStore = (_s, g) => g();
            export const useId = () => 'id';
            export const memo = c => c;
            export default { useRef, useState, useEffect, useLayoutEffect, useCallback, useMemo, useSyncExternalStore, useId, memo };
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsxn', namespace: 'jsxn' }));
        plugin.onLoad({ filter: /.*/, namespace: 'jsxn' }, () => ({ contents: 'export const Fragment = Symbol.for("react.fragment"); export const jsx = (t, p) => ({ type: t, props: p ?? {} }); export const jsxs = jsx;', loader: 'js' }));
        plugin.onResolve({ filter: /^\.\.\/review\// }, () => ({ path: 'revn', namespace: 'revn' }));
        plugin.onLoad({ filter: /.*/, namespace: 'revn' }, () => ({
          contents: 'export const PIN_SIZE = 34; export const PIN_LIFECYCLES = { DRAFT: "draft" }; export const derivePinVisualState = () => ({ mode: "avatar" }); export const resolveAuthorIdentity = () => ({}); export const ReviewAvatar = () => null; export const undoPendingStyleItems = async () => ({ ok: true });',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^\.\.\/ui\// }, () => ({ path: 'uin', namespace: 'uin' }));
        plugin.onLoad({ filter: /.*/, namespace: 'uin' }, () => ({
          contents: 'export const motion = { button: "button" }; export const useMotionValue = () => ({}); export const AVATAR_LOOK_RADIUS_PX = 3; export const MiyooAvatar = () => null; export const computeAvatarLookOffset = () => ({ x: 0, y: 0 }); export const resolveTabIcon = () => null; export const Glyph = () => null;',
          loader: 'js',
        }));
      },
    }],
  });
  globalThis.__NONCE_REFS__ = {
    useRef(init) {
      const idx = refCursor++;
      if (!(idx in hookRefs)) hookRefs[idx] = { current: init };
      return hookRefs[idx];
    },
  };
  try {
    const mod = await import(`data:text/javascript;base64,${Buffer.from(nonceBuilt.outputFiles[0].text).toString('base64')}`);
    const runNonce = props => { refCursor = 0; return mod.useCompanionEntryNonce(props); };
    assert.equal(runNonce({ isVisible: true, anchorTargetKey: 'board:b1', stageName: 'pill', anchorX: 444, roundedY: 300, pillX: 444, pillY: 300, side: 'left', hostRect }), 0);
    assert.equal(runNonce({ isVisible: true, anchorTargetKey: 'board:b1', stageName: 'composer', anchorX: 444, roundedY: 300, pillX: 444, pillY: 300, side: 'left', hostRect }), 0, '原地展开不递增');
    assert.equal(runNonce({ isVisible: true, anchorTargetKey: 'board:b1', stageName: 'pill', anchorX: 444, roundedY: 300, pillX: 444, pillY: 300, side: 'left', hostRect }), 0, 'Escape 原地回缩不递增');
    assert.equal(runNonce({ isVisible: false, anchorTargetKey: '', stageName: 'hidden', anchorX: 0, roundedY: 0, pillX: 0, pillY: 0, side: null, hostRect: null }), 1, '外部点击直消必递增杜绝复活旧胶囊');
    assert.equal(runNonce({ isVisible: true, anchorTargetKey: 'board:b1', stageName: 'pill', anchorX: 902, roundedY: 300, pillX: 902, pillY: 300, side: 'right', hostRect }), 1, '重新落位复用新 nonce');
    assert.equal(runNonce({ isVisible: true, anchorTargetKey: 'board:b1', stageName: 'pill', anchorX: 444, roundedY: 300, pillX: 444, pillY: 300, side: 'left', hostRect }), 2, '跨过画板对侧点击必递增');
  } finally {
    delete globalThis.__NONCE_REFS__;
  }
});

test('[回归] shouldRecordCompanionPointerEvent 排除设置面板/弹层且 bindCompanionPointerTracker 严禁捕获期监听 click', () => {
  const makeTarget = matched => ({
    closest(selector) {
      return selector.split(',').map(s => s.trim()).includes(matched) ? {} : null;
    },
  });
  for (const selector of [
    '.global-settings-overlay',
    '.global-settings-panel',
    '[data-testid="global-settings-drawer"]',
    '[data-testid="global-settings-panel"]',
    '[role="dialog"]',
    'dialog',
    '[popover]',
  ]) {
    for (const type of ['click', 'pointerdown']) {
      assert.equal(
        shouldRecordCompanionPointerEvent({ type, clientX: 120, clientY: 240, target: makeTarget(selector) }),
        false,
        `${type} inside ${selector} must be ignored`,
      );
    }
  }

  assert.equal(
    shouldRecordCompanionPointerEvent({ type: 'click', clientX: 120, clientY: 240, target: makeTarget('.canvas-plane') }),
    true,
  );

  const added = [];
  const removed = [];
  const fakeWin = {
    addEventListener(type, fn, opts) { added.push({ type, fn, opts }); },
    removeEventListener(type, fn, opts) { removed.push({ type, fn, opts }); },
  };
  const dispose = bindCompanionPointerTracker({ win: fakeWin, doc: null, onCommitPoint: () => {} });
  const clickAdd = added.find(item => item.type === 'click');
  assert.ok(clickAdd, 'click listener must be registered');
  assert.equal(clickAdd.opts?.capture, false, 'click listener must use bubble phase (capture: false)');
  dispose();
  const clickRemove = removed.find(item => item.type === 'click');
  assert.ok(clickRemove, 'click listener must be removed on dispose');
  assert.equal(clickRemove.opts?.capture, false, 'click listener removal must match capture: false');
});

test('[回归] 清空选中后再选画板：pendingPointer 同步合批提交、点空白不污染坐标、同 coords 去重', async () => {
  // 1) SET_POINTER_POINT 相同坐标返回原引用，避免重复渲染
  const s0 = createCompanionWorkspaceUiState();
  const s1 = reduceCompanionWorkspaceUi(s0, { type: 'SET_POINTER_POINT', point: { x: 200, y: 300 } });
  const s2 = reduceCompanionWorkspaceUi(s1, { type: 'SET_POINTER_POINT', point: { x: 200, y: 300 } });
  assert.strictEqual(s2, s1, '相同坐标 SET_POINTER_POINT 不应产生新 state 对象');
  assert.strictEqual(reduceCompanionWorkspaceUi(s0, { type: 'SET_POINTER_POINT', point: null }), s0);

  // 2) 模拟真实 pointerdown(capture) -> syncAnchor -> click(bubble) 完整序列
  const listeners = new Map();
  const fakeWin = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  let entryState = createCompanionEntryState();
  let uiState = createCompanionWorkspaceUiState();
  let pendingPointer = null;
  let uiCommitCount = 0;

  const dispatchUi = action => {
    const next = reduceCompanionWorkspaceUi(uiState, action);
    if (next !== uiState) uiCommitCount += 1;
    uiState = next;
  };
  const syncAnchor = anchor => {
    if (!anchor) {
      pendingPointer = null;
    } else if (pendingPointer && !isExpandedCompanionPhase(entryState.phase)) {
      dispatchUi({ type: 'SET_POINTER_POINT', point: pendingPointer });
    }
    entryState = reduceCompanionEntry(entryState, { type: 'SET_ANCHOR', anchor, forceClear: !anchor });
  };
  const dispose = bindCompanionPointerTracker({
    win: fakeWin,
    doc: null,
    getState: () => entryState,
    onCommitPoint: (pt, meta) => {
      if (meta?.eventType === 'pointerdown') {
        pendingPointer = pt;
        return;
      }
      if (meta?.eventType === 'click' && !isExpandedCompanionPhase(entryState.phase) && entryState.anchor) {
        pendingPointer = pt;
        dispatchUi({ type: 'SET_POINTER_POINT', point: pt });
      }
    },
  });

  const makeEvent = (type, x, y) => ({ type, clientX: x, clientY: y, button: 0, target: { closest: () => null } });
  const boardA = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'board-a', rect: { left: 100, top: 100, width: 320, height: 480 } };
  const boardB = { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'board-b', rect: { left: 460, top: 100, width: 320, height: 480 } };

  // 步骤 1：选画板 A（P1）→ 首帧即落位 P1，冒泡 click 同坐标去重无额外提交
  listeners.get('pointerdown')(makeEvent('pointerdown', 180, 220));
  assert.equal(uiState.lastPointerPoint, null, 'pointerdown 阶段不触发 UI state 更新');
  syncAnchor(boardA);
  assert.equal(entryState.phase, COMPANION_STATES.PILL);
  assert.deepEqual(uiState.lastPointerPoint, { x: 180, y: 220 });
  const commitsAfterA = uiCommitCount;
  listeners.get('click')(makeEvent('click', 180, 220));
  assert.equal(uiCommitCount, commitsAfterA, '同坐标冒泡 click 不应重复触发重渲染');

  // 步骤 2：点空白（P2）→ pointerdown 不移球、隐藏时不用 P2 覆盖有效位置、冒泡 click 不写 P2
  listeners.get('pointerdown')(makeEvent('pointerdown', 50, 50));
  assert.deepEqual(uiState.lastPointerPoint, { x: 180, y: 220 }, '点空白 pointerdown 阶段球不能跳往 P2');
  syncAnchor(null);
  assert.equal(entryState.phase, COMPANION_STATES.HIDDEN);
  assert.equal(pendingPointer, null);
  assert.deepEqual(uiState.lastPointerPoint, { x: 180, y: 220 }, '隐藏时不应用空白坐标 P2 覆盖 lastPointerPoint');
  listeners.get('click')(makeEvent('click', 50, 50));
  assert.deepEqual(uiState.lastPointerPoint, { x: 180, y: 220 }, '隐藏后冒泡 click 不应写入空白坐标 P2');

  // 步骤 3：再选画板 A（P3）→ 首帧即落位 P3（绝无 P2/P1 残留帧）
  listeners.get('pointerdown')(makeEvent('pointerdown', 310, 380));
  syncAnchor(boardA);
  assert.equal(entryState.phase, COMPANION_STATES.PILL);
  assert.deepEqual(uiState.lastPointerPoint, { x: 310, y: 380 }, '重新选中首帧必须直接落在 P3');
  listeners.get('click')(makeEvent('click', 310, 380));

  // 步骤 4：已显示态切到同距内另一目标画板 B（P4）→ 同步落在 P4 且保持可见态
  listeners.get('pointerdown')(makeEvent('pointerdown', 470, 380));
  syncAnchor(boardB);
  assert.equal(entryState.phase, COMPANION_STATES.PILL);
  assert.deepEqual(uiState.lastPointerPoint, { x: 470, y: 380 });
  dispose();
});

