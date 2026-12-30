// @ts-check
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { miyooHome } from './project-location.mjs';
import { BROWSER_STT_MANIFEST_VERSION } from './voice-browser-stt-manifest.mjs';
import {
  VoiceRuntimeError,
  assertNoSymlinkSegments,
  createIdleProcessReaper,
} from './voice-runtime-manager.mjs';

export const PASS2_SAMPLE_RATE = 16_000;
export const PASS2_TAIL_SILENCE_MS = 240;
export const PASS2_TAIL_SILENCE_SAMPLES = Math.round((PASS2_SAMPLE_RATE * PASS2_TAIL_SILENCE_MS) / 1000);
export const PASS2_MAX_CHUNK_SEC = 22;
export const PASS2_SEARCH_WINDOW_SEC = 3;
export const PASS2_BOUNDARY_OVERLAP_MS = 120;
export const PASS2_DEFAULT_IDLE_MS = 120_000;

const MAX_WORKER_STDERR_BYTES = 512;
const META_TAG_RE = /<\|[^|<>]*\|>/g;
const NOISE_ONLY_RE = /^[\s.,;:!?。，、；：！？…—\-–·"'“”‘’()（）\[\]【】<>《》]*$/;
const SPECIAL_TOKEN_ONLY_RE = /^(?:\s|<unk>|<sil>|\[blank\]|\[noise\]|\(silence\)|♪|🎵|\.)*$/i;
const CJK_CHAR_CLASS = '[\\u4e00-\\u9fff\\u3400-\\u4dbf\\u3000-\\u303f\\uff00-\\uffef]';
const CJK_BETWEEN_SPACE_RE = new RegExp(`(${CJK_CHAR_CLASS})\\s+(?=${CJK_CHAR_CLASS})`, 'g');
const NOSPEECH_EVENTS = new Set(['<|nospeech|>', '<|BGM|>', '<|Applause|>', '<|Laughter|>', '<|Crying|>', '<|Sneeze|>', '<|Breath|>', '<|Cough|>']);

/** 合并多段 Float32Array PCM。 @param {Float32Array[]} chunks */
export function concatFloat32Chunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) return new Float32Array(0);
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const part of chunks) total += part?.length || 0;
  const out = new Float32Array(total);
  let offset = 0;
  for (const part of chunks) {
    if (!part || part.length === 0) continue;
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 末尾拼接 240ms（3840 采样）零静音垫片，防止 SenseVoice LFR/CTC 吞尾字。 @param {Float32Array} samples @param {number} [tailSamples] */
export function appendTailSilence(samples, tailSamples = PASS2_TAIL_SILENCE_SAMPLES) {
  const src = samples instanceof Float32Array ? samples : new Float32Array(0);
  const pad = Number.isInteger(tailSamples) && tailSamples > 0 ? tailSamples : 0;
  if (src.length === 0 || pad === 0) return src;
  const out = new Float32Array(src.length + pad);
  out.set(src, 0);
  return out;
}

/**
 * 超 22s 长音频能量谷底软切（在末尾 3s 窗口找能量最低的 100ms 谷底，切点两侧各留 120ms 缓冲避免劈开双音节词）。
 * @param {Float32Array} pcm16k
 * @param {{ sampleRate?: number, maxChunkSec?: number, searchWindowSec?: number, overlapMs?: number }} [opts]
 * @returns {Float32Array[]}
 */
export function splitPcmForPass2(pcm16k, {
  sampleRate = PASS2_SAMPLE_RATE,
  maxChunkSec = PASS2_MAX_CHUNK_SEC,
  searchWindowSec = PASS2_SEARCH_WINDOW_SEC,
  overlapMs = PASS2_BOUNDARY_OVERLAP_MS,
} = {}) {
  if (!(pcm16k instanceof Float32Array) || pcm16k.length === 0) return [];
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : PASS2_SAMPLE_RATE;
  const maxSamples = Math.max(rate, Math.round(maxChunkSec * rate));
  if (pcm16k.length <= maxSamples) return [pcm16k];

  const searchSamples = Math.min(Math.round(searchWindowSec * rate), Math.floor(maxSamples / 2));
  const winSize = Math.max(160, Math.round(0.1 * rate));
  const overlapSamples = Math.max(0, Math.round((overlapMs * rate) / 1000));
  /** @type {Float32Array[]} */
  const chunks = [];
  let offset = 0;

  while (offset < pcm16k.length) {
    const remaining = pcm16k.length - offset;
    if (remaining <= maxSamples) {
      chunks.push(pcm16k.subarray(offset));
      break;
    }
    const hardEnd = offset + maxSamples;
    const searchStart = Math.max(offset + winSize, hardEnd - searchSamples);
    let bestCut = hardEnd;
    let bestEnergy = Infinity;

    for (let pos = searchStart; pos + winSize <= hardEnd; pos += winSize) {
      let energy = 0;
      for (let i = 0; i < winSize; i += 1) {
        const v = pcm16k[pos + i];
        energy += v * v;
      }
      if (energy < bestEnergy) {
        bestEnergy = energy;
        bestCut = pos + Math.floor(winSize / 2);
      }
    }
    const sliceEnd = Math.min(pcm16k.length, bestCut + overlapSamples);
    chunks.push(pcm16k.subarray(offset, sliceEnd));
    const nextOffset = Math.max(offset + winSize, bestCut - overlapSamples);
    if (nextOffset >= pcm16k.length) break;
    offset = nextOffset;
  }
  return chunks;
}

/** 清理 SenseVoice 输出元标签、SentencePiece 空格与纯噪声文本。 @param {unknown} rawText */
export function cleanPass2Transcript(rawText) {
  if (typeof rawText !== 'string' || !rawText) return '';
  const cleaned = rawText
    .replace(META_TAG_RE, '')
    .replace(/\u2581/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(CJK_BETWEEN_SPACE_RE, '$1')
    .trim();
  if (!cleaned || NOISE_ONLY_RE.test(cleaned) || SPECIAL_TOKEN_ONLY_RE.test(cleaned)) return '';
  return cleaned;
}

/** 拼接多段 Pass-2 文本，并消解 120ms 边界缓冲带来的 1–6 字首尾重叠。 @param {string[]} parts */
export function joinPass2ChunkTexts(parts) {
  let out = '';
  for (const raw of parts) {
    const part = cleanPass2Transcript(raw);
    if (!part) continue;
    if (!out) { out = part; continue; }
    const outNoTrailPunct = out.replace(/[，。！？、；：,.!?;:]+$/, '');
    const partNoLeadPunct = part.replace(/^[，。！？、；：,.!?;:]+/, '');
    let overlapLen = 0;
    const maxOverlap = Math.min(8, outNoTrailPunct.length, partNoLeadPunct.length);
    for (let len = maxOverlap; len >= 1; len -= 1) {
      if (outNoTrailPunct.slice(-len).toLowerCase() === partNoLeadPunct.slice(0, len).toLowerCase()) {
        overlapLen = len;
        break;
      }
    }
    let trimmedPart = overlapLen > 0 ? partNoLeadPunct.slice(overlapLen) : part;
    if (/[，、,]$/.test(out) && /^[，、,]/.test(trimmedPart)) {
      trimmedPart = trimmedPart.replace(/^[，、,]+/, '');
    }
    if (!trimmedPart) continue;
    const needsSpace = /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(trimmedPart);
    out = needsSpace ? `${out} ${trimmedPart}` : `${out}${trimmedPart}`;
  }
  return out;
}

/**
 * 解析并安全校验本机已安装的离线 Pass-2 资产路径（0 新增下载体积）：
 * - 复用 `asrVersionDir/runtime/extracted/bin/sherpa-onnx-offline-websocket-server`
 * - 复用 `~/.miyoo/stt-browser/v4-sensevoice-small-int8-ort/sensevoice-small/{model.int8.onnx,tokens.txt}`
 * 遇到符号链接立即抛出安全异常；资产缺失返回 null 平滑降级。
 * @param {{ miyooHomeDir?: string | null, asrVersionDir: string }} params
 */
export function resolvePass2AssetPaths({ miyooHomeDir, asrVersionDir }) {
  const baseHome = typeof miyooHomeDir === 'string' && miyooHomeDir.trim()
    ? path.resolve(miyooHomeDir.trim())
    : miyooHome();
  const serverBin = assertNoSymlinkSegments(asrVersionDir, ['runtime', 'extracted', 'bin', 'sherpa-onnx-offline-websocket-server']);
  const sttRoot = assertNoSymlinkSegments(baseHome, ['stt-browser']);
  const modelPath = assertNoSymlinkSegments(sttRoot, [BROWSER_STT_MANIFEST_VERSION, 'sensevoice-small', 'model.int8.onnx']);
  const tokensPath = assertNoSymlinkSegments(sttRoot, [BROWSER_STT_MANIFEST_VERSION, 'sensevoice-small', 'tokens.txt']);
  for (const file of [serverBin, modelPath, tokensPath]) {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new VoiceRuntimeError(500, 'RUNTIME_SYMLINK_FORBIDDEN', 'Pass-2 语音模型路径不安全');
    }
  }
  return { serverBin, modelPath, tokensPath };
}

/** @returns {Promise<number>} */
function allocateFreePort() {
  return new Promise((resolve, reject) => {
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

/** @param {number} port @param {() => boolean} isExited @param {number} timeoutMs @param {() => any} getSpawnError */
function waitForPortReady(port, isExited, timeoutMs, getSpawnError) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const err = getSpawnError();
      if (err) {
        reject(new VoiceRuntimeError(503, 'ASR_PASS2_ERROR', `Pass-2 语音进程启动失败：${err.message || err.code || 'unknown'}`));
        return;
      }
      if (isExited()) {
        reject(new VoiceRuntimeError(503, 'ASR_PASS2_EXITED', 'Pass-2 语音进程启动后异常退出'));
        return;
      }
      if (Date.now() >= deadline) {
        reject(new VoiceRuntimeError(504, 'ASR_PASS2_TIMEOUT', 'Pass-2 语音进程启动超时'));
        return;
      }
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); resolve(undefined); });
      socket.once('error', () => {
        socket.destroy();
        const timer = setTimeout(attempt, 80);
        timer.unref?.();
      });
    };
    attempt();
  });
}

