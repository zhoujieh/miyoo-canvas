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
  extractLockedSegmentOnManualEdit,
  extractUnconsumedTranscriptDelta,
  insertTextAtOffset,
  mergeConfirmedAndDraft,
  resamplePcmLinear,
  shouldAutoPauseOnKeyDown,
  shouldTriggerRuntimePrepare,
  splitTextForInlineRender,
} from '../../src/review/voice-companion-model.mjs';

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

  const coord = createVoiceRuntimeCoordinator({ fetchImpl: () => fakeFetch, doc: docStub, baseUrl: 'http://127.0.0.1:40000' });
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

test('[业务] voice-companion-model：0.9s 停顿顺句防抖与手改过期回包丢弃保护', async () => {
  const timers = new Map();
  let nextId = 1;
  const finalized = [];
  let resolveSlow = null;
  const ctrl = createPausePolishController({
    delayMs: VOICE_PAUSE_POLISH_MS,
    polishFn: () => new Promise(resolve => { resolveSlow = resolve; }),
    getContext: () => ({ hotwords: ['MiYoo'], lockedSegments: ['手动修改'] }),
    onFinalize: (text, meta) => finalized.push({ text, meta }),
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: id => timers.delete(id),
  });

  ctrl.schedule('把欧卡圆角调大');
  assert.equal(timers.size, 1);
  const firstTimer = [...timers.values()][0];
  assert.equal(firstTimer.ms, 900);
  firstTimer.fn();
  assert.ok(typeof resolveSlow === 'function');

  // 用户在顺句返回前手改文字，触发 invalidate()
  ctrl.invalidate();
  resolveSlow({ text: '过期顺句结果', source: 'local-llm' });
  await Promise.resolve();
  assert.deepEqual(finalized, []);

  // 正常停顿顺句路径：失败时仍将未定稿半句柔和转正定稿
  const fallbackFinalized = [];
  const fallbackCtrl = createPausePolishController({
    delayMs: VOICE_PAUSE_POLISH_MS,
    polishFn: async () => { throw new Error('timeout'); },
    onFinalize: text => fallbackFinalized.push(text),
    setTimer: fn => { fn(); return 1; },
    clearTimer: () => {},
  });
  fallbackCtrl.schedule('保留这段口述文字');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(fallbackFinalized, ['保留这段口述文字']);

  // 多停顿累计转写防重复：S1 定稿改写为 P1 后，S1S2 仅提取增量 S2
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
  assert.deepEqual(multiFinalized, ['Orca', '，把留白加大']);
  assert.equal(extractUnconsumedTranscriptDelta('嗯欧卡，把留白加大', consumedRaw), '');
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

  // 1. 语音待命小精灵
  const pillHtml = renderToStaticMarkup(React.createElement(CompanionPillButton, {
    pendingAskCount: 0,
    connected: true,
    pillAvatarStatus: 'idle',
    voiceReady: true,
    lookOffset: { x: 0, y: 0 },
    dragTilt: 0,
    settleBlinkNonce: 0,
    contentFadeTransition: { duration: 0.1 },
  }));
  assert.match(pillHtml, /data-voice-ready="true"/);
  assert.match(pillHtml, /data-testid="companion-pill-voice-dot"/);
  assert.match(pillHtml, /点击开麦，悬停打字/);

  // 2. 胶囊极简态：音字同框（深色定稿 + 浅色半句），右侧仅麦克风（脉冲）+ 发送，无 VoicePill 与停止转文字按钮
  const capsuleHtml = renderToStaticMarkup(React.createElement(CompanionCapsule, {
    text: '把首页标题',
    voice: voiceMock,
    promptVoicePhase: 'recording',
    canSubmit: true,
    onSubmit: () => {},
    onToggleVoice: () => {},
  }));
  assert.match(capsuleHtml, /data-testid="companion-voice-text-final"[^>]*>把首页标题</);
  assert.match(capsuleHtml, /data-testid="companion-voice-text-draft"[^>]*>再调大一点</);
  assert.match(capsuleHtml, /data-testid="companion-voice-trigger"/);
  assert.match(capsuleHtml, /data-recording="true"/);
  assert.match(capsuleHtml, /ui-voice-mic-ring/);
  assert.match(capsuleHtml, /data-testid="companion-composer-send"/);
  assert.doesNotMatch(capsuleHtml, /data-testid="companion-voice-pill"/);
  assert.doesNotMatch(capsuleHtml, /停止录音并提炼/);

  // 3. 完整会话卡态：同时保留动态波浪声波条与实时转写文字
  const store = createCompanionStreamStore();
  const cardHtml = renderToStaticMarkup(React.createElement(CompanionSessionCard, {
    sceneId: 'scene-voice-dual',
    voice: voiceMock,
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
  assert.doesNotMatch(cardHtml, /停止录音并提炼/);

  // 4. VoiceWaveStrip 与 VoiceMicIcon 受控行为校验
  const { VoiceMicIcon, VoiceWaveStrip } = await loadBundledModule('src/ui/voice-pill.jsx', { shimReactDom: true, jsx: 'automatic' });
  const idleMicHtml = renderToStaticMarkup(React.createElement(VoiceMicIcon, { active: false, size: 16 }));
  assert.doesNotMatch(idleMicHtml, /ui-voice-mic-ring/);
  assert.doesNotMatch(idleMicHtml, /data-active="true"/);
  const warnedStripHtml = renderToStaticMarkup(React.createElement(VoiceWaveStrip, { elapsedMs: 270_000, warned: true }));
  assert.match(warnedStripHtml, /data-warned="true"/);
  assert.match(warnedStripHtml, /04:30/);
});
