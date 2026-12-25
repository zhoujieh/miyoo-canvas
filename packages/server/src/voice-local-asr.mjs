import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_VOICE_RUNTIME_IDLE_MS,
  VoiceRuntimeError,
  assertNoSymlinkSegments,
  assertVoiceInboundSecurity,
  createIdleProcessReaper,
  createVoiceRuntimeManager,
  ensureSafeRuntimeDir,
  readVoiceJsonBody,
} from './voice-runtime-manager.mjs';

const execFileAsync = promisify(execFile);

export const VOICE_ASR_MANIFEST_VERSION = 'v1-sherpa-onnx-2.0.4-zipformer-bilingual-zh-en-int8';
export const VOICE_ASR_RUNTIME_VERSION = '2.0.4';
export const VOICE_ASR_MODEL_ID = 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20';
export const VOICE_ASR_DEFAULT_SAMPLE_RATE = 16_000;
export const VOICE_ASR_DEFAULT_IDLE_MS = DEFAULT_VOICE_RUNTIME_IDLE_MS;
const MAX_ACTIVE_SESSIONS = 4;
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_CHUNK_BYTES = 1024 * 1024;
const SILENCE_RMS_THRESHOLD = 0.004;
const SILENCE_PEAK_THRESHOLD = 0.015;
const NOISE_ONLY_RE = /^[\s.,;:!?。，、；：！？…—\-–·"'“”‘’()（）\[\]【】<>《》]*$/;
const SPECIAL_TOKEN_ONLY_RE = /^(?:\s|<unk>|<sil>|\[blank\]|\[noise\]|\(silence\)|♪|🎵|\.)*$/i;

const MODEL_REPO = 'csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20';
const RUNTIME_ARCHIVE_NAME = `sherpa-onnx-v${VOICE_ASR_RUNTIME_VERSION}-osx-arm64-shared-no-tts.tar.bz2`;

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
    key: 'model/decoder-epoch-99-avg-1.int8.onnx',
    size: 13091040,
    sha256: '1a70c593d71e53f023f5f55b0b4cfff5055abb786ee3992e5f63dc2e273cc4fa',
    license: 'Apache-2.0',
    urls: hfModelUrls('decoder-epoch-99-avg-1.int8.onnx'),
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

/**
 * 计算单声道 Float32 PCM 片段的 RMS/峰值能量，用于静音拦截与防幻觉。
 */
export function analyzePcmSilence(samples, {
  rmsThreshold = SILENCE_RMS_THRESHOLD,
  peakThreshold = SILENCE_PEAK_THRESHOLD,
} = {}) {
  if (!(samples instanceof Float32Array) || samples.length === 0) {
    return { silent: true, rms: 0, peak: 0, sampleCount: 0 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const val = Number.isFinite(samples[i]) ? samples[i] : 0;
    const abs = Math.abs(val);
    if (abs > peak) peak = abs;
    sumSq += val * val;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  return {
    silent: rms < rmsThreshold && peak < peakThreshold,
    rms,
    peak,
    sampleCount: samples.length,
  };
}

/**
 * 判断转写结果是否为空、纯标点或无意义占位词。
 */
export function isEmptyOrNoiseTranscript(rawText) {
  if (typeof rawText !== 'string') return true;
  const trimmed = rawText.trim();
  if (!trimmed) return true;
  if (NOISE_ONLY_RE.test(trimmed)) return true;
  if (SPECIAL_TOKEN_ONLY_RE.test(trimmed)) return true;
  return false;
}

/**
 * 将 Base64 编码的音频分片解码为 Float32Array PCM。
 * 支持 `pcm_f32le`、`pcm_s16le`、`wav`（16-bit PCM WAV 自动剥离头部）。
 */
export function decodeAudioChunkToFloat32(chunkBase64, format = 'pcm_f32le') {
  if (typeof chunkBase64 !== 'string' || !chunkBase64.trim()) {
    return new Float32Array(0);
  }
  const cleaned = chunkBase64.trim();
  if (cleaned.length > Math.ceil((MAX_CHUNK_BYTES * 4) / 3) + 64) {
    throw new VoiceRuntimeError(413, 'ASR_CHUNK_TOO_LARGE', '音频分片超出允许上限');
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length === 0) return new Float32Array(0);
  if (buf.length > MAX_CHUNK_BYTES) {
    throw new VoiceRuntimeError(413, 'ASR_CHUNK_TOO_LARGE', '音频分片超出允许上限');
  }

  if (format === 'pcm_f32le') {
    const count = Math.floor(buf.length / 4);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      const sample = buf.readFloatLE(i * 4);
      out[i] = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
    }
    return out;
  }

  let pcmBuf = buf;
  if (format === 'wav') {
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      throw new VoiceRuntimeError(400, 'ASR_INVALID_WAV', 'WAV 音频分片头部无效');
    }
    let offset = 12;
    let dataOffset = -1;
    let dataSize = 0;
    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString('ascii', offset, offset + 4);
      const chunkLen = buf.readUInt32LE(offset + 4);
      if (chunkId === 'data') {
        dataOffset = offset + 8;
        dataSize = Math.min(chunkLen, buf.length - dataOffset);
        break;
      }
      offset += 8 + chunkLen + (chunkLen % 2);
    }
    if (dataOffset < 0) return new Float32Array(0);
    pcmBuf = buf.subarray(dataOffset, dataOffset + dataSize);
  } else if (format !== 'pcm_s16le') {
    throw new VoiceRuntimeError(400, 'ASR_UNSUPPORTED_FORMAT', `不支持的流式音频格式：${format}`);
  }

  const count = Math.floor(pcmBuf.length / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = pcmBuf.readInt16LE(i * 2) / 32768;
  }
  return out;
}

