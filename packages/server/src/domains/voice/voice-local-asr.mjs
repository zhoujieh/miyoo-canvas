// @ts-check
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  VoiceRuntimeError,
  assertVoiceInboundSecurity,
  createIdleProcessReaper,
  createVoiceRuntimeManager,
  readVoiceJsonBody,
} from './voice-runtime-manager.mjs';
import {
  PASS2_DEFAULT_IDLE_MS,
  concatFloat32Chunks,
  createVoicePass2Service,
} from './voice-local-asr-pass2.mjs';
import {
  MAX_CHUNK_BYTES,
  analyzePcmSilence,
  createSherpaWsSession,
  decodeAudioChunkToFloat32,
  defaultStartSherpaWorker,
  extractSherpaArchive,
  isEmptyOrNoiseTranscript,
} from './voice-local-asr-worker.mjs';

export {
  analyzePcmSilence,
  createSherpaWsSession,
  decodeAudioChunkToFloat32,
  defaultStartSherpaWorker,
  isEmptyOrNoiseTranscript,
};

export const VOICE_ASR_MANIFEST_VERSION = 'v2-sherpa-onnx-2.0.4-zipformer-bilingual-zh-en-fp32dec';
export const VOICE_ASR_RUNTIME_VERSION = '2.0.4';
export const VOICE_ASR_MODEL_ID = 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20';
export const VOICE_ASR_DEFAULT_SAMPLE_RATE = 16_000;
export const VOICE_ASR_DEFAULT_IDLE_MS = PASS2_DEFAULT_IDLE_MS;
const MAX_ACTIVE_SESSIONS = 4;
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_SESSION_SEGMENT_SAMPLES = VOICE_ASR_DEFAULT_SAMPLE_RATE * 60 * 5;

const MODEL_REPO = 'csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20';
const RUNTIME_ARCHIVE_NAME = `sherpa-onnx-v${VOICE_ASR_RUNTIME_VERSION}-osx-arm64-shared-no-tts.tar.bz2`;

/** @param {string} filename */
function hfModelUrls(filename) {
  return Object.freeze([
    `https://hf-mirror.com/${MODEL_REPO}/resolve/main/${filename}`,
    `https://huggingface.co/${MODEL_REPO}/resolve/main/${filename}`,
  ]);
}

/**
 * Apple Silicon (darwin-arm64) 原生流式语音听写固定清单（全部 Apache-2.0 协议）。
 * 所有字节数与 SHA-256 均来自 GitHub Releases / Hugging Face 实测元数据。
 */
export const VOICE_ASR_MANIFEST = Object.freeze([
  Object.freeze({
    key: `runtime/${RUNTIME_ARCHIVE_NAME}`,
    size: 30081908,
    sha256: '3cc8adbcccd438e6246c830ad27dff1bae7606fe83353a0af513b4c920dda824',
    license: 'Apache-2.0',
    urls: Object.freeze([
      `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${VOICE_ASR_RUNTIME_VERSION}/${RUNTIME_ARCHIVE_NAME}`,
    ]),
  }),
  Object.freeze({
    key: 'model/encoder-epoch-99-avg-1.int8.onnx',
    size: 181895032,
    sha256: '8fa764187a261844f859d7143ebaa563af5d10adfece4c18a8f414c88cba2a9b',
    license: 'Apache-2.0',
    urls: hfModelUrls('encoder-epoch-99-avg-1.int8.onnx'),
  }),
  Object.freeze({
    key: 'model/decoder-epoch-99-avg-1.onnx',
    size: 13876452,
    sha256: '2e3b5ec371f8899ee6acd829fd753ba45772df57a91bdf37cde3136354e7db7d',
    license: 'Apache-2.0',
    urls: hfModelUrls('decoder-epoch-99-avg-1.onnx'),
  }),
  Object.freeze({
    key: 'model/joiner-epoch-99-avg-1.int8.onnx',
    size: 3228404,
    sha256: '1ed689c5ed19dbaa725d9d191bb4822b5f4855a39e1ffd28cbc1f340d25b2ee0',
    license: 'Apache-2.0',
    urls: hfModelUrls('joiner-epoch-99-avg-1.int8.onnx'),
  }),
  Object.freeze({
    key: 'model/tokens.txt',
    size: 56317,
    sha256: 'a8e0e4ec53810e433789b54a5c0134a7eaa2ffca595a6334d54c00da858841d3',
    license: 'Apache-2.0',
    urls: hfModelUrls('tokens.txt'),
  }),
]);

