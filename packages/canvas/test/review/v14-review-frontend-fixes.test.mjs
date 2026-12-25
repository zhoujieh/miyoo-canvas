import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  createCompanionEntryState,
} from '../../src/agents/companion-entry-model.mjs';
import {
  decodeCropDataUrlToBytes,
  resolveCropRefUrl,
  uploadAnchorCrop,
} from '../../src/review/anchor-crop-uploader.mjs';
import {
  INITIAL_VOICE_COMMENT_STATE,
  reduceVoiceComment,
  shouldShowVoiceBeacon,
} from '../../src/review/voice-comment-model.mjs';
import { buildAnchorRestoreHint } from '../../src/review/unified-avatar-pin-model.mjs';

test('[业务] P1-2 & P1-4①：loadSceneThreads 携带 PageToken + agentId，无会话不串台，thread-stream SSE 实时驱动 rAF 合批流式更新', async () => {
  const scheduled = [];
  const calls = [];
  const store = createCompanionStreamStore({
    scheduleFrame: cb => {
      scheduled.push(cb);
      return scheduled.length;
    },
    cancelFrame: () => {},
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        json: async () => ({
          ok: true,
          turns: [{ turnId: 'turn_scene_a', agentId: 'orca-claude-a', replyExcerpt: '仅场景 A 的回复', createdAt: '2026-12-23T12:00:00.000Z' }],
        }),
      };
    },
    urlBuilder: p => `/demo${p}`,
    headerBuilder: h => ({ ...h, 'X-Miyoo-Page-Token': 'tok-v14' }),
  });

  // 未绑定会话且无精确索引时，直接返回空列表、严禁发请求拉全项目串台
  const emptyTurns = await store.loadSceneThreads({ sceneId: 'scene-unbound' });
  assert.deepEqual(emptyTurns, []);
  assert.equal(calls.length, 0);

  // 绑定 agentId 时携带 agentId 与 X-Miyoo-Page-Token
  const turns = await store.loadSceneThreads({ sceneId: 'scene-a', agentId: 'orca-claude-a', limit: 50 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/demo/api/threads?agentId=orca-claude-a&limit=50');
  assert.equal(calls[0].init.headers['X-Miyoo-Page-Token'], 'tok-v14');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turnId, 'turn_scene_a');

  // SSE event: thread-stream 驱动 rAF 合批流式进度与回复
  store.applyThreadStreamEvent({
    sceneGroupId: 'scene-a',
    agentId: 'orca-claude-a',
    turnId: 'turn_live_1',
    batchId: 'b_1',
    itemId: 'prompt:1',
    text: '正在调整圆角',
    status: 'streaming',
    updatedAt: '2026-12-23T12:01:00.000Z',
  });
  store.applyThreadStreamEvent({
    sceneGroupId: 'scene-a',
    agentId: 'orca-claude-a',
    turnId: 'turn_live_1',
    batchId: 'b_1',
    itemId: 'prompt:1',
    text: '已完成按钮圆角改为 12px',
    status: 'done',
    updatedAt: '2026-12-23T12:01:05.000Z',
  });
  assert.equal(scheduled.length, 1);
  scheduled[0]();
  const snap = store.getSnapshot();
  // #229 P1-2：收到 status='done' 并合入 turnsByScene 后立即清理 streamingByTurn
  assert.equal(snap.streamingByTurn.turn_live_1, undefined);
  assert.ok(snap.turnsByScene['scene-a'].some(t => t.turnId === 'turn_live_1' && t.status === 'replied' && t.replyExcerpt === '已完成按钮圆角改为 12px'));
});