async function allocateFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

async function extractSherpaArchive({ versionDir, entries }) {
  const archiveEntry = entries.find(e => e.key.endsWith('.tar.bz2'));
  if (!archiveEntry) return;
  const extractDir = ensureSafeRuntimeDir(versionDir, ['runtime', 'extracted']);
  // 使用系统 tar 无 shell 安全解压到固定子目录
  await execFileAsync('/usr/bin/tar', ['-xjf', archiveEntry.path, '-C', extractDir, '--strip-components=1'], {
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function resolveSherpaPaths(versionDir) {
  const serverBin = assertNoSymlinkSegments(versionDir, ['runtime', 'extracted', 'bin', 'sherpa-onnx-online-websocket-server']);
  const encoder = assertNoSymlinkSegments(versionDir, ['model', 'encoder-epoch-99-avg-1.int8.onnx']);
  const decoder = assertNoSymlinkSegments(versionDir, ['model', 'decoder-epoch-99-avg-1.int8.onnx']);
  const joiner = assertNoSymlinkSegments(versionDir, ['model', 'joiner-epoch-99-avg-1.int8.onnx']);
  const tokens = assertNoSymlinkSegments(versionDir, ['model', 'tokens.txt']);
  for (const file of [serverBin, encoder, decoder, joiner, tokens]) {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new VoiceRuntimeError(503, 'ASR_BINARY_NOT_READY', '本地流式语音组件尚未完整就绪');
    }
  }
  return { serverBin, encoder, decoder, joiner, tokens };
}

function joinTranscriptSegments(segments) {
  let out = '';
  for (const raw of segments) {
    const part = typeof raw === 'string' ? raw.trim() : '';
    if (!part) continue;
    if (!out) { out = part; continue; }
    const needsSpace = /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(part);
    out = needsSpace ? `${out} ${part}` : `${out}${part}`;
  }
  return out;
}

function defaultStartSherpaWorker(versionDir, { spawnImpl = spawn } = {}) {
  return (async () => {
    const paths = resolveSherpaPaths(versionDir);
    const port = await allocateFreePort();
    const child = spawnImpl(paths.serverBin, [
      `--port=${port}`, '--num-io-threads=1', '--num-work-threads=2',
      `--tokens=${paths.tokens}`, `--encoder=${paths.encoder}`,
      `--decoder=${paths.decoder}`, `--joiner=${paths.joiner}`,
      '--model-type=zipformer2', '--max-batch-size=4', '--loop-interval-ms=10',
    ], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    child.stderr?.resume?.();
    child.unref?.();

    let exited = false;
    let spawnError = null;
    child.on?.('error', err => { exited = true; spawnError = err; });
    child.once?.('exit', () => { exited = true; });
    await waitForPortReady(port, () => exited, 12_000, () => spawnError);
    return {
      port,
      wsUrl: `ws://127.0.0.1:${port}`,
      child,
      async stop() {
        if (exited || child.killed) return;
        child.kill('SIGTERM');
        await new Promise(resolve => {
          const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出忽略 */ } resolve(); }, 2000);
          timer.unref?.();
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      },
      async openSession() { return createSherpaWsSession(`ws://127.0.0.1:${port}`); },
    };
  })();
}

function waitForPortReady(port, isExited, timeoutMs, getSpawnError = () => null) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const err = getSpawnError();
      if (err) {
        reject(new VoiceRuntimeError(503, 'ASR_WORKER_ERROR', `本地流式语音进程启动失败：${err.message || err.code || 'unknown'}`));
        return;
      }
      if (isExited()) {
        reject(new VoiceRuntimeError(503, 'ASR_WORKER_EXITED', '本地流式语音进程启动后异常退出'));
        return;
      }
      if (Date.now() >= deadline) {
        reject(new VoiceRuntimeError(504, 'ASR_WORKER_TIMEOUT', '本地流式语音进程启动超时'));
        return;
      }
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); resolve(); });
      socket.once('error', () => {
        socket.destroy();
        const timer = setTimeout(attempt, 80);
        timer.unref?.();
      });
    };
    attempt();
  });
}

