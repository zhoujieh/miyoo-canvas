import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  VOICE_WARN_DURATION_MS,
  encodeMonoPcm16Wav,
  isOpenAiCompatibleVoiceUrl,
} from '../../src/review/voice-audio.mjs';
import {
  INITIAL_VOICE_COMMENT_STATE,
  VOICE_AUDIO_UNSUPPORTED_MESSAGE,
  VOICE_MODEL_DOWNLOAD_FAILED_MESSAGE,
  VOICE_MODEL_DOWNLOADING_MESSAGE,
  buildVoiceCommitPatch,
  executeVoiceSummarizeFlow,
  reduceVoiceComment,
  resolveWaitingForModelTransition,
  shouldShowVoiceBeacon,
  startCompanionDictationSafely,
  stopCompanionDictationSafely,
} from '../../src/review/voice-comment-model.mjs';
import {
  finalizeBrowserDictation,
  handleBrowserDictationError,
  isBrowserDictationSupported,
  shouldAutoFinalizeDictationOnEnd,
  startBrowserDictation,
} from '../../src/review/voice-speech-recognition.mjs';

const sampleAnchor = {
  scene: 'home',
  point: { x: 0.4, y: 0.5 },
  device: { w: 390, h: 844 },
  scrollY: 0,
  sceneTitle: '首页',
};

test('[业务] voice-comment：录音时长阈值（<1s 静默取消、<3s 直接作废、≥3s 轻确认、4:30 提醒） → 状态转换准确', () => {
  // 1. <1s 停录静默取消回到 idle
  let state = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-v1',
    anchor: sampleAnchor,
    sceneTabId: 'scene-a',
    startedAt: 1000,
  });
  assert.equal(state.phase, 'recording');
  state = reduceVoiceComment(state, {
    type: 'STOP_CAPTURED',
    blob: { size: 512 },
    mime: 'audio/webm',
    durationMs: 850,
  });
  assert.equal(state.phase, 'idle');
  assert.equal(state.audioBlob, null);

  // 2. <3s 取消直接作废
  state = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-v2',
    anchor: sampleAnchor,
    sceneTabId: 'scene-a',
    startedAt: 1000,
  });
  state = reduceVoiceComment(state, { type: 'TICK', elapsedMs: 2500 });
  state = reduceVoiceComment(state, { type: 'REQUEST_CANCEL', elapsedMs: 2500 });
  assert.equal(state.phase, 'idle');

  // 3. ≥3s 取消进入轻确认，可取消确认继续录音或二次确认作废
  state = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-v3',
    anchor: sampleAnchor,
    sceneTabId: 'scene-a',
    startedAt: 1000,
  });
  state = reduceVoiceComment(state, { type: 'TICK', elapsedMs: 4200 });
  state = reduceVoiceComment(state, { type: 'REQUEST_CANCEL', elapsedMs: 4200 });
  assert.equal(state.phase, 'recording');
  assert.equal(state.confirmCancel, true);

  state = reduceVoiceComment(state, { type: 'KEEP_RECORDING' });
  assert.equal(state.confirmCancel, false);

  // 4分30秒触发轻提醒
  state = reduceVoiceComment(state, { type: 'TICK', elapsedMs: VOICE_WARN_DURATION_MS });
  assert.equal(state.warned, true);

  state = reduceVoiceComment(state, { type: 'REQUEST_CANCEL', elapsedMs: VOICE_WARN_DURATION_MS });
  state = reduceVoiceComment(state, { type: 'CONFIRM_CANCEL' });
  assert.equal(state.phase, 'idle');
});

