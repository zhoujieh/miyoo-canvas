import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  applyCmvn,
  applyLfr,
  cleanSenseVoiceText,
  computeKaldiFbank80,
  decodeSenseVoiceLogits,
  extractSenseVoiceFeatures,
  parseSenseVoiceCmvn,
  parseSenseVoiceTokens,
  resolveSenseVoiceLangId,
  SENSEVOICE_FEAT_DIM,
  SENSEVOICE_LANG_IDS,
  SENSEVOICE_SAMPLE_RATE,
  splitAudioForSenseVoice,
} from '../../src/review/sensevoice-frontend.mjs';
import {
  BROWSER_STT_IDLE_TTL_MS,
  BROWSER_STT_TRANSCRIBE_TIMEOUT_MS,
  computeBrowserSttPercent,
  createBrowserSttClient,
  createBrowserSttStore,
  describeBrowserSttStatus,
  formatBrowserSttSize,
  normalizeBrowserSttStatus,
} from '../../src/review/voice-browser-stt.mjs';
import {
  describeVoiceRuntimeSource,
  executeVoiceSummarizeFlow,
  resolveVoiceAvailability,
} from '../../src/review/voice-comment-model.mjs';

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeFakeWorker() {
  let terminated = false;
  const posted = [];
  const worker = {
    onmessage: null,
    onerror: null,
    postMessage(msg) {
      posted.push(msg);
    },
    terminate() {
      terminated = true;
    },
    emitResult(id, text, device = 'wasm') {
      worker.onmessage?.({ data: { type: 'result', id, text, device } });
    },
    emitError(id, message) {
      worker.onmessage?.({ data: { type: 'error', id, message } });
    },
    isTerminated: () => terminated,
    posted,
  };
  return worker;
}

