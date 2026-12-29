import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  createCompanionEntryState,
  reduceCompanionEntry,
} from '../../src/agents/companion-entry-model.mjs';
import { createCompanionStreamStore } from '../../src/agents/companion-stream-store.mjs';
import {
  VOICE_PAUSE_POLISH_MS,
  createPausePolishController,
  createVoiceRuntimeCoordinator,
  deterministicPausePolishClient,
  extractLockedSegmentOnManualEdit,
  extractUnconsumedTranscriptDelta,
  insertTextAtOffset,
  mergeConfirmedAndDraft,
  replaceFinalizedSegmentInText,
  resamplePcmLinear,
  shouldAutoPauseOnKeyDown,
  shouldTriggerRuntimePrepare,
  splitTextForInlineRender,
} from '../../src/review/voice-companion-model.mjs';
import {
  matchesVoiceCapture,
  resolveInlineVoiceFieldState,
} from '../../src/review/use-inline-voice-field.mjs';

test('[业务] voice-companion-model：文本拼接、光标续录与手改 lockedSegments 锁定规则', () => {
  assert.equal(mergeConfirmedAndDraft('把标题', '再大一点'), '把标题再大一点');
  assert.equal(mergeConfirmedAndDraft('Padding', '16px'), 'Padding 16px');
  assert.equal(mergeConfirmedAndDraft('圆角调大', '，留白也加大'), '圆角调大，留白也加大');

  const inserted = insertTextAtOffset('把按钮往左挪一点。', '稍微', 3);
  assert.equal(inserted.text, '把按钮稍微往左挪一点。');
  assert.equal(inserted.nextOffset, 5);

  const split = splitTextForInlineRender('首页标题。', '字号加大', 5);
  assert.equal(split.hasDraft, true);
  assert.equal(split.beforeText, '首页标题。');
  assert.equal(split.draftText, '字号加大');
  assert.equal(split.afterText, '');
  assert.equal(split.combinedText, '首页标题。字号加大');

  const midSplit = splitTextForInlineRender('第一句。第二句。', '中间补充', 4);
  assert.equal(midSplit.beforeText, '第一句。');
  assert.equal(midSplit.draftText, '中间补充');
  assert.equal(midSplit.afterText, '第二句。');

  const locked1 = extractLockedSegmentOnManualEdit('把标题改大', '把主标题改大', []);
  assert.deepEqual(locked1, ['把主标题改大']);

  const locked2 = extractLockedSegmentOnManualEdit('第一句。欧卡配置不对。', '第一句。Orca配置不对。', ['第一句']);
  assert.ok(locked2.includes('Orca配置不对'));
  assert.ok(locked2.includes('第一句'));

  // 手改清空时同步清掉已失效锁定片段
  assert.deepEqual(extractLockedSegmentOnManualEdit('把标题改大', '', locked1), []);
});

test('[业务] voice-companion-model：自动停麦按键判定与线性重采样', () => {
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'Backspace' }), true);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'Delete' }), true);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'a' }), true);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'Enter', shiftKey: true }), true);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'v', metaKey: true }), true);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'x', ctrlKey: true }), true);

  assert.equal(shouldAutoPauseOnKeyDown({ key: 'Enter', shiftKey: false }), false);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'Escape' }), false);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'ArrowLeft' }), false);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'Tab' }), false);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'c', metaKey: true }), false);
  assert.equal(shouldAutoPauseOnKeyDown({ key: 'a', defaultPrevented: true }), false);

  const down = resamplePcmLinear(new Float32Array([0, 0.5, 1, 0.5, 0, -0.5]), 48_000, 16_000);
  assert.equal(down.length, 2);
});