test('[业务] voice-comment：Esc 优先回缩为头像、切场景保活与全画布全局互斥 → 不中断不覆盖原录音', () => {
  let state = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-active',
    anchor: sampleAnchor,
    sceneTabId: 'scene-1',
    startedAt: 1000,
  });

  // 全局互斥：已有录音时再次 START 不覆盖原 id 与 sceneTabId
  const afterConflict = reduceVoiceComment(state, {
    type: 'START',
    id: 'a-other',
    anchor: { ...sampleAnchor, scene: 'detail' },
    sceneTabId: 'scene-2',
    startedAt: 2000,
  });
  assert.equal(afterConflict.id, 'a-active');
  assert.equal(afterConflict.sceneTabId, 'scene-1');

  // 第 1 下 Esc 回缩为头像态不丢录音
  state = reduceVoiceComment(state, { type: 'ESCAPE' });
  assert.equal(state.phase, 'recording');
  assert.equal(state.expanded, false);

  // 点击头像可随时重新展开
  state = reduceVoiceComment(state, { type: 'EXPAND' });
  assert.equal(state.expanded, true);

  // 画布缩放/平移/点别处触发 COLLAPSE 回缩但继续录音
  state = reduceVoiceComment(state, { type: 'COLLAPSE' });
  assert.equal(state.phase, 'recording');
  assert.equal(state.expanded, false);
});

test('[业务] voice-comment：停录零提前落盘内存态提炼、失败保留音频重试与原子落盘载荷 → 完整闭环', () => {
  const fakeBlob = { size: 4096, type: 'audio/webm' };
  let state = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-voice-ok',
    anchor: sampleAnchor,
    sceneTabId: 'scene-1',
    startedAt: 1000,
  });

  // 停录 ≥1s 进入前端内存态 summarizing
  state = reduceVoiceComment(state, {
    type: 'STOP_CAPTURED',
    blob: fakeBlob,
    mime: 'audio/webm',
    durationMs: 3600,
    createdAt: '2026-12-20T10:00:00.000Z',
  });
  assert.equal(state.phase, 'summarizing');
  assert.equal(state.audioBlob, fakeBlob);

  // 提炼失败进入 error 态但保留内存音频供重试
  state = reduceVoiceComment(state, { type: 'SUMMARIZE_ERROR', error: '网络超时' });
  assert.equal(state.phase, 'error');
  assert.equal(state.error, '网络超时');
  assert.equal(state.audioBlob, fakeBlob);

  // 点击重试切回 summarizing
  state = reduceVoiceComment(state, { type: 'RETRY_SUMMARIZE' });
  assert.equal(state.phase, 'summarizing');
  assert.equal(state.error, '');
  assert.equal(state.audioBlob, fakeBlob);

  // 原子落盘请求体包含 text、x-transcript 与带 durationMs 的音频附件
  const patch = buildVoiceCommitPatch({
    snapshot: state,
    summary: '底部主按钮高度改为 44px',
    transcript: '嗯我觉得底部主按钮有点矮，改成 44px 吧',
    attachment: { id: '11111111-1111-4111-8111-111111111111', kind: 'audio', name: '语音.webm', mime: 'audio/webm', durationMs: 3600 },
    author: '评审员',
    createdAt: state.createdAt,
  });
  assert.equal(patch.op, 'add');
  assert.equal(patch.item.id, 'a-voice-ok');
  assert.equal(patch.item.text, '底部主按钮高度改为 44px');
  assert.equal(patch.item['x-transcript'], '嗯我觉得底部主按钮有点矮，改成 44px 吧');
  assert.equal(patch.item['x-attachments'][0].durationMs, 3600);

  // 落盘成功后释放内存音频回到 idle
  state = reduceVoiceComment(state, { type: 'COMMIT_SUCCESS' });
  assert.equal(state.phase, 'idle');
  assert.equal(state.audioBlob, null);
});

test('[业务] voice-audio：16-bit 单声道 WAV 编码与 OpenAI 兼容端点识别 → 输出合规容器', () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const wav = encodeMonoPcm16Wav(samples, 16000);
  assert.equal(wav.byteLength, 44 + samples.length * 2);
  const header = Buffer.from(wav.buffer, wav.byteOffset, 12).toString('ascii');
  assert.equal(header.slice(0, 4), 'RIFF');
  assert.equal(header.slice(8, 12), 'WAVE');

  assert.equal(isOpenAiCompatibleVoiceUrl('https://api.openai.com/v1', 'gpt-4o-audio-preview'), true);
  assert.equal(isOpenAiCompatibleVoiceUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini-2.5-flash'), false);
});

