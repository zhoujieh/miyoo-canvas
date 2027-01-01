// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIDGE_COMMANDS, BRIDGE_INSPECTION_EVENTS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  EMPTY_REVIEW_ITEMS,
  attachFrameCommentListeners,
  buildAnnotationSubmitBody,
  buildBoardAnnotationAnchor,
  buildDraftVoiceSessionInput,
  buildEditDraft,
  buildNormalizedAuthorProfile,
  buildReplyVoiceSessionInput,
  buildRestoreAnchorPayload,
  buildResumedDraft,
  deriveCanvasAnnotationsView,
  dispatchReviewCommentDirect,
  isAnnotationDrifted,
  isFrameCommentTargetValid,
  locateAnnotationTarget,
  mergeAnchoredPins,
  newAnnotationId,
  nowIsoTimestamp,
  repliesOf,
  resolveAnnotationTrustDomain,
  resolveDirectReplyArgs,
} from '../../src/review/canvas-review-helpers.mjs';

test('[业务] 基础工具：EMPTY_REVIEW_ITEMS、ID/时间生成、repliesOf 与作者资料归一化', () => {
  assert.ok(Object.isFrozen(EMPTY_REVIEW_ITEMS));
  assert.equal(EMPTY_REVIEW_ITEMS.length, 0);
  assert.match(newAnnotationId(), /^a-[0-9a-f-]+$/i);
  assert.ok(!Number.isNaN(Date.parse(nowIsoTimestamp())));

  assert.equal(repliesOf(null), EMPTY_REVIEW_ITEMS);
  assert.equal(repliesOf({ 'x-replies': 'not-array' }), EMPTY_REVIEW_ITEMS);
  const filtered = repliesOf({
    'x-replies': [
      { id: 'r1', text: '有效回复' },
      { id: 'r2', text: 123 },
      { id: null, text: '无效' },
      null,
    ],
  });
  assert.deepEqual(filtered, [{ id: 'r1', text: '有效回复' }]);

  const defaultAvatar = { kind: 'preset', id: 'miyoo-1' };
  const p1 = buildNormalizedAuthorProfile({
    name: '  Alice  ',
    avatar: null,
    defaultAuthorName: '我',
    defaultAuthorAvatar: defaultAvatar,
  });
  assert.deepEqual(p1.normalized, { version: 1, name: 'Alice', avatar: defaultAvatar });
  assert.equal('rawName' in p1.state, false);

  const customAvatar = { kind: 'preset', id: 'miyoo-2' };
  const p2 = buildNormalizedAuthorProfile({
    name: '   ',
    avatar: customAvatar,
    defaultAuthorName: '游客',
    defaultAuthorAvatar: defaultAvatar,
    rawName: '   ',
  });
  assert.equal(p2.normalized.name, '游客');
  assert.deepEqual(p2.state, { version: 1, name: '游客', avatar: customAvatar, rawName: '   ' });
});