test('[业务] voice-companion-model：本地 ASR/顺句未安装静默 prepare、平滑降级与公网禁用', async () => {
  const calls = [];
  const docStub = { querySelector: () => ({ content: 'tok-236' }) };
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null, headers: init.headers || {} });
    if (url.endsWith('/api/voice/stream/status')) {
      return { ok: true, json: async () => ({ state: 'not_installed', supported: true }) };
    }
    if (url.endsWith('/api/voice/stream/prepare')) {
      return { ok: true, json: async () => ({ state: 'downloading', supported: true }) };
    }
    if (url.endsWith('/api/voice/polish/status')) {
      return { ok: true, json: async () => ({ state: 'not_installed', supported: true }) };
    }
    if (url.endsWith('/api/voice/polish/prepare')) {
      return { ok: true, json: async () => ({ state: 'downloading', supported: true }) };
    }
    if (url.endsWith('/api/voice/polish')) {
      return { ok: true, json: async () => ({ ok: true, text: '把 Orca 标题圆角改大', source: 'local-llm', degraded: false, runtimeState: 'ready' }) };
    }
    return { ok: false, json: async () => ({}) };
  };

  const coord = createVoiceRuntimeCoordinator({
    fetchImpl: () => fakeFetch,
    doc: docStub,
    baseUrl: 'http://127.0.0.1:40000',
    getVoiceApiConfig: () => ({ apiBaseUrl: 'http://192.168.97.68:8787', apiKey: 'sk-lan-test', model: 'qwen2.5' }),
  });
  const streamStatus = await coord.checkAndPrepareStream();
  const polishStatus = await coord.checkAndPreparePolish();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(streamStatus.state, 'not_installed');
  assert.equal(polishStatus.state, 'not_installed');
  assert.ok(calls.some(c => c.url.endsWith('/api/voice/stream/prepare') && c.method === 'POST'));
  assert.ok(calls.some(c => c.url.endsWith('/api/voice/polish/prepare') && c.method === 'POST'));

  const polished = await coord.requestPolish({
    mode: 'pause',
    text: '嗯把欧卡标题圆角改大',
    hotwords: ['Orca', '圆角'],
    lockedSegments: ['标题'],
  });
  assert.equal(polished.ok, true);
  assert.equal(polished.text, '把 Orca 标题圆角改大');
  const polishCall = calls.find(c => c.url.endsWith('/api/voice/polish'));
  assert.equal(polishCall.body.mode, 'pause');
  assert.deepEqual(polishCall.body.hotwords, ['Orca', '圆角']);
  assert.deepEqual(polishCall.body.lockedSegments, ['标题']);
  assert.equal(polishCall.headers['X-Miyoo-Voice-Api-Base-Url'], 'http://192.168.97.68:8787');
  assert.equal(polishCall.headers['X-Miyoo-Voice-Api-Key'], 'sk-lan-test');
  assert.equal(polishCall.headers['X-Miyoo-Voice-Model'], 'qwen2.5');

  // 网络失败时平滑降级返回原文，绝不抛异常阻断输入
  const brokenCoord = createVoiceRuntimeCoordinator({
    fetchImpl: () => async () => { throw new Error('offline'); },
    doc: docStub,
    baseUrl: 'http://127.0.0.1:40000',
  });
  const degraded = await brokenCoord.requestPolish({ mode: 'submit', text: '保留原文' });
  assert.equal(degraded.ok, false);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.text, '保留原文');

  // 兼容 #234 返回 { state: 'idle', offlineReady: false } 时仍后台静默触发 /api/voice/stream/prepare
  assert.equal(shouldTriggerRuntimePrepare({ state: 'idle', offlineReady: false, supported: true }), true);
  assert.equal(shouldTriggerRuntimePrepare({ state: 'idle', offlineReady: true, supported: true }), false);
  assert.equal(shouldTriggerRuntimePrepare({ state: 'unsupported', offlineReady: false }), false);
  const idleCalls = [];
  const idleCoord = createVoiceRuntimeCoordinator({
    fetchImpl: () => async (url, init = {}) => {
      idleCalls.push({ url, method: init.method || 'GET' });
      if (url.endsWith('/api/voice/stream/status')) {
        return { ok: true, json: async () => ({ state: 'idle', offlineReady: false, supported: true }) };
      }
      if (url.endsWith('/api/voice/stream/prepare')) {
        return { ok: true, json: async () => ({ state: 'downloading', offlineReady: false, supported: true }) };
      }
      return { ok: false, json: async () => ({}) };
    },
    doc: docStub,
    baseUrl: 'http://127.0.0.1:40000',
  });
  await idleCoord.checkAndPrepareStream();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(idleCalls.some(c => c.url.endsWith('/api/voice/stream/prepare') && c.method === 'POST'));

  // 公网评审态物理禁止发起任何本地流式/顺句请求
  let publicCalls = 0;
  const publicCoord = createVoiceRuntimeCoordinator({
    fetchImpl: () => async () => { publicCalls += 1; return { ok: true, json: async () => ({}) }; },
    isPublicReview: true,
  });
  assert.equal((await publicCoord.checkAndPrepareStream()).state, 'unavailable');
  assert.equal((await publicCoord.checkAndPreparePolish()).state, 'unavailable');
  assert.equal((await publicCoord.requestPolish({ mode: 'pause', text: '测试' })).text, '测试');
  assert.equal(publicCalls, 0);
});