describe('voice-browser-stt 优先级与提炼回退链路', () => {
  test('[业务] resolveVoiceAvailability：优先级 AI 提炼 > 浏览器离线高清模型 > 原生听写，公网禁用离线模型', () => {
    // 1. 已配置 AI 时走 ai-summarize
    const ai = resolveVoiceAvailability({
      serverMode: 'local',
      voiceSummarizeEnabled: true,
      recordingSupported: true,
      browserDictationSupported: true,
      browserSttState: 'ready',
    });
    assert.equal(ai.mode, 'ai-summarize');

    // 2. 无 AI 且离线模型就绪时走 browser-stt（高于原生听写）
    const offline = resolveVoiceAvailability({
      serverMode: 'local',
      voiceSummarizeEnabled: false,
      recordingSupported: true,
      browserDictationSupported: true,
      browserSttState: 'ready',
    });
    assert.equal(offline.mode, 'browser-stt');
    assert.equal(offline.canRecord, true);

    // 3. 离线模型未就绪时仍回落浏览器原生听写
    const fallback = resolveVoiceAvailability({
      serverMode: 'local',
      voiceSummarizeEnabled: false,
      recordingSupported: true,
      browserDictationSupported: true,
      browserSttState: 'not_installed',
    });
    assert.equal(fallback.mode, 'browser-dictation');

    // 4. 公网评审模式不启用离线模型
    const pub = resolveVoiceAvailability({
      serverMode: 'public-review',
      voiceSummarizeEnabled: false,
      recordingSupported: true,
      browserDictationSupported: true,
      browserSttState: 'ready',
    });
    assert.equal(pub.visible, false);
    assert.equal(pub.canRecord, false);

    assert.match(
      describeVoiceRuntimeSource({ browserSttState: 'ready', browserDictationSupported: true }),
      /浏览器离线高清模型/,
    );
  });

  test('[业务] executeVoiceSummarizeFlow：直连/服务端 STT 成功时不触发浏览器离线模型', async () => {
    let browserSttCalled = 0;
    const result = await executeVoiceSummarizeFlow({
      snapshot: { audioBlob: new Blob(['audio'], { type: 'audio/webm' }), companionTranscript: '' },
      serverMode: 'local',
      browserSttState: 'ready',
      transcribeInBrowser: async () => {
        browserSttCalled += 1;
        return '不应调用';
      },
      fetchImpl: async () => makeJsonResponse(200, { status: 'ok', summary: '把按钮改大 4px', transcript: '把按钮改大 4px' }),
    });
    assert.equal(result.kind, 'ok');
    assert.equal(result.summary, '把按钮改大 4px');
    assert.equal(browserSttCalled, 0);
  });

  test('[业务] executeVoiceSummarizeFlow：音频接口不支持且模型就绪时自动走离线转写 + JSON 提炼', async () => {
    const calls = [];
    const detected = [];
    const result = await executeVoiceSummarizeFlow({
      snapshot: { audioBlob: new Blob(['audio'], { type: 'audio/webm' }), companionTranscript: '' },
      serverMode: 'local',
      browserSttState: 'ready',
      transcribeInBrowser: async () => '首页顶部搜索框间距缩小一点',
      onAudioUnsupportedDetected: () => detected.push(true),
      fetchImpl: async (_url, init) => {
        calls.push(init.headers['Content-Type']);
        if (init.headers['Content-Type'] === 'application/json') {
          const body = JSON.parse(init.body);
          assert.equal(body.transcript, '首页顶部搜索框间距缩小一点');
          return makeJsonResponse(200, { status: 'ok', summary: '缩小首页顶部搜索框间距', transcript: body.transcript });
        }
        return makeJsonResponse(200, { status: 'empty', summary: '', transcript: '', audioUnsupported: true });
      },
    });
    assert.equal(detected.length, 1);
    assert.deepEqual(calls, ['audio/webm', 'application/json']);
    assert.equal(result.kind, 'ok');
    assert.equal(result.summary, '缩小首页顶部搜索框间距');
  });

  test('[业务] executeVoiceSummarizeFlow：首次未下载遇 audioUnsupported 时后台触发下载并优先伴随听写兜底', async () => {
    let downloadTriggers = 0;
    const notices = [];
    const withCompanion = await executeVoiceSummarizeFlow({
      snapshot: { audioBlob: new Blob(['audio'], { type: 'audio/webm' }), companionTranscript: '按钮文案改成立即购买' },
      serverMode: 'local',
      browserSttState: 'not_installed',
      onTriggerBrowserSttDownload: () => { downloadTriggers += 1; },
      onStatus: msg => notices.push(msg),
      fetchImpl: async (_url, init) => {
        if (init.headers['Content-Type'] === 'application/json') {
          return makeJsonResponse(200, { status: 'ok', summary: '按钮文案改为「立即购买」', transcript: '按钮文案改成立即购买' });
        }
        return makeJsonResponse(422, { code: 'VOICE_AUDIO_UNSUPPORTED', message: 'unsupported' });
      },
    });
    assert.equal(downloadTriggers, 1);
    assert.ok(notices.some(m => m.includes('后台准备离线高清模型')));
    assert.equal(withCompanion.kind, 'ok');
    assert.equal(withCompanion.summary, '按钮文案改为「立即购买」');

    // 无伴随听写时返回 waiting_model 态与精简文案（卡片自动切圆形进度条并等待续跑）
    const noCompanion = await executeVoiceSummarizeFlow({
      snapshot: { audioBlob: new Blob(['audio'], { type: 'audio/webm' }), companionTranscript: '' },
      serverMode: 'local',
      browserSttState: 'not_installed',
      onTriggerBrowserSttDownload: () => { downloadTriggers += 1; return true; },
      fetchImpl: async () => makeJsonResponse(422, { code: 'VOICE_AUDIO_UNSUPPORTED', message: 'unsupported' }),
    });
    assert.deepEqual(noCompanion, {
      kind: 'waiting_model',
      message: '正在下载离线语音模型…',
    });

    // 已处于 downloading 且无伴随听写时同样进入 waiting_model 态
    const alreadyDownloading = await executeVoiceSummarizeFlow({
      snapshot: { audioBlob: new Blob(['audio'], { type: 'audio/webm' }), companionTranscript: '' },
      serverMode: 'local',
      browserSttState: 'downloading',
      fetchImpl: async () => makeJsonResponse(422, { code: 'VOICE_AUDIO_UNSUPPORTED', message: 'unsupported' }),
    });
    assert.deepEqual(alreadyDownloading, {
      kind: 'waiting_model',
      message: '正在下载离线语音模型…',
    });

    // 触发下载返回 false 时不误报「正在后台准备」
    const failedNotices = [];
    const failedTrigger = await executeVoiceSummarizeFlow({
      snapshot: { audioBlob: new Blob(['audio'], { type: 'audio/webm' }), companionTranscript: '' },
      serverMode: 'local',
      browserSttState: 'not_installed',
      onTriggerBrowserSttDownload: () => false,
      onStatus: msg => failedNotices.push(msg),
      fetchImpl: async () => makeJsonResponse(422, { code: 'VOICE_AUDIO_UNSUPPORTED', message: 'unsupported' }),
    });
    assert.equal(failedNotices.length, 0);
    assert.equal(failedTrigger.kind, 'error');
    assert.match(failedTrigger.message, /全局设置中重试下载/);

    // 模型处于 error 态遇 audioUnsupported 时明确提示去全局设置重试下载
    const errStateRes = await executeVoiceSummarizeFlow({
      snapshot: { audioBlob: new Blob(['audio'], { type: 'audio/webm' }), companionTranscript: '' },
      serverMode: 'local',
      browserSttState: 'error',
      fetchImpl: async () => makeJsonResponse(422, { code: 'VOICE_AUDIO_UNSUPPORTED', message: 'unsupported' }),
    });
    assert.equal(errStateRes.kind, 'error');
    assert.match(errStateRes.message, /离线高清模型下载失败，请在全局设置中重试下载/);
  });
});

