// @ts-check
/**
 * 浏览器离线高清语音转写独立 Web Worker（SenseVoiceSmall int8 ONNX + onnxruntime-web WASM）：
 * - 运行时与模型全部从同源服务端缓存 `/api/voice/stt-browser/asset/...` 加载，绝不直连外网；
 * - 强制单线程纯 WASM（numThreads=1, proxy=false），不依赖 WebGPU 或 COOP/COEP / SharedArrayBuffer，
 *   跨平台行为完全一致。
 */

import {
  decodeSenseVoiceLogits,
  extractSenseVoiceFeatures,
  parseSenseVoiceCmvn,
  parseSenseVoiceTokens,
  resolveSenseVoiceLangId,
  SENSEVOICE_FEAT_DIM,
  SENSEVOICE_TEXT_NORM_WITH_ITN,
  splitAudioForSenseVoice,
} from './sensevoice-frontend.mjs';

let ortModule = /** @type {any} */ (null);
let loadedAssetBase = '';
let loadedModel = /** @type {any} */ (null);

function normalizeBaseUrl(/** @type {any} */ assetBaseUrl) {
  const base = new URL(assetBaseUrl, self.location.origin).href;
  return base.endsWith('/') ? base : `${base}/`;
}

async function fetchAssetBuffer(/** @type {any} */ url, /** @type {any} */ label) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) {
    throw new Error(`加载离线模型资源失败（${label}，HTTP ${res.status}）`);
  }
  return await res.arrayBuffer();
}

async function fetchAssetText(/** @type {any} */ url, /** @type {any} */ label) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) {
    throw new Error(`加载离线模型资源失败（${label}，HTTP ${res.status}）`);
  }
  return await res.text();
}

async function disposeModel() {
  const current = loadedModel;
  loadedModel = null;
  if (current?.session && typeof current.session.release === 'function') {
    await current.session.release().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-stt-worker] release", err); });
  }
}

async function ensureModel(/** @type {any} */ assetBaseUrl) {
  const resolvedBase = normalizeBaseUrl(assetBaseUrl);
  if (ortModule && loadedModel && loadedAssetBase === resolvedBase) {
    return { ort: ortModule, ...loadedModel };
  }
  if (loadedAssetBase !== resolvedBase) {
    await disposeModel();
    const runtimeUrl = new URL('runtime/ort.wasm.min.mjs', resolvedBase).href;
    const mod = await import(runtimeUrl);
    const ort = mod?.default ?? mod;
    if (!ort?.InferenceSession || !ort?.Tensor || !ort?.env?.wasm) {
      throw new Error('onnxruntime-web 运行时初始化失败');
    }
    ort.env.wasm.wasmPaths = new URL('runtime/', resolvedBase).href;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ortModule = ort;
    loadedAssetBase = resolvedBase;
  }

  if (!loadedModel) {
    const modelUrl = new URL('sensevoice-small/model.int8.onnx', resolvedBase).href;
    const tokensUrl = new URL('sensevoice-small/tokens.txt', resolvedBase).href;
    const cmvnUrl = new URL('sensevoice-small/am.mvn', resolvedBase).href;
    const [modelBuf, tokensText, cmvnText] = await Promise.all([
      fetchAssetBuffer(modelUrl, 'model.int8.onnx'),
      fetchAssetText(tokensUrl, 'tokens.txt'),
      fetchAssetText(cmvnUrl, 'am.mvn'),
    ]);
    const tokens = parseSenseVoiceTokens(tokensText);
    const cmvn = parseSenseVoiceCmvn(cmvnText);
    const session = await ortModule.InferenceSession.create(new Uint8Array(modelBuf), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    loadedModel = { session, tokens, cmvn };
  }

  return { ort: ortModule, ...loadedModel };
}

async function runTranscribe(/** @type {any} */ { pcm, assetBaseUrl, language = 'auto' }) {
  const { ort, session, tokens, cmvn } = await ensureModel(assetBaseUrl);
  const samples = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || 0);
  const chunks = splitAudioForSenseVoice(samples);
  if (chunks.length === 0) {
    return { text: '', device: 'wasm' };
  }

  const langId = resolveSenseVoiceLangId(language);
  const langTensor = new ort.Tensor('int32', Int32Array.from([langId]), [1]);
  const textNormTensor = new ort.Tensor('int32', Int32Array.from([SENSEVOICE_TEXT_NORM_WITH_ITN]), [1]);
  const parts = [];

  for (const chunk of chunks) {
    const { features, numFrames } = extractSenseVoiceFeatures(chunk, cmvn);
    if (numFrames <= 0) continue;
    const xTensor = new ort.Tensor('float32', features, [1, numFrames, SENSEVOICE_FEAT_DIM]);
    const xLenTensor = new ort.Tensor('int32', Int32Array.from([numFrames]), [1]);
    const outputs = await session.run({
      x: xTensor,
      x_length: xLenTensor,
      language: langTensor,
      text_norm: textNormTensor,
    });
    const logitsTensor = outputs.logits ?? Object.values(outputs)[0];
    if (logitsTensor?.data && Array.isArray(logitsTensor.dims) && logitsTensor.dims.length === 3) {
      const [, numSteps, vocabSize] = logitsTensor.dims;
      const chunkText = decodeSenseVoiceLogits(logitsTensor.data, numSteps, vocabSize, tokens);
      if (chunkText) parts.push(chunkText);
    }
  }

  return {
    text: parts.join(' ').trim(),
    device: 'wasm',
  };
}

self.onmessage = async event => {
  const msg = event?.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'dispose') {
    await disposeModel();
    self.close?.();
    return;
  }
  if (msg.type === 'transcribe') {
    const { id, pcm, assetBaseUrl, language } = msg;
    try {
      const result = await runTranscribe({ pcm, assetBaseUrl, language });
      self.postMessage({ type: 'result', id, text: result.text, device: result.device });
    } catch (error) {
      self.postMessage({
        type: 'error',
        id,
        message: /** @type {any} */ (error)?.message || '浏览器离线转写失败',
      });
    }
  }
};