test('[业务] voice-companion-model：0.9s 停顿立即确定性转正、异步顺句原地替换与手改过期回包丢弃保护', async () => {
  assert.equal(deterministicPausePolishClient('嗯，那个，就是说把欧卡圆角改大，，，'), '把欧卡圆角改大');

  const timers = new Map();
  let nextId = 1;
  const finalized = [];
  const refined = [];
  let resolveSlow = null;
  const ctrl = createPausePolishController({
    delayMs: VOICE_PAUSE_POLISH_MS,
    polishFn: () => new Promise(resolve => { resolveSlow = resolve; }),
    getContext: () => ({ hotwords: ['MiYoo'], lockedSegments: ['手动修改'] }),
    onFinalize: (text, meta) => finalized.push({ text, meta }),
    onRefine: (text, meta) => refined.push({ text, meta }),
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: id => timers.delete(id),
  });

  ctrl.schedule('嗯，把欧卡圆角调大');
  assert.equal(timers.size, 1);
  const firstTimer = [...timers.values()][0];
  assert.equal(firstTimer.ms, 900);
  firstTimer.fn();
  // 停顿到达时立即同步转正确定性结果，不阻塞等待模型回包
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0].text, '把欧卡圆角调大');
  assert.equal(finalized[0].meta.source, 'deterministic');
  assert.ok(typeof resolveSlow === 'function');

  // 用户在顺句返回前手改文字，触发 invalidate()，过期顺句回包被丢弃
  ctrl.invalidate();
  resolveSlow({ text: '过期顺句结果', source: 'local-llm' });
  await Promise.resolve();
  assert.deepEqual(refined, []);

  // 未被手改打断时，异步顺句回包触发 onRefine 原地替换，且受 lockedSegments 与原文指纹保护
  let resolveOk = null;
  const okFinalized = [];
  const okRefined = [];
  const okCtrl = createPausePolishController({
    delayMs: VOICE_PAUSE_POLISH_MS,
    polishFn: () => new Promise(resolve => { resolveOk = resolve; }),
    onFinalize: (text, meta) => okFinalized.push({ text, meta }),
    onRefine: (text, meta) => okRefined.push({ text, meta }),
    setTimer: fn => { fn(); return 1; },
    clearTimer: () => {},
  });
  okCtrl.schedule('嗯欧卡圆角');
  assert.equal(okFinalized[0].text, '欧卡圆角');
  resolveOk({ text: 'Orca 圆角', source: 'local-llm' });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(okRefined.length, 1);
  assert.equal(okRefined[0].text, 'Orca 圆角');
  assert.equal(okRefined[0].meta.segmentId, okFinalized[0].meta.segmentId);

  const replaced = replaceFinalizedSegmentInText('前面。欧卡圆角。后面', { start: 3, end: 7, text: '欧卡圆角' }, 'Orca 圆角', []);
  assert.equal(replaced.changed, true);
  assert.equal(replaced.text, '前面。Orca 圆角。后面');
  assert.equal(replaced.deltaOffset, 3);
  assert.equal(replaceFinalizedSegmentInText('前面。欧卡圆角。后面', { start: 3, end: 7, text: '欧卡圆角' }, 'Orca 圆角', ['欧卡圆角']).changed, false);
  assert.equal(replaceFinalizedSegmentInText('前面。用户手改。后面', { start: 3, end: 7, text: '欧卡圆角' }, 'Orca 圆角', []).changed, false);

  // 后台顺句失败时仍保留已同步转正的确定性结果
  const fallbackFinalized = [];
  const fallbackRefined = [];
  const fallbackCtrl = createPausePolishController({
    delayMs: VOICE_PAUSE_POLISH_MS,
    polishFn: async () => { throw new Error('timeout'); },
    onFinalize: text => fallbackFinalized.push(text),
    onRefine: text => fallbackRefined.push(text),
    setTimer: fn => { fn(); return 1; },
    clearTimer: () => {},
  });
  fallbackCtrl.schedule('保留这段口述文字');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(fallbackFinalized, ['保留这段口述文字']);
  assert.deepEqual(fallbackRefined, []);

  // 多停顿累计转写防重复：S1 定稿后，S1S2 仅提取增量 S2
  assert.equal(extractUnconsumedTranscriptDelta('嗯欧卡把圆角改大', '嗯欧卡'), '把圆角改大');
  assert.equal(extractUnconsumedTranscriptDelta('嗯欧卡', '嗯欧卡'), '');
  assert.equal(extractUnconsumedTranscriptDelta('嗯欧卡尔角', '嗯欧卡'), '尔角');
  const multiFinalized = [];
  let consumedRaw = '';
  const multiCtrl = createPausePolishController({
    delayMs: VOICE_PAUSE_POLISH_MS,
    polishFn: async ({ text }) => ({ text: text === '嗯欧卡' ? 'Orca' : text, source: 'local-llm' }),
    onFinalize: (text, meta) => {
      if (meta?.rawSnapshot) consumedRaw = meta.rawSnapshot;
      multiFinalized.push(text);
    },
    setTimer: fn => { fn(); return 1; },
    clearTimer: () => {},
  });
  multiCtrl.schedule(extractUnconsumedTranscriptDelta('嗯欧卡', consumedRaw), '嗯欧卡');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(consumedRaw, '嗯欧卡');
  multiCtrl.schedule(extractUnconsumedTranscriptDelta('嗯欧卡，把留白加大', consumedRaw), '嗯欧卡，把留白加大');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(multiFinalized, ['欧卡', '把留白加大']);
  assert.equal(extractUnconsumedTranscriptDelta('嗯欧卡，把留白加大', consumedRaw), '');
});