/**
 * 通过 sherpa-onnx-offline-websocket-server 协议发送单段 Float32 PCM 并取回定稿文本。
 * 协议帧格式：4 字节 int32LE sampleRate + 4 字节 int32LE byteLength + Float32LE PCM 字节流。
 * @param {string} wsUrl
 * @param {Float32Array} float32Samples
 * @param {{ sampleRate?: number, WebSocketImpl?: any, timeoutMs?: number }} [opts]
 */
export async function decodePass2ViaWs(wsUrl, float32Samples, {
  sampleRate = PASS2_SAMPLE_RATE,
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = 15_000,
} = {}) {
  const WS = WebSocketImpl;
  if (typeof WS !== 'function') {
    throw new VoiceRuntimeError(503, 'ASR_PASS2_WS_UNAVAILABLE', '当前运行时缺少 WebSocket 支持');
  }
  const ws = new WS(wsUrl);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new VoiceRuntimeError(504, 'ASR_PASS2_CONNECT_TIMEOUT', '连接 Pass-2 语音引擎超时')), 5000);
      timer.unref?.();
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(undefined); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new VoiceRuntimeError(502, 'ASR_PASS2_CONNECT_ERROR', '连接 Pass-2 语音引擎失败')); }, { once: true });
    });

    const pcmBytes = Buffer.from(float32Samples.buffer, float32Samples.byteOffset, float32Samples.byteLength);
    const header = Buffer.alloc(8);
    header.writeInt32LE(Math.round(sampleRate), 0);
    header.writeInt32LE(pcmBytes.byteLength, 4);
    const frame = Buffer.concat([header, pcmBytes]);

    const rawMsg = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new VoiceRuntimeError(504, 'ASR_PASS2_DECODE_TIMEOUT', 'Pass-2 语音识别超时')), timeoutMs);
      timer.unref?.();
      ws.addEventListener('message', /** @param {any} ev */ ev => {
        clearTimeout(timer);
        resolve(String(ev?.data ?? ''));
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new VoiceRuntimeError(502, 'ASR_PASS2_DECODE_ERROR', 'Pass-2 语音识别通信异常'));
      }, { once: true });
      ws.addEventListener('close', () => {
        clearTimeout(timer);
        resolve('');
      }, { once: true });
      ws.send(frame);
    });

    try { if (ws.readyState === WS.OPEN) ws.send('Done'); } catch { /* 忽略收尾异常 */ }
    try { ws.close(); } catch { /* 忽略关闭异常 */ }

    let parsed = null;
    try { parsed = JSON.parse(rawMsg || '{}'); } catch { parsed = { text: rawMsg }; }
    const eventTag = typeof parsed?.event === 'string' ? parsed.event.trim() : '';
    const langTag = typeof parsed?.lang === 'string' ? parsed.lang.trim() : '';
    const rawText = typeof parsed?.text === 'string' ? parsed.text : '';
    const text = cleanPass2Transcript(rawText);
    if (NOSPEECH_EVENTS.has(eventTag) && !text) {
      return { text: '', empty: true, event: eventTag, lang: langTag };
    }
    if (eventTag === '<|nospeech|>') {
      return { text: '', empty: true, event: eventTag, lang: langTag };
    }
    return { text, empty: !text, event: eventTag, lang: langTag };
  } catch (err) {
    try { ws.close(); } catch { /* 忽略 */ }
    throw err;
  }
}