test('[业务] voice-comment：回复语音态收起气泡展示顶角入口且错误态可 dismiss 释放全局互斥锁（#174）', () => {
  let state = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-reply-voice-1',
    targetKind: 'reply',
    replyNoteId: 'note-42',
    sceneTabId: 'scene-1',
    startedAt: 1000,
  });

  // 同场景且目标气泡仍打开：不显示顶角恢复入口
  assert.equal(shouldShowVoiceBeacon(state, { currentSceneTabId: 'scene-1', activeAnnotationId: 'note-42' }), false);
  // 同场景收起目标气泡（active 为 null 或切到其他评论）：显示顶角恢复入口
  assert.equal(shouldShowVoiceBeacon(state, { currentSceneTabId: 'scene-1', activeAnnotationId: null }), true);
  assert.equal(shouldShowVoiceBeacon(state, { currentSceneTabId: 'scene-1', activeAnnotationId: 'note-99' }), true);
  // 跨场景：显示顶角恢复入口
  assert.equal(shouldShowVoiceBeacon(state, { currentSceneTabId: 'scene-2', activeAnnotationId: 'note-42' }), true);

  // 停录提炼失败后仍保持回复错误态；点击关闭（DISMISS）释放全局互斥锁，可重新发起新录音
  state = reduceVoiceComment(state, {
    type: 'STOP_CAPTURED',
    blob: { size: 2048, type: 'audio/webm' },
    mime: 'audio/webm',
    durationMs: 2500,
  });
  state = reduceVoiceComment(state, { type: 'SUMMARIZE_ERROR', error: '服务超时' });
  assert.equal(state.phase, 'error');
  assert.equal(shouldShowVoiceBeacon(state, { currentSceneTabId: 'scene-1', activeAnnotationId: null }), true);

  // 未 dismiss 前全局互斥锁阻止新录音
  const blocked = reduceVoiceComment(state, {
    type: 'START',
    id: 'a-new-2',
    anchor: sampleAnchor,
    sceneTabId: 'scene-1',
    startedAt: 5000,
  });
  assert.equal(blocked.id, 'a-reply-voice-1');

  // dismiss 后回到 idle，全局互斥锁释放
  state = reduceVoiceComment(state, { type: 'DISMISS' });
  assert.equal(state.phase, 'idle');
  assert.equal(shouldShowVoiceBeacon(state, { currentSceneTabId: 'scene-1', activeAnnotationId: null }), false);

  const restarted = reduceVoiceComment(state, {
    type: 'START',
    id: 'a-new-2',
    anchor: sampleAnchor,
    sceneTabId: 'scene-1',
    startedAt: 5000,
  });
  assert.equal(restarted.phase, 'recording');
  assert.equal(restarted.id, 'a-new-2');
});