describe('voice-browser-stt Worker 生命周期、中止与状态 Store', () => {
  test('[业务] createBrowserSttClient：懒启动 Worker、3 分钟空闲自动回收并按需重建', async () => {
    const workers = [];
    const timers = new Map();
    let timerSeq = 1;
    const client = createBrowserSttClient({
      workerFactory: () => {
        const w = makeFakeWorker();
        workers.push(w);
        return w;
      },
      decodeAudio: async () => new Float32Array([0.1, -0.1]),
      idleTimeoutMs: BROWSER_STT_IDLE_TTL_MS,
      setTimeoutImpl: (fn, ms) => {
        const id = timerSeq++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeoutImpl: id => {
        timers.delete(id);
      },
    });

    assert.equal(client.isWorkerAlive(), false);
    const p1 = client.transcribe(new Blob(['a']), { assetBaseUrl: '/demo/api/voice/stt-browser/asset/' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workers.length, 1);
    assert.equal(client.isWorkerAlive(), true);
    workers[0].emitResult(workers[0].posted[0].id, '第一段转写');
    assert.equal(await p1, '第一段转写');

    // 确认已注册 3 分钟空闲回收计时器并触发回收
    assert.equal(timers.size, 1);
    const [{ fn, ms }] = [...timers.values()];
    assert.equal(ms, 180_000);
    fn();
    assert.equal(workers[0].isTerminated(), true);
    assert.equal(client.isWorkerAlive(), false);

    // 再次调用自动重建 Worker
    const p2 = client.transcribe(new Blob(['b']), { assetBaseUrl: '/demo/api/voice/stt-browser/asset/' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workers.length, 2);
    workers[1].emitResult(workers[1].posted[0].id, '第二段转写');
    assert.equal(await p2, '第二段转写');
    client.dispose();
  });

  test('[业务] createBrowserSttClient：AbortSignal 中止时立即 reject 并销毁 Worker', async () => {
    const workers = [];
    const client = createBrowserSttClient({
      workerFactory: () => {
        const w = makeFakeWorker();
        workers.push(w);
        return w;
      },
      decodeAudio: async () => new Float32Array([0.2]),
    });
    const controller = new AbortController();
    const promise = client.transcribe(new Blob(['a']), {
      assetBaseUrl: '/demo/api/voice/stt-browser/asset/',
      signal: controller.signal,
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.isWorkerAlive(), true);
    controller.abort();
    await assert.rejects(() => promise, { name: 'AbortError' });
    assert.equal(workers[0].isTerminated(), true);
    assert.equal(client.isWorkerAlive(), false);
  });

  test('[业务] createBrowserSttClient：transcribe 超时后立即终止 Worker 并抛出明确中文错误', async () => {
    assert.equal(BROWSER_STT_TRANSCRIBE_TIMEOUT_MS, 45_000);
    const workers = [];
    const timers = new Map();
    let timerId = 1;
    const client = createBrowserSttClient({
      workerFactory: () => {
        const w = makeFakeWorker();
        workers.push(w);
        return w;
      },
      decodeAudio: async () => new Float32Array([0.3]),
      transcribeTimeoutMs: 50,
      setTimeoutImpl: (fn, ms) => {
        const id = timerId;
        timerId += 1;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeoutImpl: id => {
        timers.delete(id);
      },
    });

    const promise = client.transcribe(new Blob(['a']), {
      assetBaseUrl: '/demo/api/voice/stt-browser/asset/',
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.isWorkerAlive(), true);
    assert.equal(timers.size, 1);
    const [{ fn, ms }] = [...timers.values()];
    assert.equal(ms, 50);

    fn();
    await assert.rejects(() => promise, /离线语音识别超时，请重试/);
    assert.equal(workers[0].isTerminated(), true);
    assert.equal(client.isWorkerAlive(), false);
  });

  test('[业务] createBrowserSttStore：下载轮询推进状态与清理缓存重置状态', async () => {
    let tickFn = null;
    let pollCalls = 0;
    const store = createBrowserSttStore({
      fetchStatus: async () => {
        pollCalls += 1;
        return pollCalls === 1
          ? normalizeBrowserSttStatus({ enabled: true, state: 'downloading', totalBytes: 200, downloadedBytes: 100 })
          : normalizeBrowserSttStatus({ enabled: true, state: 'ready', totalBytes: 200, downloadedBytes: 200 });
      },
      startDownload: async () => normalizeBrowserSttStatus({ enabled: true, state: 'downloading', totalBytes: 200, downloadedBytes: 20 }),
      cancelDownload: async () => normalizeBrowserSttStatus({ enabled: true, state: 'not_installed', totalBytes: 200, downloadedBytes: 0 }),
      clearCache: async () => normalizeBrowserSttStatus({ enabled: true, state: 'not_installed', totalBytes: 200, downloadedBytes: 0 }),
      setIntervalImpl: fn => { tickFn = fn; return 1; },
      clearIntervalImpl: () => { tickFn = null; },
    });

    const states = [];
    const unsub = store.subscribe(() => states.push(store.getSnapshot().state));
    await store.download();
    assert.equal(store.getSnapshot().state, 'downloading');
    assert.equal(computeBrowserSttPercent(store.getSnapshot()), 10);
    assert.ok(tickFn);

    tickFn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(computeBrowserSttPercent(store.getSnapshot()), 50);

    tickFn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.getSnapshot().state, 'ready');
    assert.equal(tickFn, null);

    await store.clear();
    assert.equal(store.getSnapshot().state, 'not_installed');
    assert.equal(formatBrowserSttSize(250880492), '239 MB');
    assert.equal(formatBrowserSttSize(0), '240 MB');
    assert.deepEqual(states, ['downloading', 'downloading', 'ready', 'not_installed']);
    unsub();

    // 设置页四态文案与动作映射
    assert.deepEqual(
      describeBrowserSttStatus({ state: 'not_installed', totalBytes: 250880492 }),
      { detail: '约 239 MB（仅首次）', actionLabel: '下载', actionKind: 'download' },
    );
    assert.deepEqual(
      describeBrowserSttStatus({ state: 'downloading', totalBytes: 100, downloadedBytes: 42 }),
      { detail: '下载中 42%', actionLabel: '取消', actionKind: 'cancel' },
    );
    assert.deepEqual(
      describeBrowserSttStatus({ state: 'ready', totalBytes: 250880492, downloadedBytes: 250880492 }),
      { detail: '已就绪 · 239 MB', actionLabel: '清理缓存', actionKind: 'clear' },
    );
    assert.deepEqual(
      describeBrowserSttStatus({ state: 'error', totalBytes: 250880492, error: '网络连接超时' }),
      { detail: '网络连接超时', actionLabel: '重试', actionKind: 'download' },
    );
  });
});

describe('sensevoice-frontend 声学特征与 CTC 解码', () => {
  test('[业务] parseSenseVoiceCmvn 与 parseSenseVoiceTokens：解析 560 维 CMVN 与词表并拦截非法输入', () => {
    const shifts = Array.from({ length: SENSEVOICE_FEAT_DIM }, (_, i) => (-1 - i * 0.01).toFixed(4)).join(' ');
    const scales = Array.from({ length: SENSEVOICE_FEAT_DIM }, () => '0.25').join(' ');
    const mvnText = `<Nnet>\n<AddShift> 560 560\n<LearnRateCoef> 0 [ ${shifts} ]\n<Rescale> 560 560\n<LearnRateCoef> 0 [ ${scales} ]\n</Nnet>`;
    const cmvn = parseSenseVoiceCmvn(mvnText);
    assert.equal(cmvn.negMean.length, SENSEVOICE_FEAT_DIM);
    assert.equal(cmvn.invStddev.length, SENSEVOICE_FEAT_DIM);
    assert.ok(Math.abs(cmvn.negMean[0] - (-1)) < 1e-5);
    assert.ok(Math.abs(cmvn.invStddev[10] - 0.25) < 1e-5);
    assert.throws(() => parseSenseVoiceCmvn('invalid'), /AddShift/);
    assert.throws(() => parseSenseVoiceCmvn('<LearnRateCoef> 0 [ 1 2 ]\n<LearnRateCoef> 0 [ 1 2 ]'), /维度不匹配/);

    const tokens = parseSenseVoiceTokens('<unk> 0\n\u2581hello 3\n居中 100\n');
    assert.equal(tokens[0], '<unk>');
    assert.equal(tokens[3], '\u2581hello');
    assert.equal(tokens[100], '居中');
    assert.throws(() => parseSenseVoiceTokens(''), /为空/);
  });

  test('[业务] extractSenseVoiceFeatures 与 splitAudioForSenseVoice：生成 560 维特征并按静音谷底切分长音频', () => {
    // 1 秒 440Hz 正弦波 -> 98 帧 Fbank -> floor((98-7)/6)+1 = 16 帧 LFR(560 维)
    const pcm = new Float32Array(SENSEVOICE_SAMPLE_RATE);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / SENSEVOICE_SAMPLE_RATE);
    }
    const fbank = computeKaldiFbank80(pcm);
    assert.equal(fbank.numFrames, 98);
    assert.equal(fbank.data.length, 98 * 80);

    const lfr = applyLfr(fbank.data, fbank.numFrames);
    assert.equal(lfr.numFrames, 16);
    assert.equal(lfr.data.length, 16 * SENSEVOICE_FEAT_DIM);

    const cmvn = {
      negMean: new Float32Array(SENSEVOICE_FEAT_DIM).fill(-10),
      invStddev: new Float32Array(SENSEVOICE_FEAT_DIM).fill(0.2),
    };
    const before = lfr.data[0];
    applyCmvn(lfr.data, lfr.numFrames, cmvn);
    assert.ok(Math.abs(lfr.data[0] - (before - 10) * 0.2) < 1e-4);

    const extracted = extractSenseVoiceFeatures(pcm, cmvn);
    assert.equal(extracted.numFrames, 16);
    assert.equal(extracted.features.length, 16 * SENSEVOICE_FEAT_DIM);
    assert.equal(extracted.features.every(v => Number.isFinite(v)), true);

    // 30 秒长音频在 23.5s 处构造静音谷底，验证切分落在静音窗口且总样本守恒
    const longPcm = new Float32Array(30 * SENSEVOICE_SAMPLE_RATE).fill(0.4);
    const silenceStart = Math.round(23.5 * SENSEVOICE_SAMPLE_RATE);
    const silenceEnd = Math.round(24.0 * SENSEVOICE_SAMPLE_RATE);
    longPcm.fill(0, silenceStart, silenceEnd);
    const chunks = splitAudioForSenseVoice(longPcm, { maxChunkSec: 25, searchWindowSec: 3 });
    assert.equal(chunks.length, 2);
    assert.ok(chunks[0].length >= silenceStart && chunks[0].length <= silenceEnd);
    assert.equal(chunks[0].length + chunks[1].length, longPcm.length);
  });

  test('[业务] decodeSenseVoiceLogits 与 cleanSenseVoiceText：跳过前 4 位查询、CTC 去重去 blank 并清理元标签与空格', () => {
    const tokens = ['<unk>', '<|zh|>', '<|NEUTRAL|>', '<|Speech|>', '<|withitn|>', '把', '标题', '\u2581Button', '居中'];
    const vocabSize = tokens.length;
    // 序列：前 4 位元标签(被 skipPrefix=4 跳过) + 把, 把, blank, 标题, <|zh|>, \u2581Button, 居中
    const seq = [1, 2, 3, 4, 5, 5, 0, 6, 1, 7, 8];
    const logits = new Float32Array(seq.length * vocabSize).fill(-10);
    for (let t = 0; t < seq.length; t += 1) {
      logits[t * vocabSize + seq[t]] = 5;
    }
    const decoded = decodeSenseVoiceLogits(logits, seq.length, vocabSize, tokens);
    assert.equal(decoded, '把标题 Button居中');
    assert.equal(cleanSenseVoiceText('<|zh|><|NEUTRAL|><|withitn|>把 标题\u2581居中 展示。'), '把标题居中展示。');
    assert.equal(resolveSenseVoiceLangId('auto'), SENSEVOICE_LANG_IDS.auto);
    assert.equal(resolveSenseVoiceLangId('chinese'), SENSEVOICE_LANG_IDS.zh);
    assert.equal(resolveSenseVoiceLangId('en'), SENSEVOICE_LANG_IDS.en);
  });
});