test('[业务] 全站 6 个语音入口 captureId 归属隔离与画布评论内联实时语音/公网降级渲染', async () => {
  const voiceOnPane = {
    inlineVoiceEnabled: true,
    availability: { visible: true, canRecord: true },
    state: { id: 'pane:req-board:123', phase: 'recording', targetKind: 'prompt', elapsedMs: 1200 },
    levels: [0.4, 0.7, 0.6, 0.5],
    live: {
      captureId: 'pane:req-board:123',
      backend: 'local-stream',
      finalText: '右侧面板语音',
      activeClause: '补充一句',
      combinedText: '右侧面板语音补充一句',
      insertOffset: 6,
      hasDraft: true,
      hasContent: true,
      isListening: true,
    },
  };
  assert.equal(matchesVoiceCapture('pane:req-board:123', 'pane:req-board:'), true);
  assert.equal(matchesVoiceCapture('pane:req-board:123', 'companion:composer:'), false);
  const prefixes = ['companion:composer:', 'companion:followup:', 'empty-canvas-chat:', 'requirement-board-empty:', 'comment:new:a1:', 'comment:reply:a2:'];
  for (const prefix of prefixes) {
    const other = resolveInlineVoiceFieldState({ voice: voiceOnPane, captureIdPrefix: prefix, text: '原草稿' });
    assert.equal(other.isListening, false, `${prefix} 不得串入 pane 录音态`);
    assert.equal(other.activeClause, '', `${prefix} 不得串入 pane 草稿`);
    assert.equal(other.displayText, '原草稿', `${prefix} 必须保留自身草稿`);
  }
  const owner = resolveInlineVoiceFieldState({ voice: voiceOnPane, captureIdPrefix: 'pane:req-board:', text: '' });
  assert.equal(owner.isListening, true);
  assert.equal(owner.displayText, '右侧面板语音补充一句');

  const { CommentComposerBar } = await loadBundledModule('src/review/comment-components.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { InlineCommentBubble, InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx', { shimReactDom: true, jsx: 'automatic' });

  const commentVoice = {
    inlineVoiceEnabled: true,
    availability: { visible: true, canRecord: true },
    state: { id: 'comment:new:d-1:99', phase: 'recording', targetKind: 'new', elapsedMs: 1500 },
    levels: [0.5, 0.8, 0.7, 0.4],
    live: { captureId: 'comment:new:d-1:99', backend: 'local-stream', finalText: '按钮间距', activeClause: '再大点', combinedText: '按钮间距再大点', insertOffset: 4, hasDraft: true, hasContent: true, isListening: true },
  };
  const inlineComposerHtml = renderToStaticMarkup(React.createElement(CommentComposerBar, {
    value: '按钮间距',
    testId: 'inline-comment-composer',
    voice: commentVoice,
    captureIdPrefix: 'comment:new:d-1:',
    voiceVisible: true,
    voiceTestId: 'inline-composer-voice-trigger',
    onSubmit: () => {},
  }));
  assert.match(inlineComposerHtml, /data-testid="companion-voice-text-final"[^>]*>按钮间距</);
  assert.match(inlineComposerHtml, /data-testid="companion-voice-text-draft"[^>]*>再大点</);
  assert.match(inlineComposerHtml, /data-testid="voice-mic-bars"/);
  assert.match(inlineComposerHtml, /data-recording="true"/);

  // 新建评论处于内联听写态时保留输入框，绝不切去旧 VoiceComposerCapsule
  const overlayInlineHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    pins: [],
    itemsById: new Map(),
    draft: { type: 'add', id: 'd-1', text: '按钮间距', anchor: { scene: 'b-1', point: { x: 0.5, y: 0.5 } } },
    draftPoint: { x: 200, y: 200 },
    voicePoint: { x: 200, y: 200 },
    bounds: { left: 0, top: 0, right: 1200, bottom: 800 },
    voice: commentVoice,
  }));
  assert.match(overlayInlineHtml, /data-testid="inline-comment-composer"/);
  assert.doesNotMatch(overlayInlineHtml, /data-testid="voice-pill"/);

  // 回复评论处于内联听写态时保留回复输入框，绝不切去旧 VoiceReplyBar
  const replyVoice = {
    inlineVoiceEnabled: true,
    availability: { visible: true, canRecord: true },
    state: { id: 'comment:reply:n-1:88', phase: 'recording', targetKind: 'reply', replyNoteId: 'n-1', elapsedMs: 1200 },
    levels: [0.3, 0.7, 0.6, 0.4],
    live: { captureId: 'comment:reply:n-1:88', backend: 'local-stream', finalText: '同意这个方案', activeClause: '先改按钮', combinedText: '同意这个方案先改按钮', insertOffset: 6, hasDraft: true, hasContent: true, isListening: true },
  };
  const replyInlineHtml = renderToStaticMarkup(React.createElement(InlineCommentBubble, {
    note: { id: 'n-1', text: '主评论', author: '我', createdAt: new Date().toISOString() },
    replying: true,
    replyDraft: { text: '同意这个方案', attachments: [], waiting: 0, error: '' },
    voice: replyVoice,
    onStartReplyVoice: () => {},
    onSendReply: () => {},
  }));
  assert.match(replyInlineHtml, /data-testid="inline-reply-form"/);
  assert.match(replyInlineHtml, /data-testid="companion-voice-text-draft"[^>]*>先改按钮</);
  assert.doesNotMatch(replyInlineHtml, /data-testid="voice-reply-bar"/);

  // 公网评审降级模式：不渲染内联双色镜像，保持旧输入兼容
  const publicComposerHtml = renderToStaticMarkup(React.createElement(CommentComposerBar, {
    value: '只读兼容',
    testId: 'public-comment-composer',
    voice: { ...commentVoice, inlineVoiceEnabled: false },
    captureIdPrefix: 'comment:new:d-1:',
    voiceVisible: false,
    onSubmit: () => {},
  }));
  assert.doesNotMatch(publicComposerHtml, /companion-voice-inline-mirror/);
  assert.doesNotMatch(publicComposerHtml, /voice-mic-bars/);
});