test('[业务] voice-speech-recognition：零 Key 原生听写直接产出纯文本且不发提炼请求、空结果与错误安全退回（#186）', async () => {
  assert.equal(isBrowserDictationSupported({}), false);

  let lastInstance = null;
  class MockSpeechRecognition {
    constructor() {
      this.continuous = false;
      this.interimResults = false;
      this.lang = '';
      this.started = false;
      this.aborted = false;
      lastInstance = this;
    }
    start() { this.started = true; }
    stop() { this.onend?.(); }
    abort() { this.aborted = true; }
  }
  const fakeWin = { webkitSpeechRecognition: MockSpeechRecognition, navigator: { language: 'zh-CN' } };
  assert.equal(isBrowserDictationSupported(fakeWin), true);

  // 1. 正常听写：产出纯文本、不发 fetch、无附件/无逐字稿
  let fetchCalled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => { fetchCalled = true; throw new Error('不应调用 fetch'); };
  try {
    const dict = startBrowserDictation({ win: fakeWin });
    assert.equal(lastInstance.continuous, true);
    assert.equal(lastInstance.interimResults, true);
    assert.equal(lastInstance.lang, 'zh-CN');
    lastInstance.onresult({
      results: [
        Object.assign([{ transcript: '把顶部导航' }], { isFinal: true }),
        Object.assign([{ transcript: '高度调成 48px' }], { isFinal: false }),
      ],
    });

    const commits = [];
    let successCount = 0;
    const res = await finalizeBrowserDictation({
      dictation: dict,
      snapshot: { id: 'a-dict-1', targetKind: 'new', anchor: sampleAnchor, createdAt: '2026-12-21T00:00:00.000Z' },
      durationMs: 2200,
      onCommitVoice: async payload => { commits.push(payload); return true; },
      onCommitSuccess: () => { successCount += 1; },
    });
    assert.equal(fetchCalled, false);
    assert.equal(res.committed, true);
    assert.equal(successCount, 1);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].summary, '把顶部导航高度调成 48px');
    assert.equal(commits[0].transcript, '');
    assert.equal(commits[0].attachment, null);
    const patch = buildVoiceCommitPatch({ snapshot: commits[0].snapshot, summary: commits[0].summary, transcript: '', attachment: null });
    assert.equal(patch.item.text, '把顶部导航高度调成 48px');
    assert.equal(patch.item['x-attachments'], undefined);

    // 2. 空结果退回轻提示，不落盘
    const dictEmpty = startBrowserDictation({ win: fakeWin });
    const statuses = [];
    let dismissed = 0;
    const emptyRes = await finalizeBrowserDictation({
      dictation: dictEmpty,
      snapshot: { id: 'a-dict-2', targetKind: 'new', anchor: sampleAnchor },
      durationMs: 2000,
      onCommitVoice: async () => { throw new Error('空结果不应落盘'); },
      onStatus: msg => statuses.push(msg),
      onDismiss: () => { dismissed += 1; },
    });
    assert.equal(emptyRes.committed, false);
    assert.equal(emptyRes.reason, 'empty');
    assert.equal(dismissed, 1);
    assert.ok(statuses[0].includes('未识别'));

    // 3. 权限拒绝 / 网络错误回调轻提示，不锁死
    const errors = [];
    const dictErr = startBrowserDictation({
      win: fakeWin,
      onError: err => errors.push(err),
    });
    lastInstance.onerror({ error: 'not-allowed' });
    assert.equal(errors.length, 1);
    assert.ok(errors[0].message.includes('麦克风'));
    dictErr.cancel();
    assert.equal(lastInstance.aborted, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('[业务] voice-speech-recognition：异步报错回退原落点文本框、取消确认防误提交与停顿续录拼接（#186）', async () => {
  let instance = null;
  class KeepAliveMockRecognition {
    constructor() {
      this.startCount = 0;
      this.aborted = false;
      instance = this;
    }
    start() { this.startCount += 1; }
    stop() { this.onend?.(); }
    abort() { this.aborted = true; }
  }
  const fakeWin = { SpeechRecognition: KeepAliveMockRecognition, navigator: { language: 'zh-CN' } };

  // 1. P1-1：异步触发 network / not-allowed 释放互斥锁并精准回调 onFallbackToText 携带原 anchor 与 draftText
  let state = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-fallback-1',
    anchor: sampleAnchor,
    draftText: '已有草稿',
    sceneTabId: 'scene-1',
    startedAt: 1000,
  });
  const fallbacks = [];
  const statuses = [];
  let cleaned = 0;
  const dictErr = startBrowserDictation({
    win: fakeWin,
    onError: ({ message }) => {
      handleBrowserDictationError({
        snapshot: state,
        message,
        cleanupCapture: () => { cleaned += 1; dictErr.cancel(); },
        onDismiss: () => { state = reduceVoiceComment(state, { type: 'DISMISS' }); },
        onFallbackToText: snap => fallbacks.push(snap),
        onStatus: msg => statuses.push(msg),
      });
    },
  });
  instance.onerror({ error: 'network' });
  assert.equal(state.phase, 'idle');
  assert.equal(cleaned, 1);
  assert.equal(fallbacks.length, 1);
  assert.deepEqual(fallbacks[0].anchor, sampleAnchor);
  assert.equal(fallbacks[0].draftText, '已有草稿');
  assert.ok(statuses[0].includes('文本输入'));

  // 2. P1-2a：confirmCancel === true 时触发 onEnd 绝不自动提交落盘
  let cancelConfirmState = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-cancel-guard',
    anchor: sampleAnchor,
    sceneTabId: 'scene-1',
    startedAt: 1000,
  });
  assert.equal(shouldAutoFinalizeDictationOnEnd(cancelConfirmState), true);
  cancelConfirmState = reduceVoiceComment(cancelConfirmState, { type: 'REQUEST_CANCEL', elapsedMs: 4000 });
  assert.equal(cancelConfirmState.confirmCancel, true);
  assert.equal(shouldAutoFinalizeDictationOnEnd(cancelConfirmState), false);

  // 3. P1-2b：停顿触发被动 onend 时自动续录拼接前后两段文字且不提前触发 onEnd
  let prematureEnds = 0;
  const dictKeepAlive = startBrowserDictation({
    win: fakeWin,
    onEnd: () => { prematureEnds += 1; },
  });
  assert.equal(instance.startCount, 1);
  instance.onresult({ results: [Object.assign([{ transcript: '第一段意见，' }], { isFinal: true })] });
  // 模拟停顿导致浏览器被动触发 onend
  instance.onend();
  assert.equal(prematureEnds, 0);
  assert.equal(instance.startCount, 2);
  // 续录后继续识别第二段
  instance.onresult({ results: [Object.assign([{ transcript: '第二段补充' }], { isFinal: true })] });
  const stopped = await dictKeepAlive.stop();
  assert.equal(stopped.text, '第一段意见，第二段补充');
  assert.equal(prematureEnds, 0);
});