test('[业务] P1-3④：UnifiedAvatarPinsPortal 事件驱动单帧脏测量，画面静止时零永动 rAF', async () => {
  const { createEventDrivenPinScheduler } = await loadBundledModule('src/review/unified-avatar-pins.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const frames = [];
  let measureCount = 0;
  const scheduler = createEventDrivenPinScheduler(
    () => { measureCount += 1; },
    {
      scheduleFrame: cb => {
        frames.push(cb);
        return frames.length;
      },
      cancelFrame: () => {},
    },
  );

  // 同帧多次脏事件（相机平移+窗口尺寸+桥更新）合并为 1 次 rAF
  scheduler.schedule();
  scheduler.schedule();
  scheduler.schedule();
  assert.equal(frames.length, 1);
  assert.equal(scheduler.isPending(), true);

  // 执行单帧回调后绝不自递归再次调度 rAF（静止时 CPU 0%）
  frames.shift()();
  assert.equal(measureCount, 1);
  assert.equal(frames.length, 0);
  assert.equal(scheduler.isPending(), false);

  // 后续新事件到来时才再次触发单帧测量
  scheduler.schedule();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(measureCount, 2);
  assert.equal(frames.length, 0);
  scheduler.dispose();
});

test('[业务] P1-3①：本地协作模式关闭旧被动评论钉防双钉打架，公网评审模式保留原有访客评论钉', async () => {
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const note = { id: 'a-1', scene: 'b-1', text: '按钮太小', author: '杰哥', createdAt: 1 };
  const baseProps = {
    visible: true,
    pins: [{ id: 'a-1', scene: 'b-1', x: 120, y: 180 }],
    itemsById: new Map([['a-1', note]]),
    bounds: { left: 0, top: 0, right: 1280, bottom: 720 },
    authorProfile: { name: '杰哥' },
  };

  // 本地统一头像钉开启时传 showPassivePins=false：不渲染旧被动评论钉，但仍允许新建评论草稿浮层
  const localHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    ...baseProps,
    showPassivePins: false,
  }));
  assert.doesNotMatch(localHtml, /data-annotation-pin-id="a-1"/);

  // 公网评审模式保留 showPassivePins=true：原有访客评论钉正常展示
  const publicHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    ...baseProps,
    showPassivePins: true,
  }));
  assert.match(publicHtml, /data-annotation-pin-id="a-1"/);
});