test('[业务] companion-entry-model：平移缩放期间录音胶囊/会话卡柔和隐身并在停稳后无损恢复', () => {
  let state = createCompanionEntryState();
  state = reduceCompanionEntry(state, {
    type: 'SET_ANCHOR',
    anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: 'b-1', rect: { left: 100, top: 100, width: 300, height: 600 } },
  });
  state = reduceCompanionEntry(state, { type: 'OPEN_COMPOSER', side: 'right' });
  state = reduceCompanionEntry(state, { type: 'SET_DIRTY', patch: { isRecording: true, hasText: true } });

  state = reduceCompanionEntry(state, { type: 'GESTURE_START' });
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);
  assert.equal(state.gestureSuppressed, true);
  assert.equal(state.gestureReturnPhase, COMPANION_STATES.COMPOSER);

  // 平移途中短暂丢失 anchor（无 forceClear）不销毁正在进行的语音会话
  state = reduceCompanionEntry(state, { type: 'SET_ANCHOR', anchor: null });
  assert.equal(state.gestureReturnPhase, COMPANION_STATES.COMPOSER);
  assert.equal(state.dirty.isRecording, true);

  state = reduceCompanionEntry(state, { type: 'GESTURE_END' });
  assert.equal(state.phase, COMPANION_STATES.COMPOSER);
  assert.equal(state.gestureSuppressed, false);
  assert.equal(state.dirty.isRecording, true);

  // 会话卡录音态同样完整保留
  state = reduceCompanionEntry(state, { type: 'OPEN_SESSION_CARD', turnId: 't-1', side: 'left' });
  state = reduceCompanionEntry(state, { type: 'GESTURE_START' });
  assert.equal(state.phase, COMPANION_STATES.HIDDEN);
  assert.equal(state.gestureReturnPhase, COMPANION_STATES.SESSION_CARD);
  state = reduceCompanionEntry(state, { type: 'GESTURE_END' });
  assert.equal(state.phase, COMPANION_STATES.SESSION_CARD);
  assert.equal(state.focusTurnId, 't-1');
  assert.equal(state.dirty.isRecording, true);

  // 发送完成后清理 gestureReturnPhase
  state = reduceCompanionEntry(state, { type: 'SUBMIT_SUCCESS' });
  assert.equal(state.gestureReturnPhase, null);
});