test('[业务] voice-comment：纯文本网关自动兜底（伴随听写转 JSON 提炼）、明确错误提示与伴随听写异常隔离（#186）', async () => {
  const fakeDoc = { querySelector: () => ({ getAttribute: () => 'b'.repeat(64) }) };
  const fakeBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });

  // 1. 音频直出返回 audioUnsupported 且有 companionTranscript：无缝二次调用 JSON 文本提炼，保留逐字稿
  const requests = [];
  const fallbackOutcome = await executeVoiceSummarizeFlow({
    snapshot: { audioBlob: fakeBlob, companionTranscript: '嗯把提交按钮改成主色蓝' },
    baseMime: 'audio/webm',
    serverMode: 'local',
    doc: fakeDoc,
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers, body: init.body });
      if (requests.length === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: 'empty', summary: '', transcript: '', audioUnsupported: true }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', summary: '提交按钮改为主色蓝', transcript: '把提交按钮改成主色蓝' }),
      };
    },
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].headers['Content-Type'], 'audio/webm');
  assert.equal(requests[1].headers['Content-Type'], 'application/json');
  assert.equal(requests[1].headers['X-Miyoo-Page-Token'], 'b'.repeat(64));
  assert.deepEqual(JSON.parse(requests[1].body), { transcript: '嗯把提交按钮改成主色蓝' });
  assert.deepEqual(fallbackOutcome, {
    kind: 'ok',
    summary: '提交按钮改为主色蓝',
    transcript: '把提交按钮改成主色蓝',
  });

  // 2. audioUnsupported 且无 companionTranscript：返回明确错误提示，绝不误报静音 empty
  const unsupportedOutcome = await executeVoiceSummarizeFlow({
    snapshot: { audioBlob: fakeBlob, companionTranscript: '' },
    baseMime: 'audio/webm',
    serverMode: 'local',
    doc: fakeDoc,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'empty', summary: '', transcript: '', audioUnsupported: true }),
    }),
  });
  assert.deepEqual(unsupportedOutcome, {
    kind: 'error',
    message: VOICE_AUDIO_UNSUPPORTED_MESSAGE,
  });

  // 3. 伴随听写启动或停止抛错不影响主 MediaRecorder 录音，安全回退 null / 空串
  const safeStart = startCompanionDictationSafely({
    enabled: true,
    startDictation: () => { throw new Error('speech service offline'); },
  });
  assert.equal(safeStart, null);

  let cancelCalled = false;
  const safeText = await stopCompanionDictationSafely({
    stop: async () => { throw new Error('stop failed'); },
    cancel: () => { cancelCalled = true; },
  });
  assert.equal(safeText, '');
  assert.equal(cancelCalled, true);
});