test('[业务] P1-3③ & P2-1：跨路由点击 RESTORE_ANCHOR_V2 二次回放闭环 + 分组/空场景定位不误标 missingTarget', async () => {
  const {
    restoreAnchorWithCrossRouteReplay,
    resolveChangeItemLocateAction,
  } = await loadBundledModule('src/agents/use-companion-workspace.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  // 跨路由二次回放：首次返回 navigating=true -> waitForFrame 等新页 -> 二次下发 RESTORE_ANCHOR_V2
  const requests = [];
  const frame1 = {
    ready: true,
    documentKey: 'doc-home',
    request: async (cmd, payload) => {
      requests.push({ stage: 1, cmd, payload });
      return { navigating: true, anchorId: 'anc_modal' };
    },
  };
  const frame2 = {
    ready: true,
    documentKey: 'doc-detail',
    request: async (cmd, payload) => {
      requests.push({ stage: 2, cmd, payload });
      return { located: true, anchorId: 'anc_modal', replayedSteps: 1 };
    },
  };
  let waitedArgs = null;
  const outcome = await restoreAnchorWithCrossRouteReplay({
    bridges: { get: () => frame1 },
    boardId: 'b-detail',
    anchor: { version: 2, anchorId: 'anc_modal', topology: { boardId: 'b-detail', route: '/detail/1' } },
    trustDomain: 'local',
    waitForFrameImpl: async (_bridges, boardId, route, prevKey) => {
      waitedArgs = { boardId, route, prevKey };
      return frame2;
    },
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.located, true);
  assert.equal(outcome.replayedAfterNavigate, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].cmd, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2);
  assert.equal(requests[1].cmd, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2);
  assert.deepEqual(waitedArgs, { boardId: 'b-detail', route: '/detail/1', prevKey: 'doc-home' });

  // P2-1：分组 Section 与空场景 Scene 定位解析不误标 missing
  const model = {
    boards: new Map([['b-1', { id: 'b-1' }]]),
    sections: new Map([['sec-pay', { id: 'sec-pay', parent: 'scene-pay' }]]),
    groupOf: id => (id === 'sec-pay' ? 'scene-pay' : null),
  };
  const entries = [
    { id: 'scene-pay', title: '支付流程' },
    { id: 'scene-empty', title: '空场景' },
  ];
  const secAction = resolveChangeItemLocateAction({
    item: { id: 'prompt:1', sceneId: 'sec-pay', targetType: 'section' },
    model,
    entries,
  });
  assert.equal(secAction.kind, 'section');
  assert.equal(secAction.sectionId, 'sec-pay');
  assert.equal(secAction.sceneEntry?.id, 'scene-pay');

  const sceneAction = resolveChangeItemLocateAction({
    item: { id: 'prompt:2', sceneId: 'scene-empty', targetType: 'scene' },
    model,
    entries,
  });
  assert.equal(sceneAction.kind, 'scene');
  assert.equal(sceneAction.sceneEntry?.id, 'scene-empty');

  const missingAction = resolveChangeItemLocateAction({
    item: { id: 'prompt:3', sceneId: 'non-existent', targetType: 'board' },
    model,
    entries,
  });
  assert.equal(missingAction.kind, 'missing');
});

test('[业务] P1-4②：cropRef 异步上传 /api/annotations/media 与 URL 解析兼容（支持 cropRef.url，不依赖 dataUrl）', async () => {
  const sampleWebp = Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00');
  const dataUrl = `data:image/webp;base64,${sampleWebp.toString('base64')}`;
  const bytes = decodeCropDataUrlToBytes(dataUrl);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.byteLength, sampleWebp.byteLength);

  const uploads = [];
  const uploaded = await uploadAnchorCrop({
    crop: { mime: 'image/webp', width: 120, height: 48, bytes: sampleWebp.byteLength, dataUrl },
    fetchImpl: async (url, init) => {
      uploads.push({ url, init });
      return { ok: true, json: async () => ({ ok: true }) };
    },
    urlBuilder: p => `/demo${p}`,
    headerBuilder: h => ({ ...h, 'X-Miyoo-Page-Token': 'tok-crop' }),
    idGenerator: () => '11111111-1111-4111-8111-111111111111',
  });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].url, '/demo/api/annotations/media?id=11111111-1111-4111-8111-111111111111');
  assert.equal(uploads[0].init.headers['Content-Type'], 'image/webp');
  assert.equal(uploads[0].init.headers['X-Miyoo-Page-Token'], 'tok-crop');
  assert.equal(uploaded.id, '11111111-1111-4111-8111-111111111111');
  assert.equal(uploaded.url, '/demo/api/annotations/media?id=11111111-1111-4111-8111-111111111111');

  // normalizeCropRef 会剥离 dataUrl，前端仅靠 cropRef.url 或 cropRef.id 即可展示落点小图
  const persistedCropRef = { id: uploaded.id, mime: 'image/webp', width: 120, height: 48, url: uploaded.url };
  assert.equal(resolveCropRefUrl(persistedCropRef), uploaded.url);
  assert.equal(resolveCropRefUrl({ id: uploaded.id }, p => `/demo${p}`), uploaded.url);
  const hint = buildAnchorRestoreHint({ topology: { route: '/detail' }, cropRef: persistedCropRef });
  assert.equal(hint.cropUrl, uploaded.url);
});