export const VOICE_ASR_TOTAL_BYTES = VOICE_ASR_MANIFEST.reduce((sum, item) => sum + item.size, 0);

export function isVoiceAsrPlatformSupported(platform = process.platform, arch = process.arch) {
  return platform === 'darwin' && arch === 'arm64';
}

/** 停顿切段 Pass-2 定稿 + 重置流式上下文。 @param {any} session @param {{ pass2: any, logger: any, segmentId?: string, isSessionAlive?: () => boolean, isDisposed?: () => boolean }} ctx */
async function runAsrFinalizeSegment(session, { pass2, logger, segmentId, isSessionAlive, isDisposed }) {
  const chunks = session.segmentChunks;
  const hadSpeech = session.segmentHasSpeech;
  const fallbackPartial = session.partialText;
  const oldRunner = session.runner;
  const nextSegSeq = session.segmentSeq + 1;
  const resolvedSegId = typeof segmentId === 'string' && segmentId.trim() ? segmentId.trim() : `seg-${nextSegSeq}`;
  session.segmentChunks = [];
  session.segmentSamples = 0;
  session.segmentHasSpeech = false;
  session.partialText = '';
  session.segmentSeq = nextSegSeq;
  try {
    const nextRunner = await session.worker.openSession({ sampleRate: session.sampleRate, format: session.format });
    if (typeof isSessionAlive === 'function' && !isSessionAlive()) {
      await Promise.resolve(nextRunner?.cancel?.()).catch((err) => {
        logger?.error?.(`[miyoo-voice-asr] 取消过期切段流式会话失败: ${/** @type {any} */ (err)?.message || 'unknown'}`);
      });
    } else {
      session.runner = nextRunner;
    }
  } catch (err) {
    session.runner = oldRunner;
    logger?.error?.(`[miyoo-voice-asr] 切段重置流式上下文失败: ${/** @type {any} */ (err)?.message || 'unknown'}`);
  }

  const pcm = concatFloat32Chunks(chunks);
  if (!hadSpeech || pcm.length === 0 || isDisposed?.()) {
    if (oldRunner && oldRunner !== session.runner) void oldRunner.cancel?.();
    return { sessionId: session.id, segmentId: resolvedSegId, text: '', empty: true, pass2: false, isFinal: true };
  }
  if (pass2.isAvailable()) {
    if (oldRunner && oldRunner !== session.runner) void oldRunner.cancel?.();
    try {
      const res = await pass2.transcribeSegment(pcm, { sampleRate: session.sampleRate });
      const clean = !res.empty && !isEmptyOrNoiseTranscript(res.text) ? res.text.trim() : '';
      if (clean) session.finalizedSegmentCount += 1;
      return { sessionId: session.id, segmentId: resolvedSegId, text: clean, empty: !clean, pass2: true, isFinal: true };
    } catch (err) { logger?.error?.(`[miyoo-voice-asr] Pass-2 切段定稿失败，回退流式结果: ${/** @type {any} */ (err)?.message || 'unknown'}`); }
  }
  let rawText = fallbackPartial;
  if (oldRunner && oldRunner !== session.runner) {
    const fin = await oldRunner.finish?.().catch(() => ({ text: fallbackPartial }));
    if (typeof fin?.text === 'string' && fin.text.trim()) rawText = fin.text.trim();
  }
  const clean = !isEmptyOrNoiseTranscript(rawText) ? rawText.trim() : '';
  if (clean) session.finalizedSegmentCount += 1;
  return { sessionId: session.id, segmentId: resolvedSegId, text: clean, empty: !clean, pass2: false, isFinal: true };
}