test('[业务] voice-comment：422 VOICE_AUDIO_NEEDS_WAV 自动转 WAV 重试一次成功且防死循环（#189）', async () => {
  const fakeDoc = { querySelector: () => ({ getAttribute: () => 'c'.repeat(64) }) };
  const fakeWebm = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });
  const fakeWav = new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' });

  // 1. 首次返回 422 VOICE_AUDIO_NEEDS_WAV -> 自动转 WAV 重试一次成功（即使有 companionTranscript 也优先走 WAV）
  const calls = [];
  let transcodeCount = 0;
  const okOutcome = await executeVoiceSummarizeFlow({
    snapshot: { audioBlob: fakeWebm, companionTranscript: '伴随听写备用' },
    baseMime: 'audio/webm',
    serverMode: 'local',
    doc: fakeDoc,
    transcodeToWav: async blob => {
      assert.equal(blob, fakeWebm);
      transcodeCount += 1;
      return fakeWav;
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, contentType: init.headers['Content-Type'], body: init.body });
      if (calls.length === 1) {
        return {
          ok: false,
          status: 422,
          json: async () => ({ code: 'VOICE_AUDIO_NEEDS_WAV', message: '需要 WAV 音频格式以进行本地转写' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', summary: '顶部导航高度改为 48px', transcript: '顶部导航高度改成 48px' }),
      };
    },
  });
  assert.equal(transcodeCount, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].contentType, 'audio/webm');
  assert.equal(calls[1].contentType, 'audio/wav');
  assert.equal(calls[1].body, fakeWav);
  assert.deepEqual(okOutcome, {
    kind: 'ok',
    summary: '顶部导航高度改为 48px',
    transcript: '顶部导航高度改成 48px',
  });

  // 1.1 WAV 解码异常且存在伴随听写时自动降级走 JSON 文本提炼（P2-2）
  const fallbackCalls = [];
  const decodeFallbackOutcome = await executeVoiceSummarizeFlow({
    snapshot: { audioBlob: fakeWebm, companionTranscript: '把主按钮改为圆角' },
    baseMime: 'audio/webm',
    serverMode: 'local',
    doc: fakeDoc,
    transcodeToWav: async () => {
      throw new Error('decodeAudioData failed');
    },
    fetchImpl: async (_url, init) => {
      fallbackCalls.push(init.headers['Content-Type']);
      if (fallbackCalls.length === 1) {
        return {
          ok: false,
          status: 422,
          json: async () => ({ code: 'VOICE_AUDIO_NEEDS_WAV', message: '需要 WAV 音频格式以进行本地转写' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', summary: '主按钮改为圆角', transcript: '把主按钮改为圆角' }),
      };
    },
  });
  assert.deepEqual(fallbackCalls, ['audio/webm', 'application/json']);
  assert.deepEqual(decodeFallbackOutcome, {
    kind: 'ok',
    summary: '主按钮改为圆角',
    transcript: '把主按钮改为圆角',
  });

  // 2. 重试后仍返回 422 VOICE_AUDIO_NEEDS_WAV -> 最多重试 1 次防死循环，直接抛错
  let loopCalls = 0;
  let loopTranscode = 0;
  await assert.rejects(
    executeVoiceSummarizeFlow({
      snapshot: { audioBlob: fakeWebm, companionTranscript: '' },
      baseMime: 'audio/webm',
      serverMode: 'local',
      doc: fakeDoc,
      transcodeToWav: async () => {
        loopTranscode += 1;
        return fakeWav;
      },
      fetchImpl: async () => {
        loopCalls += 1;
        return {
          ok: false,
          status: 422,
          json: async () => ({ code: 'VOICE_AUDIO_NEEDS_WAV', message: '需要 WAV 音频格式以进行本地转写' }),
        };
      },
    }),
    /需要 WAV 音频格式/,
  );
  assert.equal(loopTranscode, 1);
  assert.equal(loopCalls, 2);
});

test('[业务] voice-speech-recognition：默认 stopTimeoutMs 放宽至 2500ms 且正常 onend 立即返回（#189）', async t => {
  const scheduled = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  globalThis.setTimeout = (fn, ms) => {
    const handle = { fn, ms, cleared: false };
    scheduled.push(handle);
    return handle;
  };
  globalThis.clearTimeout = handle => {
    if (handle) handle.cleared = true;
  };

  let instance = null;
  class FakeSpeechRecognition {
    constructor() {
      instance = this;
    }
    start() {}
    stop() {
      // 模拟正常 onend 立刻触发（不等待 2500ms 超时）
      queueMicrotask(() => this.onend?.());
    }
    abort() {}
  }

  const dictation = startBrowserDictation({
    win: { SpeechRecognition: FakeSpeechRecognition, navigator: { language: 'zh-CN' } },
  });
  instance.onresult({ results: [Object.assign([{ transcript: '按钮圆角改为 8px' }], { isFinal: true })] });
  const stopped = await dictation.stop();
  assert.equal(stopped.text, '按钮圆角改为 8px');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 2500);
  assert.equal(scheduled[0].cleared, true);
});