/**
 * 启动常驻 SenseVoiceSmall 离线 WebSocket 服务进程。
 * @param {{ serverBin: string, modelPath: string, tokensPath: string }} assetPaths
 * @param {{ spawnImpl?: any, logger?: any, WebSocketImpl?: any }} [opts]
 */
export async function defaultStartPass2Worker(assetPaths, {
  spawnImpl = spawn,
  logger = console,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const port = await allocateFreePort();
  const child = spawnImpl(assetPaths.serverBin, [
    `--port=${port}`,
    '--num-io-threads=1',
    '--num-work-threads=4',
    `--tokens=${assetPaths.tokensPath}`,
    `--sense-voice-model=${assetPaths.modelPath}`,
    '--sense-voice-use-itn=true',
    '--sense-voice-language=auto',
    '--log-file=/dev/null',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });

  let ready = false;
  let exited = false;
  /** @type {any} */ let spawnError = null;
  /** @type {Buffer[]} */ let stderrChunks = [];
  let stderrBytes = 0;

  /** @param {any} chunk */
  const onStderrData = chunk => {
    if (ready || !chunk) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;
    stderrChunks.push(buf);
    stderrBytes += buf.length;
    while (stderrBytes > MAX_WORKER_STDERR_BYTES && stderrChunks.length > 0) {
      const over = stderrBytes - MAX_WORKER_STDERR_BYTES;
      const first = stderrChunks[0];
      if (first.length <= over) { stderrChunks.shift(); stderrBytes -= first.length; }
      else { stderrChunks[0] = first.subarray(over); stderrBytes -= over; }
    }
  };
  const detachStderr = () => {
    stderrChunks = [];
    stderrBytes = 0;
    if (typeof child.stderr?.off === 'function') child.stderr.off('data', onStderrData);
    else child.stderr?.removeListener?.('data', onStderrData);
    child.stderr?.resume?.();
  };
  /** @param {string} reason */
  const logStartupStderr = reason => {
    if (stderrBytes === 0) return;
    const snippet = Buffer.concat(stderrChunks, stderrBytes).toString('utf8').replace(/\s+/g, ' ').trim();
    stderrChunks = [];
    stderrBytes = 0;
    if (snippet) logger?.error?.(`[miyoo-voice-pass2] SenseVoice 进程${reason} stderr: ${snippet}`);
  };

  child.stderr?.on?.('data', onStderrData);
  child.stderr?.resume?.();
  child.unref?.();
  child.on?.('error', /** @param {any} err */ err => { exited = true; spawnError = err; });
  child.once?.('exit', () => {
    exited = true;
    if (!ready) logStartupStderr('启动后异常退出');
  });

  try {
    await waitForPortReady(port, () => exited, 15_000, () => spawnError);
    ready = true;
    detachStderr();
  } catch (err) {
    logStartupStderr('启动失败');
    detachStderr();
    throw err;
  }

  const wsUrl = `ws://127.0.0.1:${port}`;
  return {
    port,
    wsUrl,
    child,
    pid: child.pid ?? null,
    /** @param {Float32Array} samples @param {{ sampleRate?: number, timeoutMs?: number }} [decodeOpts] */
    async decode(samples, decodeOpts = {}) {
      return await decodePass2ViaWs(wsUrl, samples, { ...decodeOpts, WebSocketImpl });
    },
    async stop() {
      if (exited || child.killed) return;
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* 忽略已退出进程 */ }
          resolve(undefined);
        }, 2000);
        timer.unref?.();
        child.once('exit', () => { clearTimeout(timer); resolve(undefined); });
      });
    },
  };
}