test('[业务] P1-4③：随行输入框语音支持 targetKind=prompt（不强转 new）、录音态展示与二次点击停止回填', async () => {
  const started = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'companion:composer:1',
    targetKind: 'prompt',
    sceneTabId: 'scene-1',
    draftText: '已有草稿',
    startedAt: 1000,
  });
  assert.equal(started.phase, 'recording');
  assert.equal(started.targetKind, 'prompt');
  assert.equal(started.draftText, '已有草稿');
  assert.equal(shouldShowVoiceBeacon(started, { currentSceneTabId: 'scene-1' }), false);
  assert.equal(shouldShowVoiceBeacon(started, { currentSceneTabId: 'scene-2' }), true);

  const { CompanionEntrySurface } = await loadBundledModule('src/agents/companion-entry.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const recordingHtml = renderToStaticMarkup(React.createElement(CompanionEntrySurface, {
    state: createCompanionEntryState({
      phase: COMPANION_STATES.COMPOSER,
      anchor: { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: 'scene-1' },
    }),
    dispatch: () => {},
    sceneId: 'scene-1',
    viewportRect: { left: 0, top: 0, width: 1280, height: 720 },
    voice: {
      availability: { visible: true, canRecord: true },
      state: { phase: 'recording', targetKind: 'prompt', elapsedMs: 3200 },
      startCaptureSession: () => {},
      stopAndSummarize: () => {},
    },
  }));
  assert.match(recordingHtml, /data-testid="companion-voice-pill"/);
  assert.match(recordingHtml, /aria-label="正在录音"/);
});

test('[业务] 属性改完落聚合头像气泡 Hover 展开直发摘要 + 评论按权限切换三态/纯评论 + 工具栏去重保留修改单', async () => {
  const { buildStylePinSummary, resolvePinInteractionPlan, PIN_LIFECYCLES, PIN_PLACEMENTS } = await import('../../src/review/unified-avatar-pin-model.mjs');
  const draftStylePin = {
    id: 'pin:element:anc_btn',
    anchorId: 'anc_btn',
    placement: PIN_PLACEMENTS.ELEMENT,
    sceneId: 'b-1',
    lifecycle: PIN_LIFECYCLES.DRAFT,
    items: [
      { id: 'style:1', kind: 'style', status: 'pending', prop: 'borderRadius', label: '圆角' },
      { id: 'style:2', kind: 'style', status: 'pending', prop: 'backgroundColor', label: '背景色' },
    ],
    doneStyleItems: [],
  };
  assert.equal(buildStylePinSummary(draftStylePin), '已调 圆角、背景色');

  // Hover 属性草稿气泡 → 原地由头像容器形变为胶囊输入框并带出属性摘要，不直接弹 420px 会话卡
  const localHover = resolvePinInteractionPlan({ eventType: 'hover', pin: draftStylePin, canCollaborateAgent: true });
  assert.equal(localHover.targetPhase, 'composer');
  assert.equal(localHover.openComposer, true);
  assert.equal(localHover.openHoverPreview, false);
  assert.equal(localHover.openSessionCard, false);
  assert.equal(localHover.styleSummary, '已调 圆角、背景色');
  assert.deepEqual(localHover.pendingStyleItemIds, ['style:1', 'style:2']);

  // Click 属性草稿气泡 → 全 7 态统一锁定展开完整会话卡（透传待发样式明细）
  const localClick = resolvePinInteractionPlan({ eventType: 'click', pin: draftStylePin, canCollaborateAgent: true });
  assert.equal(localClick.targetPhase, 'session-card');
  assert.equal(localClick.openSessionCard, true);
  assert.equal(localClick.locked, true);
  assert.deepEqual(localClick.pendingStyleItemIds, ['style:1', 'style:2']);

  const noAgentClick = resolvePinInteractionPlan({ eventType: 'click', pin: draftStylePin, canCollaborateAgent: false });
  assert.equal(noAgentClick.targetPhase, 'session-card');
  assert.equal(noAgentClick.openSessionCard, true);

  // 评论按权限切换：本地模式隐藏旧评论框（升级走三态输入框），公网模式恢复默认纯评论框
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const draftProps = {
    visible: true,
    draft: { type: 'add', id: 'a-draft', text: '', anchor: { scene: 'b-1', point: { x: 0.5, y: 0.5 } } },
    draftPoint: { x: 300, y: 240 },
    itemsById: new Map(),
    bounds: { left: 0, top: 0, right: 1280, bottom: 720 },
    authorProfile: { name: '杰哥' },
  };
  const upgradedHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    ...draftProps,
    hideDraftComposer: true,
  }));
  assert.doesNotMatch(upgradedHtml, /data-testid="inline-comment-composer"/);

  const publicPureCommentHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    ...draftProps,
    hideDraftComposer: false,
  }));
  assert.match(publicPureCommentHtml, /data-testid="inline-comment-composer"/);

  // 右侧工具栏去重：不传 agentTrigger 时仅在修改单有内容时显示 ChangeSheetToolbarButton
  const { CanvasToolbar } = await loadBundledModule('src/canvas/canvas-toolbar.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { ChangeSheetToolbarButton } = await loadBundledModule('src/inspector/unified-change-sheet.jsx', { shimReactDom: true, jsx: 'automatic' });
  const toolbarWithSheet = renderToStaticMarkup(React.createElement(CanvasToolbar, {
    onZoomCommand: () => {},
    mode: 'preview',
    onMode: () => {},
    overlays: true,
    onToggleOverlays: () => {},
    changeSheetTrigger: React.createElement(ChangeSheetToolbarButton, { count: 2, open: false }),
  }));
  assert.doesNotMatch(toolbarWithSheet, /data-testid="agent-toolbar-trigger"/);
  assert.match(toolbarWithSheet, /data-testid="change-sheet-trigger"/);
});