/** 停录封口 Pass-2 定稿。 @param {any} session @param {{ pass2: any, logger: any }} ctx */
async function runAsrFinishSession(session, { pass2, logger }) {
  const pcm = concatFloat32Chunks(session.segmentChunks);
  if (!session.hasSpeech || session.totalSamples === 0 || !session.segmentHasSpeech || pcm.length === 0) {
    await session.runner?.cancel?.();
    return { sessionId: session.id, status: 'done', empty: true, text: '', isFinal: true, pass2: false, alreadyFinalized: session.finalizedSegmentCount > 0 };
  }
  if (pass2.isAvailable()) {
    await session.runner?.cancel?.();
    try {
      const res = await pass2.transcribeSegment(pcm, { sampleRate: session.sampleRate });
      const clean = !res.empty && !isEmptyOrNoiseTranscript(res.text) ? res.text.trim() : '';
      return { sessionId: session.id, status: 'done', empty: !clean, text: clean, isFinal: true, pass2: true };
    } catch (err) {
      logger?.error?.(`[miyoo-voice-asr] Pass-2 封口失败，回退流式结果: ${/** @type {any} */ (err)?.message || 'unknown'}`);
      const fallback = !isEmptyOrNoiseTranscript(session.partialText) ? session.partialText.trim() : '';
      return { sessionId: session.id, status: 'done', empty: !fallback, text: fallback, isFinal: true, pass2: false };
    }
  }
  const result = await session.runner.finish();
  const rawText = typeof result?.text === 'string' ? result.text.trim() : session.partialText;
  if (isEmptyOrNoiseTranscript(rawText)) return { sessionId: session.id, status: 'done', empty: true, text: '', isFinal: true, pass2: false };
  return { sessionId: session.id, status: 'done', empty: false, text: rawText, isFinal: true, pass2: false };
}

/** 构造 `/api/voice/stream/*` HTTP 分发器（独立函数以控制工厂体量）。 @param {Record<string, any>} svc @param {any} logger */
function createVoiceAsrHttpHandler(svc, logger) {
  return async function handle(/** @type {any} */ request, /** @type {any} */ response, /** @type {Record<string, any>} */ ctx = {}) {
    /** @param {number} status @param {any} body @param {Record<string, any>} [extraHeaders] */
    const sendJson = (status, body, extraHeaders = {}) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders });
      response.end(JSON.stringify(body));
    };
    try {
      if (ctx.isPublicReview) throw new VoiceRuntimeError(403, 'PUBLIC_ROUTE_FORBIDDEN', '公网评审模式禁止访问本地流式语音接口');
      const parsedUrl = new URL(request.url || '/', ctx.origin || 'http://127.0.0.1');
      const subpath = ctx.subpath || parsedUrl.pathname;
      const { origin, verifyPageToken } = ctx;
      if (subpath === '/api/voice/stream/status') {
        if (request.method !== 'GET') throw new VoiceRuntimeError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET 请求');
        assertVoiceInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: false });
        return sendJson(200, svc.getStatus());
      }
      if (subpath === '/api/voice/stream/prepare') {
        if (request.method !== 'POST') throw new VoiceRuntimeError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
        assertVoiceInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: true });
        const { started, status } = svc.prepare();
        return sendJson(started || status.state === 'downloading' ? 202 : 200, status);
      }
      if (subpath === '/api/voice/stream/session' || subpath.startsWith('/api/voice/stream/session/')) {
        if (request.method !== 'POST') throw new VoiceRuntimeError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
        assertVoiceInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: true });
        const body = await readVoiceJsonBody(request, MAX_CHUNK_BYTES * 2);
        const action = (subpath.startsWith('/api/voice/stream/session/') ? subpath.slice('/api/voice/stream/session/'.length) : '') || body.action;
        if (action === 'start') return sendJson(200, await svc.startSession(body));
        if (action === 'chunk') return sendJson(200, await svc.pushChunk(body));
        if (action === 'finalize_segment') return sendJson(200, await svc.finalizeSegment(body));
        if (action === 'finish') return sendJson(200, await svc.finishSession(body));
        if (action === 'cancel') return sendJson(200, await svc.cancelSession(body));
        throw new VoiceRuntimeError(400, 'ASR_INVALID_ACTION', `未知流式语音动作：${String(action || '')}`);
      }
      throw new VoiceRuntimeError(404, 'ASR_ROUTE_NOT_FOUND', '本地流式语音接口路径不存在');
    } catch (error) {
      if (error instanceof VoiceRuntimeError) {
        sendJson(error.status, { code: error.code, message: error.message }, error.status === 405 ? { Allow: 'GET, POST' } : {});
        return;
      }
      logger?.error?.(`[miyoo-voice-asr] 请求处理失败: ${/** @type {any} */ (error)?.message || '未知错误'}`);
      sendJson(500, { code: 'ASR_INTERNAL_ERROR', message: '本地流式语音服务异常' });
    }
  };
}