/**
 * 创建 SenseVoiceSmall Pass-2 常驻离线精修服务（120s 空闲自动卸载释放内存）。
 * @param {Record<string, any>} [opts]
 */
export function createVoicePass2Service({
  miyooHomeDir,
  asrVersionDir,
  platformSupported = process.platform === 'darwin' && process.arch === 'arm64',
  idleTimeoutMs = PASS2_DEFAULT_IDLE_MS,
  startWorker = undefined,
  stopWorker = undefined,
  onWorkerStateChange = undefined,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  logger = console,
} = {}) {
  const resolveAssets = () => {
    if (!platformSupported) return null;
    if (typeof startWorker === 'function') return { serverBin: 'injected', modelPath: 'injected', tokensPath: 'injected' };
    try {
      return resolvePass2AssetPaths({ miyooHomeDir, asrVersionDir: typeof asrVersionDir === 'function' ? asrVersionDir() : asrVersionDir });
    } catch (err) {
      logger?.error?.(`[miyoo-voice-pass2] 资产安全校验失败: ${/** @type {any} */ (err)?.message || 'unsafe'}`);
      return null;
    }
  };

  /** @type {number | null} */
  let currentPid = null;
  const reaper = createIdleProcessReaper({
    idleTimeoutMs,
    startProcess: async () => {
      const assets = resolveAssets();
      if (!assets) {
        throw new VoiceRuntimeError(503, 'ASR_PASS2_NOT_READY', 'SenseVoice Pass-2 模型尚未就绪');
      }
      const worker = typeof startWorker === 'function'
        ? await startWorker({ assets })
        : await defaultStartPass2Worker(assets, { logger });
      currentPid = worker?.pid ?? worker?.child?.pid ?? null;
      return worker;
    },
    stopProcess: async (/** @type {any} */ worker, /** @type {any} */ reason) => {
      currentPid = null;
      if (typeof stopWorker === 'function') return await stopWorker(worker, reason);
      if (typeof worker?.stop === 'function') return await worker.stop(reason);
      return undefined;
    },
    onStateChange: (/** @type {any} */ state) => {
      if (!state?.running) currentPid = null;
      onWorkerStateChange?.(state);
    },
    now,
    setTimeoutImpl,
    clearTimeoutImpl,
  });

  function isAvailable() {
    return Boolean(resolveAssets());
  }

  /**
   * 对单段 16kHz Float32 PCM 执行 Pass-2 SenseVoiceSmall 定稿：
   * - 单段超 22s 自动按能量谷底软切（两侧留 120ms 缓冲）；
   * - 每片统一拼接 240ms（3840 个 0 采样）尾静音防 CTC 吞尾音。
   * @param {Float32Array} samples
   * @param {{ sampleRate?: number, appendTail?: boolean, timeoutMs?: number }} [opts]
   */
  async function transcribeSegment(samples, { sampleRate = PASS2_SAMPLE_RATE, appendTail = true, timeoutMs = 15_000 } = {}) {
    if (!(samples instanceof Float32Array) || samples.length === 0) {
      return { text: '', empty: true, pass2: true, chunks: 0 };
    }
    const chunks = splitPcmForPass2(samples, { sampleRate });
    if (chunks.length === 0) {
      return { text: '', empty: true, pass2: true, chunks: 0 };
    }
    const worker = await reaper.acquire();
    try {
      /** @type {string[]} */
      const texts = [];
      for (const chunk of chunks) {
        const prepared = appendTail ? appendTailSilence(chunk) : chunk;
        reaper.touch();
        const res = await worker.decode(prepared, { sampleRate, timeoutMs });
        if (res && !res.empty && typeof res.text === 'string' && res.text.trim()) {
          texts.push(res.text.trim());
        }
      }
      const joined = joinPass2ChunkTexts(texts);
      return { text: joined, empty: !joined, pass2: true, chunks: chunks.length };
    } finally {
      reaper.release();
    }
  }

  function getStatus() {
    const state = reaper.getState();
    return {
      available: isAvailable(),
      running: state.running,
      activeCount: state.activeCount,
      idleTimeoutMs: state.idleTimeoutMs,
      pid: state.running ? currentPid : null,
    };
  }

  async function unload(reason = 'manual') {
    return await reaper.unload(reason);
  }

  async function dispose() {
    return await reaper.dispose();
  }

  return {
    isAvailable,
    transcribeSegment,
    getStatus,
    unload,
    dispose,
    reaper,
  };
}
