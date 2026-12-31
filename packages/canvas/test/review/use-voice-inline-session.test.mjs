import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeMediaStream(onStop = () => {}) {
  const tracks = [{ stop: onStop, addEventListener() {}, removeEventListener() {} }];
  return { getTracks: () => tracks, getAudioTracks: () => tracks };
}

async function withVoiceDom(run) {
  const { window, document } = parseHTML('<!doctype html><html><body><div id="workspace-panel-canvas"><div id="root"></div></div></body></html>');
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:1234', pathname: '/', search: '', hash: '' },
  });
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  const storageMap = new Map();
  window.localStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: k => { storageMap.delete(k); },
  };

  let getUserMediaCalls = 0;
  let nextMediaFactory = async () => makeMediaStream();
  const fakeNavigator = {
    mediaDevices: {
      getUserMedia: (...args) => {
        getUserMediaCalls += 1;
        return nextMediaFactory(...args);
      },
    },
  };

  let mediaRecorderCount = 0;
  class FakeMediaRecorder {
    static isTypeSupported() { return true; }
    constructor() { mediaRecorderCount += 1; this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; }
    addEventListener() {}
    removeEventListener() {}
  }
  window.MediaRecorder = FakeMediaRecorder;

  const processors = [];
  class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.destination = {}; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createAnalyser() {
      return { fftSize: 64, smoothingTimeConstant: 0.7, frequencyBinCount: 32, getByteFrequencyData() {}, connect() {}, disconnect() {} };
    }
    createScriptProcessor() {
      const node = { onaudioprocess: null, connect() {}, disconnect() {} };
      processors.push(node);
      return node;
    }
    async close() {}
  }

  const sessionActions = [];
  let sessionSeq = 0;
  let finishDelay = null;
  let polishHandler = async body => ({ ok: true, text: `${body.text}（已顺句）`, runtimeState: 'ready' });
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/api/voice/stream/status') || u.includes('/api/voice/polish/status')) {
      return { ok: true, json: async () => ({ state: 'ready', supported: true, offlineReady: true, running: true }) };
    }
    if (u.includes('/api/voice/stream/session')) {
      const body = init.body ? JSON.parse(init.body) : {};
      sessionActions.push({ ...body, aborted: Boolean(init.signal?.aborted) });
      if (body.action === 'start') {
        sessionSeq += 1;
        return { ok: true, json: async () => ({ sessionId: `vs_${sessionSeq}` }) };
      }
      if (body.action === 'chunk') {
        return { ok: true, json: async () => ({ text: '实时草稿片段', isFinal: false }) };
      }
      if (body.action === 'finish') {
        if (finishDelay) await finishDelay.promise;
        if (init.signal?.aborted) throw new Error('aborted');
        return { ok: true, json: async () => ({ text: '末段权威定稿', empty: false, isFinal: true }) };
      }
      return { ok: true, json: async () => ({ status: 'cancelled', empty: true, text: '' }) };
    }
    if (u.includes('/api/voice/polish')) {
      const body = init.body ? JSON.parse(init.body) : {};
      const payload = await polishHandler(body, init.signal);
      return { ok: true, json: async () => payload };
    }
    return { ok: true, json: async () => ({}) };
  };

  const winProxy = new Proxy(window, {
    get(target, prop) {
      if (prop === 'navigator') return fakeNavigator;
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const keys = ['window', 'document', 'navigator', 'localStorage', 'MediaRecorder', 'AudioContext', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'matchMedia', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = {};
  for (const k of keys) prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  for (const [k, v] of [['window', winProxy], ['document', document], ['navigator', fakeNavigator], ['localStorage', window.localStorage], ['MediaRecorder', FakeMediaRecorder], ['AudioContext', FakeAudioContext], ['HTMLElement', window.HTMLElement], ['Element', window.Element], ['Node', window.Node], ['Event', window.Event], ['KeyboardEvent', window.Event], ['MouseEvent', window.MouseEvent], ['matchMedia', window.matchMedia], ['ResizeObserver', window.ResizeObserver], ['requestAnimationFrame', window.requestAnimationFrame], ['cancelAnimationFrame', window.cancelAnimationFrame], ['fetch', fakeFetch], ['IS_REACT_ACT_ENVIRONMENT', true]]) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  try {
    return await run({
      document, act: React.act, processors, sessionActions,
      getStats: () => ({ getUserMediaCalls, mediaRecorderCount }),
      setNextMediaFactory: fn => { nextMediaFactory = fn; },
      setFinishDelay: d => { finishDelay = d; },
      setPolishHandler: fn => { polishHandler = fn; },
    });
  } finally {
    for (const k of keys) {
      if (prev[k]) Object.defineProperty(globalThis, k, prev[k]);
      else delete globalThis[k];
    }
  }
}

test('[业务] useVoiceComment：声波与计时写入外部 Store → 顶层宿主零重绘', async () => {
  await withVoiceDom(async ({ document, act }) => {
    const { useVoiceComment } = await loadBundledModule('src/review/use-voice-comment.jsx', { jsx: 'automatic' });
    const { useVoiceFieldState } = await loadBundledModule('src/review/use-inline-voice-field.mjs', { jsx: 'automatic' });
    const { VoicePill } = await loadBundledModule('src/ui/voice-pill.jsx', { jsx: 'automatic' });

    let hostRenders = 0;
    let ownerFieldRenders = 0;
    let bystanderFieldRenders = 0;
    let pillRenders = 0;
    let voiceApi = null;

    const OwnerField = React.memo(function OwnerField({ voice }) {
      ownerFieldRenders += 1;
      const st = useVoiceFieldState({ voice, captureIdPrefix: 'companion:composer:', text: '' });
      return React.createElement('span', { 'data-testid': 'owner-draft' }, st.displayText);
    });
    const BystanderField = React.memo(function BystanderField({ voice }) {
      bystanderFieldRenders += 1;
      const st = useVoiceFieldState({ voice, captureIdPrefix: 'pane:req:', text: '' });
      return React.createElement('span', { 'data-testid': 'bystander-draft' }, st.displayText);
    });
    const PillLeaf = React.memo(function PillLeaf({ telemetryStore }) {
      pillRenders += 1;
      return React.createElement(VoicePill, { phase: 'recording', telemetryStore });
    });

    function WorkspaceHost() {
      hostRenders += 1;
      const voice = useVoiceComment({ serverMode: 'local', currentSceneTabId: 's1', voiceSummarizeEnabled: true });
      voiceApi = voice;
      const stableRef = React.useRef(voice);
      stableRef.current = voice;
      const proxyVoice = React.useMemo(() => new Proxy({}, { get: (_t, p) => stableRef.current[p] }), []);
      return React.createElement(
        'div',
        null,
        React.createElement(OwnerField, { voice: proxyVoice }),
        React.createElement(BystanderField, { voice: proxyVoice }),
        React.createElement(PillLeaf, { telemetryStore: voice.telemetryStore }),
      );
    }

    const root = createRoot(document.getElementById('root'));
    try {
      await act(async () => { root.render(React.createElement(WorkspaceHost)); });
      await act(async () => {
        const res = await voiceApi.startCaptureSession({ id: 'c1', captureId: 'companion:composer:1', targetKind: 'prompt' });
        assert.equal(res.ok, true);
      });
      assert.match(document.querySelector('[data-testid="voice-pill"]')?.textContent || '', /0:00/);

      const hostAfterStart = hostRenders;
      const bystanderAfterStart = bystanderFieldRenders;
      const ownerBeforeStream = ownerFieldRenders;

      await act(async () => {
        for (let i = 1; i <= 6; i += 1) {
          voiceApi.telemetryStore.setState({
            levels: new Array(10).fill(0.2 + i * 0.08),
            elapsedMs: i * 500,
          });
        }
        const prevLive = voiceApi.telemetryStore.getState().live;
        voiceApi.telemetryStore.setState({
          live: { ...prevLive, activeClause: '实时听写灰字', combinedText: '实时听写灰字', hasDraft: true, hasContent: true },
        });
      });

      assert.equal(hostRenders, hostAfterStart, '高频声波、计时与流式灰字更新期间 Workspace 顶层 0 重渲染');
      assert.equal(bystanderFieldRenders, bystanderAfterStart, '非归属前缀输入框 0 重渲染');
      assert.ok(ownerFieldRenders > ownerBeforeStream, '归属输入框正常响应局部流式更新');
      assert.equal(pillRenders, 1, 'memo 父包裹层不重绘，仅 VoicePill 内部局部刷新');
      assert.match(document.querySelector('[data-testid="voice-pill"]')?.textContent || '', /0:03/, 'VoicePill 局部订阅实时刷新秒表');
      assert.equal(document.querySelector('[data-testid="owner-draft"]').textContent, '实时听写灰字');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

test('[业务] useVoiceComment：启动窗口期双击重入 → 互斥锁拦截并发开麦', async () => {
  await withVoiceDom(async ({ document, act, getStats, setNextMediaFactory }) => {
    const { useVoiceComment } = await loadBundledModule('src/review/use-voice-comment.jsx', { jsx: 'automatic' });
    const mediaGate = createDeferred();
    let stoppedTracks = 0;
    setNextMediaFactory(() => mediaGate.promise);

    let voiceApi = null;
    function Host() {
      voiceApi = useVoiceComment({ serverMode: 'local', currentSceneTabId: 's1', voiceSummarizeEnabled: true });
      return null;
    }

    const root = createRoot(document.getElementById('root'));
    await act(async () => { root.render(React.createElement(Host)); });

    let firstPromise;
    let secondResult;
    await act(async () => {
      firstPromise = voiceApi.startCaptureSession({ id: 'd1', captureId: 'companion:composer:1', targetKind: 'prompt' });
      await Promise.resolve();
      assert.equal(voiceApi.hasActiveInlineCapture(), true, 'await getUserMedia 空窗期 hasActiveInlineCapture 必须为 true');
      secondResult = await voiceApi.startCaptureSession({ id: 'd2', captureId: 'companion:composer:2', targetKind: 'prompt' });
    });

    assert.deepEqual(secondResult, { ok: false, busy: true });

    await act(async () => {
      mediaGate.resolve(makeMediaStream(() => { stoppedTracks += 1; }));
      const firstResult = await firstPromise;
      assert.equal(firstResult.ok, true);
    });
    assert.equal(getStats().getUserMediaCalls, 1, '双击并发仅允许发起 1 次系统麦克风请求');
    assert.equal(stoppedTracks, 0);
    await act(async () => { root.unmount(); });
    assert.equal(stoppedTracks, 1, '卸载时释放已开启的麦克风音轨');
  });
});

test('[业务] useVoiceComment：getUserMedia 等待期按 Esc → 晚到音轨销毁不复活', async () => {
  await withVoiceDom(async ({ document, act, getStats, sessionActions, setNextMediaFactory }) => {
    const { useVoiceComment } = await loadBundledModule('src/review/use-voice-comment.jsx', { jsx: 'automatic' });
    const enteredMedia = createDeferred();
    const mediaGate = createDeferred();
    let trackStopped = 0;
    setNextMediaFactory(() => {
      enteredMedia.resolve();
      return mediaGate.promise;
    });

    let voiceApi = null;
    function Host() {
      voiceApi = useVoiceComment({ serverMode: 'local', currentSceneTabId: 's1', voiceSummarizeEnabled: true });
      return null;
    }

    const root = createRoot(document.getElementById('root'));
    try {
      await act(async () => { root.render(React.createElement(Host)); });

      let pendingStart;
      await act(async () => {
        pendingStart = voiceApi.startCaptureSession({ id: 'esc1', captureId: 'companion:composer:esc', targetKind: 'prompt' });
        await enteredMedia.promise;
        const handled = voiceApi.handleEscape();
        assert.equal(handled, true, 'getUserMedia 空窗期按 Esc 必须立即命中取消');
      });

      let startOutcome;
      await act(async () => {
        mediaGate.resolve(makeMediaStream(() => { trackStopped += 1; }));
        startOutcome = await pendingStart;
      });

      assert.deepEqual(startOutcome, { ok: false, cancelled: true });
      assert.equal(trackStopped, 1, '晚到 getUserMedia 音轨必须立即 stop 销毁');
      assert.equal(getStats().mediaRecorderCount, 0, '取消后绝不得跌落至旧版 MediaRecorder 复活开麦');
      assert.equal(voiceApi.state.phase, 'idle');
      assert.equal(voiceApi.live.inlineStatus, 'idle');
      assert.ok(sessionActions.some(a => a.action === 'cancel'), '已建立的流式会话须幂等发送 cancel 销毁');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

test('[业务] useVoiceInlineSession：实时代理等待停录封口 → 组件卸载释放原音缓冲', async () => {
  await withVoiceDom(async ({ document, act, processors, sessionActions, setFinishDelay }) => {
    const { useVoiceComment } = await loadBundledModule('src/review/use-voice-comment.jsx', { jsx: 'automatic' });

    let voiceApi = null;
    function Host() {
      voiceApi = useVoiceComment({ serverMode: 'local', currentSceneTabId: 's1', voiceSummarizeEnabled: true });
      return null;
    }

    const root = createRoot(document.getElementById('root'));
    await act(async () => { root.render(React.createElement(Host)); });

    await act(async () => {
      const started = await voiceApi.startCaptureSession({ id: 'f1', captureId: 'companion:composer:f1', targetKind: 'prompt', draftText: '' });
      assert.equal(started.ok, true);
    });

    // 推入真实 PCM 块填充客户端 9.6MB 原音缓冲池
    const proc = processors.at(-1);
    assert.ok(proc?.onaudioprocess);
    await act(async () => {
      proc.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(3200).fill(0.25) } });
      await Promise.resolve();
    });

    // 挂载后再调用 pauseForManualEdit 生成异步 finalize，验证 finalizeForSend 通过实时代理等待新结果
    const finishGate = createDeferred();
    setFinishDelay(finishGate);
    let sendPromise;
    await act(async () => {
      voiceApi.pauseForManualEdit();
      sendPromise = voiceApi.finalizeForSend('');
      finishGate.resolve();
    });
    const sent = await sendPromise;
    assert.equal(sent.text, '末段权威定稿（已顺句）', 'finalizeForSend 必须实时读取挂载后生成的 finalize 任务');
    setFinishDelay(null);

    // 再次开麦并触发跨框后台 handoff 后立即卸载组件，验证后台封口中止且 lastClient.dispose 释放缓冲
    const handoffGate = createDeferred();
    await act(async () => {
      await voiceApi.startCaptureSession({ id: 'h1', captureId: 'companion:composer:h1', targetKind: 'prompt' });
      processors.at(-1).onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(3200).fill(0.2) } });
      setFinishDelay(handoffGate);
      await voiceApi.startCaptureSession({ id: 'h2', captureId: 'pane:req:h2', targetKind: 'prompt' });
    });
    const cancelsBeforeUnmount = sessionActions.filter(a => a.action === 'cancel').length;

    await act(async () => {
      root.unmount();
      handoffGate.resolve();
    });
    assert.ok(
      sessionActions.filter(a => a.action === 'cancel').length > cancelsBeforeUnmount,
      '组件卸载必须主动销毁活跃及残留流式客户端并释放原音缓冲',
    );
  });
});
