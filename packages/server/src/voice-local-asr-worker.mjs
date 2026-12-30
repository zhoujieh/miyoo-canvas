// @ts-check
import { execFile, spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import net from 'node:net';
import { promisify } from 'node:util';
import {
  VoiceRuntimeError,
  assertNoSymlinkSegments,
  ensureSafeRuntimeDir,
} from './voice-runtime-manager.mjs';

const execFileAsync = promisify(execFile);

export const MAX_CHUNK_BYTES = 1024 * 1024;
export const SILENCE_RMS_THRESHOLD = 0.0012;
export const SILENCE_PEAK_THRESHOLD = 0.006;

const NOISE_ONLY_RE = /^[\s.,;:!?。，、；：！？…—\-–·"'“”‘’()（）\[\]【】<>《》]*$/;
const SPECIAL_TOKEN_ONLY_RE = /^(?:\s|<unk>|<sil>|\[blank\]|\[noise\]|\(silence\)|♪|🎵|\.)*$/i;
const MAX_WORKER_STDERR_BYTES = 512;

/** 计算单声道 Float32 PCM 片段能量。 @param {any} samples @param {{ rmsThreshold?: number, peakThreshold?: number }} [opts] */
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

/** 判断转写结果是否为空、纯标点或无意义占位词。 @param {unknown} rawText */
export function isEmptyOrNoiseTranscript(rawText) {
  if (typeof rawText !== 'string') return true;
  const trimmed = rawText.trim();
  if (!trimmed) return true;
  if (NOISE_ONLY_RE.test(trimmed)) return true;
  if (SPECIAL_TOKEN_ONLY_RE.test(trimmed)) return true;
  return false;
}

/** 将 Base64 编码的音频分片解码为 Float32Array PCM。 @param {unknown} chunkBase64 @param {string} [format] */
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

/** @returns {Promise<number>} */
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

/** @param {{ versionDir: string, entries: any[] }} params */
export async function extractSherpaArchive({ versionDir, entries }) {
  const archiveEntry = entries.find(e => e.key.endsWith('.tar.bz2'));
  if (!archiveEntry) return;
  const extractDir = ensureSafeRuntimeDir(versionDir, ['runtime', 'extracted']);
  await execFileAsync('/usr/bin/tar', ['-xjf', archiveEntry.path, '-C', extractDir, '--strip-components=1'], {
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

/** @param {string} versionDir */
function resolveSherpaPaths(versionDir) {
  const serverBin = assertNoSymlinkSegments(versionDir, ['runtime', 'extracted', 'bin', 'sherpa-onnx-online-websocket-server']);
  const encoder = assertNoSymlinkSegments(versionDir, ['model', 'encoder-epoch-99-avg-1.int8.onnx']);
  const decoder = assertNoSymlinkSegments(versionDir, ['model', 'decoder-epoch-99-avg-1.onnx']);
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

/** @param {string[]} segments */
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

/** @param {Buffer} buf */
function sanitizeWorkerStderr(buf) { return buf.toString('utf8').replace(/\s+/g, ' ').trim(); }

/** @param {number} port @param {() => boolean} isExited @param {number} timeoutMs @param {() => any} [getSpawnError] */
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

/** @param {string} wsUrl @param {{ WebSocketImpl?: any, chunkSettleMs?: number, finishTimeoutMs?: number }} [opts] */
export async function createSherpaWsSession(wsUrl, {
  WebSocketImpl = globalThis.WebSocket,
  chunkSettleMs = 4,
  finishTimeoutMs = 1500,
} = {}) {
  const WS = WebSocketImpl;
  if (typeof WS !== 'function') {
    throw new VoiceRuntimeError(503, 'ASR_WS_UNAVAILABLE', '当前运行时缺少 WebSocket 支持');
  }
  const ws = new WS(wsUrl);
  /** @type {string[]} */
  const committedSegments = [];
  let activeSegment = '';
  /** @type {any} */
  let lastCommittedSegmentId = null;
  /** @type {any} */
  let lastError = null;
  /** @type {((text: string) => void) | null} */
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
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(undefined); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new VoiceRuntimeError(502, 'ASR_SESSION_ERROR', '连接本地语音引擎失败')); }, { once: true });
  });

  ws.addEventListener('message', /** @param {any} event */ event => {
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
  ws.addEventListener('error', /** @param {any} err */ err => { lastError = err; });
  ws.addEventListener('close', () => { settleFinish(); });

  return {
    /** @param {Float32Array} float32Samples */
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

/** @param {string} versionDir @param {{ spawnImpl?: any, logger?: any }} [opts] */
export function defaultStartSherpaWorker(versionDir, { spawnImpl = spawn, logger = console } = {}) {
  return (async () => {
    const paths = resolveSherpaPaths(versionDir);
    const port = await allocateFreePort();
    const child = spawnImpl(paths.serverBin, [
      `--port=${port}`, '--num-io-threads=1', '--num-work-threads=2',
      `--tokens=${paths.tokens}`, `--encoder=${paths.encoder}`,
      `--decoder=${paths.decoder}`, `--joiner=${paths.joiner}`,
      '--model-type=zipformer', '--max-batch-size=4', '--loop-interval-ms=10',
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
        const overflow = stderrBytes - MAX_WORKER_STDERR_BYTES;
        const first = stderrChunks[0];
        if (first.length <= overflow) { stderrChunks.shift(); stderrBytes -= first.length; }
        else { stderrChunks[0] = first.subarray(overflow); stderrBytes -= overflow; }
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
      const snippet = sanitizeWorkerStderr(Buffer.concat(stderrChunks, stderrBytes));
      stderrChunks = [];
      stderrBytes = 0;
      if (snippet) logger?.error?.(`[miyoo-voice-asr] 本地流式语音进程${reason} stderr: ${snippet}`);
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
      await waitForPortReady(port, () => exited, 12_000, () => spawnError);
      ready = true;
      detachStderr();
    } catch (err) {
      logStartupStderr('启动失败');
      detachStderr();
      throw err;
    }

    return {
      port,
      wsUrl: `ws://127.0.0.1:${port}`,
      child,
      pid: child.pid ?? null,
      async stop() {
        if (exited || child.killed) return;
        child.kill('SIGTERM');
        await new Promise(resolve => {
          const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出忽略 */ } resolve(undefined); }, 2000);
          timer.unref?.();
          child.once('exit', () => { clearTimeout(timer); resolve(undefined); });
        });
      },
      async openSession() { return createSherpaWsSession(`ws://127.0.0.1:${port}`); },
    };
  })();
}