test('[业务] 信任域、锚点构造与提交载荷：覆盖新增/缓存裁剪/编辑回复/更新与语音会话输入', () => {
  assert.equal(resolveAnnotationTrustDomain('public-review', { id: 'a1' }), 'public');
  assert.equal(resolveAnnotationTrustDomain('local', { id: 'a1', 'x-trust-domain': 'public' }), 'public');
  assert.equal(resolveAnnotationTrustDomain('local', { id: 'a1', 'x-anchor': { 'x-trust-domain': 'public' } }), 'public');
  assert.equal(resolveAnnotationTrustDomain('local', { id: 'a1' }), 'local');

  const restoreWithTrust = buildRestoreAnchorPayload(
    { id: 'a1', 'x-anchor': { route: '/home' }, 'x-trust-domain': 'public' },
    'public',
    'req-1',
  );
  assert.deepEqual(restoreWithTrust, {
    anchor: { route: '/home' },
    note: { id: 'a1', anchor: { route: '/home' }, 'x-trust-domain': 'public' },
    request: 'req-1',
    trustDomain: 'public',
  });
  const restoreLocal = buildRestoreAnchorPayload({ id: 'a2', 'x-anchor': { route: '/b' } }, 'local', 'req-2');
  assert.equal('x-trust-domain' in restoreLocal.note, false);

  const anchorWithState = buildBoardAnnotationAnchor({
    board: { id: 'b1', title: '首页' },
    state: { viewport: { w: 390, h: 844 }, scrollY: -10, route: '/home' },
    point: { x: 0.5, y: 0.25 },
    domAnchor: { selector: '#btn' },
    getContentSize: () => ({ w: 375, h: 812 }),
  });
  assert.deepEqual(anchorWithState, {
    scene: 'b1',
    point: { x: 0.5, y: 0.25 },
    device: { w: 390, h: 844 },
    scrollY: 0,
    sceneTitle: '首页',
    route: '/home',
    'x-anchor': { selector: '#btn' },
  });

  const anchorFallback = buildBoardAnnotationAnchor({
    board: { id: 'b2', title: '详情' },
    state: null,
    point: { x: 0.1, y: 0.2 },
    domAnchor: null,
    getContentSize: () => ({ w: 375, h: 812 }),
  });
  assert.deepEqual(anchorFallback.device, { w: 375, h: 812 });
  assert.equal('route' in anchorFallback, false);
  assert.equal('x-anchor' in anchorFallback, false);

  const addBody = buildAnnotationSubmitBody({
    adding: true,
    id: 'a1',
    anchor: { scene: 'b1', 'x-anchor': { anchorId: 'anc-1' } },
    cachedCrop: 'crop://1',
    text: '调整边距',
    author: '我',
    avatarExtension: { kind: 'preset', id: 'miyoo-1' },
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(addBody.op, 'add');
  assert.equal(/** @type {Record<string, unknown>} */ (addBody.item?.['x-anchor'])?.cropRef, 'crop://1');

  const addNoCrop = buildAnnotationSubmitBody({
    adding: true,
    id: 'a2',
    anchor: null,
    cachedCrop: null,
    text: '无锚点',
    author: '我',
    avatarExtension: null,
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(addNoCrop.op, 'add');
  assert.deepEqual(
    buildAnnotationSubmitBody({ adding: false, id: 'a1', replyId: 'r1', text: '改回复', author: '我', avatarExtension: null, createdAt: '' }),
    { op: 'editReply', id: 'a1', replyId: 'r1', text: '改回复' },
  );
  assert.deepEqual(
    buildAnnotationSubmitBody({ adding: false, id: 'a1', text: '改正文', author: '我', avatarExtension: null, createdAt: '' }),
    { op: 'update', id: 'a1', changes: { text: '改正文' } },
  );

  const draftVoiceInline = buildDraftVoiceSessionInput({ id: 'd1', anchor: { scene: 'b1' }, text: '草稿' }, 'tab-1', true);
  assert.match(String(draftVoiceInline.captureId), /^comment:new:d1:\d+$/);
  const draftVoiceModal = buildDraftVoiceSessionInput({ id: 'd2' }, null, false);
  assert.equal('captureId' in draftVoiceModal, false);
  assert.equal(draftVoiceModal.draftText, '');

  const replyVoiceInline = buildReplyVoiceSessionInput({
    targetNote: { id: 'n1' },
    replySessionId: 'rs-1',
    draftText: '已有内容',
    sceneTabId: 'tab-1',
    inlineMode: true,
  });
  assert.match(replyVoiceInline.captureId, /^comment:reply:n1:\d+$/);
  assert.equal(replyVoiceInline.draftText, '已有内容');

  const replyVoiceModal = buildReplyVoiceSessionInput({
    targetNote: { id: 'n1' },
    replySessionId: 'rs-2',
    draftText: '忽略内容',
    sceneTabId: null,
    inlineMode: false,
  });
  assert.equal(replyVoiceModal.captureId, 'rs-2');
  assert.equal(replyVoiceModal.draftText, '');
});

test('[业务] 草稿恢复/编辑、直连参数解析、漂移判定、钉子合并与视图派生', async () => {
  assert.deepEqual(
    resolveDirectReplyArgs({ preventDefault() {} }, null),
    { isDomEvent: true, isTextOverride: false, options: null },
  );
  assert.deepEqual(
    resolveDirectReplyArgs('直接回复', { targetAgentId: 'bot-1' }),
    { isDomEvent: false, isTextOverride: true, options: { targetAgentId: 'bot-1' } },
  );
  assert.deepEqual(
    resolveDirectReplyArgs({ targetAgentId: 'bot-2' }, null),
    { isDomEvent: false, isTextOverride: false, options: { targetAgentId: 'bot-2' } },
  );
  assert.deepEqual(
    resolveDirectReplyArgs(undefined, null),
    { isDomEvent: false, isTextOverride: false, options: null },
  );

  assert.deepEqual(buildResumedDraft({ id: 'p1', targetKind: 'free-canvas' }), {
    id: 'p1',
    targetKind: 'free-canvas',
    hoverPreview: false,
  });
  assert.deepEqual(buildResumedDraft({ id: 'p2', targetKind: 'other' }), {
    id: 'p2',
    targetKind: 'board-element',
  });
  assert.deepEqual(buildEditDraft({ id: 'n1', text: '原正文' }, null, 'etag-1'), {
    type: 'edit',
    id: 'n1',
    replyId: undefined,
    text: '原正文',
    baseText: '原正文',
    etag: 'etag-1',
  });
  assert.deepEqual(buildEditDraft({ id: 'n1', text: '原正文' }, { id: 'r1', text: '原回复' }, 'etag-2'), {
    type: 'edit',
    id: 'n1',
    replyId: 'r1',
    text: '原回复',
    baseText: '原回复',
    etag: 'etag-2',
  });

  // 漂移判定：route / viewport / sceneTitle 三类触发与一致时 false
  const baseState = { route: '/home', viewport: { w: 390, h: 844 } };
  assert.equal(isAnnotationDrifted({ id: 'n1', route: '/home', device: { w: 390, h: 844 }, sceneTitle: '首页' }, { title: '首页' }, baseState), false);
  assert.equal(isAnnotationDrifted({ id: 'n1', route: '/other' }, { title: '首页' }, baseState), true);
  assert.equal(isAnnotationDrifted({ id: 'n1', device: { w: 375, h: 844 } }, { title: '首页' }, baseState), true);
  assert.equal(isAnnotationDrifted({ id: 'n1', sceneTitle: '旧标题' }, { title: '新标题' }, baseState), true);
  assert.equal(isAnnotationDrifted(null, { title: '首页' }, baseState), false);

  // mergeAnchoredPins 与 deriveCanvasAnnotationsView
  const merged = mergeAnchoredPins(
    [{ id: 'other', x: 1 }],
    { id: 'n1' },
    { adding: true, anchorId: 'n1', anchor: { x: 10, y: 20 } },
    [{ id: 'n1' }],
  );
  assert.deepEqual(merged, [{ id: 'other', x: 1 }, { x: 10, y: 20, id: 'n1' }]);
  assert.equal(mergeAnchoredPins(merged, { id: 'n1' }, { adding: true, anchorId: 'n1', anchor: { x: 10 } }, [{ id: 'n1' }]), merged);

  const note = { id: 'n1', scene: 'b1', route: '/old', sceneTitle: '首页' };
  const view = deriveCanvasAnnotationsView({
    scene: { boards: [{ id: 'b1', title: '首页' }] },
    review: {
      note,
      pinHighlight: null,
      items: [note],
      replies: { get: id => ({ id, text: '草稿' }) },
    },
    bridges: new Map([['b1', { state: baseState }]]),
    projection: { pins: [], adding: true, anchorId: 'n1', anchor: { x: 5, y: 6 } },
    itemsById: new Map([['n1', note]]),
    changeItemsByAnnotationId: new Map([['n1', { status: 'ready' }]]),
    isAdding: false,
    canVerifyItemFn: item => /** @type {{ status?: string }} */ (item).status === 'ready',
  });
  assert.equal(view.activeNote, note);
  assert.equal(view.drifted, true);
  assert.equal(view.canVerify, true);
  assert.deepEqual(view.replyDraft, { id: 'n1', text: '草稿' });
  assert.deepEqual(view.anchoredPins, [{ x: 5, y: 6, id: 'n1' }]);

  const addingView = deriveCanvasAnnotationsView({
    scene: { boards: [] },
    review: { note, pinHighlight: 'n1', items: [note], replies: { get: () => null } },
    bridges: new Map(),
    projection: null,
    itemsById: new Map([['n1', note]]),
    changeItemsByAnnotationId: null,
    isAdding: true,
    canVerifyItemFn: () => false,
  });
  assert.equal(addingView.activeNote, null);
  assert.equal(addingView.displayed, note);
  assert.equal(addingView.replyDraft, undefined);

  // dispatchReviewCommentDirect
  /** @type {boolean[]} */
  const pendingLog = [];
  /** @type {string[][]} */
  const pruned = [];
  const noHandler = await dispatchReviewCommentDirect({
    onDirectDispatchComment: null,
    annotationId: 'n1',
    targetAgentId: null,
    options: {},
    boardId: 'b1',
    historyEngine: {},
    pruneDelivered: () => {},
    setPending: v => pendingLog.push(v),
  });
  assert.deepEqual(noHandler, { ok: true });
  assert.deepEqual(pendingLog, []);

  const dispatched = await dispatchReviewCommentDirect({
    onDirectDispatchComment: async (id, agentId, opts) => ({ ok: true, id, agentId, boardId: opts.boardId }),
    annotationId: 'n1',
    targetAgentId: 'agent-1',
    options: { extra: 1 },
    boardId: 'b1',
    historyEngine: { id: 'h' },
    pruneDelivered: (_eng, payload) => pruned.push(payload.annotationIds),
    setPending: v => pendingLog.push(v),
  });
  assert.equal(dispatched.ok, true);
  assert.deepEqual(pendingLog, [true, false]);
  assert.deepEqual(pruned, [['n1']]);
});

test('[业务] locateAnnotationTarget 覆盖锚点导航恢复、错误上报与 scrollY 兜底', async () => {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const calls = [];
  let restoreCount = 0;
  const frame = {
    ready: true,
    documentKey: 'doc-1',
    state: { scrollX: 12 },
    /** @param {string} cmd */
    async request(cmd) {
      calls.push(cmd);
      if (cmd === BRIDGE_COMMANDS.RESTORE_ANCHOR_V2) {
        restoreCount += 1;
        return restoreCount === 1 ? { navigating: true } : { located: true };
      }
      return null;
    },
  };
  const locatedNav = await locateAnnotationTarget({
    item: { id: 'n1', scene: 'b1', 'x-anchor': { route: '/p2' } },
    targetFrame: frame,
    bridges: new Map(),
    serverMode: 'local',
    waitForFrameFn: async () => frame,
    onError: msg => errors.push(msg),
  });
  assert.equal(locatedNav, true);
  assert.deepEqual(calls, [BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2]);
  assert.deepEqual(errors, []);

  // 非 navigating 直接返回 located: false，回退 scrollY
  const scrollCalls = [];
  const fallbackFrame = {
    ready: true,
    state: { scrollX: 5 },
    /** @param {string} cmd @param {unknown} payload */
    async request(cmd, payload) {
      scrollCalls.push({ cmd, payload });
      if (cmd === BRIDGE_COMMANDS.RESTORE_ANCHOR_V2) throw new Error('锚点失效');
      return null;
    },
  };
  const locatedFallback = await locateAnnotationTarget({
    item: { id: 'n2', scene: 'b1', 'x-anchor': { route: '/p2' }, scrollY: 320 },
    targetFrame: fallbackFrame,
    bridges: new Map(),
    serverMode: 'local',
    waitForFrameFn: async () => fallbackFrame,
    onError: msg => errors.push(msg),
  });
  assert.equal(locatedFallback, false);
  assert.equal(errors[0], '锚点失效');
  assert.deepEqual(scrollCalls[1], { cmd: BRIDGE_COMMANDS.SCROLL_TO, payload: { x: 5, y: 320 } });

  // 纯 scrollY（无 x-anchor）直接滚动成功，以及滚动抛错兜底
  const plainFrame = {
    ready: true,
    state: { scrollX: 0 },
    async request() { return null; },
  };
  assert.equal(await locateAnnotationTarget({
    item: { id: 'n3', scene: 'b1', scrollY: 100 },
    targetFrame: plainFrame,
    bridges: new Map(),
    serverMode: 'local',
    waitForFrameFn: async () => plainFrame,
    onError: msg => errors.push(msg),
  }), true);

  const brokenFrame = {
    ready: true,
    state: { scrollX: 0 },
    async request() { throw new Error('scroll fail'); },
  };
  const locatedBroken = await locateAnnotationTarget({
    item: { id: 'n4', scene: 'b1', scrollY: 100 },
    targetFrame: brokenFrame,
    bridges: new Map(),
    serverMode: 'local',
    waitForFrameFn: async () => brokenFrame,
    onError: msg => errors.push(msg),
  });
  assert.equal(locatedBroken, false);
  assert.equal(errors.at(-1), '无法滚动到标注位置。');
});

test('[业务] isFrameCommentTargetValid 与 attachFrameCommentListeners 覆盖点击落点、移动取消与页面桥消息', () => {
  const origElement = globalThis.Element;
  const origHTMLElement = globalThis.HTMLElement;
  const origDocument = globalThis.document;

  class MockElement {
    /** @param {{ matches?: boolean, closestMap?: Record<string, unknown>, rect?: { left: number, top: number, width: number, height: number } }} opts */
    constructor(opts = {}) {
      this._matches = opts.matches ?? false;
      this._closestMap = opts.closestMap ?? {};
      this._rect = opts.rect ?? { left: 100, top: 200, width: 200, height: 400 };
    }
    matches() { return this._matches; }
    /** @param {string} sel */
    closest(sel) { return this._closestMap[sel] ?? null; }
    getBoundingClientRect() { return this._rect; }
  }
  class MockHTMLElement extends MockElement {
    /** @param {Record<string, string>} dataset */
    constructor(dataset = {}) {
      super();
      this.dataset = dataset;
    }
  }

  /** @type {Map<string, Set<(event: Record<string, unknown>) => void>>} */
  const docListeners = new Map();
  const boardEl = new MockHTMLElement({ board: 'b1' });
  const iframeEl = new MockElement({
    matches: true,
    closestMap: {
      '[data-board]': boardEl,
      '.canvas-plane[data-mode="comment"]': {},
    },
    rect: { left: 100, top: 200, width: 200, height: 400 },
  });

  const mockDocument = {
    elementFromPoint: () => iframeEl,
    querySelectorAll: () => [],
    /** @param {string} type @param {(event: Record<string, unknown>) => void} fn @param {{ signal?: AbortSignal }} [opts] */
    addEventListener(type, fn, opts) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(fn);
      opts?.signal?.addEventListener('abort', () => set?.delete(fn), { once: true });
    },
  };
  /** @param {string} type @param {Record<string, unknown>} ev */
  const emitDoc = (type, ev) => {
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(ev);
  };

  Object.defineProperty(globalThis, 'Element', { value: MockElement, configurable: true });
  Object.defineProperty(globalThis, 'HTMLElement', { value: MockHTMLElement, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: mockDocument, configurable: true });

  try {
    /** @type {((msg: Record<string, unknown>) => void) | null} */
    let inspectionHandler = null;
    let unsubscribed = false;
    const frame = {
      documentKey: 'dk-1',
      /** @param {(msg: Record<string, unknown>) => void} handler */
      subscribeInspection(handler) {
        inspectionHandler = handler;
        return () => { unsubscribed = true; };
      },
    };
    const bridges = new Map([['b1', frame]]);
    const boards = new Map([['b1', { id: 'b1', title: '首页' }]]);

    assert.equal(isFrameCommentTargetValid({ target: {}, x: 150, y: 300, selected: 'b1', frame, documentKey: 'dk-1', bridges }), false);
    assert.equal(isFrameCommentTargetValid({ target: iframeEl, x: 150, y: 300, selected: 'b1', frame, documentKey: 'dk-1', bridges }), true);

    /** @type {Array<{ board: unknown, point: { x: number, y: number }, anchor: unknown }>} */
    const added = [];
    const detach = attachFrameCommentListeners({
      frame,
      documentKey: 'dk-1',
      selected: 'b1',
      boards,
      bridges,
      onAddFromFrame: (board, point, anchor) => added.push({ board, point, anchor }),
    });

    // 正常点击落点
    emitDoc('pointerdown', { isTrusted: true, isPrimary: true, button: 0, defaultPrevented: false, pointerType: 'mouse', target: iframeEl, clientX: 150, clientY: 300 });
    emitDoc('click', { isTrusted: true, button: 0, detail: 1, defaultPrevented: false, target: iframeEl, clientX: 150, clientY: 300 });
    assert.equal(added.length, 1);
    assert.deepEqual(added[0].point, { x: 0.25, y: 0.25 });

    // 拖动超过 4px 取消本次落点
    emitDoc('pointerdown', { isTrusted: true, isPrimary: true, button: 0, defaultPrevented: false, pointerType: 'mouse', target: iframeEl, clientX: 150, clientY: 300 });
    emitDoc('pointermove', { clientX: 160, clientY: 300 });
    emitDoc('click', { isTrusted: true, button: 0, detail: 1, defaultPrevented: false, target: iframeEl, clientX: 160, clientY: 300 });
    assert.equal(added.length, 1);

    // 通过页面桥 COMMENT_POINTER_RELEASE 接续父页按下
    emitDoc('pointerdown', { isTrusted: true, isPrimary: true, button: 0, defaultPrevented: false, pointerType: 'mouse', target: iframeEl, clientX: 200, clientY: 400 });
    inspectionHandler?.({ type: BRIDGE_INSPECTION_EVENTS.COMMENT_POINTER_RELEASE, point: { x: 200, y: 400 } });
    assert.equal(added.length, 2);
    assert.deepEqual(added[1].point, { x: 0.5, y: 0.5 });

    // 通过页面桥 ANNOTATION_ADD 直接落点
    inspectionHandler?.({ type: BRIDGE_PAGE_TYPES.ANNOTATION_ADD, point: { x: 40, y: 100, width: 200, height: 400 }, anchor: { selector: '#a' } });
    assert.equal(added.length, 3);
    assert.deepEqual(added[2].point, { x: 0.2, y: 0.25 });
    assert.deepEqual(added[2].anchor, { selector: '#a' });

    detach();
    assert.equal(unsubscribed, true);
    assert.equal(docListeners.get('pointerdown')?.size ?? 0, 0);
  } finally {
    Object.defineProperty(globalThis, 'Element', { value: origElement, configurable: true });
    Object.defineProperty(globalThis, 'HTMLElement', { value: origHTMLElement, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
  }
});