export async function createSherpaWsSession(wsUrl, {
  WebSocketImpl = globalThis.WebSocket,
  chunkSettleMs = 20,
  finishTimeoutMs = 1500,
} = {}) {
  const WS = WebSocketImpl;
  if (typeof WS !== 'function') {
    throw new VoiceRuntimeError(503, 'ASR_WS_UNAVAILABLE', '当前运行时缺少 WebSocket 支持');
  }
  const ws = new WS(wsUrl);
  const committedSegments = [];
  let activeSegment = '';
  let lastCommittedSegmentId = null;
  let lastError = null;
  let resolveFinish = null;
  const currentText = () => joinTranscriptSegments([...committedSegments, activeSegment]);
  const settleFinish = () => {
    if (!resolveFinish) return;
    const done = resolveFinish;
    resolveFinish = null;
    done(currentText());
  };

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new VoiceRuntimeError(504, 'ASR_SESSION_TIMEOUT', '连接本地语音引擎超时')), 5000);
    timer.unref?.();
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new VoiceRuntimeError(502, 'ASR_SESSION_ERROR', '连接本地语音引擎失败')); }, { once: true });
  });

  ws.addEventListener('message', event => {
    const raw = String(event.data ?? '');
    if (raw.trim() === 'Done!') { settleFinish(); return; }
    let payload;
    try { payload = JSON.parse(raw || '{}'); } catch { return; }
    const segText = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (payload.is_final) {
      const segId = payload.segment;
      const isDuplicateSeg = segId !== undefined && segId === lastCommittedSegmentId;
      if (segText && !isDuplicateSeg) {
        committedSegments.push(segText);
        if (segId !== undefined) lastCommittedSegmentId = segId;
      }
      activeSegment = '';
    } else if (typeof payload.text === 'string') {
      activeSegment = segText;
    }
    if (payload.is_eof === true) settleFinish();
  });
  ws.addEventListener('error', err => { lastError = err; });
  ws.addEventListener('close', () => { settleFinish(); });

  return {
    async pushChunk(float32Samples) {
      if (lastError) throw new VoiceRuntimeError(502, 'ASR_SESSION_ERROR', '本地语音引擎连接异常');
      if (float32Samples.length > 0 && ws.readyState === WS.OPEN) {
        const copy = new Float32Array(float32Samples);
        ws.send(copy.buffer);
        if (chunkSettleMs > 0) await new Promise(resolve => setTimeout(resolve, chunkSettleMs));
      }
      return { text: currentText(), isFinal: false };
    },
    async finish() {
      if (ws.readyState === WS.OPEN) {
        const waitFinal = new Promise(resolve => {
          resolveFinish = resolve;
          const timer = setTimeout(() => { settleFinish(); }, finishTimeoutMs);
          timer.unref?.();
        });
        ws.send('Done');
        const finalText = await waitFinal;
        try { ws.close(); } catch { /* 忽略关闭异常 */ }
        return { text: finalText, isFinal: true };
      }
      return { text: currentText(), isFinal: true };
    },
    async cancel() {
      resolveFinish = null;
      try { ws.close(); } catch { /* 忽略关闭异常 */ }
    },
  };
}

