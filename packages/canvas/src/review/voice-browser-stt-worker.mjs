/**
 * 浏览器离线高清语音转写独立 Web Worker：
 * - 运行时与模型全部从同源服务端缓存 `/api/voice/stt-browser/asset/...` 加载，绝不直连外网；
 * - 强制单线程 WASM（numThreads=1），不依赖 COOP/COEP / SharedArrayBuffer；
 * - 优先尝试 WebGPU，如不可用或算子不兼容则无缝自动降级到 WASM CPU。
 */

let runtimeModule = null;
let loadedAssetBase = '';
let transcriber = null;
let activeDevice = '';
let webgpuDisabled = false;

function normalizeBaseUrl(assetBaseUrl) {
  const base = new URL(assetBaseUrl, self.location.origin).href;
  return base.endsWith('/') ? base : `${base}/`;
}

async function ensureRuntime(assetBaseUrl) {
  const resolvedBase = normalizeBaseUrl(assetBaseUrl);
  if (runtimeModule && loadedAssetBase === resolvedBase) {
    return { mod: runtimeModule, base: resolvedBase };
  }
  const runtimeUrl = new URL('runtime/transformers.web.min.js', resolvedBase).href;
  // 动态导入服务端同源缓存的 ESM 单文件运行时，规避打包器静态分析
  const dynamicImport = new Function('u', 'return import(u)');
  const mod = await dynamicImport(runtimeUrl);
  const { env } = mod;
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = resolvedBase;
  env.useBrowserCache = false;
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = new URL('runtime/', resolvedBase).href;
    env.backends.onnx.wasm.numThreads = 1;
    env.backends.onnx.wasm.proxy = false;
  }
  runtimeModule = mod;
  loadedAssetBase = resolvedBase;
  transcriber = null;
  activeDevice = '';
  return { mod, base: resolvedBase };
}

async function detectWebGpuAvailable() {
  if (webgpuDisabled) return false;
  try {
    if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
      return false;
    }
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function disposeTranscriber() {
  const current = transcriber;
  transcriber = null;
  activeDevice = '';
  if (current && typeof current.dispose === 'function') {
    await current.dispose().catch(() => {});
  }
}

async function getOrCreatePipeline(mod, device) {
  if (transcriber && activeDevice === device) {
    return transcriber;
  }
  await disposeTranscriber();
  transcriber = await mod.pipeline('automatic-speech-recognition', 'whisper-small', {
    dtype: 'q8',
    device,
    local_files_only: true,
  });
  activeDevice = device;
  return transcriber;
}

async function runTranscribe({ pcm, assetBaseUrl, language = 'chinese' }) {
  const { mod } = await ensureRuntime(assetBaseUrl);
  const preferWebGpu = await detectWebGpuAvailable();
  const options = {
    language,
    task: 'transcribe',
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: false,
  };

  if (preferWebGpu) {
    try {
      const pipe = await getOrCreatePipeline(mod, 'webgpu');
      const output = await pipe(pcm, options);
      return {
        text: typeof output?.text === 'string' ? output.text.trim() : '',
        device: 'webgpu',
      };
    } catch {
      // WebGPU 初始化或算子不兼容时自动降级到 WASM CPU
      webgpuDisabled = true;
      await disposeTranscriber();
    }
  }

  const pipe = await getOrCreatePipeline(mod, 'wasm');
  const output = await pipe(pcm, options);
  return {
    text: typeof output?.text === 'string' ? output.text.trim() : '',
    device: 'wasm',
  };
}

self.onmessage = async event => {
  const msg = event?.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'dispose') {
    await disposeTranscriber();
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
        message: error?.message || '浏览器离线转写失败',
      });
    }
  }
};