test('[业务] voice-comment：waitingForModel 状态流转、自动续跑防重与失败/取消回落 → 闭环准确（#192）', () => {
  const fakeBlob = { size: 2048, type: 'audio/webm' };
  let state = reduceVoiceComment(INITIAL_VOICE_COMMENT_STATE, {
    type: 'START',
    id: 'a-wait-model-1',
    anchor: sampleAnchor,
    sceneTabId: 'scene-1',
    startedAt: 1000,
  });
  state = reduceVoiceComment(state, {
    type: 'STOP_CAPTURED',
    blob: fakeBlob,
    mime: 'audio/webm',
    durationMs: 2600,
    createdAt: '2026-12-21T06:00:00.000Z',
  });
  assert.equal(state.waitingForModel, false);

  // 进入 waitingForModel 态：保持 phase === 'error'（兼容卡片挂载）且保留录音快照
  state = reduceVoiceComment(state, { type: 'WAITING_FOR_MODEL' });
  assert.equal(state.phase, 'error');
  assert.equal(state.waitingForModel, true);
  assert.equal(state.error, VOICE_MODEL_DOWNLOADING_MESSAGE);
  assert.equal(state.audioBlob, fakeBlob);

  // 自动迁移决策：downloading 等待、ready 续跑、error/not_installed 回落失败
  assert.equal(resolveWaitingForModelTransition(state, 'downloading'), 'wait');
  assert.equal(resolveWaitingForModelTransition(state, 'ready'), 'resume');
  assert.equal(resolveWaitingForModelTransition(state, 'error'), 'fail');
  assert.equal(resolveWaitingForModelTransition(state, 'not_installed'), 'fail');

  // 下载失败/取消：清除 waitingForModel，回落常规 error 态并保留录音供手动重试
  const failed = reduceVoiceComment(state, {
    type: 'MODEL_WAIT_FAILED',
    error: VOICE_MODEL_DOWNLOAD_FAILED_MESSAGE,
  });
  assert.equal(failed.phase, 'error');
  assert.equal(failed.waitingForModel, false);
  assert.equal(failed.error, VOICE_MODEL_DOWNLOAD_FAILED_MESSAGE);
  assert.equal(failed.audioBlob, fakeBlob);
  assert.equal(resolveWaitingForModelTransition(failed, 'ready'), 'none');

  // ready 触发自动续跑：RETRY_SUMMARIZE 切回 summarizing 并复位 waitingForModel
  const resumed = reduceVoiceComment(state, { type: 'RETRY_SUMMARIZE' });
  assert.equal(resumed.phase, 'summarizing');
  assert.equal(resumed.waitingForModel, false);
  assert.equal(resumed.error, '');
  assert.equal(resumed.audioBlob, fakeBlob);

  // 普通错误态或关闭时均复位 waitingForModel
  const normalErr = reduceVoiceComment(resumed, { type: 'SUMMARIZE_ERROR', error: '网络异常' });
  assert.equal(normalErr.waitingForModel, false);
  const dismissed = reduceVoiceComment(state, { type: 'DISMISS' });
  assert.equal(dismissed.phase, 'idle');
  assert.equal(dismissed.waitingForModel, false);
  assert.equal(dismissed.audioBlob, null);
});