/**
 * 创建本地流式 ASR 服务（后台静默下载 + 闲置休眠 + 低延迟增量会话 + 静音空单拦截）。
 */
export function createVoiceLocalAsrService({
  miyooHomeDir,
  manifest = VOICE_ASR_MANIFEST,
  manifestVersion = VOICE_ASR_MANIFEST_VERSION,
  modelId = VOICE_ASR_MODEL_ID,
  platformSupported = isVoiceAsrPlatformSupported(),
  unsupportedReason = '本地原生流式语音当前仅支持 Apple Silicon Mac（darwin-arm64）',
  idleTimeoutMs = VOICE_ASR_DEFAULT_IDLE_MS,
  requireSha256 = true,
  lookupAll = undefined,
  requestImpl = undefined,
  isAllowedHost = undefined,
  postInstall = extractSherpaArchive,
  startWorker = undefined,
  stopWorker = undefined,
  onWorkerStateChange = undefined,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  logger = console,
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

  const reaper = createIdleProcessReaper({
    idleTimeoutMs,
    startProcess: () => (typeof startWorker === 'function'
      ? startWorker({ versionDir: runtime.versionDir(), runtime })
      : defaultStartSherpaWorker(runtime.versionDir())),
    stopProcess: stopWorker,
    onStateChange: onWorkerStateChange,
    now,
    setTimeoutImpl,
    clearTimeoutImpl,
  });

  const sessions = new Map();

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
    return {
      ...download,
      engine: 'sherpa-onnx',
      license: 'Apache-2.0',
      sampleRate: VOICE_ASR_DEFAULT_SAMPLE_RATE,
      workerRunning: worker.running,
      activeSessions: sessions.size,
      idleTimeoutMs: worker.idleTimeoutMs,
    };
  }

  function prepare() {
    const res = runtime.startPrepare();
    return { ...res, status: getStatus() };
  }

  async function startSession({ sampleRate = VOICE_ASR_DEFAULT_SAMPLE_RATE, format = 'pcm_f32le' } = {}) {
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
    const sessionId = randomBytes(12).toString('hex');
    sessions.set(sessionId, {
      id: sessionId,
      sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : VOICE_ASR_DEFAULT_SAMPLE_RATE,
      format,
      runner,
      seq: 0,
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

  function getSessionOrThrow(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId || !sessions.has(sessionId)) {
      throw new VoiceRuntimeError(404, 'ASR_SESSION_NOT_FOUND', '流式听写会话不存在或已过期');
    }
    return sessions.get(sessionId);
  }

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
        status: 'listening',
        silent: true,
        empty: !session.hasSpeech,
        text: session.hasSpeech ? session.partialText : '',
        isFinal: false,
      };
    }

    const energy = analyzePcmSilence(samples);
    session.totalSamples += energy.sampleCount;
    if (!energy.silent) {
      session.hasSpeech = true;
      session.nonSilentSamples += energy.sampleCount;
    }

    const result = await session.runner.pushChunk(samples, { seq: session.seq, silent: energy.silent });
    const rawText = typeof result?.text === 'string' ? result.text.trim() : session.partialText;
    // 全段静音时严禁透出幻觉文本
    const safeText = session.hasSpeech && !isEmptyOrNoiseTranscript(rawText) ? rawText : '';
    session.partialText = safeText;
    return {
      sessionId,
      seq: session.seq,
      status: 'listening',
      silent: energy.silent,
      empty: !safeText,
      text: safeText,
      isFinal: false,
    };
  }

  async function finishSession({ sessionId } = {}) {
    const session = getSessionOrThrow(sessionId);
    sessions.delete(sessionId);
    try {
      // 全段静音或无音频时直接短路，杜绝任何幻觉文本
      if (!session.hasSpeech || session.totalSamples === 0) {
        await session.runner?.cancel?.();
        return { sessionId, status: 'done', empty: true, text: '', isFinal: true };
      }
      const result = await session.runner.finish();
      const rawText = typeof result?.text === 'string' ? result.text.trim() : session.partialText;
      if (isEmptyOrNoiseTranscript(rawText)) {
        return { sessionId, status: 'done', empty: true, text: '', isFinal: true };
      }
      return { sessionId, status: 'done', empty: false, text: rawText, isFinal: true };
    } finally {
      reaper.release();
    }
  }

  async function cancelSession({ sessionId } = {}) {
    const session = sessions.get(sessionId);
    if (!session) {
      return { sessionId: String(sessionId || ''), status: 'cancelled', empty: true, text: '' };
    }
    sessions.delete(sessionId);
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
    return await reaper.unload(reason);
  }

  async function dispose() {
    for (const [id, session] of sessions.entries()) {
      sessions.delete(id);
      await session.runner?.cancel?.();
      reaper.release();
    }
    await runtime.cancelDownload();
    await reaper.dispose();
  }

  async function handle(request, response, ctx = {}) {
    const sendJson = (status, body, extraHeaders = {}) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders,
      });
      response.end(JSON.stringify(body));
    };

    try {
      // P0 红线：公网评审模式物理返回 403
      if (ctx.isPublicReview) {
        throw new VoiceRuntimeError(403, 'PUBLIC_ROUTE_FORBIDDEN', '公网评审模式禁止访问本地流式语音接口');
      }
      const parsedUrl = new URL(request.url || '/', ctx.origin || 'http://127.0.0.1');
      const subpath = ctx.subpath || parsedUrl.pathname;
      const origin = ctx.origin;
      const verifyPageToken = ctx.verifyPageToken;

      if (subpath === '/api/voice/stream/status') {
        if (request.method !== 'GET') throw new VoiceRuntimeError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET 请求');
        assertVoiceInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: false });
        return sendJson(200, getStatus());
      }

      if (subpath === '/api/voice/stream/prepare') {
        if (request.method !== 'POST') throw new VoiceRuntimeError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
        assertVoiceInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: true });
        const { started, status } = prepare();
        return sendJson(started || status.state === 'downloading' ? 202 : 200, status);
      }

      if (subpath === '/api/voice/stream/session' || subpath.startsWith('/api/voice/stream/session/')) {
        if (request.method !== 'POST') throw new VoiceRuntimeError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
        assertVoiceInboundSecurity(request, origin, { verifyPageToken, requirePageToken: true, requireOrigin: true });
        const body = await readVoiceJsonBody(request, MAX_CHUNK_BYTES * 2);
        const routeAction = subpath.startsWith('/api/voice/stream/session/')
          ? subpath.slice('/api/voice/stream/session/'.length)
          : '';
        const action = routeAction || body.action;
        if (action === 'start') return sendJson(200, await startSession(body));
        if (action === 'chunk') return sendJson(200, await pushChunk(body));
        if (action === 'finish') return sendJson(200, await finishSession(body));
        if (action === 'cancel') return sendJson(200, await cancelSession(body));
        throw new VoiceRuntimeError(400, 'ASR_INVALID_ACTION', `未知流式语音动作：${String(action || '')}`);
      }

      throw new VoiceRuntimeError(404, 'ASR_ROUTE_NOT_FOUND', '本地流式语音接口路径不存在');
    } catch (error) {
      if (error instanceof VoiceRuntimeError) {
        sendJson(
          error.status,
          { code: error.code, message: error.message },
          error.status === 405 ? { Allow: 'GET, POST' } : {},
        );
        return;
      }
      logger?.error?.(`[miyoo-voice-asr] 请求处理失败: ${error?.message || '未知错误'}`);
      sendJson(500, { code: 'ASR_INTERNAL_ERROR', message: '本地流式语音服务异常' });
    }
  }

  return {
    getStatus,
    prepare,
    startSession,
    pushChunk,
    finishSession,
    cancelSession,
    unload,
    dispose,
    runtime,
    reaper,
    handle,
  };
}

const defaultServices = new Map();

function getDefaultAsrService(miyooHomeDir) {
  const key = typeof miyooHomeDir === 'string' && miyooHomeDir.trim()
    ? path.resolve(miyooHomeDir.trim())
    : '__default__';
  if (!defaultServices.has(key)) {
    defaultServices.set(key, createVoiceLocalAsrService({ miyooHomeDir }));
  }
  return defaultServices.get(key);
}

/**
 * 供服务端路由表直接挂载的 `/api/voice/stream/*` 统一处理函数。
 */
export async function handleVoiceStreamRequest(request, response, ctx = {}) {
  const service = ctx.service || getDefaultAsrService(ctx.miyooHomeDir);
  return await service.handle(request, response, ctx);
}