test('[业务] P1-5：board-bridge 为 RESTORE_ANCHOR_V2 配置 16000ms 长超时并透传 ANCHOR_CROP', async () => {
  const { connect } = await loadBundledModule('src/board/board-bridge.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalSetTimeout = globalThis.setTimeout;
  const listeners = new Map();
  const posted = [];
  const timeouts = [];
  try {
    globalThis.window = {
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: type => listeners.delete(type),
    };
    globalThis.document = { documentElement: { dataset: {} } };
    globalThis.setTimeout = (fn, ms) => {
      timeouts.push(ms);
      return originalSetTimeout(fn, 60_000);
    };

    const iframeListeners = new Map();
    const fakeIframe = {
      dataset: {},
      isConnected: true,
      clientWidth: 390,
      clientHeight: 844,
      closest: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }),
      addEventListener: (t, fn) => iframeListeners.set(t, fn),
      removeEventListener: t => iframeListeners.delete(t),
      contentWindow: {
        postMessage: msg => posted.push(msg),
      },
    };
    const source = { url: 'http://127.0.0.1:47631/p/', bridgeOrigin: 'http://127.0.0.1:47631' };
    const api = connect(fakeIframe, source, 'b-1', () => {}, () => {}, () => {}, () => {}, null, () => {});
    const inspectionEvents = [];
    api.subscribeInspection(evt => inspectionEvents.push(evt));

    // 完成 load + HELLO + STATE 握手
    iframeListeners.get('load')();
    const onMessage = listeners.get('message');
    onMessage({
      source: fakeIframe.contentWindow,
      origin: source.bridgeOrigin,
      data: { channel: 'miyoo-bridge/1', type: BRIDGE_PAGE_TYPES.HELLO, sandboxed: false },
    });
    const initMsg = posted.find(m => m.type === 'init');
    onMessage({
      source: fakeIframe.contentWindow,
      origin: source.bridgeOrigin,
      data: {
        channel: 'miyoo-bridge/1',
        type: BRIDGE_PAGE_TYPES.STATE,
        frameId: initMsg.frameId,
        token: initMsg.token,
        state: { sandboxed: false, route: '/', scrollX: 0, scrollY: 0, viewport: { w: 390, h: 844 } },
      },
    });

    // 验证 RESTORE_ANCHOR_V2 默认走 16000ms 长超时
    timeouts.length = 0;
    const reqPromise = api.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, { anchor: { anchorId: 'a1' } });
    assert.equal(timeouts[0], 16000);
    const reqMsg = posted.find(m => m.cmd === BRIDGE_COMMANDS.RESTORE_ANCHOR_V2);
    onMessage({
      source: fakeIframe.contentWindow,
      origin: source.bridgeOrigin,
      data: {
        channel: 'miyoo-bridge/1',
        type: BRIDGE_PAGE_TYPES.RESPONSE,
        frameId: initMsg.frameId,
        token: initMsg.token,
        id: reqMsg.id,
        ok: true,
        result: { located: true },
      },
    });
    assert.deepEqual(await reqPromise, { located: true });

    // 验证 ANCHOR_CROP 透传给 inspectionListeners
    onMessage({
      source: fakeIframe.contentWindow,
      origin: source.bridgeOrigin,
      data: {
        channel: 'miyoo-bridge/1',
        type: BRIDGE_PAGE_TYPES.ANCHOR_CROP,
        frameId: initMsg.frameId,
        token: initMsg.token,
        anchorId: 'anc_crop_1',
        crop: { mime: 'image/webp', width: 80, height: 32, dataUrl: 'data:image/webp;base64,AA==' },
      },
    });
    assert.equal(inspectionEvents.length, 1);
    assert.equal(inspectionEvents[0].type, BRIDGE_PAGE_TYPES.ANCHOR_CROP);
    assert.equal(inspectionEvents[0].anchorId, 'anc_crop_1');
    api.close();
  } finally {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test('[业务] P0-2：useCanvasReview.open 定位标注使用 RESTORE_ANCHOR_V2（含跨路由二次回放与公网 trustDomain）', async () => {
  const { useCanvasReview } = await loadBundledModule('src/review/canvas-review.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  let reviewApi = null;
  const requests = [];
  let frameCall = 0;
  const frame1 = {
    ready: true,
    documentKey: 'doc-1',
    state: { route: '/', scrollX: 0, scrollY: 0 },
    request: async (cmd, payload) => {
      requests.push({ stage: ++frameCall, cmd, payload });
      return { navigating: true };
    },
  };
  const frame2 = {
    ready: true,
    documentKey: 'doc-2',
    state: { route: '/detail', scrollX: 0, scrollY: 0 },
    request: async (cmd, payload) => {
      requests.push({ stage: ++frameCall, cmd, payload });
      return { located: true };
    },
  };
  let activeFrame = frame1;
  const listeners = new Set();
  const fakeBridges = {
    get: id => (id === 'b-1' ? activeFrame : null),
    subscribe: fn => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const note = {
    id: 'a-v2',
    scene: 'b-1',
    text: '二级页按钮',
    'x-trust-domain': 'public',
    'x-anchor': {
      version: 2,
      anchorId: 'anc_v2_1',
      route: '/detail',
      topology: { boardId: 'b-1', route: '/detail' },
      element: { selector: '#sub-btn', tag: 'button' },
    },
  };

  function Harness() {
    reviewApi = useCanvasReview({
      data: { annotations: { items: [note] }, etags: { annotations: 'e1' }, runtime: { serverMode: 'public-review' } },
      storage: null,
      patchDocument: async () => ({ ok: true }),
      selectBoard: () => {},
      boards: new Map([['b-1', { id: 'b-1' }]]),
      bridges: fakeBridges,
      mode: 'preview',
      selected: 'b-1',
    });
    return null;
  }

  renderToStaticMarkup(React.createElement(Harness));
  assert.ok(reviewApi && typeof reviewApi.open === 'function');

  // 在 open 等待跨路由新帧时切到 frame2 并触发订阅
  const openPromise = reviewApi.open(note, true);
  await new Promise(resolve => setTimeout(resolve, 10));
  activeFrame = frame2;
  for (const fn of listeners) fn();
  const res = await openPromise;

  assert.equal(res.ok, true);
  assert.equal(res.located, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].cmd, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2);
  assert.equal(requests[0].payload.trustDomain, 'public');
  assert.equal(requests[1].cmd, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2);
  assert.equal(requests[1].payload.trustDomain, 'public');
});