test('[业务] voice-comment-ui：VoiceReplyBar 仅在 summarizing 渲染极光层且 voice-pill.css 无未定义 --colors-accent（#174）', async () => {
  const { VoiceReplyBar, VoiceRecordingPin } = await loadBundledModule('src/review/voice-comment-ui.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const baseVoice = {
    levels: [],
    stopAndSummarize: () => {},
    requestCancel: () => {},
    confirmCancel: () => {},
    keepRecording: () => {},
    retry: () => {},
    dismiss: () => {},
  };

  const summarizingHtml = renderToStaticMarkup(
    React.createElement(VoiceReplyBar, {
      voice: { ...baseVoice, state: { ...INITIAL_VOICE_COMMENT_STATE, phase: 'summarizing' } },
    }),
  );
  assert.match(summarizingHtml, /data-aurora-active="true"/);
  assert.match(summarizingHtml, /data-testid="voice-reply-aurora"/);

  const recordingHtml = renderToStaticMarkup(
    React.createElement(VoiceReplyBar, {
      voice: { ...baseVoice, state: { ...INITIAL_VOICE_COMMENT_STATE, phase: 'recording' } },
    }),
  );
  assert.doesNotMatch(recordingHtml, /data-aurora-active="true"/);
  assert.doesNotMatch(recordingHtml, /data-testid="voice-reply-aurora"/);

  const waitingHtml = renderToStaticMarkup(
    React.createElement(VoiceReplyBar, {
      voice: {
        ...baseVoice,
        state: { ...INITIAL_VOICE_COMMENT_STATE, phase: 'error', waitingForModel: true },
      },
    }),
  );
  assert.doesNotMatch(waitingHtml, /data-aurora-active="true"/);
  assert.doesNotMatch(waitingHtml, /data-testid="voice-reply-aurora"/);

  const errorHtml = renderToStaticMarkup(
    React.createElement(VoiceReplyBar, {
      voice: {
        ...baseVoice,
        state: { ...INITIAL_VOICE_COMMENT_STATE, phase: 'error', waitingForModel: false, error: '失败' },
      },
    }),
  );
  assert.doesNotMatch(errorHtml, /data-aurora-active="true"/);
  assert.doesNotMatch(errorHtml, /data-testid="voice-reply-aurora"/);

  const recordingPinHtml = renderToStaticMarkup(
    React.createElement(VoiceRecordingPin, {
      point: { x: 10, y: 20 },
      authorProfile: { name: '阿杰' },
      phase: 'recording',
      expanded: true,
    }),
  );
  assert.match(recordingPinHtml, /data-testid="voice-pin-aurora"/);
  assert.match(recordingPinHtml, /data-aurora-variant="toolbar"/);

  const summarizingPinHtml = renderToStaticMarkup(
    React.createElement(VoiceRecordingPin, {
      point: { x: 10, y: 20 },
      authorProfile: { name: '阿杰' },
      phase: 'summarizing',
    }),
  );
  assert.doesNotMatch(summarizingPinHtml, /data-testid="voice-pin-aurora"/);

  const css = await readFile(new URL('../../src/ui/voice-pill.css', import.meta.url), 'utf8');
  assert.equal(css.includes('--colors-accent'), false);
});