/** 创建带 PID 追踪的流式 ASR 空闲回收器。 @param {Record<string, any>} opts */
function createAsrWorkerReaper({
  runtime, idleTimeoutMs, startWorker, stopWorker, onWorkerStateChange, now, setTimeoutImpl, clearTimeoutImpl, logger, subprocessSupervisor,
}) {
  /** @type {number | null} */
  let workerPid = null;
  const reaper = createIdleProcessReaper({
    idleTimeoutMs,
    startProcess: async (/** @type {any} */ ctx) => {
      const worker = typeof startWorker === 'function'
        ? await startWorker({ versionDir: runtime.versionDir(), runtime, isDisposed: ctx?.isDisposed })
        : await defaultStartSherpaWorker(runtime.versionDir(), { logger, isDisposed: ctx?.isDisposed, subprocessSupervisor });
      workerPid = worker?.pid ?? worker?.child?.pid ?? null;
      return worker;
    },
    stopProcess: async (/** @type {any} */ worker, /** @type {any} */ reason) => {
      workerPid = null;
      if (typeof stopWorker === 'function') return await stopWorker(worker, reason);
      if (typeof worker?.stop === 'function') return await worker.stop(reason);
      return undefined;
    },
    onStateChange: (/** @type {any} */ state) => {
      if (!state?.running) workerPid = null;
      onWorkerStateChange?.(state);
    },
    now,
    setTimeoutImpl,
    clearTimeoutImpl,
  });
  return { reaper, getWorkerPid: () => workerPid };
}