test('[业务] 胶囊极简态音字同框、完整会话卡波浪线态、小精灵语音待命与减敏 CSS 降级', async () => {
  const { CompanionCapsule } = await loadBundledModule('src/agents/companion-capsule.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CompanionSessionCard } = await loadBundledModule('src/agents/companion-session-card.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { CompanionPillButton } = await loadBundledModule('src/agents/use-companion-pill-interaction.jsx', { shimReactDom: true, jsx: 'automatic' });

  const voiceMock = {
    inlineVoiceEnabled: true,
    commentDefaultInput: 'voice',
    availability: { visible: true, canRecord: true },
    state: { phase: 'recording', targetKind: 'prompt', elapsedMs: 4200, warned: false },
    levels: [0.2, 0.5, 0.8, 0.4, 0.6, 0.3, 0.7, 0.5, 0.25, 0.4],
    live: {
      finalText: '把首页标题',
      activeClause: '再调大一点',
      combinedText: '把首页标题再调大一点',
      insertOffset: 5,
      hasDraft: true,
      hasContent: true,
      isListening: true,
    },
  };

  // 1. 语音待命小精灵：移除贴纸角标，改为 MiyooAvatar 原生 5 条声纹变形
  const pillHtml = renderToStaticMarkup(React.createElement(CompanionPillButton, {
    pendingAskCount: 0,
    connected: true,
    pillAvatarStatus: 'voice-ready',
    voiceReady: true,
    lookOffset: { x: 0, y: 0 },
    dragTilt: 0,
    settleBlinkNonce: 0,
    contentFadeTransition: { duration: 0.1 },
  }));
  assert.match(pillHtml, /data-voice-ready="true"/);
  assert.doesNotMatch(pillHtml, /companion-pill-voice-dot/);
  assert.match(pillHtml, /data-status="voice-ready"/);
  assert.match(pillHtml, /data-miyoo-layer="voice-bars"/);
  assert.match(pillHtml, /点击开麦，悬停打字/);

  // 2. 胶囊极简态：音字同框（深色定稿 + 浅色半句），右侧仅麦克风（4 根动态声纹竖条）+ 发送，无旧红圈脉冲与停止转文字按钮
  const capsuleHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '把首页标题',
    voice: { ...voiceMock, levels: [0.65, 0.88, 0.72, 0.6] },
    promptVoicePhase: 'recording',
    canSubmit: true,
    onSubmit: () => {},
    onToggleVoice: () => {},
  }));
  assert.match(capsuleHtml, /data-testid="companion-voice-text-final"[^>]*>把首页标题</);
  assert.match(capsuleHtml, /data-testid="companion-voice-text-draft"[^>]*>再调大一点</);
  assert.match(capsuleHtml, /data-testid="companion-voice-trigger"/);
  assert.match(capsuleHtml, /data-recording="true"/);
  assert.match(capsuleHtml, /data-testid="voice-mic-bars"/);
  assert.match(capsuleHtml, /data-voice-mode="loud"/);
  assert.doesNotMatch(capsuleHtml, /ui-voice-mic-ring/);
  assert.match(capsuleHtml, /data-testid="companion-composer-send"/);
  assert.doesNotMatch(capsuleHtml, /data-testid="companion-voice-pill"/);
  assert.doesNotMatch(capsuleHtml, /停止录音并提炼/);

  // 3. 完整会话卡态：同时保留动态波浪声波条与实时转写文字
  const store = createCompanionStreamStore();
  const cardHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-voice-dual',
    voice: { ...voiceMock, levels: [0.18, 0.18, 0.18, 0.18] },
    voiceVisible: true,
    voicePhase: 'recording',
    voiceElapsedMs: 4200,
    onToggleVoice: () => {},
    onSendFollowUp: () => {},
    onClose: () => {},
    store,
  }));
  assert.match(cardHtml, /data-testid="companion-followup-voice-inline"/);
  assert.match(cardHtml, /data-testid="companion-voice-text-final"[^>]*>把首页标题</);
  assert.match(cardHtml, /data-testid="companion-voice-text-draft"[^>]*>再调大一点</);
  assert.match(cardHtml, /data-testid="companion-voice-wave-strip"/);
  assert.match(cardHtml, /<canvas[^>]*class="ui-voice-pill-wave"/);
  assert.match(cardHtml, /data-testid="voice-wave-strip-timer"[^>]*>00:04</);
  assert.match(cardHtml, /data-testid="voice-mic-bars"/);
  assert.match(cardHtml, /data-voice-mode="silent"/);
  assert.doesNotMatch(cardHtml, /ui-voice-mic-ring/);
  assert.doesNotMatch(cardHtml, /停止录音并提炼/);

  // 4. VoiceWaveStrip 与 VoiceMicIcon 受控行为校验
  const { VoiceMicIcon, VoiceWaveStrip } = await loadBundledModule('src/ui/voice-pill.jsx', { shimReactDom: true, jsx: 'automatic' });
  const idleMicHtml = renderToStaticMarkup(React.createElement(VoiceMicIcon, { active: false, size: 16 }));
  assert.doesNotMatch(idleMicHtml, /ui-voice-mic-ring/);
  assert.doesNotMatch(idleMicHtml, /data-testid="voice-mic-bars"/);
  assert.doesNotMatch(idleMicHtml, /data-active="true"/);
  const activeSilentMicHtml = renderToStaticMarkup(React.createElement(VoiceMicIcon, { active: true, size: 16, levels: [0.18, 0.18] }));
  assert.match(activeSilentMicHtml, /data-active="true"/);
  assert.match(activeSilentMicHtml, /data-testid="voice-mic-bars"/);
  assert.match(activeSilentMicHtml, /data-voice-mode="silent"/);
  assert.equal((activeSilentMicHtml.match(/data-voice-bar="/g) || []).length, 4);
  const activeLoudMicHtml = renderToStaticMarkup(React.createElement(VoiceMicIcon, { active: true, size: 16, levels: [0.7, 0.9, 0.85, 0.65] }));
  assert.match(activeLoudMicHtml, /data-voice-mode="loud"/);
  assert.equal((activeLoudMicHtml.match(/data-accent="true"/g) || []).length, 2);
  const warnedStripHtml = renderToStaticMarkup(React.createElement(VoiceWaveStrip, { elapsedMs: 270_000, warned: true }));
  assert.match(warnedStripHtml, /data-warned="true"/);
  assert.match(warnedStripHtml, /04:30/);
});

test('[业务] #299 返修回归：默认语音评论落点防重、降级非流式停录不泄麦、干净 id 防 422、Pane 双框隔离与手改 lockedSegments 保稿', async () => {
  const { createInlineVoiceEditorHandlers, shouldFinalizeCompanionVoice, toggleCompanionPromptVoice } = await import('../../src/review/use-inline-voice-field.mjs');
  const { INITIAL_VOICE_COMMENT_STATE, buildVoiceCommitPatch, reduceVoiceComment } = await import('../../src/review/voice-comment-model.mjs');
  const { InlineReviewOverlay } = await loadBundledModule('src/review/inline-review.jsx', { shimReactDom: true, jsx: 'automatic' });
  const { paneCapsuleVoiceCapturePrefix, paneCardVoiceCapturePrefix, isVoiceResultForPaneCapsule } = await loadBundledModule('src/agents/pane-companion-dock.jsx', { shimReactDom: true, jsx: 'automatic' });

  // P1-1：hideDraftComposer=true 且有草稿时，InlineReviewOverlay 不重复渲染录音落点与旧录音胶囊
  const hiddenOverlayHtml = renderToStaticMarkup(React.createElement(InlineReviewOverlay, {
    visible: true,
    hideDraftComposer: true,
    pins: [],
    itemsById: new Map(),
    draft: { type: 'add', id: 'a-draft-1', text: '', anchor: { scene: 'b-1', point: { x: 0.4, y: 0.4 } } },
    draftPoint: { x: 180, y: 180 },
    voicePoint: { x: 180, y: 180 },
    bounds: { left: 0, top: 0, right: 1200, bottom: 800 },
    voice: {
      inlineVoiceEnabled: true,
      availability: { visible: true, canRecord: true },
      state: { phase: 'recording', id: 'a-draft-1', captureId: 'comment:new:a-draft-1:1', targetKind: 'new', expanded: true },
      live: { captureId: 'comment:new:a-draft-1:1', backend: 'idle', isListening: false },
    },
  }));
  assert.doesNotMatch(hiddenOverlayHtml, /data-testid="voice-recording-pin"/);
  assert.doesNotMatch(hiddenOverlayHtml, /data-testid="inline-voice-composer"/);
  assert.doesNotMatch(hiddenOverlayHtml, /data-testid="inline-comment-composer"/);

  // P1-1：comment-draft 走 toggleCompanionPromptVoice 时使用 comment:new:<id>: 前缀并保持干净 id + 同步保稿
  const starts = [];
  const applied = [];
  toggleCompanionPromptVoice({
    voice: {
      inlineVoiceEnabled: true,
      state: { phase: 'idle' },
      live: { backend: 'idle' },
      startCaptureSession: payload => starts.push(payload),
    },
    target: 'composer',
    captureIdPrefix: 'comment:new:a-clean-1:',
    targetKind: 'new',
    id: 'a-clean-1',
    anchor: { scene: 'b-1', point: { x: 0.2, y: 0.3 } },
    sceneId: 's-1',
    currentText: '',
    onApplyText: next => applied.push(next),
  });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].id, 'a-clean-1');
  assert.match(starts[0].captureId, /^comment:new:a-clean-1:\d+$/);

  // P1-2：降级非流式录音（live.backend === 'idle'）不得误判为内联听写，切换按钮必须调 stopAndSummarize
  let pauseCalls = 0;
  let stopCalls = 0;
  const legacyVoice = {
    inlineVoiceEnabled: true,
    state: { phase: 'recording', id: 'a-legacy-1', captureId: 'comment:new:a-legacy-1:9', targetKind: 'new' },
    live: { captureId: 'comment:new:a-legacy-1:9', backend: 'idle', isListening: false, hasContent: false },
    pauseForManualEdit: () => { pauseCalls += 1; },
    stopAndSummarize: () => { stopCalls += 1; },
  };
  const legacyField = resolveInlineVoiceFieldState({ voice: legacyVoice, captureIdPrefix: 'comment:new:a-legacy-1:', text: '' });
  assert.equal(legacyField.isListening, false);
  assert.equal(legacyField.isLegacyRecording, true);
  toggleCompanionPromptVoice({
    voice: legacyVoice,
    target: 'composer',
    captureIdPrefix: 'comment:new:a-legacy-1:',
    targetKind: 'new',
    id: 'a-legacy-1',
    sceneId: 's-1',
    currentText: '',
    onApplyText: next => applied.push(next),
  });
  assert.equal(pauseCalls, 0);
  assert.equal(stopCalls, 1);

  // P1-2：reduceVoiceComment 区分 id 与 captureId，UPDATE_ANCHOR 命中干净 id 且提交补丁无冒号
  let voiceState = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-clean-42',
    captureId: 'comment:new:a-clean-42:1700000000',
    targetKind: 'new',
    anchor: { scene: 'b-1', point: { x: 0.5, y: 0.5 } },
  });
  voiceState = reduceVoiceComment(voiceState, { type: 'UPDATE_ANCHOR', id: 'a-clean-42', patch: { 'x-anchor': { selector: '#btn' } } });
  assert.deepEqual(voiceState.anchor['x-anchor'], { selector: '#btn' });
  const commitPatch = buildVoiceCommitPatch({ snapshot: voiceState, summary: '调整按钮间距' });
  assert.equal(commitPatch.item.id, 'a-clean-42');
  assert.match(commitPatch.item.id, /^[a-z][a-z0-9_-]{1,63}$/);

  // P1-3：PaneCompanionDock 底部胶囊与展开卡片前缀严格隔离
  const capPrefix = paneCapsuleVoiceCapturePrefix('req-board');
  const cardPrefix = paneCardVoiceCapturePrefix('req-board');
  assert.notEqual(capPrefix, cardPrefix);
  assert.equal(capPrefix, 'pane:req-board:capsule:');
  assert.equal(cardPrefix, 'pane:req-board:card:');
  assert.equal(isVoiceResultForPaneCapsule({ nonce: 1, captureId: `${capPrefix}123` }, 'req-board'), true);
  assert.equal(isVoiceResultForPaneCapsule({ nonce: 2, captureId: `${cardPrefix}123` }, 'req-board'), false);

  // P1-4：暂停后再输入触发 onChange 仍须调用 syncManualEdit 保留 lockedSegments，且空框不可误判 hasContent=true
  const syncedEdits = [];
  const pausedVoice = {
    inlineVoiceEnabled: true,
    state: { phase: 'idle', captureId: 'companion:composer:1' },
    live: { captureId: 'companion:composer:1', backend: 'idle', isListening: false, hasContent: true, finalText: '旧内容', combinedText: '旧内容', hasDraft: false },
    syncManualEdit: (val, caret) => syncedEdits.push({ val, caret }),
  };
  const pausedEmptyField = resolveInlineVoiceFieldState({ voice: pausedVoice, captureIdPrefix: 'companion:composer:', text: '' });
  assert.equal(pausedEmptyField.hasContent, false);
  const handlers = createInlineVoiceEditorHandlers({ voice: pausedVoice, field: pausedEmptyField, onChangeText: () => {} });
  handlers.onChange({ target: { value: '手改 Orca 文案', selectionStart: 9 } });
  assert.deepEqual(syncedEdits, [{ val: '手改 Orca 文案', caret: 9 }]);
  assert.equal(shouldFinalizeCompanionVoice(pausedVoice, 'companion:followup:', false), false);

  // P2-3：严格前缀匹配隔离跨入口结果（同时兼容空 captureId）
  assert.equal(matchesVoiceCapture('empty-canvas-chat:1', 'empty-canvas-chat:'), true);
  assert.equal(matchesVoiceCapture('requirement-board-empty:1', 'empty-canvas-chat:'), false);
  assert.equal(matchesVoiceCapture('companion:composer:1', 'requirement-board-empty:'), false);
  assert.equal(matchesVoiceCapture('pane:req:card:1', 'companion:followup:'), false);
});