/** 创建本地流式 ASR 服务（流式 Zipformer 灰字 + 按段 SenseVoiceSmall Pass-2 定稿）。 @param {Record<string, any>} [opts] */
export function createVoiceLocalAsrService({
  miyooHomeDir,
  manifest = VOICE_ASR_MANIFEST,
  manifestVersion = VOICE_ASR_MANIFEST_VERSION,
  modelId = VOICE_ASR_MODEL_ID,
  platformSupported = isVoiceAsrPlatformSupported(),
  unsupportedReason = '本地原生流式语音当前仅支持 Apple Silicon Mac（darwin-arm64）',
  idleTimeoutMs = VOICE_ASR_DEFAULT_IDLE_MS,
  pass2IdleTimeoutMs = idleTimeoutMs,
  requireSha256 = true,
  lookupAll = undefined,
  requestImpl = undefined,
  isAllowedHost = undefined,
  postInstall = extractSherpaArchive,
  startWorker = undefined,
  stopWorker = undefined,
  onWorkerStateChange = undefined,
  pass2Service = undefined,
  startPass2Worker = undefined,
  stopPass2Worker = undefined,
  onPass2StateChange = undefined,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  logger = console, subprocessSupervisor = null,
} = {}) {
  const runtime = createVoiceRuntimeManager({
    miyooHomeDir,
    namespace: 'asr',
    manifest,
    manifestVersion,
    modelId,
    platformSupported,
    unsupportedReason,
    requireSha256,
    lookupAll,
    requestImpl,
    isAllowedHost,
    postInstall,
    logger,
  });

  const { reaper, getWorkerPid } = createAsrWorkerReaper({
    runtime, idleTimeoutMs, startWorker, stopWorker, onWorkerStateChange, now, setTimeoutImpl, clearTimeoutImpl, logger, subprocessSupervisor,
  });

  const pass2 = pass2Service || createVoicePass2Service({
    miyooHomeDir,
    asrVersionDir: () => runtime.versionDir(),
    platformSupported,
    idleTimeoutMs: pass2IdleTimeoutMs,
    startWorker: startPass2Worker,
    stopWorker: stopPass2Worker,
    onWorkerStateChange: onPass2StateChange,
    now,
    setTimeoutImpl,
    clearTimeoutImpl,
    logger,
  });

  /** @type {Map<string, any>} */
  const sessions = new Map();
  let disposed = false;

  function sweepExpiredSessions() {
    const cutoff = now() - SESSION_TTL_MS;
    for (const [id, session] of sessions.entries()) {
      if (session.lastActivityAt < cutoff) {
        sessions.delete(id);
        void session.runner?.cancel?.();
        reaper.release();
      }
    }
  }

  function getStatus() {
    sweepExpiredSessions();
    const download = runtime.getStatus();
    const worker = reaper.getState();
    const pass2Status = pass2.getStatus();
    return {
      ...download,
      engine: 'sherpa-onnx',
      license: 'Apache-2.0',
      sampleRate: VOICE_ASR_DEFAULT_SAMPLE_RATE,
      workerRunning: worker.running,
      workerPid: worker.running ? getWorkerPid() : null,
      pass2Available: pass2Status.available,
      pass2Running: pass2Status.running,
      pass2Pid: pass2Status.pid,
      activeSessions: sessions.size,
      idleTimeoutMs: worker.idleTimeoutMs,
    };
  }

  function prepare() {
    const res = runtime.startPrepare();
    return { ...res, status: getStatus() };
  }

  async function startSession({ sampleRate = VOICE_ASR_DEFAULT_SAMPLE_RATE, format = 'pcm_s16le' } = {}) {
    sweepExpiredSessions();
    if (!platformSupported) {
      throw new VoiceRuntimeError(422, 'ASR_UNSUPPORTED_PLATFORM', unsupportedReason);
    }
    const status = runtime.getStatus();
    if (status.state !== 'ready') {
      throw new VoiceRuntimeError(503, 'ASR_NOT_READY', status.state === 'downloading'
        ? '本地流式语音模型正在后台准备中'
        : '本地流式语音模型尚未下载就绪');
    }
    if (sessions.size >= MAX_ACTIVE_SESSIONS) {
      throw new VoiceRuntimeError(429, 'ASR_TOO_MANY_SESSIONS', '并发流式听写会话过多，请稍后重试');
    }
    if (format !== 'pcm_f32le' && format !== 'pcm_s16le' && format !== 'wav') {
      throw new VoiceRuntimeError(400, 'ASR_UNSUPPORTED_FORMAT', `不支持的流式音频格式：${format}`);
    }

    const worker = await reaper.acquire();
    let runner;
    try {
      runner = await worker.openSession({ sampleRate, format });
    } catch (err) {
      reaper.release();
      throw err;
    }
    if (disposed || sessions.size >= MAX_ACTIVE_SESSIONS) {
      await Promise.resolve(runner?.cancel?.()).catch((err) => {
        logger?.error?.(`[miyoo-voice-asr] 取消无效新建流式会话失败: ${/** @type {any} */ (err)?.message || 'unknown'}`);
      });
      reaper.release();
      throw disposed
        ? new VoiceRuntimeError(503, 'ASR_DISPOSED', '本地流式语音服务已停止')
        : new VoiceRuntimeError(429, 'ASR_TOO_MANY_SESSIONS', '并发流式听写会话过多，请稍后重试');
    }
    const sessionId = randomBytes(12).toString('hex');
    sessions.set(sessionId, {
      id: sessionId,
      sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : VOICE_ASR_DEFAULT_SAMPLE_RATE,
      format,
      worker,
      runner,
      seq: 0,
      segmentSeq: 0,
      finalizedSegmentCount: 0,
      segmentChunks: /** @type {Float32Array[]} */ ([]),
      segmentSamples: 0,
      segmentHasSpeech: false,
      totalSamples: 0,
      nonSilentSamples: 0,
      hasSpeech: false,
      partialText: '',
      lastActivityAt: now(),
    });
    return {
      sessionId,
      status: 'listening',
      sampleRate,
      format,
      text: '',
      isFinal: false,
    };
  }

  /** @param {string} [sessionId] */
  function getSessionOrThrow(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId || !sessions.has(sessionId)) {
      throw new VoiceRuntimeError(404, 'ASR_SESSION_NOT_FOUND', '流式听写会话不存在或已过期');
    }
    return sessions.get(sessionId);
  }

  /** @param {{ sessionId?: string, audioBase64?: string, format?: string }} [opts] */
  async function pushChunk({ sessionId, audioBase64 = '', format } = {}) {
    sweepExpiredSessions();
    const session = getSessionOrThrow(sessionId);
    const effectiveFormat = format || session.format;
    const samples = decodeAudioChunkToFloat32(audioBase64, effectiveFormat);
    session.lastActivityAt = now();
    session.seq += 1;
    reaper.touch();

    if (samples.length === 0) {
      return {
        sessionId,
        seq: session.seq,
        segmentSeq: session.segmentSeq,
        status: 'listening',
        silent: true,
        empty: !session.segmentHasSpeech,
        text: session.segmentHasSpeech ? session.partialText : '',
        isFinal: false,
      };
    }

    const energy = analyzePcmSilence(samples);
    session.totalSamples += energy.sampleCount;
    if (session.segmentSamples + samples.length <= MAX_SESSION_SEGMENT_SAMPLES) {
      session.segmentChunks.push(samples);
      session.segmentSamples += samples.length;
    }
    if (!energy.silent) {
      session.hasSpeech = true;
      session.segmentHasSpeech = true;
      session.nonSilentSamples += energy.sampleCount;
    }

    const result = await session.runner.pushChunk(samples, { seq: session.seq, silent: energy.silent });
    const rawText = typeof result?.text === 'string' ? result.text.trim() : session.partialText;
    const safeText = session.segmentHasSpeech && !isEmptyOrNoiseTranscript(rawText) ? rawText : '';
    session.partialText = safeText;
    return {
      sessionId,
      seq: session.seq,
      segmentSeq: session.segmentSeq,
      status: 'listening',
      silent: energy.silent,
      empty: !safeText,
      text: safeText,
      isFinal: false,
    };
  }

  /** @param {{ sessionId?: string, segmentId?: string }} [opts] */
  async function finalizeSegment({ sessionId, segmentId } = {}) {
    sweepExpiredSessions();
    const session = getSessionOrThrow(sessionId);
    session.lastActivityAt = now();
    reaper.touch();
    return await runAsrFinalizeSegment(session, {
      pass2,
      logger,
      segmentId,
      isSessionAlive: () => !disposed && sessions.get(session.id) === session,
      isDisposed: () => disposed,
    });
  }

  /** @param {{ sessionId?: string }} [opts] */
  async function finishSession({ sessionId } = {}) {
    const session = getSessionOrThrow(sessionId);
    sessions.delete(sessionId ?? '');
    try { return await runAsrFinishSession(session, { pass2, logger }); }
    finally { reaper.release(); }
  }

  /** @param {{ sessionId?: string }} [opts] */
  async function cancelSession({ sessionId } = {}) {
    const key = sessionId ?? '';
    const session = sessions.get(key);
    if (!session) {
      return { sessionId: String(sessionId || ''), status: 'cancelled', empty: true, text: '' };
    }
    sessions.delete(key);
    try {
      await session.runner?.cancel?.();
    } finally {
      reaper.release();
    }
    return { sessionId, status: 'cancelled', empty: true, text: '' };
  }

  async function unload(reason = 'manual') {
    for (const [id, session] of sessions.entries()) {
      sessions.delete(id);
      await session.runner?.cancel?.();
      reaper.release();
    }
    const [r1, r2] = await Promise.all([reaper.unload(reason), pass2.unload(reason)]);
    return Boolean(r1 || r2);
  }

  async function dispose() {
    disposed = true;
    for (const [id, session] of sessions.entries()) {
      sessions.delete(id);
      await session.runner?.cancel?.();
      reaper.release();
    }
    await runtime.cancelDownload();
    await Promise.all([reaper.dispose(), pass2.dispose()]);
  }

  const service = {
    getStatus,
    prepare,
    startSession,
    pushChunk,
    finalizeSegment,
    finishSession,
    cancelSession,
    unload,
    dispose,
    runtime,
    reaper,
    pass2,
  };
  return { ...service, handle: createVoiceAsrHttpHandler(service, logger) };
}

const defaultServices = new Map();

/** @param {string | null | undefined} miyooHomeDir */
function getDefaultAsrService(miyooHomeDir) {
  const key = typeof miyooHomeDir === 'string' && miyooHomeDir.trim()
    ? path.resolve(miyooHomeDir.trim())
    : '__default__';
  if (!defaultServices.has(key)) {
    defaultServices.set(key, createVoiceLocalAsrService({ miyooHomeDir }));
  }
  return defaultServices.get(key);
}
/** 供服务端路由表直接挂载的 `/api/voice/stream/*` 统一处理函数。 @param {any} request @param {any} response @param {Record<string, any>} [ctx] */
export async function handleVoiceStreamRequest(request, response, ctx = {}) {
  const service = ctx.service || getDefaultAsrService(ctx.miyooHomeDir);
  return await service.handle(request, response, ctx);
}
